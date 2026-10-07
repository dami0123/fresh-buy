// sub-seller/pages/dashboard/dashboard.js —— 商家端首页：本店商品网格
//
// ---- 本次改造（2026-10）----
// 原来是「4 个统计数字卡片 + 2 个快捷入口」的数据概览页，现改为**本店商品网格**，
// 视觉与买家端首页 sub-buyer/pages/home 对齐：每张卡片 = 商品图 + 名称 + 售价 + 库存。
//
// 统计卡片连同 getSellerStats 的调用一并移除：那 4 个数字的唯一消费者就是被删掉的
// 卡片，留着调用只会在每次 onShow 白白多发一次请求。**getSellerStats 云函数本身
// 一行未动**，仍在仓库里，将来想要回概览直接调回来即可。
//
// 商品列表走 getSellerProducts 云函数（**只读**，未改动）：
//   身份校验（role === 'seller'）与归属过滤（sellerId === 本店 users._id）
//   都在函数内完成，前端绕不过去；skip / limit 分页也在函数内。
//   ⚠️ 不要改回 db.collection('products') 直查：那种写法没有任何归属过滤，
//   任何登录用户打开本页都能看到全平台的商品。
//
// ---- 入口一览（原有功能一个没删，只是换了摆放位置）----
//   商品网格卡片 → product-manage（含该商品的「改库存 / 上架下架」入口）
//   快捷入口     → product-manage / order-manage（保留）
//   切换身份     → onLogout（保留，商家端唯一的登出入口）
//   订单管理、商品管理同时也在底部 tab 里（见 components/bottom-nav）
//
// ⚠️ 本页刻意**没有 onLoad**，只靠 onShow 取数，别加 onLoad。
//    guardPage（utils/auth.js）无条件接管 onLoad，并在身份校验通过后「补调」一次
//    onShow；本页若再加一个会取数的 onLoad，首屏就会请求两次
//    （onLoad 一次 + 守卫补调 onShow 一次）。取数逻辑一律加在 onShow 里。
//
// 身份守卫：本页是商家端页面，用 guardPage(ROLE.SELLER) 包住。
// 守卫未放行时 onShow / 下拉刷新 / 触底加载都不执行，不会向数据库发出任何请求，
// 而是弹窗说明身份不符，并把人 reLaunch 回其身份对应的首页。
const { formatPrice } = require('../../../utils/format')
// toDisplayUrls：商品图可能是 cloud:// fileID（createProduct 写入的就是 fileID）
// 或网络占位图（开发期 seedProducts 造的数据），两类都归一成 <image> 能用的地址
const { toDisplayUrls } = require('../../utils/display')

// 身份守卫：本页只对商家开放，买家账号进来会被弹窗送回其首页（详见 utils/auth.js）。
const { ROLE, LOGIN_PATH } = require('../../../utils/constant')
const { guardPage, resetVerifiedRole } = require('../../../utils/auth')

/** 与 getSellerProducts 的默认值一致，上限为 20 */
const PAGE_SIZE = 10

