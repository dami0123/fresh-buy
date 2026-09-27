// cloudfunctions/getSellerOrders —— 商家端订单查询（只返回自己的订单）
//
// 为什么不走前端直查：orders 集合若配置为「所有人可读」，任何买家都能读到全部订单
// （CLAUDE.md 早就把这个标记为安全缺陷）。用云函数查询可以强制用 getWXContext()
// 拿到的可信 OPENID 在服务端推导 sellerId 过滤 —— **sellerId 永远不由前端传入**。
//
// 两种模式（用是否传 orderId 区分），与 getMyOrders 的写法对齐：
//   1. 传 orderId   -> 返回单条订单（商家端订单详情 / 发货页的历史信息），并校验归属
//   2. 不传 orderId -> 按状态分页返回列表，status 省略或传 -1 表示全部
//
// 两个模式都覆盖了商家端此前「前端直查 orders.doc(id)」的漏洞：那种写法没有任何
// 归属校验，商家只要猜到订单 id 就能看到别人的订单。
const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const _ = db.command
const users = db.collection('users')
const orders = db.collection('orders')

const MAX_PAGE_SIZE = 20 // 单次请求上限，防止被恶意拉取全表

/**
 * 解析调用者的商家身份。
 *
 * sellerId 取 users._id 而不是 openid：openid 是「当前会话绑定」的，会被
 * loginByPwd / registerByPwd 改绑到别的微信号上，_id 才是稳定的账号标识。
 *
 * ⚠️ 本段在三个 getSeller* 云函数中必须保持一致（云函数目录相互独立，无法共享模块）。
 *
 * @returns {Promise<{ok: boolean, code?: number, msg?: string, sellerId?: string}>}
 */
async function resolveSeller(OPENID) {
  const userRes = await users.where({ openid: OPENID }).limit(1).get()
  const user = userRes.data[0]

  if (!user) {
    return { ok: false, code: -1, msg: '账号未登录，请重新进入小程序' }
  }
  if (user.role !== 'seller') {
    return { ok: false, code: -2, msg: '无权限操作，仅商家可查看' }
  }
  return { ok: true, sellerId: user._id }
}

/**
 * 归属过滤：自己的订单 + 改造前的旧订单。
 *
 * ⚠️ { sellerId: '' } **匹配不到字段不存在的记录**，必须用 _.exists(false)。
 * 改造前下的订单都没有这个字段，少写一项它们就会从商家端消失、永远发不出去。
 *
 * ⚠️ 字段级 _.or 里只能放**查询指令**，不能放裸值，所以要用 _.eq() 包一层。
 * 用字段级形式而非顶层 _.or([{...}, {...}])：后者必须是整个 where，
 * 一旦要叠加 status 就得再包一层顶层 _.and，多一处语法面。
 *
 * 每次调用都新建指令对象，不复用同一个 command（同 getMyOrders 里「分开写」的注释）。
 */
function sellerScope(sellerId) {
  return _.or([
    _.eq(sellerId),
    _.eq(''),
    _.exists(false)
  ])
}

/**
 * 单条订单的归属校验。
 *
 * 口径与列表的过滤条件刻意保持一致：sellerId 非空且不是自己才算越权，
 * 空串 / 字段不存在（旧订单）一律放行。两处口径不一致的话，会出现
 * 「列表里看得到、点进去说无权查看」这种自相矛盾的界面。
 */
function canAccess(order, sellerId) {
  const owner = order && order.sellerId
  if (owner === undefined || owner === null || owner === '') return true
  return owner === sellerId
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext()
  const { orderId } = event || {}

  try {
    const seller = await resolveSeller(OPENID)
    if (!seller.ok) {
      return { code: seller.code, msg: seller.msg, list: [], total: 0, hasMore: false }
    }

    // ---- 模式一：单条查询 ----
    if (orderId) {
      const res = await orders.doc(orderId).get().catch(() => null)
      if (!res || !res.data) {
        return { code: -1, msg: '订单不存在' }
      }
      if (!canAccess(res.data, seller.sellerId)) {
        return { code: -2, msg: '无权查看该订单' }
      }
      return { code: 0, order: res.data }
    }

    // ---- 模式二：分页列表 ----
    const pageSize = Math.min(Math.max(Number(event.pageSize) || 10, 1), MAX_PAGE_SIZE)
    const page = Math.max(Number(event.page) || 1, 1)
    const status = Number(event.status)

    // status 为 -1、NaN 或未传时表示「全部」，不加状态条件
    const where = { sellerId: sellerScope(seller.sellerId) }
    if (Number.isFinite(status) && status >= 0) {
      where.status = status // 与 sellerId 是隐式 AND，不需要顶层 _.and
    }

    const [listRes, countRes] = await Promise.all([
      orders
        .where(where)
        .orderBy('createTime', 'desc')
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .get(),
      orders.where(where).count()
    ])

    const total = countRes.total

    return {
      code: 0,
      list: listRes.data,
      total,
      page,
      pageSize,
      hasMore: page * pageSize < total
    }
  } catch (err) {
    console.error('[getSellerOrders] 查询失败', err)
    return {
      code: -1,
      msg: '订单加载失败，请稍后重试',
      list: [],
      total: 0,
      hasMore: false
    }
  }
}
