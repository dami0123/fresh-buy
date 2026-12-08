// pages/index/index.js —— 启动页
//
// 冷启动不再强制重新登录：
//   本地会话有效时，静默调 login 恢复上次的**买家**账号，直接进买家首页；
//   会话不存在 / 过期 / 账号已不是买家 / 云端校验失败，则清空登录态，停在首页等用户点「登录」。
//
// 安全边界没有放宽：
//   - 会话里只存 { role, ts }，不存任何权限凭证；
//   - 恢复时必须重新问 login 云函数「这个 openid 现在是谁」，角色以服务端结论为准；
//   - 退出登录会把本地缓存一并清掉（utils/session.js 的 clearLocalSession），
//     所以「退出后不再自动登回来」是成立的；
//   - 会话只对买家启用，商家端保持每次都要登录。
//
// 会话的读写与有效期校验统一在 utils/session.js（与 pages/login 共用一份实现）。
const { LOGIN_PATH, ROLE, HOME_PATH } = require('../../utils/constant')
const { resetVerifiedRole, applyLoginResult } = require('../../utils/auth')
const { readSession, clearSession } = require('../../utils/session')

Page({
  data: {
    restoring: false // 正在静默恢复会话
  },

  onShow() {
    // 放在 onShow 而不是 onLoad：从登录页按返回键回到本页时也要重新判断一次
    this.restoreSession()
  },

  /**
   * 只清**内存**里的登录态，不动本地会话。
   *
   * 不能直接用 utils/session.js 的 clearLocalSession：它会连本地缓存一起清，
   * 而这里恢复会话时需要保留刚读到的那条会话（清掉的话下次冷启动又要重新登录）。
   */
  clearMemorySession() {
    resetVerifiedRole()

    const app = getApp()
    if (!app) return

    app.globalData.openid = ''
    app.globalData.role = ''
    app.globalData.userInfo = null
  },

  /**
   * 会话恢复：向 login 云函数确认当前 openid 对应的账号。
   * 只有结论仍是买家才自动进入买家端 —— 账号被改成商家、或换过账号，都必须重新登录。
   */
  restoreSession() {
    if (this.data.restoring) return

    const session = readSession()
    if (!session || session.role !== ROLE.BUYER) {
      this.clearMemorySession()
      // 会话存在但不是买家（理论上不会，因为只有买家会写）：清掉，避免每次启动白跑
      if (session) clearSession()
      return
    }

    // 先清内存再校验：校验期间页面上不能留着上一个账号的任何痕迹
    this.clearMemorySession()
    this.setData({ restoring: true })

    const finish = () => this.setData({ restoring: false })

    wx.cloud.callFunction({
      name: 'login',
      success: (res) => {
        const result = res.result || {}
        // 认不出的 role 一律按买家处理，与 utils/auth.js 的口径一致
        const role = result.role === ROLE.SELLER ? ROLE.SELLER : ROLE.BUYER

        if (result.code !== 0 || role !== ROLE.BUYER) {
          // 账号已不是买家（或校验失败）：清会话，停在首页让用户重新登录
          clearSession()
          finish()
          return
        }

        applyLoginResult(result)
        finish()

        wx.reLaunch({
          url: HOME_PATH[ROLE.BUYER],
          fail: (err) => {
            console.error('[FreshBuy] 自动登录跳转失败', err)
            wx.showToast({ title: '自动登录失败，请手动登录', icon: 'none' })
          }
        })
      },
      fail: (err) => {
        // 网络/云环境异常：不阻断，停在首页让用户手动登录（手动登录会给出更明确的报错）
        console.error('[FreshBuy] 会话校验失败', err)
        finish()
      }
    })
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
