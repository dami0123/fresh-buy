// sub-seller/pages/order-detail/order-detail.js —— 商家订单详情
//
// 为什么要有这一页：在此之前，商家端**任何页面都看不到收货地址**
// （整个 sub-seller/ 里没有一行代码读 address）。对一个要「拍照发货」的流程来说，
// 商家不知道该发到哪儿 —— 这个空洞由本页补上。
//
// 数据来源：getSellerOrders 的**单条模式**（传 orderId）。该模式用严格归属
// （order.sellerId === 调用者账号的 users._id），与 shipOrder 的判定一致 —— 能在这里
// 看到，就能在 ship 页发货，不会出现「看得见却发不了」的半开门。
// 归属键是 users._id 而非 openid：openid 会随登录在账号之间转移，当归属键会串号。
//
// 本页只读，不改订单状态、不调任何写接口：发货走 ship 页，状态流转全在云函数内。
const { formatPrice, formatTime } = require('../../../utils/format')
const { toDate, toDisplayUrls } = require('../../utils/display')
const { ROLE, ORDER_STATUS, ORDER_STATUS_TEXT, ORDER_STATUS_THEME } = require('../../../utils/constant')

// 身份守卫：本页只对商家开放，买家账号进来会被弹窗送回其首页（详见 utils/auth.js）。
const { guardPage } = require('../../../utils/auth')

/**
 * 拼接收货地址展示文案。
 *
 * 地址有**两套存储**（见 CLAUDE.md「数据库规范 → orders」）：
 *   receiverXxx  平铺字段（新，优先用）
 *   address      对象（老，兼容历史订单）
 * 优先读平铺字段，缺失时回退到 address 对象 —— 库里的历史订单只有后者，
 * 不回退的话老订单的收货地址会显示成空白。
 */
function formatReceiverText(order) {
  const flat = [
    order.receiverName,
    order.receiverPhone,
    order.receiverProvince,
    order.receiverCity,
    order.receiverDistrict,
    order.receiverDetail
  ].filter(Boolean)

  if (flat.length) return flat.join(' ')

  const address = order.address
  if (!address || typeof address !== 'object') return ''

  return [
    address.name,
    address.phone,
    address.province,
    address.city,
    address.district,
    address.detail
  ].filter(Boolean).join(' ')
}

/**
 * 整理归档的历史发货轮次（orders.shipPhotoHistory），转成可直接渲染的结构。
 *
 * 与买家端 order-detail.js 的 buildShipHistory 是同源逻辑（跨分包不能 require，
 * 故各留一份，改一处记得看另一处）：按**原始下标**编号、滤掉没图的空项，
 * 保证轮次编号不会因为中间某轮缺图而整体前移。返回**由新到旧**。
 *
 * @param {Array} raw orders.shipPhotoHistory 原始值，可能缺失或不是数组
 * @return {Array<{round: number, archivedAtText: string, photos: string[]}>}
 */
function buildShipHistory(raw) {
  return (Array.isArray(raw) ? raw : [])
    .map((item, index) => ({
      round: index + 1,
      archivedAtText: formatTime(toDate(item && item.archivedAt)),
      photos: ((item && item.photos) || []).filter(Boolean)
    }))
    .filter((round) => round.photos.length > 0)
    .reverse()
}

/** 把云端订单补上展示层字段 */
function decorateOrder(order) {
  const items = (order.items || []).map((goods) => ({
    ...goods,
    priceText: formatPrice(goods.price),
    subtotalText: formatPrice(Number(goods.price || 0) * Number(goods.count || 0))
  }))

  const status = Number(order.status)
  const totalCount = items.reduce((sum, goods) => sum + Number(goods.count || 0), 0)

  return {
    ...order,
    items,
    totalCount,
    totalText: formatPrice(order.totalPrice),
    statusText: ORDER_STATUS_TEXT[status] || '未知',
    statusTheme: ORDER_STATUS_THEME[status] || 'muted',
    createTimeText: formatTime(toDate(order.createTime)),
    updateTimeText: formatTime(toDate(order.updateTime)),
    receiverText: formatReceiverText(order),
    shipPhotos: (order.shipPhotos || []).filter(Boolean),
    shipHistory: buildShipHistory(order.shipPhotoHistory),
    shipTimeText: formatTime(toDate(order.shipTime)),
    shipRejectReason: order.shipRejectReason || '',

    /*
      可发货的判定与 order-manage 的 canShip 完全一致（同一份口径）。
      重复写在两处是有意的：本页要能独立判断按钮显不显示，
      但两处的条件必须同步改 —— 不一致会出现「列表里能发货、详情里不能」这类怪象。
    */
    canShip: !!order.sellerId && (
      status === ORDER_STATUS.PENDING_SHIP ||
      (status === ORDER_STATUS.PENDING_CONFIRM_SHIP && !!order.shipRejectReason)
    ),
    shipBtnText: status === ORDER_STATUS.PENDING_CONFIRM_SHIP ? '重新拍照' : '去发货'
  }
}

