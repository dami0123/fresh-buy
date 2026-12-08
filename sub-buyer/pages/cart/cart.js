// sub-buyer/pages/cart/cart.js —— 购物车
//
// 读操作前端直查，写操作（改数量 / 删除 / 清空）一律走云函数（CLAUDE.md「前端开发规范」）。
//
// 归属键：优先 users._id（与订单侧一致），历史行的 userId 还是 openid。
// openid 会随账号密码登录在账号之间转移，只按它过滤会让换账号的人看到上一个账号的购物车
// （CLAUDE.md「已知限制」第 6 条），所以这里两种取值都查，云函数侧也会顺手把老行迁成 _id。
const { formatPrice, calcTotal } = require('../../../utils/format')

// 身份守卫：本页只对买家开放，商家账号进来会被弹窗送回其首页（详见 utils/auth.js）。
const { ROLE } = require('../../../utils/constant')
const { guardPage } = require('../../../utils/auth')

const db = wx.cloud.database()
const _ = db.command

/** 单条商品数量上限，与 updateCartCount / addToCart 的 MAX_COUNT 保持一致 */
const MAX_COUNT = 99

Page(guardPage(ROLE.BUYER, {
  data: {
    carts: [],       // 购物车条目（含商品快照信息）
    totalCount: 0,
    totalText: '0.00',
    loading: true,
    error: '',
    submitting: false,
    updatingId: ''   // 正在改数量的条目 id，用来挡住连点
  },

  onShow() {
    // 每次显示都重新拉：加购、下单后清空、改数量都会让数据变
    this.loadCart()
  },

  onPullDownRefresh() {
    this.loadCart(() => wx.stopPullDownRefresh())
  },

  /**
   * 当前账号的归属条件：_id（新）+ openid（历史行）。
   * 两者都拿不到时返回 null，由调用方提示重新登录。
   */
  ownerWhere() {
    const app = getApp()
    const globalData = (app && app.globalData) || {}
    const userInfo = globalData.userInfo || {}
    const accountId = String(userInfo._id || '')
    const openid = String(globalData.openid || '')

    if (accountId && openid) {
      return _.or([{ userId: accountId }, { userId: openid }])
    }
    const only = accountId || openid
    return only ? { userId: only } : null
  },

  /**
   * 读取当前用户的购物车（读操作，允许直接查库；条件保证只取自己的数据）
   * @param {Function} [done] 加载结束回调（供下拉刷新停止动画）
   */
  loadCart(done) {
    const finish = () => {
      if (typeof done === 'function') done()
    }

    const where = this.ownerWhere()
    if (!where) {
      this.setData({ loading: false, error: '未获取到登录信息，请返回首页重新登录' })
      finish()
      return
    }

    this.setData({ loading: true, error: '' })

    db.collection('cart')
      .where(where)
      .get()
      .then((res) => {
        const carts = (res.data || []).map((item) => ({
          ...item,
          priceText: formatPrice(item.price),
          subtotalText: formatPrice(Number(item.price || 0) * Number(item.count || 0))
        }))
        this.applyCarts(carts)
      })
      .catch((err) => {
        console.error('[FreshBuy] 读取购物车失败', err)
        this.setData({ loading: false, error: '加载失败，请稍后重试' })
      })
      .then(finish)
  },

  /** 用一份新的条目数组重算合计并落盘（改数量失败回滚、加载完成都走这里） */
  applyCarts(carts) {
    const total = calcTotal(carts.map((item) => ({ price: item.price, count: item.count })))
    const totalCount = carts.reduce((sum, item) => sum + Number(item.count || 0), 0)

    this.setData({
      carts,
      totalCount,
      totalText: formatPrice(total),
      loading: false
    })
  },

  /** 本地改某一条的数量并重算合计（乐观更新用；失败时用同样的方法回滚） */
  applyCount(cartId, count) {
    const carts = this.data.carts.map((item) => {
      if (item._id !== cartId) return item
      return {
        ...item,
        count,
        subtotalText: formatPrice(Number(item.price || 0) * Number(count || 0))
      }
    })
    this.applyCarts(carts)
  },

  /**
   * 改数量的统一入口。
   *
   * 先本地改、再发请求：点一下要立刻有反馈，等一个网络往返才动会显得卡。
   * 云函数返回失败（超过库存、条目已被删）时用原值回滚，并把云端文案透出来。
   *
   * @param {string} cartId
   * @param {number} delta +1 / -1
   */
  changeCount(cartId, delta) {
    if (this.data.updatingId) return // 一次只改一条，避免连点打出一串请求

    const item = this.data.carts.filter((row) => row._id === cartId)[0]
    if (!item) return

    const prev = Number(item.count) || 0
    const next = prev + delta

    if (next < 1) {
      wx.showToast({ title: '数量不能小于 1', icon: 'none' })
      return
    }
    if (next > MAX_COUNT) {
      wx.showToast({ title: `单件最多 ${MAX_COUNT} 件`, icon: 'none' })
      return
    }

    this.applyCount(cartId, next)
    this.setData({ updatingId: cartId })

    wx.cloud.callFunction({
      name: 'updateCartCount',
      data: { cartId, count: next },
      success: (res) => {
        const result = res.result || {}
        if (result.code !== 0) {
          this.applyCount(cartId, prev)
          wx.showToast({ title: result.msg || '修改数量失败', icon: 'none' })
        }
      },
      fail: (err) => {
        this.applyCount(cartId, prev)
        console.error('[FreshBuy] 修改购物车数量失败', err)
        wx.showToast({ title: '网络异常，请稍后重试', icon: 'none' })
      },
      complete: () => this.setData({ updatingId: '' })
    })
  },

  /** 数量 -1 */
  onMinus(e) {
    this.changeCount(e.currentTarget.dataset.id, -1)
  },

  /** 数量 +1 */
  onPlus(e) {
    this.changeCount(e.currentTarget.dataset.id, 1)
  },

  /**
   * 删除单条 —— 调 removeCart，成功后再重新拉取列表。
   *
   * 为什么不在本地先把这条 filter 掉：那样界面会「先成功、后失败」，
   * 删库失败时用户以为已经删掉了，刷新一次条目又回来了。
   * 以云函数返回的 code 为准，失败时把 msg 原样透出。
   */
  onRemove(e) {
    const cartId = e.currentTarget.dataset.id
    if (!cartId) return

    wx.showLoading({ title: '删除中…', mask: true })

    wx.cloud.callFunction({
      name: 'removeCart',
      data: { cartId },
      success: (res) => {
        wx.hideLoading()

        const result = res.result || {}
        if (result.code !== 0) {
          wx.showToast({ title: result.msg || '删除失败', icon: 'none' })
          return
        }
        this.loadCart()
      },
      fail: (err) => {
        wx.hideLoading()
        console.error('[FreshBuy] 删除购物车条目失败', err)
        wx.showToast({ title: '网络异常，请稍后重试', icon: 'none' })
      }
    })
  },

  /** 清空购物车（批量删除，removeCart 的批量模式正为此设计） */
  onClear() {
    if (!this.data.carts.length || this.data.submitting) return

    wx.showModal({
      title: '清空购物车',
      content: '确定删除购物车里的全部商品吗？',
      confirmColor: '#e64340',
      success: (res) => {
        if (!res.confirm) return

        const cartIds = this.data.carts.map((item) => item._id).filter(Boolean)
        if (!cartIds.length) return

        this.setData({ submitting: true })
        wx.showLoading({ title: '清理中…', mask: true })

        const finish = () => {
          wx.hideLoading()
          this.setData({ submitting: false })
        }

        wx.cloud.callFunction({
          name: 'removeCart',
          data: { cartIds },
          success: (res2) => {
            const result = res2.result || {}
            if (result.code !== 0) {
              finish()
              wx.showToast({ title: result.msg || '清空失败', icon: 'none' })
              return
            }
            finish()
            wx.showToast({ title: '已清空', icon: 'success' })
            this.loadCart()
          },
          fail: (err) => {
            finish()
            console.error('[FreshBuy] 清空购物车失败', err)
            wx.showToast({ title: '网络异常，请稍后重试', icon: 'none' })
          }
        })
      }
    })
  },

  /**
   * 结算：跳转到确认下单页。
   *
   * 下单必须先有收货地址快照，而地址表单在下单页 —— 本页只负责把用户送过去，
   * 收集地址、校验、调 createOrder 都归那一页，保证「购物车结算」与「立即购买」
   * 共用同一条下单链路。
   */
  onCheckout() {
    if (this.data.submitting) return
    if (!this.data.carts.length) {
      wx.showToast({ title: '购物车是空的', icon: 'none' })
      return
    }

    wx.navigateTo({ url: '/sub-buyer/pages/order-confirm/order-confirm' })
  },

  /** 去逛逛 */
  onGoHome() {
    wx.navigateBack({
      fail: () => wx.redirectTo({ url: '/sub-buyer/pages/home/home' })
    })
  }
}))
