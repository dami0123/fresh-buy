// cloudfunctions/migrateCart —— 开发期一次性脚本：把购物车归属从 openid 迁到 users._id
//
// 背景：cart.userId 原来存 openid，而 openid 会被账号密码登录的 bindOpenip
// 在账号之间转移（一个微信身份只有一个 openid）。经营归属统一改成 users._id 后，
// 历史购物车行必须迁一次，否则：
//   - 前端按 users._id 查不到老条目的购物车（看起来像「购物车被清空了」）；
//   - 云函数里的兼容分支会长期留着，属于技术债。
//
// 用法：以**需要迁移的账号**登录小程序后，在云开发控制台「云端测试」调用本函数
// （无入参）。它只迁移调用者自己的购物车，不会碰别人的数据。
//
// ⚠️ 开发期脚本，上线前随本函数一起删除。
const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const users = db.collection('users')
const carts = db.collection('cart')

exports.main = async () => {
  const { OPENID } = cloud.getWXContext()

  if (!OPENID) {
    return { code: -1, msg: '身份获取失败：请在开发者工具/小程序端调用，不要用云端测试的默认身份' }
  }

  try {
    const accountRes = await users.where({ openid: OPENID }).limit(1).get()
    const account = accountRes.data[0]
    if (!account) {
      return { code: -1, msg: '未找到当前 openid 对应的账号' }
    }

    // 只改「userId 仍是 openid」的行；已经是 _id 的行不会被匹配到，可重复执行
    const res = await carts.where({ userId: OPENID }).update({
      data: { userId: account._id, updateTime: new Date() }
    })

    const updated = (res.stats && res.stats.updated) || 0

    console.log('[migrateCart] 迁移完成', {
      openid: OPENID.slice(0, 6) + '***',
      accountId: account._id,
      updated
    })

    return {
      code: 0,
      msg: `已迁移 ${updated} 条购物车归属`,
      updated,
      accountId: account._id
    }
  } catch (err) {
    console.error('[migrateCart] 迁移失败', err)
    return { code: -1, msg: '迁移失败，请查看云函数日志' }
  }
}
