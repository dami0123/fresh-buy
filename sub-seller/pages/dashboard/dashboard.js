// sub-seller/pages/dashboard/dashboard.js —— 商家端首页：经营概览 + 本店商品网格
//
// 本次改造：
//   - 顶部新增 4 个统计卡（待发货 / 待确认 / 售后中 / 今日订单 + 今日销售额），
//     数据来自 getSellerStats（该函数此前写好但无人调用）；
//   - 快捷入口补「售后中订单」与「分类管理」；
//   - 商品卡片改为直接进商品编辑页（原先只进管理页，还要再点一次）。
//
// 商品列表走 getSellerProducts（只读）：身份校验与归属过滤都在函数内完成，
// 前端绕不过去；skip / limit 分页也在函数内。
//
// 本页刻意**没有 onLoad**，只靠 onShow 取数：guardPage 会无条件接管 onLoad，
// 并在身份校验通过后「补调」一次 onShow，页面若再加 onLoad 首屏就会请求两次。
const { formatPrice } = require('../../../utils/format')
const { toDisplayUrls } = require('../../utils/display')
const { ROLE, LOGIN_PATH } = require('../../../utils/constant')
const { guardPage } = require('../../../utils/auth')
const { clearLocalSession: clearLoginSession } = require('../../../utils/session')

/** 与 getSellerProducts 的默认值一致，上限为 20 */
const PAGE_SIZE = 10

Page(guardPage(ROLE.SELLER, {
  data: {
    // 经营概览
    stats: {
      pendingShipTotal: 0,
      deliveringTotal: 0,
      afterSaleTotal: 0,
      todayOrderTotal: 0,
      todaySales: 0,
      todaySalesText: '0.00',
      productTotal: 0
    },

    products: [],   // 本店商品列表（分页累积）
    page: 1,
    hasMore: true,
    loading: true,
    error: ''
  },

  /**
   * 每次显示都重新拉：从商品编辑/订单管理返回时，库存、上下架、订单数都可能已变。
   * 首屏不会重复请求 —— 本页没有 onLoad，onShow 在进入时只触发一次
   * （守卫补调那次见文件头注释）。
   */
  onShow() {
    this.loadStats()
    this.loadProducts(true)
  },

  onPullDownRefresh() {
    this.loadStats()
    this.loadProducts(true, () => wx.stopPullDownRefresh())
  },

  onReachBottom() {
    if (this.data.hasMore && !this.data.loading) {
      this.loadProducts(false)
    }
  },

  /** 经营概览（失败不阻断商品网格，只把数字留空） */
  loadStats() {
    wx.cloud.callFunction({
      name: 'getSellerStats',
      success: (res) => {
        const result = res.result || {}
        if (result.code !== 0) return

        const stats = result.stats || {}
        this.setData({
          stats: {
            ...this.data.stats,
            ...stats,
            todaySales: Number(stats.todaySales) || 0,
            todaySalesText: formatPrice(stats.todaySales)
          }
        })
      },
      fail: (err) => {
        console.warn('[FreshBuy] 读取经营概览失败', err)
      }
    })
  },

  /** 分页加载本店商品 */
  loadProducts(reset, done) {
    const finish = () => {
      if (typeof done === 'function') done()
    }

    if (!reset && (this.data.loading || !this.data.hasMore)) {
      finish()
      return
    }

    const page = reset ? 1 : this.data.page + 1
    this.setData({ loading: true, error: '' })

    wx.cloud.callFunction({
      name: 'getSellerProducts',
      data: { page, pageSize: PAGE_SIZE },
      success: (res) => {
        const result = res.result || {}

        if (result.code !== 0) {
          this.setData({ loading: false, error: result.msg || '加载失败' })
          finish()
          return
        }

        const list = (result.list || []).map((item) => ({
          ...item,
          priceText: formatPrice(item.price),
          cover: (item.images && item.images[0]) || '',
          onSale: Number(item.status) === 1
        }))

        this.setData({
          products: reset ? list : this.data.products.concat(list),
          page,
          hasMore: !!result.hasMore,
          loading: false
        })
        finish()

        this.fillCoverUrls()
      },
      fail: (err) => {
        console.error('[FreshBuy] 读取本店商品失败', err)
        this.setData({ loading: false, error: '网络异常，请稍后重试' })
        finish()
      }
    })
  },

  /** 把已加载商品的封面统一转成 <image> 能用的地址 */
  fillCoverUrls() {
    const srcs = this.data.products.map((item) => item.cover).filter(Boolean)
    if (!srcs.length) return

    toDisplayUrls(srcs).then((urls) => {
      const urlMap = {}
      srcs.forEach((src, index) => {
        urlMap[src] = urls[index] || src
      })

      this.setData({
        products: this.data.products.map((item) => ({
          ...item,
          cover: urlMap[item.cover] || item.cover
        }))
      })
    })
  },

  /** 统计卡点击：按状态进订单管理对应 tab */
  onStatTap(e) {
    const status = Number(e.currentTarget.dataset.status)
    if (!status) return

    wx.redirectTo({
      url: `/sub-seller/pages/order-manage/order-manage?status=${status}`,
      fail: (err) => {
        console.error('[FreshBuy] 打开订单管理失败', err)
        wx.showToast({ title: '页面跳转失败，请稍后重试', icon: 'none' })
      }
    })
  },

  /** 商品卡片 → 商品编辑页（可改信息、库存、上下架，也可删除） */
  onProductTap(e) {
    const productId = e.currentTarget.dataset.id

    wx.navigateTo({
      url: `/sub-seller/pages/product-edit/product-edit?id=${productId}`,
      fail: (err) => {
        console.error('[FreshBuy] 打开商品编辑失败', err)
        wx.showToast({ title: '页面跳转失败，请稍后重试', icon: 'none' })
      }
    })
  },

  /**
   * 快捷入口跳转。
   * tab 页（商品管理 / 订单管理）用 redirectTo 保持「tab 页始终在栈底」；
   * 非 tab 页（分类管理 / 售后中订单）用 navigateTo，返回键才能回到本页。
   */
  onNavTap(e) {
    const { url } = e.currentTarget.dataset
    if (!url) return

    const isTab = url.indexOf('product-manage') !== -1 || url.indexOf('order-manage') !== -1
    const fail = (err) => {
      console.error('[FreshBuy] 快捷入口跳转失败', url, err)
      wx.showToast({ title: '页面跳转失败，请稍后重试', icon: 'none' })
    }

    if (isTab) wx.redirectTo({ url, fail })
    else wx.navigateTo({ url, fail })
  },

  /**
   * 退出登录 / 切换账号：弹确认框 → 清登录态 → 回登录页。
   * 清理逻辑统一在 utils/session.js。
   */
  onLogout() {
    wx.showModal({
      title: '退出登录',
      content: '确定要退出当前账号吗？',
      confirmText: '确定',
      cancelText: '取消',
      confirmColor: '#e64340',
      success: (res) => {
        if (!res || !res.confirm) return

        this.clearLocalSession()

        // reLaunch 清空页面栈，按返回键回不到商品网格
        wx.reLaunch({
          url: LOGIN_PATH,
          fail: (err) => {
            console.error('[FreshBuy] 退出后跳转登录页失败', err)
            wx.showToast({ title: '跳转登录页失败', icon: 'none' })
          }
        })
      }
    })
  },

  /**
   * 清除本地登录信息与身份。
   * 具体清理逻辑统一在 utils/session.js（清 globalData + 身份缓存 + 本地会话）。
   */
  clearLocalSession() {
    clearLoginSession()
  }
}))
