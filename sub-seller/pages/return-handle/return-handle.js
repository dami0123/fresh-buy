// sub-seller/pages/return-handle/return-handle.js —— 售后详情（**只读**）
//
// 定位：从商家订单详情点「查看售后详情」进入，专门展示一笔售后单的证据与结论：
//   - 买家填写的退货原因
//   - AI 判责结论（商家责任 / 售后未通过）、判定理由、四个维度的依据
//   - 买家退货照片 与 商家发货照片（对照组）
//   - 处理记录（申请 / 判定 / 退款 / 补发的时间）
//
// ⚠️ 本页**不得**出现任何判定、退款、改判按钮，也不执行任何写操作。
//    责任判定由系统自动完成，商家只能看（CLAUDE.md「售后判定约定」）。
//    收尾由买家在买家端选择退款或补发（resolveReturn），商家端只负责“看得到”。
const { formatTime } = require('../../../utils/format')
const { toDate, toDisplayUrls, buildShipHistory, buildJudgeDetail } = require('../../utils/display')
const { ROLE, ORDER_STATUS_TEXT, ORDER_STATUS_THEME } = require('../../../utils/constant')
const { guardPage } = require('../../../utils/auth')

/** 处理方式文案（与订单详情页保持同一口径） */
function resolutionText(afterSale, reshipCount) {
  const resolution = String(afterSale.resolution || '')

  if (resolution === 'refund') return '买家选择退款，订单已关闭'
  if (resolution === 'reship') {
    return reshipCount > 0 ? `买家选择补发（本单已补发 ${reshipCount} 次）` : '买家选择补发'
  }
  if (resolution === 'rejected') return '系统判定非商家责任，售后未通过'
  if (afterSale.liable === true) return '等待买家选择退款或补发'
  return '售后处理中'
}

function decorateOrder(order) {
  const status = Number(order.status)
  const afterSale = order.return || {}
  const reshipCount = Number(order.reshipCount) || 0
  const judgeDetail = buildJudgeDetail(afterSale.aiResult)

  return {
    ...order,
    statusText: ORDER_STATUS_TEXT[status] || '未知',
    statusTheme: ORDER_STATUS_THEME[status] || 'muted',

    hasAfterSale: !!order.return,
    liable: afterSale.liable === true,
    badgeText: afterSale.liable === true
      ? '判定为商家责任'
      : (afterSale.resolution === 'rejected' ? '售后未通过' : '处理中'),
    badgeTheme: afterSale.liable === true
      ? 'danger'
      : (afterSale.resolution === 'rejected' ? 'muted' : 'warn'),

    applyReason: String(afterSale.applyReason || ''),
    reason: String(afterSale.reason || ''),
    resolutionText: resolutionText(afterSale, reshipCount),
    reshipCount,
    // 次数与复核标记在订单顶层（撤销售后不会清掉），兼容旧的 return 子对象字段
    applyCount: Number(order.returnApplyCount) || Number(afterSale.applyCount) || 0,
    appealUsed: order.returnAppealUsed === true || afterSale.appealUsed === true,

    applyTimeText: formatTime(toDate(afterSale.applyTime)),
    rejectedAtText: formatTime(toDate(afterSale.rejectedAt)),
    refundAtText: formatTime(toDate(afterSale.refundAt)),
    reshipAtText: formatTime(toDate(afterSale.reshipAt)),

    returnPhotos: (afterSale.photos || []).filter(Boolean),
    shipPhotos: (order.shipPhotos || []).filter(Boolean),
    shipHistory: buildShipHistory(order.shipPhotoHistory),

    judgeDetail,
    showJudgeDetail: judgeDetail.hasData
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
    const orderId = (options && (options.orderId || options.id)) || ''
    if (!orderId) {
      this.setData({ loading: false, error: '缺少订单信息，请从订单详情进入' })
      return
    }

    this.setData({ orderId })
    this.loadOrder()
  },

  /** 买家可能在此期间选了退款/补发，回到本页时重拉一次 */
  onShow() {
    if (this.hasLoadedOnce) this.loadOrder()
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

        this.fillPhotoUrls()
      },
      fail: (err) => {
        console.error('[FreshBuy] 读取售后详情失败', err)
        this.setData({ loading: false, order: null, error: '网络异常，请稍后重试' })
        finish()
      }
    })
  },

  /** 退货照片 + 本轮发货照片 + 历史轮次统一换临时链接 */
  fillPhotoUrls() {
    const order = this.data.order
    if (!order) return

    const historyPhotos = []
    order.shipHistory.forEach((round) => {
      historyPhotos.push.apply(historyPhotos, round.photos)
    })

    const srcs = order.returnPhotos.concat(order.shipPhotos, historyPhotos).filter(Boolean)
    if (!srcs.length) return

    toDisplayUrls(srcs).then((urls) => {
      const urlMap = {}
      srcs.forEach((src, index) => {
        urlMap[src] = urls[index] || src
      })

      const mapAll = (list) => list.map((src) => urlMap[src] || src)

      this.setData({
        'order.returnPhotos': mapAll(order.returnPhotos),
        'order.shipPhotos': mapAll(order.shipPhotos),
        'order.shipHistory': order.shipHistory.map((round) => ({
          ...round,
          photos: mapAll(round.photos)
        }))
      })
    })
  },

  /**
   * 预览照片。
   * 判责看的是「发货 vs 退货」的对照，所以按组预览而不是把所有图混在一起 ——
   * 混在一起时左右滑会跳组，反而看不清对比。
   */
  onPreview(e) {
    const { src, group } = e.currentTarget.dataset
    const order = this.data.order
    if (!order) return

    let urls = []
    if (group === 'return') urls = order.returnPhotos
    else if (group === 'ship') urls = order.shipPhotos
    else if (group === 'history') {
      const round = order.shipHistory[Number(e.currentTarget.dataset.round)]
      urls = (round && round.photos) || []
    }

    if (!urls.length) return
    wx.previewImage({ current: src, urls })
  }
}))