Page(guardPage(ROLE.SELLER, {
  data: {
    orderId: '',
    order: null,
    loading: true,
    error: ''
  },

  onLoad(options) {
    const orderId = (options && options.id) || ''
    if (!orderId) {
      this.setData({ loading: false, error: '缺少订单信息，请从订单列表重新进入' })
      return
    }

    this.setData({ orderId })
    this.loadOrder()
  },

  /**
   * 从发货页返回时重新拉取。
   * 发完货订单状态由 1 变 2、多出一轮发货照片，不刷新的话这一页还停在旧状态，
   * 商家会以为没发成功。首次进入时 onLoad 已经拉过，靠 hasLoadedOnce 跳过。
   */
  onShow() {
    if (this.hasLoadedOnce) {
      this.loadOrder()
    }
  },

  /** 读取订单（单条模式，云函数内做商家身份与归属校验） */
  loadOrder() {
    this.setData({ loading: true, error: '' })

    wx.cloud.callFunction({
      name: 'getSellerOrders',
      data: { orderId: this.data.orderId },
      success: (res) => {
        const result = res.result || {}

        if (result.code !== 0 || !result.order) {
          this.setData({ loading: false, order: null, error: result.msg || '订单不存在' })
          return
        }

        this.setData({ order: decorateOrder(result.order), loading: false })
        this.hasLoadedOnce = true

        // 图片地址归一放在渲染之后异步做，不阻塞页面出现
        this.fillImageUrls()
      },
      fail: (err) => {
        console.error('[FreshBuy] 获取订单详情失败', err)
        this.setData({ loading: false, order: null, error: '网络异常，请稍后重试' })
      }
    })
  },

  /**
   * 把商品图与发货照片统一转成 <image> 能用的地址。
   * 三处放进同一次 getTempFileURL 并发换完再 setData，避免分几次换导致闪屏。
   */
  fillImageUrls() {
    const order = this.data.order
    if (!order) return

    const historyPhotos = []
    order.shipHistory.forEach((round) => {
      historyPhotos.push.apply(historyPhotos, round.photos)
    })

    const srcs = order.items
      .map((goods) => goods.image)
      .concat(order.shipPhotos, historyPhotos)
      .filter(Boolean)

    if (!srcs.length) return

    toDisplayUrls(srcs).then((urls) => {
      const urlMap = {}
      srcs.forEach((src, index) => {
        urlMap[src] = urls[index] || src
      })

      const mapAll = (list) => list.map((src) => urlMap[src] || src)

      this.setData({
        'order.items': order.items.map((goods) => ({
          ...goods,
          image: urlMap[goods.image] || goods.image
        })),
        'order.shipPhotos': mapAll(order.shipPhotos),
        'order.shipHistory': order.shipHistory.map((round) => ({
          ...round,
          photos: mapAll(round.photos)
        }))
      })
    })
  },

  /** 预览照片（发货照片与历史轮次共用） */
  onPreview(e) {
    const { src, group } = e.currentTarget.dataset
    const order = this.data.order
    if (!order) return

    let urls = []
    if (group === 'current') {
      urls = order.shipPhotos
    } else if (group === 'history') {
      const round = order.shipHistory[Number(e.currentTarget.dataset.round)]
      urls = (round && round.photos) || []
    }
    if (!urls.length) return

    wx.previewImage({ current: src, urls })
  },

  /**
   * 去发货：跳 ship 页拍 3 张照片。
   * 本页不直接改状态 —— 归属与状态校验都在 shipOrder 云函数内。
   */
  onShip() {
    const order = this.data.order
    if (!order || !order.canShip) return

    wx.navigateTo({
      url: `/sub-seller/pages/ship/ship?orderId=${order._id}`,
      fail: (err) => {
        console.error('[FreshBuy] 打开发货页失败', err)
        wx.showToast({ title: '打开发货页失败，请稍后重试', icon: 'none' })
      }
    })
  }
}))
