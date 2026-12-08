// sub-seller/pages/order-manage/order-manage.js —— 商家订单管理
//
// 2026-12 状态机：1 待发货 / 3 配送中 / 4 已完成 / 5 售后中 / 6 已关闭（2 已废弃）。
//   商家动作：1 可发货（shipOrder → 3）、可缺货取消（cancelOrderBySeller → 6）。
//   3 之后商家不再有写操作：等待买家确认收货或拒收。
//
// 本次改造保留并调整：
//   - tab 角标（getSellerOrders counts 模式）；
//   - 订单号 / 收货人 / 电话搜索 + 下单日期筛选；
//   - canShip 统一到 utils/order-rules.js；
//   - 去掉「重新拍照 / 驳回上限」相关逻辑（该环节已随照片确认一起删除）。
const { formatPrice, formatTime } = require('../../../utils/format')
const { toDate, toDisplayUrls } = require('../../utils/display')
const { canShip, shipBtnText, canCancelBySeller } = require('../../../utils/order-rules')
const {
  ROLE,
  ORDER_STATUS,
  ORDER_STATUS_TEXT,
  ORDER_STATUS_THEME,
  CLOSE_TYPE_TEXT
} = require('../../../utils/constant')
const { guardPage } = require('../../../utils/auth')

const PAGE_SIZE = 10

/** 搜索防抖 */
const SEARCH_DEBOUNCE = 400

/** tab 的状态取值与文案（-1 表示全部；2 已废弃不出现） */
const TAB_STATUSES = [
  -1,
  ORDER_STATUS.PENDING_SHIP,
  ORDER_STATUS.DELIVERING,
  ORDER_STATUS.FINISHED,
  ORDER_STATUS.AFTER_SALE,
  ORDER_STATUS.CLOSED
]

const TABS = TAB_STATUSES.map((status) => ({
  status,
  name: status === -1 ? '全部' : (ORDER_STATUS_TEXT[status] || '未知'),
  emptyText: status === -1 ? '暂无订单' : `暂无${ORDER_STATUS_TEXT[status] || '此类'}订单`,
  count: 0
}))

function decorateOrder(order) {
  const items = (order.items || []).map((goods) => ({
    ...goods,
    priceText: formatPrice(goods.price),
    subtotalText: formatPrice(Number(goods.price || 0) * Number(goods.count || 0))
  }))

  const totalCount = items.reduce((sum, goods) => sum + Number(goods.count || 0), 0)
  const status = Number(order.status)
  const closeType = String(order.closeType || '')

  return {
    ...order,
    items,
    totalCount,
    totalText: formatPrice(order.totalPrice),
    statusText: ORDER_STATUS_TEXT[status] || '未知',
    statusTheme: ORDER_STATUS_THEME[status] || 'muted',
    createTimeText: formatTime(toDate(order.createTime)),

    canShip: canShip(order),
    shipBtnText: shipBtnText(order),
    canCancel: canCancelBySeller(order),

    // 关闭原因（退款 / 拒收 / 商家取消 / 买家取消 / 超时）
    closeTypeText: CLOSE_TYPE_TEXT[closeType] || '',
    closeReason: String(order.closeReason || order.cancelReason || '')
  }
}

