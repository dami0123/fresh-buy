// sub-seller/pages/ship/ship.js —— 发货拍照
//
// 2026-12 状态机：**1 待发货 → 3 配送中**（发货即配送中，买家不再确认照片）。
// 照片仍然是必需的发货凭证：买家在「配送中」能看，发起货损售后时 aiJudge 也拿它当对比基准。
//
// 重发场景：售后判定「补发」会把订单退回 1，商家再走一次本页；
// 每轮照片由 shipOrder 归档进 shipPhotoHistory，买家端能按轮次回看。
const { formatPrice } = require('../../../utils/format')

// 身份守卫：本页只对商家开放，买家账号进来会被弹窗送回其首页（详见 utils/auth.js）。
const { ROLE } = require('../../../utils/constant')
const { guardPage } = require('../../../utils/auth')

/** 发货照片固定 3 张（CLAUDE.md「发货照片约定」），与 shipOrder 云函数内一致 */
const PHOTO_COUNT = 3

/**
 * 是否强制相机拍照。
 *
 * ⚠️ 上线前必须改成 true（CLAUDE.md「发货照片约定」）：发货照片是售后判责的
 * 唯一基准图，允许从相册选等于允许上传旧图/网图。
 * 开发期保持 false：微信开发者工具模拟器调不起相机，强制相机会让本页无法自测。
 */
const CAMERA_ONLY = false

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
    // 落到 data 而不是只当 Promise 局部变量：调用云函数失败时这些 fileID 还留在页面上可供排查。
    uploadedFileIds: [],

    roundTotal: 1,     // 本次是第几轮发货（补发会累加）

    loading: true,
    error: '',
    submitting: false
  },

  onLoad(options) {
    // 本地临时路径 -> 已上传 fileID 的缓存：提交失败后重试只补传没传上去的那几张
    this.uploadedByPath = {}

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
   * 走 getSellerOrders 的单条模式：那边会校验 role === 'seller' 且
   * order.sellerId === 调用者的 users._id，前端绕不过去。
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
        const status = Number(order.status)

        // 状态兜底：只有 1 待发货能发。非 1 直接挡住，免得白拍 3 张才被云函数拒绝
        if (status !== 1) {
          const text = status === 3 ? '配送中' : status === 4 ? '已完成' : status === 6 ? '已关闭' : '其他'
          this.setData({
            loading: false,
            error: `当前订单状态不支持发货（当前：${text}）`
          })
          return
        }

        const items = (order.items || []).map((goods) => ({
          ...goods,
          priceText: formatPrice(goods.price)
        }))

        // 轮次 = 已归档轮次 + 1（与 order-detail 的编号口径一致）
        const historyLen = Array.isArray(order.shipPhotoHistory) ? order.shipPhotoHistory.length : 0

        this.setData({
          orderNo: order.orderNo || '',
          orderPriceText: formatPrice(order.totalPrice),
          orderCount: items.reduce((sum, goods) => sum + Number(goods.count || 0), 0),
          items,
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

  /** 选取发货照片（同一张图选两次会被去重，避免三张一样的图当凭证） */
  onChoosePhoto() {
    const remain = PHOTO_COUNT - this.data.photos.length
    if (remain <= 0) {
      wx.showToast({ title: `最多 ${PHOTO_COUNT} 张`, icon: 'none' })
      return
    }

    wx.chooseMedia({
      count: remain,
      mediaType: ['image'],
      sourceType: CAMERA_ONLY ? ['camera'] : ['camera', 'album'],
      sizeType: ['compressed'],
      camera: 'back',
      success: (res) => {
        const picked = (res.tempFiles || [])
          .map((file) => file.tempFilePath)
          .filter(Boolean)
          // 去重：同一路径重复选、或与已选的重复，都只保留一次
          .filter((path) => this.data.photos.indexOf(path) === -1)

        const unique = []
        picked.forEach((path) => {
          if (unique.indexOf(path) === -1) unique.push(path)
        })

        if (!unique.length) {
          wx.showToast({ title: '请选择不同的照片', icon: 'none' })
          return
        }

        const photos = this.data.photos.concat(unique).slice(0, PHOTO_COUNT)
        this.setData({ photos, canSubmit: photos.length === PHOTO_COUNT })

        if (photos.length < PHOTO_COUNT) {
          wx.showToast({ title: `还需 ${PHOTO_COUNT - photos.length} 张`, icon: 'none' })
        }
      },
      fail: (err) => {
        if (err && err.errMsg && err.errMsg.indexOf('cancel') !== -1) return
        console.error('[FreshBuy] 选取发货照片失败', err)
        wx.showToast({ title: '选取照片失败', icon: 'none' })
      }
    })
  },

  /** 删除某一张（点错了要能反悔） */
  onDeletePhoto(e) {
    const index = Number(e.currentTarget.dataset.index)
    const photos = this.data.photos.filter((_, i) => i !== index)
    this.setData({ photos, canSubmit: photos.length === PHOTO_COUNT })
  },

  /** 预览本次选的本地图 */
  onPreview(e) {
    const { src } = e.currentTarget.dataset
    const urls = this.data.photos
    if (!urls || !urls.length) return
    wx.previewImage({ current: src, urls })
  },

  /**
   * 提交发货：先把 3 张本地图逐张传到云存储换 fileID，再调 shipOrder。
   * 数据库只存 fileID，临时路径出了本次会话就失效。
   */
  onSubmit() {
    // submitted 是实例属性：发货成功后的跳转窗口里再点一次会重复发货
    if (this.data.submitting || this.submitted) return

    if (this.data.photos.length !== PHOTO_COUNT) {
      wx.showToast({ title: `请上传 ${PHOTO_COUNT} 张发货照片`, icon: 'none' })
      return
    }

    this.setData({ submitting: true })
    wx.showLoading({ title: '上传中…', mask: true })

    this.uploadPhotos(this.data.photos)
      .then((fileIDs) => {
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
        // 返回订单列表：那边 onShow 会重新拉取，这单会显示成「配送中」
        setTimeout(() => {
          wx.navigateBack({
            fail: () => {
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
   * 逐张上传，返回按原顺序排列的 fileID 数组。
   * 已上传成功的路径会被缓存，重试时只补传失败的那几张。
   */
  uploadPhotos(paths) {
    const uploadOne = (filePath, index) => {
      const cached = this.uploadedByPath && this.uploadedByPath[filePath]
      if (cached) return Promise.resolve({ index, fileID: cached })

      const ext = (filePath.match(/\.(\w+)$/) || [])[1] || 'jpg'
      const cloudPath = `ship/${this.data.orderId}/${Date.now()}-${index}-${Math.floor(Math.random() * 1e6)}.${ext}`

      return wx.cloud
        .uploadFile({ cloudPath, filePath })
        .then((res) => {
          if (res && res.fileID && this.uploadedByPath) {
            this.uploadedByPath[filePath] = res.fileID
          }
          return { index, fileID: res.fileID }
        })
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

  /** 调 shipOrder 云函数（云函数内做 role 与归属校验，前端这一步只是提交） */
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
