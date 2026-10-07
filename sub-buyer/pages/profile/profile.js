// sub-buyer/pages/profile/profile.js —— 个人中心
// 【基础骨架】页面结构已搭好；除「退出登录 / 切换账号」外，内部业务逻辑不实现。
//
// 预留的待实现项（见 CLAUDE.md「商家身份授予约定」：不做「申请成为商家」入口）：
//   头像 / 昵称展示与修改、默认收货地址的编辑与同步回 users.address、
//   订单状态快捷入口（待发货 / 待确认发货 / 配送中 / 已完成 的数量角标）
//
// 身份守卫：本页是买家端页面，商家账号进来会被弹窗提示并送回商家端。
// 这是买家端唯一能退出登录 / 换账号的入口 —— 没有它，买家登录后就回不到登录页，
// 演示时没法在同一个微信号上切换买家与商家账号。
// LOGIN_PATH 统一取自 utils/constant.js（本页原先自带的字面量副本已删），
// 与商家端 sub-seller/pages/dashboard 取的是同一个值。
// 退出后落在登录页而不是 pages/index/index：本入口叫「退出登录 / 切换账号」，
// 点它的意图就是换个账号登，落在登录表单上比落在首页再点一次
// 「账号密码登录 / 注册」少一步。
const { ROLE, LOGIN_PATH } = require('../../../utils/constant')
const { guardPage, resetVerifiedRole } = require('../../../utils/auth')

/** 身份的中文文案 */
const ROLE_TEXT = {
  [ROLE.BUYER]: '买家',
  [ROLE.SELLER]: '商家'
}

Page(guardPage(ROLE.BUYER, {
  data: {
    // 只读展示：完整用户记录由 pages/index 登录后写入 globalData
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
      displayName: (userInfo.address && userInfo.address.name) || userInfo.nickname || '微信用户',
      phone: userInfo.phone || (userInfo.address && userInfo.address.phone) || ''
    })
  },

  /** TODO: 待实现 —— 跳转「我的收货地址」编辑页 */
  onAddressTap() {
    wx.showToast({ title: '待实现', icon: 'none' })
  },

  /** TODO: 待实现 —— 按状态跳转订单列表对应 tab */
  onOrderEntryTap() {
    wx.showToast({ title: '待实现', icon: 'none' })
  },

  /**
   * 退出登录 / 切换账号：弹确认框 → 清登录态 → 回登录页。
   *
   * 本页不复用 utils/auth.js 的 logout()：那个函数只做「清登录态 + 跳登录页」，
   * 没有确认弹窗，而本入口必须先问一句「确定要退出当前账号吗？」。
   * LOGIN_PATH 现已由 utils/constant.js 统一导出（logout() 也因此能正常跳转了），
   * 本页与商家端 dashboard 走的是同一个路径常量。
   *
   * 清理覆盖三处，缺一处都会留下「退不干净」的尾巴，见 clearLocalSession()。
   */
  onLogout() {
    wx.showModal({
      title: '退出登录',
      content: '确定要退出当前账号吗？',
      confirmText: '确定',
      cancelText: '取消',
      // 危险操作，确定键标红，与页面上「退出登录」那行的颜色一致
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
        // 会滑回这个已经登出的个人中心，看到上一个账号的昵称与手机号。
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
   * 抽成独立方法而不是写在 success 回调里：那段逻辑会被多缩进一层，
   * 这五行清理混在回调里不易核对，单独放也方便将来被其他入口复用。
   *
   * 三处都要清，少了哪一处都会出问题：
   */
  clearLocalSession() {
    // ---- 1. globalData：页面直接读的那一份 ----
    // 购物车页读的就是 globalData.openid，漏清会看到上一个账号的购物车。
    const app = getApp()
    if (app) {
      app.globalData.openid = ''
      app.globalData.role = ''
      app.globalData.userInfo = null
    }

    /*
      ---- 2. utils/auth.js 的模块级身份缓存 ----
      这个缓存不会因为清 globalData 而失效。漏掉它的表现很隐蔽：
      刚退出就能被守卫放行回到买家端（守卫认为「身份已确认」），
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