Page(guardPage(ROLE.SELLER, {
  data: {
    tabs: TABS,
    activeStatus: -1,
    emptyText: TABS[0].emptyText,
    orders: [],
    page: 1,
    hasMore: true,
    loading: true,
    loadingMore: false,
    error: '',

    keyword: '',
    dateFrom: '',
    dateTo: '',
    filterOpen: false,
    filterActive: false,

    cancelingId: ''
  },

  onLoad(options) {
    const wanted = Number(options && options.status)
    const tab = TABS.filter((item) => item.status === wanted)[0]
    if (tab) {
      this.setData({ activeStatus: tab.status, emptyText: tab.emptyText })
    }

    this.loadCounts()
    this.loadOrders(true)
  },

  onUnload() {
    if (this.searchTimer) clearTimeout(this.searchTimer)
  },

  /** 返回本页时刷新：发货、取消、售后都会改变列表 */
  onShow() {
    if (this.hasLoadedOnce) {
      this.loadCounts()
      this.loadOrders(true)
    }
  },

  onPullDownRefresh() {
    this.loadCounts()
    this.loadOrders(true, () => wx.stopPullDownRefresh())
  },

  onReachBottom() {
    this.loadOrders(false)
  },

  /** 角标：一次请求拿齐各状态订单数 */
  loadCounts() {
    wx.cloud.callFunction({
      name: 'getSellerOrders',
      data: { counts: true },
      success: (res) => {
        const result = res.result || {}
        if (result.code !== 0) return

        const counts = result.counts || {}
        this.setData({
          tabs: TABS.map((tab) => ({
            ...tab,
            count: Number(counts[tab.status]) || 0
          }))
        })
      },
      fail: (err) => {
        console.warn('[FreshBuy] 读取订单角标失败', err)
      }
    })
  },

  onTabTap(e) {
    const status = Number(e.currentTarget.dataset.status)
    if (status === this.data.activeStatus) return

    const tab = TABS.filter((t) => t.status === status)[0]

    this.setData({
      activeStatus: status,
      emptyText: tab ? tab.emptyText : '暂无订单',
      orders: [],
      page: 1,
      hasMore: true,
      error: ''
    })

    this.loadOrders(true)
  },

  // ==================== 搜索 / 日期筛选 ====================

  onSearchInput(e) {
    this.setData({ keyword: e.detail.value || '' })

    if (this.searchTimer) clearTimeout(this.searchTimer)
    this.searchTimer = setTimeout(() => this.loadOrders(true), SEARCH_DEBOUNCE)
  },

  onSearchConfirm() {
    if (this.searchTimer) clearTimeout(this.searchTimer)
    this.loadOrders(true)
  },

  onClearKeyword() {
    if (this.searchTimer) clearTimeout(this.searchTimer)
    this.setData({ keyword: '' })
    this.loadOrders(true)
  },

  onToggleFilter() {
    this.setData({ filterOpen: !this.data.filterOpen })
  },

  onDateFromChange(e) {
    this.setData({ dateFrom: e.detail.value })
    this.loadOrders(true)
  },

  onDateToChange(e) {
    this.setData({ dateTo: e.detail.value })
    this.loadOrders(true)
  },

  onResetDate() {
    this.setData({ dateFrom: '', dateTo: '' })
    this.loadOrders(true)
  },

  /** 分页加载订单 */
  loadOrders(reset, done) {
    const finish = () => {
      if (typeof done === 'function') done()
    }

    if (!reset && (this.data.loadingMore || !this.data.hasMore)) {
      finish()
      return
    }

    const page = reset ? 1 : this.data.page + 1
    const status = this.data.activeStatus

    const seq = (this._seq || 0) + 1
    this._seq = seq

    this.setData(reset ? { loading: true, error: '' } : { loadingMore: true })

    const dateFrom = this.data.dateFrom
    const dateTo = this.data.dateTo
    const filterActive = !!(this.data.keyword.trim() || dateFrom || dateTo)

    wx.cloud.callFunction({
      name: 'getSellerOrders',
      data: {
        status,
        page,
        pageSize: PAGE_SIZE,
        keyword: this.data.keyword.trim(),
        dateFrom,
        dateTo
      },
      success: (res) => {
        if (seq !== this._seq) return

        const result = res.result || {}
        if (result.code !== 0) {
          this.setData({
            loading: false,
            loadingMore: false,
            error: result.msg || '加载失败'
          })
          finish()
          return
        }

        const incoming = (result.list || []).map(decorateOrder)

        this.setData({
          orders: reset ? incoming : this.data.orders.concat(incoming),
          page,
          hasMore: !!result.hasMore,
          loading: false,
          loadingMore: false,
          filterActive
        })

        this.hasLoadedOnce = true
        finish()

        this.fillImageUrls()
      },
      fail: (err) => {
        if (seq !== this._seq) return
        console.error('[FreshBuy] 获取商家订单列表失败', err)
        this.setData({ loading: false, loadingMore: false, error: '网络异常，请稍后重试' })
        finish()
      }
    })
  },

  /** 把已加载订单里的商品图统一转成 <image> 能用的地址 */
  fillImageUrls() {
    const srcs = []

    this.data.orders.forEach((order) => {
      order.items.forEach((goods) => {
        if (goods.image) srcs.push(goods.image)
      })
    })

    if (!srcs.length) return

    toDisplayUrls(srcs).then((urls) => {
      const urlMap = {}
      srcs.forEach((src, index) => {
        urlMap[src] = urls[index] || src
      })

      this.setData({
        orders: this.data.orders.map((order) => ({
          ...order,
          items: order.items.map((goods) => ({
            ...goods,
            image: urlMap[goods.image] || goods.image
          }))
        }))
      })
    })
  },

  // ==================== 订单操作 ====================

  onDetail(e) {
    const orderId = e.currentTarget.dataset.id
    if (!orderId) return

    wx.navigateTo({
      url: `/sub-seller/pages/order-detail/order-detail?id=${orderId}`,
      fail: (err) => {
        console.error('[FreshBuy] 打开订单详情失败', err)
        wx.showToast({ title: '打开订单详情失败，请稍后重试', icon: 'none' })
      }
    })
  },

  /** 发货：跳到 ship 页拍 3 张照片（1→3） */
  onShip(e) {
    const { id } = e.currentTarget.dataset
    const order = this.data.orders.find((item) => item._id === id)
    if (!order || !order.canShip) return

    wx.navigateTo({
      url: `/sub-seller/pages/ship/ship?orderId=${id}`,
      fail: (err) => {
        console.error('[FreshBuy] 打开发货页失败', err)
        wx.showToast({ title: '打开发货页失败，请稍后重试', icon: 'none' })
      }
    })
  },

  /** 缺货取消：弹窗填写原因，调 cancelOrderBySeller（1→6，回补库存） */
  onCancelOrder(e) {
    const { id } = e.currentTarget.dataset
    const order = this.data.orders.find((item) => item._id === id)
    if (!order || !order.canCancel || this.data.cancelingId) return

    wx.showModal({
      title: '取消订单',
      editable: true,
      placeholderText: '请填写取消原因，如：商品缺货',
      confirmText: '确认取消',
      confirmColor: '#e64340',
      success: (res) => {
        if (!res.confirm) return

        const reason = String(res.content || '').trim()
        if (!reason) {
          wx.showToast({ title: '请填写取消原因', icon: 'none' })
          return
        }
        if (reason.length > 100) {
          wx.showToast({ title: '原因最多 100 字', icon: 'none' })
          return
        }

        this.callCancelOrder(id, reason)
      }
    })
  },

  callCancelOrder(orderId, reason) {
    this.setData({ cancelingId: orderId })
    wx.showLoading({ title: '取消中…', mask: true })

    const finish = () => {
      wx.hideLoading()
      this.setData({ cancelingId: '' })
    }

    wx.cloud.callFunction({
      name: 'cancelOrderBySeller',
      data: { orderId, reason },
      success: (res) => {
        finish()

        const result = (res && res.result) || {}
        if (result.code !== 0) {
          wx.showToast({ title: result.msg || '取消失败', icon: 'none' })
          return
        }

        wx.showToast({ title: result.msg || '订单已取消', icon: 'none' })
        this.loadCounts()
        this.loadOrders(true)
      },
      fail: (err) => {
        finish()
        console.error('[FreshBuy] 取消订单失败', err)
        wx.showToast({ title: '网络异常，请稍后重试', icon: 'none' })
      }
    })
  }
}))
