// sub-buyer/pages/return-apply/return-apply.js —— 申请售后
//
// 本页职责：填退货原因 + 选退货照片 → 上传云存储 → 调 applyReturn 判责 → 提示结论。
//
// 适用范围（2026-12 状态机重构后）：只有 **4 已完成** 的订单能发起货损售后。
// 配送中（3）的退货走「拒收」（order-detail 的 rejectOrder），不判责、不经过本页。
//
// 提交流程（onSubmit）：
//   1. 本地校验：原因非空、照片 1~9 张（与 applyReturn 的 MAX_PHOTOS / MIN_PHOTOS 对齐）
//   2. 逐张 wx.cloud.uploadFile 上传，收集 fileID 数组
//   3. wx.cloud.callFunction({ name: 'applyReturn', data: { orderId, photos, reason } })
//   4. code === 0 时看返回的 liable：
//        true  → 订单转 5「售后中」，再到订单详情选择退款或补发货（resolveReturn）
//        false → 订单自动回退 4「已完成」，订单详情会展示「售后未通过」
//
// ⚠️ 本页**不传**商家发货照片（orders.shipPhotos）。判责的基准图由 applyReturn
//    自己从订单里读，理由写在 onSubmit 的调用处。
const MAX_REASON_LEN = 200

// 与 applyReturn 云函数的 MAX_PHOTOS 保持一致
const MAX_PHOTOS = 9


// 身份守卫：本页只对买家开放，商家账号进来会被弹窗送回其首页（详见 utils/auth.js）。
const { ROLE } = require('../../../utils/constant')
const { guardPage } = require('../../../utils/auth')

/** 允许作为云存储路径后缀的图片扩展名，其余一律按 jpg 处理 */
const IMAGE_EXTS = ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp']

/**
 * 从本地临时文件路径里猜出扩展名。
 *
 * 为什么要猜：cloudPath 的后缀决定云存储给这个文件标的 content-type，
 * 标错了 getTempFileURL 拿到的图片可能不被 <image> 正常渲染。
 * 微信的临时路径后缀**未必**可靠（模拟器里常见 .jpg 结尾却装的是 png），
 * 所以只当个兜底提示，认不出就用 jpg；真要严格该读文件头，但这里不值得为它多读一次盘。
 *
 * @param {string} filePath 本地临时文件路径
 * @return {string} 不含点的扩展名
 */
