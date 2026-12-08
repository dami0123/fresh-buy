// sub-seller/pages/order-detail/order-detail.js —— 商家订单详情
//
// 本页是**只读**的：不改订单状态、不调任何写接口。
// 发货走 ship 页，售后的收尾由买家在买家端完成（CLAUDE.md「售后判定约定」）。
//
// 本次改造：
//   - 新增「售后信息」卡：判责结论 / 处理方式 / 退货照片 + 入口进 return-handle；
//   - 新增拨打电话与复制地址（发货异常时不用再手抄）；
//   - 展示商家取消原因（缺货取消）；
//   - canShip 判定统一到 utils/order-rules.js（与 order-manage 共用）。
const { formatPrice, formatTime } = require('../../../utils/format')
const { toDate, toDisplayUrls, buildShipHistory, buildJudgeDetail } = require('../../utils/display')
const { canShip, shipBtnText } = require('../../../utils/order-rules')
const { ROLE, ORDER_STATUS_TEXT, ORDER_STATUS_THEME, CLOSE_TYPE_TEXT } = require('../../../utils/constant')
const { guardPage } = require('../../../utils/auth')

/**
 * 拼接收货地址展示文案。
 *
 * 地址有**两套存储**（见 CLAUDE.md「数据库规范 → orders」）：
 *   receiverXxx  平铺字段（新，优先用）
 *   address      对象（老，兼容历史订单）
 * 优先读平铺字段，缺失时回退到 address 对象 —— 库里的历史订单只有后者。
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

/** 买家售后处理方式的文案 */
function resolutionText(afterSale) {
  const resolution = String(afterSale.resolution || '')

  if (resolution === 'refund') return '买家选择退款，订单已关闭'
  if (resolution === 'reship') {
    const count = Number(afterSale.reshipCount) || 0
    return count > 0 ? `买家选择补发（本单已补发 ${count} 次）` : '买家选择补发'
  }
  if (resolution === 'rejected') return '系统判定非商家责任，售后未通过'

  if (afterSale.liable === true) return '等待买家选择退款或补发'
  return '售后处理中'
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
  const afterSale = order.return || {}
  const judgeDetail = buildJudgeDetail(afterSale.aiResult)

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
    receiverPhone: String(order.receiverPhone || (order.address && order.address.phone) || ''),

    shipPhotos: (order.shipPhotos || []).filter(Boolean),
    shipHistory: buildShipHistory(order.shipPhotoHistory),
    shipTimeText: formatTime(toDate(order.shipTime)),
    shipRejectReason: order.shipRejectReason || '',

    canShip: canShip(order),
    shipBtnText: shipBtnText(order),

    // ---- 关闭信息（6 有多种成因）----
    closeTypeText: CLOSE_TYPE_TEXT[String(order.closeType || '')] || '',
    closeReason: String(order.closeReason || order.cancelReason || ''),
    cancelBySeller: order.cancelBy === 'seller',

    // ---- 售后信息（只读）----
    hasAfterSale: !!order.return,
    afterSaleLiable: afterSale.liable === true,
    afterSaleReason: String(afterSale.reason || ''),
    afterSaleApplyReason: String(afterSale.applyReason || ''),
    afterSaleBadgeText: afterSale.liable === true
      ? '商家责任'
      : (afterSale.resolution === 'rejected' ? '售后未通过' : '处理中'),
    afterSaleBadgeTheme: afterSale.liable === true
      ? 'danger'
      : (afterSale.resolution === 'rejected' ? 'muted' : 'warn'),
    resolutionText: resolutionText(afterSale),
    refundAtText: formatTime(toDate(afterSale.refundAt)),
    reshipCount: Number(order.reshipCount) || 0,
    returnPhotos: (afterSale.photos || []).filter(Boolean),
    judgeDetail,
    showJudgeDetail: judgeDetail.hasData,

    // 售后申请次数与复核标记在订单顶层（撤回售后不会清掉）
    afterSaleApplyCount: Number(order.returnApplyCount) || 0,
    afterSaleAppealUsed: order.returnAppealUsed === true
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
    const orderId = (options && options.id) || (options && options.orderId) || ''
    if (!orderId) {
      this.setData({ loading: false, error: '缺少订单信息，请从订单列表重新进入' })
      return
    }

    this.setData({ orderId })
    this.loadOrder()
  },

  /** 从发货页返回时重新拉取：状态由 1 变 2、多出一轮发货照片 */
  onShow() {
    if (this.hasLoadedOnce) {
      this.loadOrder()
    }
  },

  onPullDownRefresh() {
    this.loadOrder(() => wx.stopPullDownRefresh())
  },

  /** 读取订单（单条模式，云函数内做商家身份与严格归属校验） */
  loadOrder(done) {
    const finish = () => {
      if (typeof done === 'function') done()
    }

    this.setData({ loading: true, error: '' })

    wx.cloud.callFunction({
      name: 'getSellerOrders',
      data: { orderId: this.data.orderId },
      success: (res) => {
        const result = res.result || {}

        if (result.code !== 0 || !result.order) {
          this.setData({ loading: false, order: null, error: result.msg || '订单不存在' })
          finish()
          return
        }

        this.setData({ order: decorateOrder(result.order), loading: false })
        this.hasLoadedOnce = true
        finish()

        this.fillImageUrls()
      },
      fail: (err) => {
        console.error('[FreshBuy] 获取订单详情失败', err)
        this.setData({ loading: false, order: null, error: '网络异常，请稍后重试' })
        finish()
      }
    })
  },

  /** 商品图 / 发货照片（本轮 + 历史）/ 退货照片统一换临时链接 */
  fillImageUrls() {
    const order = this.data.order
    if (!order) return

    const historyPhotos = []
    order.shipHistory.forEach((round) => {
      historyPhotos.push.apply(historyPhotos, round.photos)
    })

    const srcs = order.items
      .map((goods) => goods.image)
      .concat(order.shipPhotos, historyPhotos, order.returnPhotos)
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
        'order.returnPhotos': mapAll(order.returnPhotos),
        'order.shipHistory': order.shipHistory.map((round) => ({
          ...round,
          photos: mapAll(round.photos)
        }))
      })
    })
  },

  /** 预览照片：group = current（本轮发货）/ history（历史轮次）/ return（退货） */
  onPreview(e) {
    const { src, group } = e.currentTarget.dataset
    const order = this.data.order
    if (!order) return

    let urls = []
    if (group === 'current') {
      urls = order.shipPhotos
    } else if (group === 'return') {
      urls = order.returnPhotos
    } else if (group === 'history') {
      const round = order.shipHistory[Number(e.currentTarget.dataset.round)]
      urls = (round && round.photos) || []
    }

    if (!urls.length) return
    wx.previewImage({ current: src, urls })
  },

  /** 拨打买家电话（发货异常时直接联系） */
  onCallBuyer() {
    const phone = String((this.data.order && this.data.order.receiverPhone) || '').replace(/\s/g, '')
    if (!phone) {
      wx.showToast({ title: '该订单没有联系电话', icon: 'none' })
      return
    }

    wx.makePhoneCall({
      phoneNumber: phone,
      fail: (err) => {
        // 用户取消拨号也会走 fail，不弹错误
        const msg = String((err && err.errMsg) || '')
        if (/cancel/i.test(msg)) return
        console.error('[FreshBuy] 拨打电话失败', err)
        wx.showToast({ title: '拨号失败', icon: 'none' })
      }
    })
  },

  /** 复制收货地址（方便粘到快递下单页） */
  onCopyAddress() {
    const text = (this.data.order && this.data.order.receiverText) || ''
    if (!text) {
      wx.showToast({ title: '该订单没有收货地址', icon: 'none' })
      return
    }

    wx.setClipboardData({
      data: text,
      success: () => wx.showToast({ title: '地址已复制', icon: 'none' })
    })
  },

  /** 查看售后详情（只读页，含 AI 判责结论与照片对照） */
  onOpenReturn() {
    wx.navigateTo({
      url: `/sub-seller/pages/return-handle/return-handle?orderId=${this.data.orderId}`,
      fail: (err) => {
        console.error('[FreshBuy] 打开售后详情失败', err)
        wx.showToast({ title: '页面跳转失败，请稍后重试', icon: 'none' })
      }
    })
  },

  /** 去发货：跳 ship 页拍 3 张照片（归属与状态校验在 shipOrder 内） */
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
