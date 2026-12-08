// sub-buyer/pages/order-detail/order-detail.js —— 订单详情
//
// 2026-12 状态机重构后的页面职责：
//   status=1 待发货   ：可「取消订单」（商家未发货）
//   status=3 配送中   ：可「拒收」（3→6，不判责、回补库存）或「确认收货」（3→4）
//   status=4 已完成   ：可「申请退货」（货损售后，AI 判责）；被判买家责任后可「申请复核」
//   status=5 售后中   ：判定为商家责任后可「申请退款 / 补发商品」，未选择前可「撤回售后」
//   status=6 已关闭   ：按 closeType 展示关闭原因（退款 / 拒收 / 商家取消 / 买家取消 / 超时）
//
// 与旧版的区别：**「确认发货照片」整个环节被删除**（商家发货即配送中），
// 因此不再有 status=2 的分支，也不再有 confirmShipment 的调用。
const { formatPrice, formatTime } = require('../../../utils/format')
const { toDate, toDisplayUrls, buildShipHistory, buildJudgeDetail } = require('../../utils/display')
const {
  ROLE,
  ORDER_STATUS,
  ORDER_STATUS_TEXT,
  ORDER_STATUS_THEME,
  CLOSE_TYPE_TEXT
} = require('../../../utils/constant')
const { guardPage } = require('../../../utils/auth')

// 与 confirmShipment 无关了；这个常量只用于「申请售后」页的原因长度提示
const REASON_MAX_LEN = 100

/** 与 applyReturn 云函数内的 APPEAL_WINDOW_DAYS 保持一致：判定买家责任后 7 天内可复核一次 */
const APPEAL_WINDOW_DAYS = 7

/**
 * 时间是否在最近 days 天内。
 * 缺失或非法时返回 true（放行）—— 与云端 withinDays 口径一致，
 * 避免前端把按钮藏起来、云函数却认为可以申请。
 */
function withinDays(at, days) {
  if (!at) return true

  const time = new Date(at).getTime()
  if (!Number.isFinite(time)) return true

  return Date.now() - time <= days * 24 * 3600 * 1000
}

/** 拼接收货地址展示文案：省市区 + 详细地址（直辖市由 formatRegion 去重） */
function formatAddressText(address) {
  if (!address || typeof address !== 'object') return ''

  const province = String(address.province || '')
  const city = String(address.city || '')
  const district = String(address.district || '')

  // 直辖市「省 = 市」时只显示一次，避免「北京市北京市东城区」
  const region = province === city ? province + district : province + city + district
  return region + String(address.detail || '')
}

/*
  历史发货轮次的整理统一放在主包 utils/display.js 的 buildShipHistory 里
  （买卖两端共用同一份实现）。返回结构：由新到旧，每项 { round, archivedAtText, photos[] }。
*/

/**
 * 把云端订单补上展示层字段。
 */
