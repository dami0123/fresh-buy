// cloudfunctions/loginByPwd —— 用户名密码登录
//
// 与微信一键登录（cloudfunctions/login）并行的一套登录方式：login 按 OPENID 认人，
// 本函数按用户名认人。登录成功后把当前 openid 绑定到该账号（见 bindOpenid），
// 于是既有的 login 云函数、utils/auth.js 的身份守卫、以及所有既有云函数的鉴权代码
// 都不必改动，前端也无法伪造身份。
//
// 返回结构与 login 云函数完全一致（{ code, openid, role, userInfo }），
// 前端两条登录路径才能共用同一段处理代码。
const cloud = require('wx-server-sdk')
const bcrypt = require('bcryptjs')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const _ = db.command
const users = db.collection('users')

const ROLES = ['buyer', 'seller']

/** 身份中文文案，用于拼出「请选择「商家」身份登录」这种能直接照着改的提示 */
const ROLE_TEXT = {
  buyer: '买家',
  seller: '商家'
}

/**
 * 用户不存在与密码错误必须返回**同一条文案**，否则等于给攻击者一个
 * 「这个用户名存在」的探测接口。
 */
const AUTH_FAIL_MSG = '用户名或密码错误'

/**
 * 剔除敏感字段后再返回给前端。
 *
 * login 云函数原本把整条用户文档当 userInfo 返回，utils/auth.js 与 pages/index
 * 会把它塞进 globalData，所以带 passwordHash 的文档一旦原样返回，
 * 密码哈希就落到了客户端。三个函数（login / loginByPwd / registerByPwd）都要过这一道。
 *
 * 用 JS 里删字段而不是数据库的 .field() 投影：投影写法容易连 _id / address 一起剔掉，
 * 而 order-confirm 页依赖 userInfo.address 做地址预填。
 */
function sanitizeUser(user) {
  if (!user) return null
  const safe = { ...user }
  delete safe.passwordHash
  return safe
}

/**
 * 把当前微信会话的 openid 绑定到指定账号。
 *
 * ⚠️ 必须先清后设，顺序不能反：先清保证 login 云函数的 where({ openid }).limit(1)
 * 在任何瞬间都不会同时命中两条文档。反过来（先设后清）会让 login 按插入顺序
 * 挑到错的那条，症状是**随机返回错误角色**，极难排查。
 *
 * ⚠️ 本段代码在 registerByPwd 与 loginByPwd 中必须**逐字一致**
 * （云函数目录相互独立，无法共享模块，只能靠注释约束）。
 */
async function bindOpenid(targetId, OPENID) {
  await users.where({ openid: OPENID, _id: _.neq(targetId) }).update({ data: { openid: '' } })
  await users.doc(targetId).update({ data: { openid: OPENID } })
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext()

  // 与注册侧一致地规范化：注册时统一小写去空白，登录不这么做就会出现
  // 「注册成功却登不进去」
  const username = String(event.username || '').trim().toLowerCase()
  const password = String(event.password || '')
  const role = ROLES.indexOf(event.role) !== -1 ? event.role : ''

  // ---- 参数校验 ----
  if (!username || !password) {
    return { code: -1, msg: '请输入用户名和密码' }
  }
  if (!role) {
    return { code: -1, msg: '请选择身份' }
  }

  try {
    const userRes = await users.where({ username }).limit(1).get()
    const user = userRes.data[0]

    // 没有 passwordHash 的文档（微信一键登录自动建档、且从未设过密码）走同一条失败文案，
    // 不额外暴露「这个用户名是微信账号」这一信息
    if (!user || !user.passwordHash) {
      return { code: -1, msg: AUTH_FAIL_MSG }
    }
    if (!bcrypt.compareSync(password, user.passwordHash)) {
      return { code: -1, msg: AUTH_FAIL_MSG }
    }

    // ---- 身份校验 ----
    // 账号的真实角色以数据库为准，**绝不**把前端传来的 role 写进 users.role
    // —— 那是自助提权。这里只是拿它跟真实角色比对，让登录页的身份选择器有意义：
    // 选错了就明确告诉用户该选哪个，而不是默默放进去。
    if (user.role !== role) {
      const actual = ROLE_TEXT[user.role] || user.role
      return { code: -1, msg: `该账号是${actual}账号，请选择「${actual}」身份登录` }
    }

    await bindOpenid(user._id, OPENID)

    return {
      code: 0,
      msg: '登录成功',
      openid: OPENID,
      role: user.role,
      userInfo: sanitizeUser({ ...user, openid: OPENID })
    }
  } catch (err) {
    console.error('[loginByPwd] 登录失败', err)
    return { code: -1, msg: '登录失败，请稍后重试' }
  }
}
