// cloudfunctions/removeCart —— 删除购物车条目（单条或批量）
// 批量模式供下单成功后清空已下单的条目使用。
// 删除条件同时限定 _id 与 userId，避免越权删除他人购物车。
const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const _ = db.command
const carts = db.collection('cart')
const users = db.collection('users')

const MAX_BATCH = 20 // 与 createOrder 的单笔订单商品种类上限保持一致

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext()

  // 兼容两种入参：单条 cartId、批量 cartIds
  const ids = []
  if (event.cartId) ids.push(event.cartId)
  if (Array.isArray(event.cartIds)) ids.push(...event.cartIds)

  const uniqIds = [...new Set(ids.filter(Boolean))]

  if (uniqIds.length === 0) {
    return { code: -1, msg: '缺少购物车条目参数' }
  }
  if (uniqIds.length > MAX_BATCH) {
    return { code: -1, msg: `单次最多删除 ${MAX_BATCH} 条` }
  }

  try {
    /*
      归属键优先 users._id（openid 会随账号密码登录在账号之间转移，当归属键会串号）。
      历史购物车行的 userId 还存着 openid，所以两种取值都要认 —— 只认一种的话，
      另一半条目的删除会静默失效（前端提示已删除，刷新一次条目又回来了）。

      做法是「先按 _id 取出 → 按归属过滤 → 再按获准的 _id 删除」：
      虽然多一次查询，但归属判断看得见、也好排查。
    */
    const accountRes = await users.where({ openid: OPENID }).limit(1).get()
    const account = accountRes.data[0]
    if (!account) {
      return { code: -1, msg: '账号信息缺失，请重新登录后再试' }
    }

    const foundRes = await carts.where({ _id: _.in(uniqIds) }).get()
    const ownedIds = (foundRes.data || [])
      .filter((row) => row.userId === account._id || row.userId === OPENID || row._openid === OPENID)
      .map((row) => row._id)

    if (ownedIds.length === 0) {
      return { code: 0, msg: '条目不存在或无权删除', removed: 0 }
    }

    const res = await carts.where({ _id: _.in(ownedIds) }).remove()

    const removed = (res.stats && res.stats.removed) || 0

    return {
      code: 0,
      msg: removed > 0 ? '已删除' : '条目不存在或无权删除',
      removed
    }
  } catch (err) {
    console.error('[removeCart] 删除失败', err)
    return { code: -1, msg: '删除失败，请稍后重试' }
  }
}