function decorateOrder(order) {
  const items = (order.items || []).map((goods) => ({
    ...goods,
    priceText: formatPrice(goods.price),
    subtotalText: formatPrice(Number(goods.price || 0) * Number(goods.count || 0))
  }))

  const totalCount = items.reduce((sum, goods) => sum + Number(goods.count || 0), 0)
  const status = Number(order.status)
  const afterSale = order.return || {}

  const rejected = afterSale.resolution === 'rejected'
  const liable = afterSale.liable === true
  const hasResolution = Boolean(afterSale.resolution)
  const resolved = hasResolution

  // 复核：判定买家责任后允许一次，仍在 APPEAL_WINDOW_DAYS 天内
  const appealAvailable = rejected &&
    order.returnAppealUsed !== true &&
    withinDays(afterSale.rejectedAt || afterSale.applyTime, APPEAL_WINDOW_DAYS)

  const judgeDetail = buildJudgeDetail(afterSale.aiResult)

  // 关闭信息（6 有多种成因，文案与后续处理都不同）
  const closed = status === ORDER_STATUS.CLOSED
  const closeType = String(order.closeType || '')
  const closeReason = String(order.closeReason || order.cancelReason || '')

  const shipHistoryCount = Array.isArray(order.shipPhotoHistory) ? order.shipPhotoHistory.length : 0
  const currentShipCount = (order.shipPhotos || []).filter(Boolean).length

  return {
    ...order,
    items,
    totalCount,
    totalText: formatPrice(order.totalPrice),
    statusText: ORDER_STATUS_TEXT[status] || '未知状态',
    statusTheme: ORDER_STATUS_THEME[status] || 'muted',
    createTimeText: formatTime(toDate(order.createTime)),

    // ---- 收货地址（快照，见 CLAUDE.md「地址快照原则」）----
    addressName: String((order.address && order.address.name) || ''),
    addressPhone: String((order.address && order.address.phone) || ''),
    addressText: formatAddressText(order.address),

    // ---- 商家发货照片（补发单会有多轮）----
    shipPhotos: order.shipPhotos || [],
    shipHistory: buildShipHistory(order.shipPhotoHistory),
    shipRoundTotal: shipHistoryCount + (currentShipCount > 0 ? 1 : 0),
    shipCurrentRound: shipHistoryCount + 1,
    shipMultiRound: shipHistoryCount > 0,

    returnPhotos: afterSale.photos || [],

    // ---- 售后未通过横幅 ----
    showRejectBanner: rejected,
    rejectReason: String(afterSale.reason || ''),

    // ---- 订单关闭（退款 / 拒收 / 取消 / 超时）----
    showCloseBanner: closed,
    closeTypeText: CLOSE_TYPE_TEXT[closeType] || '订单关闭',
    closeReason,
    refundAtText: formatTime(toDate(afterSale.refundAt)),

    // ---- 按钮显隐（WXML 里不做逻辑）----
    canCancelOrder: status === ORDER_STATUS.PENDING_SHIP,
    canConfirmReceipt: status === ORDER_STATUS.DELIVERING,
    canReject: status === ORDER_STATUS.DELIVERING,

    /*
      申请售后 / 复核：
        只有「已完成」能发起货损售后；
        已选择退款或补发的单不再给入口（否则前端给按钮、后端必拒）；
        被判买家责任且在复核期内时，按钮变成「申请复核」。
    */
    canApplyReturn: status === ORDER_STATUS.FINISHED && (!hasResolution || appealAvailable),
    applyReturnText: rejected ? '申请复核' : '申请退货',
    canAppeal: appealAvailable,

    // ---- 售后收尾 ----
    canResolveReturn: status === ORDER_STATUS.AFTER_SALE && liable && !resolved,
    canCancelReturn: status === ORDER_STATUS.AFTER_SALE && !resolved,
    showJudgeCard: status === ORDER_STATUS.AFTER_SALE && liable,
    liableReason: String(afterSale.reason || ''),

    // 判责依据：售后中、售后未通过、以及已退款关闭的单都展示
    judgeDetail,
    showJudgeDetail: judgeDetail.hasData &&
      (status === ORDER_STATUS.AFTER_SALE || rejected || (closed && closeType === 'refund'))
  }
}

