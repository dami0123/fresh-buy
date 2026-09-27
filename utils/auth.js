/**
 * utils/auth.js —— 身份路由守卫（双端共享）
 *
 * 背景：pages/index 的「手动指定身份」按钮会直接改写 app.globalData.role，
 * 所以 globalData.role 是**不可信**的。分页页面若只看 globalData.role，
 * seller 账号点一次「进入用户端」就能进买家商城并下单（这就是要修的问题 B）。
 *
 * 因此本模块以 login 云函数返回的 role 为准：该函数在服务端用 getWXContext()
 * 取可信 OPENID，再查 users 集合，前端无法伪造。结果缓存在模块作用域，
 * 同一次小程序生命周期内只请求一次（改角色需按 CLAUDE.md 清缓存后重新编译）。
 *
 * 注意：本模块只是**路由层**的拦截，用来把用户引导到属于自己的端。
 * 真正的数据安全仍由云函数内的越权校验保证（CLAUDE.md「越权校验约定」），
 * 前端守卫被绕过也不会导致越权读写。
 *
 * ---- 两套登录并行（账号密码 / 微信一键登录）----
 * 两条登录路径的共同点是：成功时都要把当前 openid 绑定到目标账号（云函数内完成）。
 * 所以本模块**不需要**区分用户是用哪种方式登进来的 —— 它永远只问 login 云函数
 * 「这个 openid 现在是谁」，拿到的一定是最后一次登录的那个账号。
 *
 * 由此带来一个必须处理的坑：verifiedRole 是模块级缓存，换账号后它不会自己失效。
 * 凡身份发生变化的入口都必须复位缓存，统一走 applyLoginResult() / logout()。
 */

const { ROLE, LOGIN_PATH } = require('./constant')

/**
 * 拦截后按「账号的真实身份」落地，而不是按被拦截页面要求的身份。
 * seller 落到商家订单管理页（发货相关的入口页），buyer 落到买家首页。
 * 这里没用 constant.js 的 HOME_PATH：那份映射里 seller 指向 dashboard，
 * 而本需求明确要求商家侧落到订单管理页。
 */
const GUARD_HOME = {
  [ROLE.BUYER]: '/sub-buyer/pages/home/home',
  [ROLE.SELLER]: '/sub-seller/pages/order-manage/order-manage'
}

/** 拦截提示文案 */
const DENY_TEXT = {
  [ROLE.BUYER]: '当前账号为商家，无法访问买家端页面',
  [ROLE.SELLER]: '当前账号为买家，无法访问商家端页面'
}

/** 模块级缓存：确认过的身份，'buyer' | 'seller'；空串表示尚未确认 */
let verifiedRole = ''

/** 并发去重：多个页面同时 onLoad 时只发一次 login 请求 */
let pendingRole = null

/**
 * 取当前账号的真实身份（带缓存）。
 * login 失败时按买家处理：宁可把商家拦在商家端外面，也不能让买家进了商家端。
 * @returns {Promise<'buyer'|'seller'>}
 */
function getVerifiedRole() {
  if (verifiedRole) return Promise.resolve(verifiedRole)
  if (pendingRole) return pendingRole

  pendingRole = new Promise((resolve) => {
    wx.cloud.callFunction({
      name: 'login',
      success: (res) => {
        const result = res.result || {}
        const role = result.role === ROLE.SELLER ? ROLE.SELLER : ROLE.BUYER

        // 顺手回填 globalData：仍以 globalData 取值的页面（个人中心等）不受影响。
        // role 也一并回填 —— 冷启动直接进分包页面时 pages/index 没跑过，
        // globalData.role 是空的，只认 globalData 的页面会显示不出身份。
        // 这里写的是 login 云函数给出的**可信**值，不是用户的点击结果。
        const app = getApp()
        if (app) {
          app.globalData.openid = result.openid || app.globalData.openid
          app.globalData.role = role
          app.globalData.userInfo = result.userInfo || app.globalData.userInfo
        }

        verifiedRole = role
        resolve(role)
      },
      fail: (err) => {
        console.error('[FreshBuy] 身份校验失败，按买家处理', err)
        pendingRole = null // 允许后续页面重试
        resolve(ROLE.BUYER)
      }
    })
  })

  return pendingRole
}

/** 弹窗提示身份不符，并跳转到该身份自己的首页 */
function denyToHome(role, options) {
  const url = (options && options.redirect) || GUARD_HOME[role] || GUARD_HOME[ROLE.BUYER]

  wx.showModal({
    title: '身份不符',
    content: (options && options.message) || DENY_TEXT[role] || '当前账号无权访问该页面',
    showCancel: false,
    confirmText: '去我的页面',
    // 放在 complete 而不是 success：保证即使用户不点确认（或弹窗异常）也会被送走，
    // 不会滞留在无权访问的页面上
    complete: () => {
      // 用 reLaunch 清空页面栈，避免用户按返回键又滑回被拦截的页面
      wx.reLaunch({
        url,
        fail: (err) => {
          console.error('[FreshBuy] 拦截跳转失败，退回 redirectTo', err)
          wx.redirectTo({ url })
        }
      })
    }
  })
}

/**
 * 校验当前账号身份是否满足页面要求；不满足则弹窗并跳转。
 * @param {'buyer'|'seller'} required 页面要求的身份
 * @param {{redirect?: string, message?: string}} [options]
 * @returns {Promise<boolean>} true 放行；false 已被拦截（调用方不要继续加载数据）
 */
