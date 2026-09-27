// cloudfunctions/registerByPwd —— 用户名密码注册
//
// 与微信一键登录（cloudfunctions/login）并行的一套登录方式：login 按 OPENID 认人，
// 本函数按用户名认人。两条路最终都落到同一条 users 文档，所以登录成功后都要
// **把当前 openid 绑定到该账号**（见 bindOpenid），这样既有的 login 云函数、
// utils/auth.js 的身份守卫、以及所有既有云函数的鉴权代码都不必改动，
// 前端也无法伪造身份。
//
// 密码用 bcrypt 哈希后存 users.passwordHash，**永不返回前端**（见 sanitizeUser）。
// 依赖 bcryptjs 而非 bcrypt：前者是纯 JS 实现，无需 node-gyp 原生编译，
// 而本项目用「上传并部署：云端安装依赖」，原生模块在云端容器里经常编译失败。
// 算法仍是标准 bcrypt，两者哈希互通。
const cloud = require('wx-server-sdk')
const bcrypt = require('bcryptjs')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const _ = db.command
const users = db.collection('users')

/**
 * 用户名只校验长度（3-20 位），**不限制字符集**，允许中文。
 *
 * 不用 /^.{3,20}$/ 这类正则：长度比较更直白，也避开 `.` 不匹配换行带来的边界行为。
 *
 * ⚠️ 查重安全**不依赖**字符集白名单，而是依赖 main() 里的 trim().toLowerCase() 归一化 ——
 *    大小写与首尾空白的变体会被归一化成同一个值再去查重，
 *    所以放开字符集并不会让「同名账号注册两次」变得更容易。
 *
 * ⚠️ 登录侧 loginByPwd 用同样的 trim().toLowerCase() 规范化，且**不校验字符集**，
 *    两边口径一致，因此中文用户名注册后能正常登录。
 */
const USERNAME_MIN = 3
const USERNAME_MAX = 20
const PWD_MIN = 6
/**
 * 密码上限 32 位不是随意定的：bcrypt 在 72 **字节**处静默截断输入，
 * 放开上限会让两个不同的长密码算出同一个哈希，等于悄悄放宽了密码强度。
 */
const PWD_MAX = 32
const BCRYPT_ROUNDS = 10
const ROLES = ['buyer', 'seller']

/**
 * 剔除敏感字段后再返回给前端。
 *
 * login 云函数原本把整条用户文档当 userInfo 返回，utils/auth.js 与 pages/index
 * 会把它塞进 globalData，所以带 passwordHash 的文档一旦原样返回，
 * 密码哈希就落到了客户端。三个函数（login / loginByPwd / registerByPwd）都要过这一道。
 *
 * 用 JS 里删字段而不是数据库的 .field() 投影：投影写法容易连 _id / address 一起剔掉，
 * 而 order-confirm 页依赖 userInfo.address 做地址预填。
 *
 * 字段名取 passwordHash 而非 password，这样将来某处写错 delete user.password
 * 会立刻暴露成可见的 bug，而不是静默失效。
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
  const { OPENID, APPID, UNIONID } = cloud.getWXContext()

  // 统一小写并去空白：否则 Alice / alice / 'alice ' 会被当成三个不同的用户名
  const username = String(event.username || '').trim().toLowerCase()
  const password = String(event.password || '')
  const role = ROLES.indexOf(event.role) !== -1 ? event.role : ''

  // ---- 参数校验 ----
  // 只校验长度，不校验字符集（允许中文）。空用户名会因 length 0 < 3 被这一条拦下
  if (username.length < USERNAME_MIN || username.length > USERNAME_MAX) {
    return { code: -1, msg: `用户名长度需要${USERNAME_MIN}-${USERNAME_MAX}位` }
  }
  if (password.length < PWD_MIN || password.length > PWD_MAX) {
    return { code: -1, msg: `密码长度需为 ${PWD_MIN}-${PWD_MAX} 位` }
  }
  if (!role) {
    return { code: -1, msg: '请选择身份' }
  }

  try {
    // ---- 用户名查重 ----
    // 云数据库没有唯一索引，这里是「先查后写」，并发下理论上同名的两次注册都可能通过。
    // 更严格的写法是把用户名当 _id 存进一个独立集合（_id 天然唯一），但那要求部署前
    // 先在控制台手工建集合，给部署加了一道隐形门槛，本项目不值当。
    const dupRes = await users.where({ username }).limit(1).get()
    if (dupRes.data.length > 0) {
      return { code: -1, msg: '该用户名已被注册' }
    }

    const now = new Date()
    const passwordHash = bcrypt.hashSync(password, BCRYPT_ROUNDS)

    // ---- 落在哪条文档上 ----
    // 关键：pages/index 冷启动会先调 login，而 login 对陌生 openid **自动建档**
    // 一条 role:'buyer' 的买家记录。用户随后点进登录页注册时，这条记录已经存在了。
    // 此时必须**原地升级**它，而不是新建 —— 否则那条自动建档的记录会被永久孤立
    // （openid 被清空、没有用户名、再也登不进去），连带丢掉里面已保存的收货地址。
    const mineRes = await users.where({ openid: OPENID }).limit(1).get()
    const existing = mineRes.data[0]

    let targetId = ''
    let targetUser = null

    if (existing && !existing.username) {
      // 原地升级：openid 已在本文档上，update 只补字段，_id 与 address 都保住
      await users.doc(existing._id).update({
        data: { username, passwordHash, role, updateTime: now }
      })
      targetId = existing._id
      targetUser = { ...existing, username, passwordHash, role, updateTime: now }
    } else {
      // existing 存在但已有 username：那是别人的账号还占着这个 openid，只能新建
      const newUser = {
        openid: OPENID,
        appid: APPID,
        unionid: UNIONID || '',
        username,
        passwordHash,
        role,
        phone: '',
        avatar: '',
        createTime: now,
        updateTime: now
      }
      const addRes = await users.add({ data: newUser })
      targetId = addRes._id
      targetUser = { ...newUser, _id: addRes._id }
    }

    await bindOpenid(targetId, OPENID)

    // 返回结构与 login 云函数完全一致，前端两条登录路径才能共用同一段处理代码
    return {
      code: 0,
      msg: '注册成功',
      openid: OPENID,
      role,
      userInfo: sanitizeUser(targetUser)
    }
  } catch (err) {
    console.error('[registerByPwd] 注册失败', err)
    return { code: -1, msg: '注册失败，请稍后重试' }
  }
}
