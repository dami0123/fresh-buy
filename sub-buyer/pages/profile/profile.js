// sub-buyer/pages/profile/profile.js —— 个人中心
//
// 买家端唯一能退出登录 / 换账号的入口。
// 本次改造补上了原先两个「待实现」桩：
//   - 我的订单：5 个状态快捷入口（带角标）+ 全部订单；
//   - 收货地址：跳转地址簿页（地址的新增 / 编辑 / 删除 / 设默认都在那边）。
//
// 角标走 getMyOrders 的 counts 模式：一次云函数调用拿齐 6 个状态的订单数，
// 而不是每个入口各查一次。
const { ROLE, LOGIN_PATH } = require('../../../utils/constant')
const { guardPage } = require('../../../utils/auth')
const { clearLocalSession: clearLoginSession } = require('../../../utils/session')

/** 身份的中文文案 */
const ROLE_TEXT = {
  [ROLE.BUYER]: '买家',
  [ROLE.SELLER]: '商家'
}

/**
 * 订单快捷入口（2026-12 状态机：2 已废弃，入口里不再有「待确认」）。
 * 状态值与 utils/constant.js 的 ORDER_STATUS 对齐；「已关闭」不单独给入口
 * （它只出现在退款/拒收/取消之后，从「全部订单」里看即可）。
 */
const ORDER_ENTRIES = [
  { status: 1, label: '待发货', icon: '📦' },
  { status: 3, label: '配送中', icon: '🚚' },
  { status: 4, label: '已完成', icon: '✅' },
  { status: 5, label: '售后中', icon: '🔧' }
]

Page(guardPage(ROLE.BUYER, {
  data: {
    // 只读展示：完整用户记录由登录流程写入 globalData
    roleText: '',
    displayName: '',
    phone: '',
    orderEntries: ORDER_ENTRIES.map((item) => ({ ...item, count: 0 })),
    countsLoaded: false
  },

  onShow() {
    this.fillProfile()
    this.loadCounts()
  },

  /** 回填账号信息（纯展示，不写库、不调云函数） */
  fillProfile() {
    const app = getApp()
    const userInfo = app.globalData.userInfo || {}

    this.setData({
      roleText: ROLE_TEXT[app.globalData.role] || '',
      displayName: (userInfo.address && userInfo.address.name) || userInfo.nickname || userInfo.username || '微信用户',
      phone: userInfo.phone || (userInfo.address && userInfo.address.phone) || ''
    })
  },

  /** 拉各状态订单数，用于快捷入口角标 */
  loadCounts() {
    wx.cloud.callFunction({
      name: 'getMyOrders',
      data: { counts: true },
      success: (res) => {
        const result = res.result || {}
        if (result.code !== 0) return

        const counts = result.counts || {}
        this.setData({
          countsLoaded: true,
          orderEntries: ORDER_ENTRIES.map((item) => ({
            ...item,
            count: Number(counts[item.status]) || 0
          }))
        })
      },
      fail: (err) => {
        // 角标失败不影响页面：入口照常可点，只是没有数字
        console.warn('[FreshBuy] 读取订单角标失败', err)
      }
    })
  },

  /** 收货地址 → 地址簿 */
  onAddressTap() {
    wx.navigateTo({
      url: '/sub-buyer/pages/address-list/address-list',
      fail: (err) => {
        console.error('[FreshBuy] 打开地址簿失败', err)
        wx.showToast({ title: '页面跳转失败，请稍后重试', icon: 'none' })
      }
    })
  },

  /** 全部订单 */
  onOrderEntryTap() {
    wx.navigateTo({
      url: '/sub-buyer/pages/order-list/order-list',
      fail: (err) => {
        console.error('[FreshBuy] 打开订单列表失败', err)
        wx.showToast({ title: '页面跳转失败，请稍后重试', icon: 'none' })
      }
    })
  },

  /** 按状态进订单列表（order-list 的 onLoad 会按 ?status= 落到对应 tab） */
  onOrderStatusTap(e) {
    const status = Number(e.currentTarget.dataset.status)
    if (!status) return

    wx.navigateTo({
      url: `/sub-buyer/pages/order-list/order-list?status=${status}`,
      fail: (err) => {
        console.error('[FreshBuy] 打开订单列表失败', err)
        wx.showToast({ title: '页面跳转失败，请稍后重试', icon: 'none' })
      }
    })
  },

  /**
   * 退出登录 / 切换账号：弹确认框 → 清登录态 → 回登录页。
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
   * 清除本地登录信息与身份。
   *
   * 具体清理逻辑统一在 utils/session.js（清 globalData + 身份缓存 + 本地会话），
   * 与商家端两个退出口共用同一份实现 —— 不会出现「一端清干净、另一端漏清」。
   */
  clearLocalSession() {
    clearLoginSession()
  }
}))
