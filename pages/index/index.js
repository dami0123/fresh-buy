// pages/index/index.js —— 首页 / 登录入口页
//
// 本页只做一件事：把用户送进登录注册页。
//
// 与旧版的区别：
//   1. 删掉「进入用户端 / 进入商家端」两个按钮 —— 它们不看账号就能直进两端，
//      是本次要堵掉的口子。进哪一端现在由登录页按账号的真实身份决定。
//   2. onLoad 不再自动调用 login 云函数。那个函数对陌生 openid 会**自动建档**
//      一条 buyer 记录，并把 openid / role 写进 globalData —— 等于任何访客都被
//      预先认证成了买家；购物车等页面直接读 globalData.openid，会当成已登录。
//
// 鉴权（对应「未登录不能直接访问 sub-buyer / sub-seller」）：
//   本页是 app.json pages 的第一项，即小程序的启动页，冷启动必然先经过这里；
//   而分包的页面只在登录页校验通过后才由 wx.reLaunch 进入
//   （见 pages/login/login.js 的 handleResult）。本页不提供任何直达入口，
//   所以没有账号密码 / 微信登录就进不去两端。
//
//   曾在的口子（已补）：若冷启动的入口路径被直接指到某个分包页面 ——
//   开发者工具「自定义编译入口」，或日后配上分享卡 —— 小程序根本不会经过本页，
//   本页的拦截对它无效。sub-buyer/pages/order-confirm 的注释里已把这种进入方式
//   当既有场景处理过。这种进入方式只能由分包页面自己校验（utils/auth.js 的 guardPage），
//   现已补齐：sub-buyer 8 页 + sub-seller 6 页全部接上守卫。
//   ⚠️ 守卫挡的是「身份不符」，不是「未登录」：getVerifiedRole() 认不出身份时按买家兜底
//   （且 login 云函数对陌生 openid 会自动建档为买家），所以买家端那 8 页挡得住商家账号、
//   挡不住访客；商家端那 6 页则会把买家与访客一律弹窗送回买家首页。
//   真正把未登录访客挡在分包外的仍是本页 —— 冷启动必经此处，且这里不留任何直达入口。
const { LOGIN_PATH } = require('../../utils/constant')
const { resetVerifiedRole } = require('../../utils/auth')

Page({
  data: {},

  /**
   * 每次回到本页都当成「未登录」来对待。
   *
   * 两个退出入口（买家 sub-buyer/pages/profile、商家 sub-seller/pages/dashboard）
   * 的清理口径现已完全一致：都会清掉 openid / role / userInfo 与
   * utils/auth.js 的模块级身份缓存。
   * 本页仍然再清一次，是给「没经过退出按钮」的情况兜底：只要本页在栈顶，
   * 「停在首页 == 未登录」就始终是一句真话，购物车等直接读 globalData.openid
   * 的页面不会被残留状态误当成已登录。
   *
   * 放在 onShow 而不是 onLoad：登录页按返回键回到本页时也要重新清一遍；
   * onLoad 在本页生命周期里也只会在 onShow 之前跑一次，放在这里不会漏。
   */
  onShow() {
    resetVerifiedRole()

    const app = getApp()
    if (!app) return
    app.globalData.openid = ''
    app.globalData.role = ''
    app.globalData.userInfo = null
  },

  /** 进入登录 / 注册页 */
  onGoLogin() {
    // 用 navigateTo 而不是 redirectTo：把首页留在页面栈底部，
    // 用户在登录页按返回键能回到本页，而不是直接退出小程序。
    // 登录成功走的是 reLaunch（见 login.js），会把整个栈清空，不受这里影响。
    wx.navigateTo({
      url: LOGIN_PATH,
      fail: (err) => {
        console.error('[FreshBuy] 打开登录页失败', err)
        wx.showToast({ title: '打开登录页失败', icon: 'none' })
      }
    })
  }
})
