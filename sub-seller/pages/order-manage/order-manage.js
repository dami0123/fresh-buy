// sub-seller/pages/order-manage/order-manage.js —— 商家订单管理
// 列表走 getSellerOrders 云函数：skip / limit 分页、商家身份校验与归属过滤都在函数内完成。
//
// 发货不直接改状态，而是跳到 ship 页拍 3 张照片（调 shipOrder 云函数）：
//   状态机是 1 待发货 →（商家拍照）→ 2 待确认发货 →（买家确认）→ 3 配送中。
//   原来的 submitShip 调 updateOrderStatus 传 ORDER_STATUS.FINISHED（4），
//   既跳过了拍照环、又越过了买家确认，且被该函数的 ALLOWED_STATUS = [1, 2] 挡下，
//   表现为点「发货」必报「目标状态不合法」。
//   updateOrderStatus 已废弃（见 CLAUDE.md「订单状态机」），本页不再调用它。
//
// 展示层结构刻意与 sub-buyer/pages/order-list 一一对应（decorateOrder / fillImageUrls /
// tab 的 emptyText），这样两端改版时容易对照；两边的样式取值也保持一致。
const { formatPrice, formatTime } = require('../../../utils/format')
const { toDate, toDisplayUrls } = require('../../utils/display')
const { ROLE, ORDER_STATUS, ORDER_STATUS_TEXT, ORDER_STATUS_THEME } = require('../../../utils/constant')

// 身份守卫：本页只对商家开放，买家账号进来会被弹窗送回其首页（详见 utils/auth.js）。
const { guardPage } = require('../../../utils/auth')

const PAGE_SIZE = 10 // 与 getSellerOrders 的默认值一致，上限为 20

/**
 * tab 的状态取值与文案。
 *
 * -1 表示「全部」：getSellerOrders 对 -1/NaN 不加 status 条件。
 * 文案一律取自 constant.js 的 ORDER_STATUS_TEXT，不在这里重抄中文 ——
 * 否则改常量时容易只改一处，另一处悄悄失效（CLAUDE.md 对该坑有明确记录）。
 */
const TAB_STATUSES = [
  -1,
  ORDER_STATUS.PENDING_SHIP,          // 1 待发货
  ORDER_STATUS.PENDING_CONFIRM_SHIP,  // 2 待确认发货
  ORDER_STATUS.DELIVERING,            // 3 配送中
  ORDER_STATUS.FINISHED               // 4 已完成
]

const TABS = TAB_STATUSES.map((status) => ({
  status,
  name: status === -1 ? '全部' : (ORDER_STATUS_TEXT[status] || '未知'),
  // 空态文案跟着当前 tab 走，让商家一眼看出「是这个筛选下没有」而不是「一单都没有」
  emptyText: status === -1 ? '暂无订单' : `暂无${ORDER_STATUS_TEXT[status] || '此类'}订单`
}))

/**
 * 把云端订单补上展示层字段。
 *
 * createTime 必须经 display.js 的 toDate 归一后再交给 formatTime：
 * 云函数返回值经 JSON 序列化后 Date 会变成 ISO 字符串，而 formatTime 内部
 * 会把 '-' 换成 '/' 再 new Date()，这个结果在 iOS 上解析不了、会静默返回空串。
 * ⚠️ 这里以前是 formatTime(order.createTime)（少了 toDate），所以「下单时间」
 * 在 iOS 上一直是空白 —— 本次一并修掉。
 */
function decorateOrder(order) {
  const items = (order.items || []).map((goods) => ({
    ...goods,
    priceText: formatPrice(goods.price),
    subtotalText: formatPrice(Number(goods.price || 0) * Number(goods.count || 0))
  }))

  const totalCount = items.reduce((sum, goods) => sum + Number(goods.count || 0), 0)
  const status = Number(order.status)

  return {
    ...order,
    items,
    totalCount,
    totalText: formatPrice(order.totalPrice),
    statusText: ORDER_STATUS_TEXT[status] || '未知',
    statusTheme: ORDER_STATUS_THEME[status] || 'muted',
    createTimeText: formatTime(toDate(order.createTime)),

    /*
      可发货的两种情况：
        1. status = 1 待发货          —— 首次发货
        2. status = 2 且买家驳回过      —— 商家重拍。shipOrder 允许 2 → 2，
           这里必须配套给出入口，否则买家一驳回，商家就再也进不去发货页了，
           订单会永远卡在「待确认发货」—— 正是 CLAUDE.md 最在意的卡死路径。

      只认「有 shipRejectReason 的 status=2」，而不是所有 status=2：
      绝大多数 status=2 是**正等买家确认**的订单，给它们挂一个「重新拍照」
      按钮会诱导商家重复发货，凭空多出一轮历史照片。

      sellerId 为空/缺失的是商品还没带 sellerId 那个时期的老订单。它们仍会出现在
      列表里（getSellerOrders 的兼容项，为了不让它们彻底消失），但 shipOrder
      已拍板严格拒绝这类订单 —— 放行等于任何商家都能给别人的单发货。
      所以这里也不给按钮：看得见、点不动，好过点进去白拍 3 张照片才被拒。
    */
    canShip: !!order.sellerId && (
      status === ORDER_STATUS.PENDING_SHIP ||
      (status === ORDER_STATUS.PENDING_CONFIRM_SHIP && !!order.shipRejectReason)
    ),
    // 按钮文案随场景变：驳回来的单点是「重新拍照」，不是「发货」
    shipBtnText: status === ORDER_STATUS.PENDING_CONFIRM_SHIP ? '重新拍照' : '发货',
    shipRejected: status === ORDER_STATUS.PENDING_CONFIRM_SHIP
  }
}