// 身份守卫：seller 账号进入本页会被弹窗提示并跳转到商家订单管理页
Page(guardPage(ROLE.BUYER, {
  data: {
    orderId: '',
    order: null,
    loading: true,
    error: '',
    submitting: false
  },

  onLoad(options) {
    const orderId = options && options.id
    if (!orderId) {
      this.setData({ loading: false, error: '缺少订单参数' })
      return
    }

    this.setData({ orderId })
    this.loadOrder()
  },

  /**
   * 回到本页时重拉一次订单：确认收货、拒收、售后、撤回都会改状态；
   * 补发单的发货照片也可能是商家在另一台设备上后传的。
   */
  onShow() {
    if (!this.hasLoadedOnce) {
      this.hasLoadedOnce = true
      return
    }
    if (this.data.submitting || !this.data.orderId) return
    this.loadOrder()
  },

  onPullDownRefresh() {
    this.loadOrder(() => wx.stopPullDownRefresh())
  },

  /** 拉取单条订单（getMyOrders 传 orderId 时走单条模式，并校验归属） */
  loadOrder(done) {
    const finish = () => {
      if (typeof done === 'function') done()
    }

    this.setData({ loading: true, error: '' })

    wx.cloud.callFunction({
      name: 'getMyOrders',
      data: { orderId: this.data.orderId },
      success: (res) => {
        const result = res.result || {}

        if (result.code !== 0 || !result.order) {
          this.setData({ loading: false, order: null, error: result.msg || '订单不存在' })
          finish()
          return
        }

        this.setData({ order: decorateOrder(result.order), loading: false })
        finish()

        this.fillPhotoUrls()
      },
      fail: (err) => {
        console.error('[FreshBuy] 获取订单详情失败', err)
        this.setData({ loading: false, order: null, error: '网络异常，请稍后重试' })
        finish()
      }
    })
  },

  /** 发货照片（本次 + 各历史轮次）与退货照片统一换临时链接 */
  fillPhotoUrls() {
    const order = this.data.order
    if (!order) return

    const historyPhotos = []
    order.shipHistory.forEach((round) => {
      historyPhotos.push.apply(historyPhotos, round.photos)
    })

    const srcs = order.shipPhotos.concat(order.returnPhotos, historyPhotos).filter(Boolean)
    if (!srcs.length) return

    toDisplayUrls(srcs).then((urls) => {
      const urlMap = {}
      srcs.forEach((src, index) => {
        urlMap[src] = urls[index] || src
      })

      const mapAll = (list) => list.map((src) => urlMap[src] || src)

      this.setData({
        'order.shipPhotos': mapAll(order.shipPhotos),
        'order.returnPhotos': mapAll(order.returnPhotos),
        'order.shipHistory': order.shipHistory.map((round) => ({
          ...round,
          photos: mapAll(round.photos)
        }))
      })
    })
  },

  /** 操作前的统一防抖 */
  guard() {
    if (this.data.submitting) return false
    if (!this.data.order) return false
    return true
  },

  // ==================== 待发货：取消订单 ====================

  /** 取消订单（1→6，商家发货前） */
  onCancelOrder() {
    if (!this.guard()) return

    wx.showModal({
      title: '取消订单',
      editable: true,
      placeholderText: '取消原因（选填）',
      success: (res) => {
        if (!res.confirm) return

        const reason = String(res.content || '').trim()
        if (reason.length > REASON_MAX_LEN) {
          wx.showToast({ title: `原因最多 ${REASON_MAX_LEN} 字`, icon: 'none' })
          return
        }

        this.callAction('cancelOrderByBuyer', { orderId: this.data.orderId, reason }, { icon: 'none' })
      }
    })
  },

  // ==================== 配送中：拒收 / 确认收货 ====================

  /** 确认收货（3→4，云函数内写入 receiveAt） */
  onConfirmReceipt() {
    if (!this.guard()) return

    wx.showModal({
      title: '确认收货',
      content: '确认已收到货物？确认后可对货损发起售后。',
      success: (res) => {
        if (!res.confirm) return
        this.callAction('confirmReceipt', { orderId: this.data.orderId })
      }
    })
  },

  /**
   * 拒收（3→6）。
   * 与「售后」分开：货还没签收，走不判责的短路径，订单直接关闭并回补库存。
   */
  onRejectOrder() {
    if (!this.guard()) return

    wx.showModal({
      title: '拒收订单',
      editable: true,
      placeholderText: '请填写拒收原因，如：包装破损 / 商品与描述不符',
      success: (res) => {
        if (!res.confirm) return

        const reason = String(res.content || '').trim()
        if (!reason) {
          wx.showToast({ title: '请填写拒收原因', icon: 'none' })
          return
        }
        if (reason.length > REASON_MAX_LEN) {
          wx.showToast({ title: `原因最多 ${REASON_MAX_LEN} 字`, icon: 'none' })
          return
        }

        this.callAction('rejectOrder', { orderId: this.data.orderId, reason }, { icon: 'none' })
      }
    })
  },

  // ==================== 已完成：申请售后 / 复核 ====================

  /** 申请退货 / 复核 —— 跳退货申请页（照片与原因在那里填） */
  onApplyReturn() {
    wx.navigateTo({ url: `/sub-buyer/pages/return-apply/return-apply?id=${this.data.orderId}` })
  },

  // ==================== 售后中：退款 / 补发 / 撤回 ====================

  /** 撤回售后：cancelReturn 把订单 5 售后中 -> 回退到 4 已完成 */
  onCancelReturn() {
    if (!this.guard()) return

    wx.showModal({
      title: '撤回售后申请',
      content: '撤回后本次判责结论作废，订单回到「已完成」。确定撤回吗？',
      success: (res) => {
        if (!res.confirm) return
        this.callAction('cancelReturn', { orderId: this.data.orderId }, { icon: 'none' })
      }
    })
  },

  /** 申请退款：resolveReturn 把订单 5 售后中 -> 6 已关闭（closeType=refund） */
  onRefund() {
    this.confirmResolve('refund', '申请退款', '退款后订单将关闭，无法再申请售后。确认继续？')
  },

  /** 补发商品：resolveReturn 把订单 5 售后中 -> 1 待发货（会再扣一次库存） */
  onReship() {
    this.confirmResolve('reship', '补发商品', '商家将重新发货，订单回到「待发货」。确认继续？')
  },

  confirmResolve(resolution, title, content) {
    if (!this.guard()) return

    wx.showModal({
      title,
      content,
      success: (res) => {
        if (!res.confirm) return
        // icon 传 'none'：云函数返回的结论较长，带 success 图标会被截断
        this.callAction(
          'resolveReturn',
          { orderId: this.data.orderId, resolution },
          { icon: 'none' }
        )
      }
    })
  },

  /** 点击照片放大预览 */
  onPreview(e) {
    const src = e.currentTarget.dataset.src
    if (!src) return

    const order = this.data.order
    if (!order) return

    let urls = order.shipPhotos.slice()
    order.shipHistory.forEach((round) => {
      urls = urls.concat(round.photos)
    })
    urls = urls.concat(order.returnPhotos).filter(Boolean)
    if (!urls.length) return

    wx.previewImage({ current: src, urls })
  },

  /**
   * 调云函数推进订单状态，成功后重新拉取订单。
   * 重新拉取而不是就地改 status：状态与按钮的联动只在 decorateOrder 里维护一份。
   */
  callAction(name, data, options) {
    const icon = (options && options.icon) || 'success'

    this.setData({ submitting: true })
    wx.showLoading({ title: '处理中…', mask: true })

    // 先关 loading 再弹提示：两者用同一个浮层，反过来会把提示一起收走
    const finish = () => {
      wx.hideLoading()
      this.setData({ submitting: false })
    }

    wx.cloud.callFunction({
      name,
      data,
      success: (res) => {
        finish()

        const result = res.result || {}
        if (result.code !== 0) {
          // 失败原因原样透出：越权、状态不符、库存不足等靠云函数返回的 msg 区分
          wx.showToast({ title: result.msg || '操作失败', icon: 'none' })
          return
        }

        wx.showToast({ title: result.msg || '操作成功', icon })
        this.loadOrder()
      },
      fail: (err) => {
        finish()
        console.error(`[FreshBuy] 调用 ${name} 失败`, err)
        wx.showToast({ title: '网络异常，请稍后重试', icon: 'none' })
      }
    })
  }
}))
