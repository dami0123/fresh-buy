// sub-seller/pages/ship/ship.js —— 发货拍照
//
// 本页职责：为本店的一笔「待发货」订单拍 3 张发货照片并提交，
// 成功后订单由 1（待发货）推进到 2（待确认发货），等买家确认。
//
// 为什么不是一键改状态：shipPhotos 是 aiJudge 售后判责**唯一站得住脚的依据**
// （CLAUDE.md「aiJudge 判定依据」）—— 单看买家一张退货照片，无法区分
// 「商家发出时就坏了」与「买家收货后放坏了」。所以发货必须留下照片。
//
// 重拍场景：买家驳回照片后订单**停留在 2**，本页会被再次打开。
// 此时页面会把上一轮照片与驳回原因显示出来，方便商家对着问题重拍。
const { formatPrice } = require('../../../utils/format')

// 身份守卫：本页只对商家开放，买家账号进来会被弹窗送回其首页（详见 utils/auth.js）。
const { ROLE } = require('../../../utils/constant')
const { guardPage } = require('../../../utils/auth')

/** 发货照片固定 3 张（CLAUDE.md「发货照片约定」），与 shipOrder 云函数内一致 */
const PHOTO_COUNT = 3

Page(guardPage(ROLE.SELLER, {
  data: {
    orderId: '',
    orderNo: '',
    orderPriceText: '',
    orderCount: 0,
    items: [],

    photos: [],        // 本次选取的本地临时路径，提交前才上传
    photoCount: PHOTO_COUNT,
    canSubmit: false,  // 不足 3 张一律禁用提交

    // 上传成功后拿到的云存储 fileID 数组 —— 提交给 shipOrder 的就是它。
    // 之所以落到 data 而不是只当 Promise 的局部变量：调用云函数失败时这些 fileID
    // 还留在页面上可供排查，否则它们随 Promise 一起消失，报错后无从查起，
    // 也会让人误判成「照片根本没传上去」而重复上传一遍。
    uploadedFileIds: [],

    // 上一轮发货信息（重拍场景才有），供商家对着驳回原因重拍
    rejectReason: '',
    prevPhotos: [],
    roundTotal: 1,     // 本次是第几轮发货

    loading: true,
    error: '',
    submitting: false
  },

  onLoad(options) {
    const orderId = (options && options.orderId) || ''
    if (!orderId) {
      this.setData({ loading: false, error: '缺少订单信息，请从订单列表重新进入' })
      return
    }
    this.setData({ orderId })
    this.loadOrder()
  },

  /**
   * 读取待发货的订单。
   *
   * 走 getSellerOrders 的单条模式而不是前端直查 orders：那边会校验
   * role === 'seller' 且 order.sellerId === 调用者账号的 users._id，前端绕不过去。
   * （归属键是 _id，不是 openid —— 见 cloudfunctions/getSellerOrders 顶部说明。）
   */
  loadOrder() {
    this.setData({ loading: true, error: '' })

    wx.cloud.callFunction({
      name: 'getSellerOrders',
      data: { orderId: this.data.orderId },
      success: (res) => {
        const result = res.result || {}

        if (result.code !== 0 || !result.order) {
          this.setData({ loading: false, error: result.msg || '订单加载失败' })
          return
        }

        const order = result.order

        // 状态兜底：只有 1/2 能发货，其余状态进来直接挡住，
        // 免得商家在这页白拍 3 张照片才被云函数拒绝
        const status = Number(order.status)
        if (status !== 1 && status !== 2) {
          this.setData({
            loading: false,
            error: `当前订单状态不支持发货（当前：${status === 3 ? '配送中' : status === 4 ? '已完成' : '其他'}）`
          })
          return
        }

        const items = (order.items || []).map((goods) => ({
          ...goods,
          priceText: formatPrice(goods.price)
        }))

        /*
          轮次 = 已归档轮次 + 1。
          归档轮次数按 shipPhotoHistory 的**原始长度**算，不按过滤后的长度 ——
          轮次编号以库里的数组下标为准，与 order-detail.js 的算法保持一致，
          否则买卖两端会各说各话。
        */
        const historyLen = Array.isArray(order.shipPhotoHistory) ? order.shipPhotoHistory.length : 0

        this.setData({
          orderNo: order.orderNo || '',
          orderPriceText: formatPrice(order.totalPrice),
          orderCount: items.reduce((sum, goods) => sum + Number(goods.count || 0), 0),
          items,
          rejectReason: order.shipRejectReason || '',
          prevPhotos: (order.shipPhotos || []).filter(Boolean),
          roundTotal: historyLen + 1,
          loading: false
        })
      },
      fail: (err) => {
        console.error('[FreshBuy] 读取待发货订单失败', err)
        this.setData({ loading: false, error: '网络异常，请稍后重试' })
      }
    })
  },

  /**
   * 选取发货照片。
   *
   * ⚠️ TODO(上线前必改)：按 CLAUDE.md「发货照片约定」，上线要求
   * sourceType 只留 ['camera'] 强制拍照、不允许从相册选。
   * 开发期保留 'album'，因为微信开发者工具模拟器调不起相机，
   * 强制相机会导致本页写完立刻无法自测。这是已知技术债，
   * 负责人在验收时检查此项。
   */
  onChoosePhoto() {
    // 已经够 3 张就不再让他挑：多发无用，还会让「哪 3 张会提交」变得含糊
    const remain = PHOTO_COUNT - this.data.photos.length
    if (remain <= 0) {
      wx.showToast({ title: `最多 ${PHOTO_COUNT} 张`, icon: 'none' })
      return
    }

    wx.chooseMedia({
      count: remain,
      mediaType: ['image'],
      sourceType: ['camera', 'album'], // TODO(上线前必改)：改为 ['camera'] 强制拍照
      sizeType: ['compressed'],
      camera: 'back',
      success: (res) => {
        const picked = (res.tempFiles || [])
          .map((file) => file.tempFilePath)
          .filter(Boolean)
        if (!picked.length) return

        const photos = this.data.photos.concat(picked).slice(0, PHOTO_COUNT)
        this.setData({ photos, canSubmit: photos.length === PHOTO_COUNT })
      },
      fail: (err) => {
        // 用户主动取消不算错误，不打扰
        if (err && err.errMsg && err.errMsg.indexOf('cancel') !== -1) return
        console.error('[FreshBuy] 选取发货照片失败', err)
        wx.showToast({ title: '选取照片失败', icon: 'none' })
      }
    })
  },

  /** 删除某一张（点错了要能反悔，否则只能重来） */
  onDeletePhoto(e) {
    const index = Number(e.currentTarget.dataset.index)
    const photos = this.data.photos.filter((_, i) => i !== index)
    this.setData({ photos, canSubmit: photos.length === PHOTO_COUNT })
  },

  /** 预览：既能看本次选的本地图，也能看上一轮已上传的云端图 */
  onPreview(e) {
    const { src, group } = e.currentTarget.dataset
    const urls = group === 'prev' ? this.data.prevPhotos : this.data.photos
    if (!urls || !urls.length) return

    wx.previewImage({ current: src, urls })
  },

  /**
   * 提交发货。
   *
   * 顺序：先把 3 张本地图逐张传到云存储换 fileID，再调 shipOrder。
   * 数据库只存 fileID（CLAUDE.md「图片处理」），临时路径不能入库 ——
   * 它出了本次会话就失效，订单里的发货照片会变成打不开的链接。
   */
  onSubmit() {
    // submitted 是实例属性（不是 data 字段）：与 submitting 的区别在于
    // submitting 在收尾时会复位，而发货一旦成功就不能再提交第二次。
    // 不挡住的话，成功后的 800ms 跳转窗口里再点一次，会重复上传 3 张照片、
    // 再调一次 shipOrder —— 那次会把刚发上去的这一轮归档成历史，凭空多出一轮。
    if (this.data.submitting || this.submitted) return

    if (this.data.photos.length !== PHOTO_COUNT) {
      wx.showToast({ title: `请上传 ${PHOTO_COUNT} 张发货照片`, icon: 'none' })
      return
    }

    this.setData({ submitting: true })
    wx.showLoading({ title: '上传中…', mask: true })

    this.uploadPhotos(this.data.photos)
      .then((fileIDs) => {
        // 先把上传得到的 fileID 数组存进 data 再提交：这一步之后它既能被日志打印，
        // 也能在云函数调用失败时留在页面上供排查（见 data.uploadedFileIds 的注释）。
        this.setData({ uploadedFileIds: fileIDs })
        console.log('[FreshBuy] 发货照片已上传云存储', {
          orderId: this.data.orderId,
          fileIDCount: fileIDs.length,
          fileIDs
        })

        wx.showLoading({ title: '提交中…', mask: true })
        return this.callShipOrder(fileIDs)
      })
      .then(() => {
        this.submitted = true
        wx.hideLoading()
        wx.showToast({ title: '发货成功', icon: 'success' })
        // 返回订单列表：那边 onShow 会重新拉取，刚发的这单会显示成「待确认发货」。
        // 不用 navigateTo 再进一层，避免栈里堆两个发货页。
        setTimeout(() => {
          wx.navigateBack({
            fail: () => {
              // 栈里没有上一页（如从分享卡直接进来）时兜底跳列表，
              // 否则用户会停在一个已经提交过的页面上，容易再点一次
              wx.redirectTo({ url: '/sub-seller/pages/order-manage/order-manage' })
            }
          })
        }, 800)
      })
      .catch((err) => {
        wx.hideLoading()
        console.error('[FreshBuy] 发货失败', err)
        wx.showToast({ title: (err && err.msg) || '发货失败，请稍后重试', icon: 'none' })
      })
      .then(() => {
        this.setData({ submitting: false })
      })
  },

  /**
   * 逐张上传到云存储，返回按原顺序排列的 fileID 数组。
   *
   * 用 Promise.all 并发上传并在外面按 index 落位：直接 push 会在并发下
   * 打乱顺序，而发货照片的顺序是商家刻意排的（如「整体 / 特写 / 包装」）。
   *
   * @param {Array<string>} paths 本地临时路径
   * @return {Promise<Array<string>>} fileID 数组
   */
  uploadPhotos(paths) {
    const uploadOne = (filePath, index) => {
      const ext = (filePath.match(/\.(\w+)$/) || [])[1] || 'jpg'
      // 路径带 orderId 便于在云存储里按订单排查；带时间戳与随机数避免重名覆盖
      const cloudPath = `ship/${this.data.orderId}/${Date.now()}-${index}-${Math.floor(Math.random() * 1e6)}.${ext}`

      return wx.cloud
        .uploadFile({ cloudPath, filePath })
        .then((res) => ({ index, fileID: res.fileID }))
    }

    return Promise.all(paths.map(uploadOne)).then((results) => {
      const fileIDs = new Array(paths.length)
      results.forEach((item) => {
        fileIDs[item.index] = item.fileID
      })

      if (fileIDs.some((id) => !id)) {
        throw { msg: '照片上传未全部成功，请重试' }
      }
      return fileIDs
    })
  },

  /**
   * 调 shipOrder 云函数。
   * 云函数内做 role 与归属的二次校验，前端这一步只是提交。
   *
   * 入参字段名是 photos（云函数同时兼容 shipPhoto 这个别名，见 shipOrder 的
   * pickPhotoInput）。传的是**云存储 fileID 数组**，不是本地临时路径 ——
   * 云函数的校验只认 3 个非空字符串。
   *
   * @param {Array<string>} photos 云存储 fileID（3 个）
   * @return {Promise<void>} 失败时 reject 一个 { msg } 对象
   */
  callShipOrder(photos) {
    return wx.cloud
      .callFunction({
        name: 'shipOrder',
        data: { orderId: this.data.orderId, photos }
      })
      .then((res) => {
        const result = res.result || {}
        if (result.code !== 0) {
          throw { msg: result.msg || '发货失败' }
        }
      })
  }
}))