function guessExt(filePath) {
  const matched = String(filePath || '').match(/\.([a-zA-Z0-9]+)(?:[?#]|$)/)
  const ext = matched ? matched[1].toLowerCase() : ''
  return IMAGE_EXTS.indexOf(ext) !== -1 ? ext : 'jpg'
}

Page(guardPage(ROLE.BUYER, {
  data: {
    // 由 order-detail 传入，提交时要带给 applyReturn
    orderId: '',
    reason: '',
    photos: [],
    maxPhotos: MAX_PHOTOS,
    reasonMaxLen: MAX_REASON_LEN,
    submitting: false
  },

  onLoad(options) {
    this.setData({ orderId: (options && options.id) || '' })
  },

  onReasonInput(e) {
    const value = e.detail.value || ''
    // 超长直接截断，不弹提示打断输入
    this.setData({ reason: value.slice(0, MAX_REASON_LEN) })
  },

  /**
   * 选取退货照片。
   *
   * TODO(上线前)：按 CLAUDE.md「发货照片约定」，退货照片上线前需评估是否强制相机。
   * 若要强制，把 sourceType 改成 ['camera']。开发期保留 'album'，
   * 因为开发者工具模拟器调不起相机，否则本页写完立刻无法自测。
   */
  onChoosePhoto() {
    const remain = MAX_PHOTOS - this.data.photos.length
    if (remain <= 0) {
      wx.showToast({ title: `最多上传 ${MAX_PHOTOS} 张`, icon: 'none' })
      return
    }

    wx.chooseMedia({
      count: remain,
      mediaType: ['image'],
      sourceType: ['camera', 'album'],
      sizeType: ['compressed'],
      success: (res) => {
        const picked = (res.tempFiles || [])
          .map((file) => file.tempFilePath)
          .filter(Boolean)
        if (!picked.length) return

        this.setData({ photos: this.data.photos.concat(picked).slice(0, MAX_PHOTOS) })
      },
      fail: (err) => {
        // 用户主动取消不算错误，不打扰
        if (err && err.errMsg && err.errMsg.indexOf('cancel') !== -1) return
        console.error('[FreshBuy] 选取退货照片失败', err)
        wx.showToast({ title: '选取照片失败', icon: 'none' })
      }
    })
  },

  onPreview(e) {
    const src = e.currentTarget.dataset.src
    if (!src) return
    wx.previewImage({ current: src, urls: this.data.photos })
  },

  onRemovePhoto(e) {
    const index = Number(e.currentTarget.dataset.index)
    const photos = this.data.photos.slice()
    if (index < 0 || index >= photos.length) return

    photos.splice(index, 1)
    this.setData({ photos })
  },

  /**
   * 逐张把本地临时图片传上云存储，返回 fileID 数组。
   *
   * 为什么逐张串行 await 而不是 Promise.all 并发：
   *   - wx.cloud.uploadFile 有并发上限，9 张一起发容易被限流；
   *   - 售后照片是「必须全部成功」才有意义的数据，串行能让失败停在明确的那一张上，
   *     日志里也能看出是第几张挂的。
   * 任一张失败就整体 reject —— 不能把「9 张里传上去 7 张」这种残缺数据送给判责，
   * 少传的正好可能是拍到损坏部位的那张，判责结论会因此偏掉且无从察觉。
   *
   * @param {string[]} photos 本地临时文件路径数组
   * @param {string} orderId 用于云存储路径归档，便于日后按订单清理
   * @return {Promise<string[]>} 云存储 fileID 数组，顺序与入参一致
   */
  async uploadPhotos(photos, orderId) {
    const fileIDs = []

    for (let i = 0; i < photos.length; i += 1) {
      const filePath = photos[i]
      const ext = guessExt(filePath)
      // 带时间戳与随机串：同一订单多次提交（驳回后重传）不会互相覆盖
      const cloudPath = `return/${orderId}/${Date.now()}_${i}_${Math.random()
        .toString(36)
        .slice(2, 8)}.${ext}`

      const res = await wx.cloud.uploadFile({ cloudPath, filePath })
      const fileID = res && res.fileID
      if (!fileID) {
        throw new Error(`第 ${i + 1} 张退货照片上传失败：未返回 fileID`)
      }
      fileIDs.push(fileID)
    }

    return fileIDs
  },

  /**
   * 删除刚上传的售后照片（判责未成功时调用）。
   * 失败只记日志：清理是收尾动作，不该把已经报错的请求再变成一次异常。
   *
   * @param {string[]} fileIDs
   */
  cleanupUploads(fileIDs) {
    if (!fileIDs || !fileIDs.length) return

    wx.cloud.deleteFile({
      fileList: fileIDs,
      fail: (err) => {
        console.warn('[FreshBuy] 清理售后照片失败（不影响提交结果）', err)
      }
    })
  },

  async onSubmit() {
    if (this.data.submitting) return

    const orderId = this.data.orderId
    if (!orderId) {
      // 正常从 order-detail 带 id 进来，缺 id 说明是异常入口，直接挡住，
      // 免得白传一轮照片才发现云函数回「缺少订单 ID」
      console.error('[FreshBuy] 申请售后缺少 orderId，已中断提交')
      wx.showToast({ title: '订单信息缺失，请返回上一页重试', icon: 'none' })
      return
    }

    // ---- 本地校验：与 applyReturn 的入参要求对齐（照片至少 1 张、最多 9 张）----
    if (!this.data.photos.length) {
      wx.showToast({ title: '请至少上传 1 张退货照片', icon: 'none' })
      return
    }
    const reason = this.data.reason.trim()
    if (!reason) {
      wx.showToast({ title: '请填写退货原因', icon: 'none' })
      return
    }

    this.setData({ submitting: true })
    // 上传 + 判责要走「传图 → 调云函数 → 等模型比对」，模型那步最多 25 秒，
    // 没有 loading 用户会以为没反应而反复点提交
    wx.showLoading({ title: '提交中…', mask: true })

    // 收尾统一走这里：必须**先关 loading 再弹提示** —— showLoading 与 showToast
    // 用的是同一个浮层，反过来（把 hideLoading 放在 complete 里）会把刚弹出的提示
    // 一起收走，用户看不到任何结果。order-detail 页记录的是同一条规矩。
    const finish = () => {
      wx.hideLoading()
      this.setData({ submitting: false })
    }

    let fileIDs
    try {
      fileIDs = await this.uploadPhotos(this.data.photos, orderId)
    } catch (err) {
      finish()
      console.error('[FreshBuy] 退货照片上传云存储失败', { orderId, err })
      wx.showToast({ title: '照片上传失败，请检查网络后重试', icon: 'none' })
      return
    }

    console.log('[FreshBuy] 退货照片已上传云存储', {
      orderId,
      photoCount: fileIDs.length,
      fileIDs
    })

    /*
      ---- 调用 applyReturn 判责 ----

      入参只给这三项：
        orderId  订单 ID
        photos   本次退货照片的 fileID 数组
        reason   退货原因（applyReturn 走 pickFirstNonEmpty(returnReason, reason) 收它，
                 落库到 orders.return.applyReason）

      ⚠️ 刻意**不传 shipPhotos**（商家发货照片）。判责的基准图由 applyReturn 从
         orders.shipPhotos 自己读（见其 pickShipPhotos），前端传了也会被忽略。
         之所以不能改成「由前端传」：让买家自带对照图，他随手给一张「发货时就是烂的」
         就能把商家责任坐实，双图比对也就没有意义了。这里不传是为了不给后来人留下
         「基准图由前端控制」的错觉。
    */
    console.log('准备调用applyReturn', {
      orderId,
      photoCount: fileIDs.length,
      reason
    })

    wx.cloud.callFunction({
      name: 'applyReturn',
      data: {
        orderId,
        photos: fileIDs,
        reason
      },
      success: (res) => {
        finish()

        const result = (res && res.result) || {}
        // 措辞用「已返回」而非「调用成功」：这里只代表云函数回来了，
        // 业务成败要看 code。写「成功」的话，code=-1 时扫日志的人会误判成提交成功。
        console.log('applyReturn 已返回', {
          orderId,
          code: result.code,
          msg: result.msg,
          liable: result.liable,
          orderStatus: result.orderStatus,
          returnOrderId: result.returnOrderId,
          result
        })

        if (result.code !== 0) {
          // 失败原因原样透出：判责服务不可用、缺少发货照片、状态不允许、重复申请
          // 等都靠云函数返回的 msg 区分，本页不擅自替换文案。
          // icon 用 none 让文案完整显示（带 success 图标的 toast 标题会被截到 7 字）
          // 判责没成功 → 刚上传的照片没有用处，删掉避免云存储里堆孤儿文件
          this.cleanupUploads(fileIDs)
          wx.showToast({ title: result.msg || '提交失败', icon: 'none' })
          return
        }

        /*
          成功也走弹窗而非 toast：结论文案较长（「判定为商家责任，请在订单详情选择退款或补发」
          「售后未通过，订单已恢复为已完成」），toast 放不下，而这条结论正是用户最需要看清的。
          确认后返回订单详情页 —— 那边 onShow 会重新拉取订单，展示新状态与「售后未通过」横幅。
        */
        wx.showModal({
          title: result.liable ? '售后已受理' : '售后未通过',
          content: result.msg || '提交成功',
          showCancel: false,
          success: () => wx.navigateBack()
        })
      },
      fail: (err) => {
        finish()
        console.error('[FreshBuy] 调用 applyReturn 失败', { orderId, err })
        wx.showToast({ title: '网络异常，请稍后重试', icon: 'none' })
      }
    })
  }
}))