Page(guardPage(ROLE.SELLER, {
  data: {
    products: [],   // 本店商品列表（分页累积）
    page: 1,
    hasMore: true,
    loading: true,  // 首屏 / 回到本页时的整页加载
    error: ''
  },

  /**
   * 每次显示都重新拉第一页。
   *
   * 必须刷新而不能只在首次加载：从 product-manage 返回时商品的上下架状态、
   * 库存可能已经变了（等 updateProduct 云函数接入后更是如此），不刷新会看到旧数据。
   * 首屏不会重复请求 —— 本页没有 onLoad，onShow 在进入时只触发一次
   * （守卫补调那次见文件头注释）。
   */
  onShow() {
    this.loadProducts(true)
  },

  onPullDownRefresh() {
    this.loadProducts(true, () => wx.stopPullDownRefresh())
  },

  onReachBottom() {
    if (this.data.hasMore && !this.data.loading) {
      this.loadProducts(false)
    }
  },

  /**
   * 分页加载本店商品。
   * @param {boolean} reset true 表示重置到第一页
   * @param {Function} done 加载结束回调（供下拉刷新停止动画）
   */
  loadProducts(reset, done) {
    const finish = () => {
      if (typeof done === 'function') done()
    }

    // 上拉触发时若已到底或正在加载，直接结束，避免重复请求同一页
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
          return
        }

        const list = (result.list || []).map((item) => ({
          ...item,
          priceText: formatPrice(item.price),
          // 列表里只取首图作为封面，避免 WXML 中直接下标访问 undefined
          cover: (item.images && item.images[0]) || '',
          // status 已在 CLAUDE.md「数据库规范 → products」中约定：1 上架 / 0 下架
          onSale: Number(item.status) === 1
        }))

        this.setData({
          products: reset ? list : this.data.products.concat(list),
          page,
          hasMore: !!result.hasMore,
          loading: false
        })

        // 图片地址归一放在渲染之后异步做，不阻塞列表出现
        this.fillCoverUrls()
      },
      fail: (err) => {
        console.error('[FreshBuy] 读取本店商品失败', err)
        this.setData({ loading: false, error: '网络异常，请稍后重试' })
      },
      complete: finish
    })
  },

  /**
   * 把已加载商品的封面统一转成 <image> 能用的地址。
   *
   * display.js 的 toDisplayUrls 对两类图都处理：cloud:// fileID 换临时链接，
   * 网络占位图原样返回；转换失败时它内部已兜底保留原值 ——
   * 图挂掉但网格仍可浏览，不影响商家看名称与库存。
   * 写法与 sub-seller/pages/order-manage 的 fillImageUrls 一致。
   */
  fillCoverUrls() {
    const srcs = this.data.products.map((item) => item.cover).filter(Boolean)
    if (!srcs.length) return

    toDisplayUrls(srcs).then((urls) => {
      // 按 url 原值建映射，不按下标 —— 分页期间列表可能已经变长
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

  /**
   * 点商品卡片 → 商品管理页（那里有该商品的「改库存 / 上架下架」入口）。
   *
   * 为什么进 product-manage 而不是另做一个「商品详情页」：
   *   1. 商家端目前没有商品详情页，product-edit 还是空骨架（data / onLoad 皆空）；
   *   2. 新建页面必须在 app.json 注册，而 app.json 是 CLAUDE.md 的禁止区
   *      （新页面由项目负责人预先注册，同伴只填内容）；
   *   3. 「上架/下架」与「改库存」是写操作，按 CLAUDE.md「前端开发规范」必须经
   *      云函数，而仓库里**没有 updateProduct 云函数** —— 本次约定不动云函数，
   *      所以这两个操作暂时写不进库，product-manage 上的按钮已有对应提示。
   *
   * 用 redirectTo 而非 navigateTo：底部导航是同级切换，页面栈始终保持一层，
   * 行为与真 tabBar 一致（理由详见 components/bottom-nav/bottom-nav.js）。
   * 卡片点进来的这一跳也是「进 tab 页」，同样必须用 redirectTo ——
   * 若改成 navigateTo，从商品管理再点「商品首页」tab 就会压出两层 dashboard。
   */
  onProductTap(e) {
    const productId = e.currentTarget.dataset.id
    // 记下点的是哪个商品：跳转失败时能区分「没拿到 id」与「跳转本身失败」
    console.log('[FreshBuy] 打开商品管理', { productId })

    wx.redirectTo({
      url: '/sub-seller/pages/product-manage/product-manage',
      fail: (err) => {
        console.error('[FreshBuy] 打开商品管理失败', err)
        wx.showToast({ title: '页面跳转失败，请稍后重试', icon: 'none' })
      }
    })
  },

  /**
   * 快捷入口跳转（商品管理 / 订单管理）。
   *
   * 与底部 tab 指向的是同两个页面，用 redirectTo 保持「tab 页始终在栈底」这条
   * 不变量；理由与 onProductTap 相同。
   */
  onNavTap(e) {
    const { url } = e.currentTarget.dataset
    if (!url) return

    wx.redirectTo({
      url,
      fail: (err) => {
        console.error('[FreshBuy] 快捷入口跳转失败', url, err)
        wx.showToast({ title: '页面跳转失败，请稍后重试', icon: 'none' })
      }
    })
  },

  /**
   * 退出登录 / 切换账号：弹确认框 → 清登录态 → 回登录页。
   *
   * ⚠️ 本方法与 sub-buyer/pages/profile/profile.js 的 onLogout + clearLocalSession
   *    **必须保持同步**：两端分处不同分包、各自独立，无法共用同一份代码，
   *    只能靠注释约束（与 cloudfunctions 里 registerByPwd / loginByPwd 的约定同理）。
   *    只改一边的后果是两端登出清理口径不一致 —— 最典型的是漏清 utils/auth.js
   *    的身份缓存，表现是刚退出就能被守卫放行回商家端。
   *
   * 原实现只清了 role 与 userInfo 就 reLaunch 回首页，有两处漏清：
   *   1. openid —— 购物车等页面直接读 globalData.openid，
   *      商家退出后若被切到买家端，会看到上一个账号的数据；
   *   2. utils/auth.js 的模块级身份缓存 —— 守卫仍认为「身份已确认」。
   *
   * 跳转目标用 LOGIN_PATH（取自 utils/constant.js），直接落在登录表单上，
   * 与买家端一致。用 reLaunch 清空页面栈，按返回键回不到商品网格。
   */
  onLogout() {
    wx.showModal({
      title: '退出登录',
      content: '确定要退出当前账号吗？',
      confirmText: '确定',
      cancelText: '取消',
      // 危险操作，确定键标红，与买家端个人中心一致
      confirmColor: '#e64340',
      /*
        只认「确定」：success 在两种按钮上都会触发，靠 res.confirm 区分。
        点取消时 res.confirm 为 false，直接 return，页面留在原处不动。
        res 兜底判空 —— 弹窗异常时不至于当作用户确认过而误退出。
      */
      success: (res) => {
        if (!res || !res.confirm) return

        this.clearLocalSession()

        // reLaunch 而不是 navigateTo：清空页面栈，否则用户按返回键
        // 会滑回这个已经登出的商品网格页，看到上一个账号的数据。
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
   * 清除本地登录信息与身份（买家 / 商家）。
   *
   * ⚠️ 与 sub-buyer/pages/profile/profile.js 的同名方法保持一致，见 onLogout。
   *
   * 三处都要清，少了哪一处都会出问题：
   */
  clearLocalSession() {
    // ---- 1. globalData：页面直接读的那一份 ----
    // openid 必须一起清：购物车等页面读的就是它，漏清会看到上一个账号的数据。
    const app = getApp()
    if (app) {
      app.globalData.openid = ''
      app.globalData.role = ''
      app.globalData.userInfo = null
    }

    /*
      ---- 2. utils/auth.js 的模块级身份缓存 ----
      这个缓存不会因为清 globalData 而失效。漏掉它的表现很隐蔽：
      刚退出就能被守卫放行回到商家端（守卫认为「身份已确认」），
      所以必须显式复位。resetVerifiedRole 会同时清掉在途的 pendingRole。
    */
    resetVerifiedRole()

    /*
      ---- 3. 本地缓存 ----
      本项目目前没有任何 wx.setStorage 写入（全局搜 setStorage 为空），
      登录态全在内存里，所以这一步当下是空操作。
      留着是兜底：将来若有人把登录态落盘，退出时不必再回来补代码。
      clearStorage 一并清掉历史遗留的键，避免旧版本写进去的 openid 之类
      继续躺在缓存里，下次启动被误当成已登录。
    */
    try {
      wx.clearStorageSync()
    } catch (err) {
      // 清缓存失败不该挡住退出：内存里的登录态已经清干净，
      // 用户仍然是登出状态，抛出去反而会把后面的跳转一起带断。
      console.error('[FreshBuy] 清除本地缓存失败', err)
    }
  }
}))
