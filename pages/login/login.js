// pages/login/login.js —— 登录 / 注册（账号密码 + 微信快捷登录）
//
// 两套登录方式并存，都收敛在本页：
//   账号密码   —— loginByPwd（登录）/ registerByPwd（注册），按用户名认人，
//                 身份由上方选择器决定
//   微信快捷登录 —— login，按 openid 认人，身份由所点的按钮决定
//                 （原启动页的「进入用户端 / 进入商家端」移入到此，文案改为带身份）
//
// 两条路径的**共同点**：云函数成功时都会把当前 openid 绑定到目标账号，
// 所以前端只需要一个统一的落地点 applyLoginResult()，不必区分用户是怎么登进来的。
//
// ⚠️ 本页不能包 guardPage（见 utils/auth.js）：它是身份的入口，包上之后
// 任何身份都会被守卫弹走，形成无限循环。
const { HOME_PATH, ROLE } = require('../../utils/constant')
const { applyLoginResult } = require('../../utils/auth')
const { saveSession } = require('../../utils/session')

/** 身份选项：与云函数的 role 取值严格对齐 */
const ROLE_OPTIONS = [
  { value: ROLE.BUYER, label: '买家', desc: '逛商城 · 下单' },
  { value: ROLE.SELLER, label: '商家', desc: '管商品 · 发货' }
]

/**
 * 微信快捷登录按钮：一个身份一个按钮。
 *
 * 用数组而不是在 wxml 里写死两个 <button>，是为了让 value 直接取自 ROLE 常量 ——
 * 写死字符串就等于把 buyer/seller 这两个值抄了一遍，将来改动容易漏。
 */
const WX_OPTIONS = [
  { value: ROLE.BUYER, text: '微信快捷登录-买家' },
  { value: ROLE.SELLER, text: '微信快捷登录-商家' }
]

/** 身份的中文文案（仅用于身份不符的弹窗提示） */
const ROLE_TEXT = {
  [ROLE.BUYER]: '买家',
  [ROLE.SELLER]: '商家'
}

/**
 * 密码规则：不少于 6 位，且必须**同时**包含英文字母与数字。
 * 不再限制符号种类、大小写，也不设长度上限。
 *
 * 只在前端做「尽早提示」，真正的判定仍在云函数里（前端可被绕过）。
 * ⚠️ 云函数 registerByPwd 目前仍是「6-32 位」且用户名需匹配 ^[a-zA-Z0-9_]{3,20}$，
 *    本页放宽前端校验**不会**放宽服务端：超长密码或非法用户名仍会被云函数拒绝，
 *    只是错误提示由云函数返回、经 handleResult 显示在同一处 error 文案里。
 */
const PWD_MIN = 6
const LETTER_RE = /[a-zA-Z]/
const DIGIT_RE = /\d/

/** 密码规则：校验失败时展示的完整句子 */
const PWD_RULE_TEXT = `密码至少 ${PWD_MIN} 位，且需同时包含字母和数字`

/**
 * 同一规则的短提示，用于输入框 placeholder。
 * 不直接复用上面那句：整句在输入框里会被右侧的「显示」按钮挤到截断，
 * 两句话描述的是同一条规则，只是长短不同，不会产生第二种口径。
 */
const PWD_HINT_TEXT = `至少 ${PWD_MIN} 位，含字母和数字`

/** 登录 / 注册成功后停留多久再跳转，让用户看清 toast（跳转后本页即被销毁） */
const REDIRECT_DELAY = 600