function guardRole(required, options) {
  return getVerifiedRole().then((role) => {
    if (role === required) return true
    denyToHome(role, options)
    return false
  })
}

/**
 * 包装 Page 配置，在生命周期里插入身份守卫。
 *
 * 用法：Page(guardPage(ROLE.BUYER, { onLoad() {...}, ... }))
 *
 * 守卫未放行时页面自己的 onLoad / onShow / 下拉刷新 / 触底加载全部不执行，
 * 被拦截的页面不会发出任何数据请求。
 *
 * @param {'buyer'|'seller'} required
 * @param {Object} config 原本传给 Page 的配置对象（会被就地修改后返回）
 */
function guardPage(required, config) {
  const originOnLoad = config.onLoad
  const originOnShow = config.onShow
  const originOnPullDownRefresh = config.onPullDownRefresh
  const originOnReachBottom = config.onReachBottom

  config.onLoad = function (options) {
    this.__roleAllowed = false
    this.__roleShowFired = false

    guardRole(required).then((ok) => {
      if (!ok) return // 已弹窗 + 跳转，页面保持空白，不加载任何数据
      this.__roleAllowed = true

      if (originOnLoad) originOnLoad.call(this, options)

      // onShow 在 onLoad 之后同步触发，首次会被守卫拦下。
      // 只靠 onShow 加载数据的页面（购物车、个人中心、数据概览）必须在这里补一次，
      // 否则守卫一放行页面就是空白。
      if (this.__roleShowFired && originOnShow) originOnShow.call(this)
    })
  }

  config.onShow = function () {
    this.__roleShowFired = true
    // 未放行：首次是异步校验还没回来，之后是已判定无权访问，两种都不执行
    if (!this.__roleAllowed) return
    if (originOnShow) originOnShow.call(this)
  }

  // 被拦截的页面不允许通过下拉刷新 / 触底绕过守卫去拉数据
  if (originOnPullDownRefresh) {
    config.onPullDownRefresh = function () {
      if (!this.__roleAllowed) return
      originOnPullDownRefresh.call(this)
    }
  }

  if (originOnReachBottom) {
    config.onReachBottom = function () {
      if (!this.__roleAllowed) return
      originOnReachBottom.call(this)
    }
  }

  return config
}

/**
 * 清空身份缓存，强制下一次守卫重新向 login 云函数确认身份。
 *
 * ⚠️ 两个缓存都要清。只清 verifiedRole 的话，一个**在途**的 login 请求回来后会
 * 把旧角色重新写进 verifiedRole —— 症状是「偶发认错身份」，这种间歇性 bug 极难复现。
 *
 * 必须复位的时机（凡是身份可能变化的入口）：
 *   - 登录页 密码登录 / 注册 成功
 *   - 登录页 微信一键登录 成功
 *   - 买家端个人中心 退出登录
 *   - 商家端数据概览 退出登录
 * 直接调 applyLoginResult() / logout() 会自动带上这次复位，优先用它们。
 */
function resetVerifiedRole() {
  verifiedRole = ''
  pendingRole = null
}

/**
 * 登录成功后的统一落地：复位身份缓存 + 写入 globalData。
 *
 * 抽成唯一出口，是为了让「身份变了」这件事只有一处实现 —— 将来新增登录方式时
 * 不会漏掉缓存复位（漏掉的表现就是切账号后进不去自己的端，被守卫弹回来）。
 *
 * 顺手把 verifiedRole 也填上：这个值是 login / loginByPwd / registerByPwd 刚在
 * 服务端给出的结论，直接采信既安全又省掉落地后第一个页面的一次 login 往返。
 *
 * @param {{role?: string, openid?: string, userInfo?: Object}|null} result 云函数返回值
 * @returns {{role: string, openid: string, userInfo: Object|null}} 归一化后的身份
 */
function applyLoginResult(result) {
  resetVerifiedRole()

  const data = result || {}
  // 认不出的 role 一律按买家处理：宁可把商家拦在商家端外面，也不能让买家进了商家端
  const role = data.role === ROLE.SELLER ? ROLE.SELLER : ROLE.BUYER
  const openid = data.openid || ''
  const userInfo = data.userInfo || null

  const app = getApp()
  if (app) {
    app.globalData.openid = openid
    app.globalData.role = role
    app.globalData.userInfo = userInfo
  }

  verifiedRole = role

  return { role, openid, userInfo }
}

/**
 * 退出登录：清掉身份缓存与 globalData，回登录页。
 *
 * 两端共用一份实现，避免各自写一遍时漏掉 openid ——
 * 购物车页直接读 globalData.openid，漏清的话退出后会看到上一个账号的购物车。
 *
 * **不解绑服务端的 openid**：解绑会让微信一键登录当场又新建一个买家账号，
 * 而「最后登录的账号持有 openid」正是两套登录能共存的原因，见文件头注释。
 */
function logout() {
  resetVerifiedRole()

  const app = getApp()
  if (app) {
    app.globalData.openid = ''
    app.globalData.role = ''
    app.globalData.userInfo = null
  }

  wx.reLaunch({ url: LOGIN_PATH })
}

module.exports = {
  getVerifiedRole,
  guardRole,
  guardPage,
  resetVerifiedRole,
  applyLoginResult,
  logout
}
