/**
 * utils/session.js —— 登录态与会话（双端共用）
 *
 * 为什么要有它：退出登录的清理逻辑原先在三个地方各写了一遍
 * （sub-buyer/pages/profile、sub-seller/pages/dashboard、sub-seller/pages/seller-center），
 * 注释里写着「两端必须保持同步」。少清一处都会出问题：
 *   1. globalData 没清 —— 购物车等页面仍读得到上一个账号的 openid；
 *   2. utils/auth.js 的模块级身份缓存没清 —— 守卫仍认为「身份已确认」；
 *   3. 本地会话没清 —— 冷启动又被自动登回去（见 pages/index 的自动登录）。
 *
 * 抽成唯一出口后，新增退出入口不会漏清。
 */

const { ROLE } = require('./constant')
const { resetVerifiedRole } = require('./auth')

/** 登录会话的存储键（pages/index 的自动登录与 pages/login 共用） */
const SESSION_KEY = 'freshbuy_session'

/** 会话有效期：7 天 */
const SESSION_TTL = 7 * 24 * 3600 * 1000

/** 清本地会话（不碰内存） */
function clearSession() {
  try {
    wx.removeStorageSync(SESSION_KEY)
  } catch (err) {
    console.error('[FreshBuy] 清除登录会话失败', err)
  }
}

/**
 * 读会话并校验有效期。不合法时顺手清掉，避免坏数据一直躺在缓存里、
 * 每次启动都白跑一次云端校验。
 *
 * @return {{role: string, ts: number}|null}
 */
function readSession() {
  let session = null
  try {
    session = wx.getStorageSync(SESSION_KEY)
  } catch (err) {
    console.error('[FreshBuy] 读取登录会话失败', err)
    return null
  }

  const valid = session &&
    session.role &&
    Number(session.ts) > 0 &&
    Date.now() - Number(session.ts) < SESSION_TTL

  if (!valid) {
    if (session) clearSession()
    return null
  }

  return session
}

/**
 * 写会话。
 * 只对买家写：商家端保持「每次都要登录」，共用设备上「自动进商家后台」更敏感。
 * 商家登录时顺手清掉买家会话，避免同一台设备冷启动又被带回买家端。
 *
 * 会话内容只有 { role, ts }，不含任何凭证；身份仍由 login 云函数在恢复时重新确认。
 *
 * @param {'buyer'|'seller'} role
 */
function saveSession(role) {
  try {
    if (role === ROLE.BUYER) {
      wx.setStorageSync(SESSION_KEY, { role, ts: Date.now() })
    } else {
      wx.removeStorageSync(SESSION_KEY)
    }
  } catch (err) {
    // 写缓存失败只影响「下次免登录」，不该阻断本次登录
    console.error('[FreshBuy] 写入登录会话失败', err)
  }
}

/**
 * 退出登录的统一清理：内存 + 身份缓存 + 本地缓存。
 * 调用方负责跳转（个人中心 / 商家端要按需 reLaunch 到登录页）。
 */
function clearLocalSession() {
  const app = getApp()
  if (app) {
    app.globalData.openid = ''
    app.globalData.role = ''
    app.globalData.userInfo = null
  }

  // 模块级身份缓存不会随 globalData 失效，必须显式复位
  resetVerifiedRole()

  try {
    // 一并清掉会话与其它临时缓存（如地址簿选地址的取址缓存）
    wx.clearStorageSync()
  } catch (err) {
    // 清缓存失败不该挡住退出：内存里的登录态已经清干净
    console.error('[FreshBuy] 清除本地缓存失败', err)
  }
}

module.exports = {
  SESSION_KEY,
  SESSION_TTL,
  clearSession,
  readSession,
  saveSession,
  clearLocalSession
}