Page(guardPage(ROLE.SELLER, {
  data: {
    tabs: TABS,
    activeStatus: -1, // -1 表示不过滤状态
    emptyText: TABS[0].emptyText,
    orders: [],
    page: 1,
    hasMore: true,
    loading: true,        // 首屏 / 切 tab 时的整页加载
    loadingMore: false,   // 上拉加载下一页
    error: ''
  },

  onLoad() {
    this.loadOrders(true)
  },

  /**
   * 返回本页时刷新列表。
   *
   * 必须刷新的原因：发完货订单状态由 1 变成 2，「待发货」标签下这一单本应消失。
   * 不刷新的话它仍留在列表里、还带着「发货」按钮，商家会以为没发成功而重复提交
   * （第二次提交会被 shipOrder 以「当前订单为待确认发货」挡下，但这一趟白跑）。
   * 从订单详情页返回同理 —— 那边也可能直接发过货。
   */
  onShow() {
    // onLoad 已经拉过一次，首次 onShow 紧跟其后，跳过这次避免首屏请求两次
    if (this.hasLoadedOnce) {
      this.loadOrders(true)
    }
  },

  onPullDownRefresh() {
    this.loadOrders(true, () => wx.stopPullDownRefresh())
  },

  onReachBottom() {
    this.loadOrders(false)
  },

  /** 切换状态筛选 */
  onTabTap(e) {
    // dataset 取出来是字符串（'-1'/'1'），不转数字会让 === 比较全部落空，
    // 表现为「点了没反应」或「切不动 tab」
    const status = Number(e.currentTarget.dataset.status)
    if (status === this.data.activeStatus) return

    const tab = TABS.filter((t) => t.status === status)[0]

    // 切 tab 必须同时重置分页与 hasMore，否则会带着上一个 tab 的页码去查，
    // 出现「第一页就有数据、往上滑却没反应」这类难查的问题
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

  /**
   * 分页加载订单
   * @param {boolean} reset true 表示重置到第一页
   * @param {Function} done 加载结束回调（供下拉刷新停止动画）
   */
  loadOrders(reset, done) {
    const finish = () => {
      if (typeof done === 'function') done()
    }

    // 上拉触发时若已到底或正在加载，直接结束，避免重复请求同一页
    if (!reset && (this.data.loadingMore || !this.data.hasMore)) {
      finish()
      return
    }

    const page = reset ? 1 : this.data.page + 1
    const status = this.data.activeStatus

    this.setData(reset ? { loading: true, error: '' } : { loadingMore: true })

    /*
      走 getSellerOrders 云函数，不再前端直查 orders。

      ⚠️ 不要改回 db.collection('orders') 直查：那种写法没有任何归属过滤，
      任何登录用户（含买家）都能读到全平台的订单。商家身份校验（role === 'seller'）
      与归属过滤（sellerId === 本商家）都在云函数内完成，前端绕不过去。
    */
    wx.cloud.callFunction({
      name: 'getSellerOrders',
      data: {
        // 传 -1 表示全部：云函数对 -1 / NaN / 未传不加状态条件
        status,
        page,
        pageSize: PAGE_SIZE
      },
      success: (res) => {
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
          loadingMore: false
        })

        // 标记已加载过，onShow 据此决定是否需要刷新（见 onShow 注释）
        this.hasLoadedOnce = true
        finish()

        // 图片地址归一放在渲染之后异步做，不阻塞列表出现
        this.fillImageUrls()
      },
      fail: (err) => {
        console.error('[FreshBuy] 获取商家订单列表失败', err)
        this.setData({ loading: false, loadingMore: false, error: '网络异常，请稍后重试' })
        finish()
      }
    })
  },

  /**
   * 把已加载订单里的商品图统一转成 <image> 能用的地址。
   *
   * 订单里的图可能是 cloud:// fileID（正式规范）或网络占位图（开发期造的数据），
   * display.js 的 toDisplayUrls 对两者都处理：前者换临时链接，后者原样返回。
   * 转换失败时它内部已兜底保留原值 —— 图挂掉但列表仍可浏览，不影响发货判断。
   */
  fillImageUrls() {
    const srcs = []

    this.data.orders.forEach((order) => {
      order.items.forEach((goods) => {
        // 只收非空值：toDisplayUrls 会先 filter(Boolean)，
        // 传进空串会让返回数组与入参下标错位
        if (goods.image) srcs.push(goods.image)
      })
    })

    if (!srcs.length) return

    toDisplayUrls(srcs).then((urls) => {
      const urlMap = {}
      srcs.forEach((src, index) => {
        urlMap[src] = urls[index] || src
      })

      // 按解析完成时的最新 this.data.orders 重算，避免分页期间丢数据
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

  /** 查看订单详情（含收货地址、发货历史） */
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

  /**
   * 发货：跳到 ship 页拍 3 张照片。
   *
   * 不做「确认发货」二次弹窗了 —— 后面那页本身就要挑 3 张照片再点「提交发货」，
   * 已经是二次确认，再多一个弹窗只会让人多点一下。
   * 订单归属与状态的校验都在 shipOrder 云函数内，这里跳过去不代表放行。
   */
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
  }
}))