Page({
  data: {
    mode: 'login',      // 'login' | 'register'
    role: ROLE.BUYER,
    roleOptions: ROLE_OPTIONS,
    wxOptions: WX_OPTIONS,
    username: '',
    password: '',
    password2: '',
    pwdHintText: PWD_HINT_TEXT,
    // 每个密码框各自的明/密文状态。用对象而不是两个变量：
    // 切换按钮只靠 data-field 区分目标，一个 onTogglePwd 就够，不必按字段写两遍
    showPwd: { password: false, password2: false },
    submitting: false,     // 账号密码提交中
    wxLoadingRole: '',     // 正在登录的微信按钮身份，空串表示没有在登录中
    error: ''
  },

  /** 输入框统一处理：data-field 指定写入哪个字段；一有输入就清掉上一次的错误提示 */
  onInput(e) {
    const field = e.currentTarget.dataset.field
    if (!field) return
    this.setData({ [field]: e.detail.value, error: '' })
  },

  /**
   * 切换密码框的明文 / 密文显示。
   *
   * data-field 指定操作哪个密码框，两个框各自独立 —— 注册时想核对两遍输入是否
   * 一致，逐个切换比一处切换影响全部更符合预期。
   *
   * 用 setData 的路径写法 'showPwd.password' 而不是整体替换 showPwd 对象：
   * 只改一个键，避免把另一个框的状态一起写回去。
   */
  onTogglePwd(e) {
    const field = e.currentTarget.dataset.field
    if (!field) return
    this.setData({ [`showPwd.${field}`]: !this.data.showPwd[field] })
  },

  /** 切换登录 / 注册。清空密码，避免把登录密码顺手当成注册密码提交 */
  onModeTap(e) {
    const mode = e.currentTarget.dataset.mode
    if (mode === this.data.mode) return
    this.setData({ mode, password: '', password2: '', error: '' })
  },

  /** 切换身份 */
  onRoleTap(e) {
    const role = e.currentTarget.dataset.role
    if (role === this.data.role) return
    this.setData({ role, error: '' })
  },

  /** 提交账号密码（登录或注册） */
  onSubmit() {
    if (this.data.submitting) return

    const { mode, role } = this.data
    // 用户名统一小写去空白，与云函数侧的规范化保持一致，
    // 否则「注册时写了 Alice、登录时写 alice」会被当成两个账号
    const username = String(this.data.username || '').trim().toLowerCase()
    const password = String(this.data.password || '')
    const isRegister = mode === 'register'

    // ---- 前端预校验：只为尽早给提示，真正的校验在云函数里（前端可被绕过）----
    // 用户名只查非空：具体格式（3-20 位字母数字下划线）由云函数负责，
    // 这里不再复刻一遍规则，避免前后端两套口径各说各话。
    if (!username) {
      this.setData({ error: '请输入用户名' })
      return
    }
    // 长度不足 6 位时这条也覆盖了「密码为空」的情况，无需再单独判空
    if (password.length < PWD_MIN || !LETTER_RE.test(password) || !DIGIT_RE.test(password)) {
      this.setData({ error: PWD_RULE_TEXT })
      return
    }
    if (isRegister && password !== this.data.password2) {
      this.setData({ error: '两次输入的密码不一致' })
      return
    }

    this.setData({ submitting: true, error: '' })

    wx.cloud.callFunction({
      name: isRegister ? 'registerByPwd' : 'loginByPwd',
      data: { username, password, role },
      success: (res) => this.handleResult(res.result, isRegister ? '注册成功' : '登录成功'),
      fail: (err) => {
        console.error('[FreshBuy] 调用账号密码登录云函数失败', err)
        this.setData({
          error: '无法连接云环境，请确认 registerByPwd / loginByPwd 云函数已部署'
        })
      },
      complete: () => this.setData({ submitting: false })
    })
  },

  /**
   * 微信快捷登录：按 openid 认人，身份由所点的按钮决定。
   *
   * 这条路径**不看**上方的身份选择器 —— 上方的 role 只服务于账号密码表单。
   * 按钮带上了身份，用户就有了明确预期，因此这里要校验「预期」与「账号实际身份」
   * 是否一致，不一致就提示（见 showRoleMismatch），不能让按钮文案说谎。
   *
   * 注意：前端传出去的 role 只是用户的意图，**判定一律以 login 返回的 role 为准**，
   * 服务端才是可信来源（CLAUDE.md「不得信任前端传入的 role」）。
   */
  onWxLogin(e) {
    if (this.data.wxLoadingRole) return

    const clicked = e.currentTarget.dataset.role
    const role = clicked === ROLE.SELLER ? ROLE.SELLER : ROLE.BUYER

    this.setData({ wxLoadingRole: role, error: '' })

    wx.cloud.callFunction({
      name: 'login',
      success: (res) => {
        const result = res.result || {}
        if (!result.openid) {
          this.setData({ error: '登录失败：云函数未返回 openid' })
          return
        }

        // 认不出的 role 一律按买家处理，与 utils/auth.js 的 getVerifiedRole 口径一致
        const actual = result.role === ROLE.SELLER ? ROLE.SELLER : ROLE.BUYER
        if (actual !== role) {
          this.showRoleMismatch(actual)
          return
        }

        this.handleResult(result, '登录成功')
      },
      fail: (err) => {
        console.error('[FreshBuy] 调用 login 云函数失败', err)
        this.setData({
          error: '无法连接云环境，请检查 app.js 中的 env 配置与 login 云函数是否已部署'
        })
      },
      complete: () => this.setData({ wxLoadingRole: '' })
    })
  },

  /**
   * 微信号已绑定的身份与所点按钮不符：弹窗说明，**留在本页不跳转**。
   *
   * 为什么不跳转：跳过去就等于按钮文案在说谎（点「商家」却进了买家端），
   * 那正是本次要消除的混淆。用户看到提示后点另一个按钮即可，成本很低。
   *
   * 为什么用弹窗而不是只写一行 error 文案：下方两个按钮是并排的，
   * 用户点错时需要明确被告知该点哪一个，弹窗比卡片底部的小字更容易被看到。
   *
   * @param {'buyer'|'seller'} actual 服务端给出的实际身份（已归一化，不会是空值）
   */
  showRoleMismatch(actual) {
    const actualText = ROLE_TEXT[actual]
    wx.showModal({
      title: '微信号身份不符',
      content: `该微信号是${actualText}账号，请选择「微信快捷登录-${actualText}」`,
      showCancel: false,
      confirmText: '知道了'
    })
  },

  /**
   * 登录成功后的统一落地。
   *
   * 关键：走 applyLoginResult() 而不是自己写 globalData —— 它会**复位**
   * utils/auth.js 里模块级的身份缓存。那个缓存不会因为换账号而自动失效，
   * 漏掉复位的表现就是「切账号后进不去自己的端，被守卫弹回来」。
   *
   * @param {Object} result 云函数返回值，结构与 login 一致：{code, openid, role, userInfo}
   * @param {string} successText 成功后的 toast 文案
   */
  handleResult(result, successText) {
    const data = result || {}
    if (data.code !== 0) {
      this.setData({ error: data.msg || '操作失败，请稍后重试' })
      return
    }

    const { role } = applyLoginResult(data)
    const url = HOME_PATH[role] || HOME_PATH[ROLE.BUYER]

    // 会话持久化：买家写、商家清（实现与有效期校验统一在 utils/session.js）
    saveSession(role)

    wx.showToast({ title: successText, icon: 'success' })
    // 等 toast 显示出来再跳：reLaunch 会销毁本页，立刻跳会盖掉提示。
    // 跳转用 reLaunch（不是 redirectTo）是为了清空页面栈，
    // 否则用户按返回键会滑回登录页。
    setTimeout(() => {
      wx.reLaunch({
        url,
        fail: (err) => {
          console.error('[FreshBuy] 登录后跳转失败', err)
          this.setData({ error: '跳转失败，请确认分包页面已配置在 app.json 中' })
        }
      })
    }, REDIRECT_DELAY)
  }
})
