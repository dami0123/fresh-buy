// sub-seller/pages/seller-center/seller-center.js —— 商家端个人中心
//
// 页面定位：底部导航的第 4 个 tab，商家端**唯一**能退出登录 / 换账号的入口。
// 展示层只做只读回填（读 globalData），唯一的写动作是退出登录。
//
// 本页不调任何云函数：账号信息由 login / loginByPwd / registerByPwd 登录时写进
// globalData，utils/auth.js 的守卫在放行前又会回填一次（见 getVerifiedRole），
// 所以进得来就一定读得到。为展示昵称再跑一趟云函数不值当。
//
// 身份守卫：本页只对商家开放，买家账号进来会被弹窗送回其首页（详见 utils/auth.js）。
// 没有本页，商家登录后就回不到登录页，演示时没法在同一个微信号上切换买家与商家账号
// —— 与买家端 sub-buyer/pages/profile 是同一条理由。
//
// 布局：结构与买家端个人中心一一对应（账号卡片 + 功能入口 + 退出登录），
// 样式取值也刻意与 sub-buyer/pages/profile/profile.wxss 对齐，两端视觉统一。
const { ROLE, LOGIN_PATH } = require('../../../utils/constant')
const { guardPage, resetVerifiedRole } = require('../../../utils/auth')

/** 身份的中文文案（与买家端个人中心同一套） */
const ROLE_TEXT = {
  [ROLE.BUYER]: '买家',
  [ROLE.SELLER]: '商家'
}

Page(guardPage(ROLE.SELLER, {
  data: {
    // 只读展示：完整用户记录由登录流程写入 globalData
    roleText: '',
    displayName: '',
    phone: ''
  },

  onShow() {
    // 展示层仅做只读回填，不涉及任何写操作与云函数调用
    const app = getApp()
    const userInfo = app.globalData.userInfo || {}

    this.setData({
      roleText: ROLE_TEXT[app.globalData.role] || '',
      /*
        商家账号来自两条登录路径，可展示的标识不一样：
          - 账号密码注册/登录：有 username（registerByPwd 写入）
          - 微信一键登录后由管理端改成 seller：只有 openid，没有 username
        nickname 是规划中的字段（CLAUDE.md 明确当前尚未实现），排在最前只是为了
        将来它落地时本页自动就用上，现在取不到会顺位落到 username。
      */
      displayName: userInfo.nickname || userInfo.username || '商家账号',
      phone: userInfo.phone || ''
    })
  },

  /**
   * 功能入口：商品管理 / 订单管理。
   *
   * 与底部 tab 指向的是同两个页面，用 redirectTo 保持「tab 页始终在栈底」这条
   * 不变量；理由是同级切换不该把页面压进页面栈（详见 components/bottom-nav
   * 里 onTap 的注释）—— 若用 navigateTo，从商品管理再点「个人中心」tab
   * 就会压出两层 seller-center。
   */
  onEntryTap(e) {
    const { url } = e.currentTarget.dataset
    if (!url) return

    wx.redirectTo({
      url,
      fail: (err) => {
        console.error('[FreshBuy] 个人中心入口跳转失败', url, err)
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
   * 这段代码与商家端首页 sub-seller/pages/dashboard/dashboard.js 的同名方法
   * **逐字相同**（个人中心是从那里搬到本页作为常驻入口的，逻辑一行未改）。
   *
   * 原实现只清了 role 与 userInfo 就 reLaunch 回首页，有两处漏清：
   *   1. openid —— 购物车等页面直接读 globalData.openid，
   *      商家退出后若被切到买家端，会看到上一个账号的数据；
   *   2. utils/auth.js 的模块级身份缓存 —— 守卫仍认为「身份已确认」。
   *
   * 跳转目标用 LOGIN_PATH（取自 utils/constant.js），直接落在登录表单上，
   * 与买家端一致。用 reLaunch 清空页面栈，按返回键回不到个人中心。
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
        // 会滑回这个已经登出的个人中心，看到上一个账号的信息。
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
   *    与 dashboard.js 的同名方法逐字相同，两处改一处要一起改。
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
