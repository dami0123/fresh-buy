// cloudfunctions/getSellerOrders —— 商家订单查询（只返回本店订单）
//
// 替代 sub-seller/pages/order-manage 原先的**前端直查** orders：
// 那种写法没有任何归属过滤，任何登录用户（包括买家）都读得到全平台的订单。
//
// 两处过滤都在服务端完成：
//   1. 身份：users.role === 'seller'（不信任前端传入的 role）
//   2. 归属：orders.sellerId === 调用者的 **users._id**
// 归属键用 users._id 不用 openid —— openid 会随账号密码登录在账号之间转移。
//
// 两种模式：
//   列表模式（默认）—— { code, list, hasMore }，支持 status / keyword / 日期筛选
//   角标模式（counts: true）—— { code, counts }，一次拿齐 6 个状态的订单数
//   单条模式（传 orderId）—— { code, order }，供 ship 页与售后详情页加载
//
// ⚠️ 归属条件带「老数据兼容」，见下方 ownerVariants 的说明。
const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const _ = db.command
const orders = db.collection('orders')
const users = db.collection('users')

/** 单次请求上限，防止被恶意拉取全表 */
const MAX_PAGE_SIZE = 20

/** 合法订单状态：1-6。0 已废弃永不写入，见 CLAUDE.md「订单状态机」 */
const VALID_STATUS = [1, 2, 3, 4, 5, 6]

/** 转义正则元字符，避免把订单号里的字符当成模式语法 */
function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 懒执行订单超时兜底。
 *
 * 背景：部分环境的云开发控制台没有「定时触发器」入口，orderTimeout 无法按点触发。
 * 这里把兜底挂到「订单列表第一页」这个高频入口上：
 *   - 每个云函数实例最多每 30 分钟触发一次（模块级变量，随实例回收重置）；
 *   - orderTimeout 内部全是条件更新，重复执行是安全的；
 *   - 只有第一页的请求会触发，翻页/筛选不会额外增加延迟。
 *
 * 注意必须 await：云函数返回后容器可能立刻被冻结，fire-and-forget 的调用会丢。
 * 代价是「每实例每 30 分钟的第一个列表请求」多等最多 3 秒（orderTimeout 的超时时间）。
 */
const TIMEOUT_SWEEP_INTERVAL = 30 * 60 * 1000
let lastTimeoutSweepAt = 0

async function maybeRunTimeoutSweep() {
  const now = Date.now()
  if (now - lastTimeoutSweepAt < TIMEOUT_SWEEP_INTERVAL) return
  lastTimeoutSweepAt = now

  try {
    const res = await cloud.callFunction({ name: 'orderTimeout' })
    console.log('[getSellerOrders] 懒执行超时清理完成', res && res.result)
  } catch (err) {
    console.warn('[getSellerOrders] 懒执行超时清理失败（不影响本次列表）', err)
  }
}

/** 日志脱敏：openid 只留前 6 后 4 */
function maskOpenid(openid) {
  const value = String(openid || '')
  if (value.length <= 10) return value ? '***' : ''
  return value.slice(0, 6) + '***' + value.slice(-4)
}

/**
 * 剔除订单里的内部字段再返回前端。
 *
 * operatorOpenid（最近一次操作人）、userId / buyerId（买家身份键）都不是商家端页面
 * 需要的，下发出去只会扩大信息面。
 *
 * sellerId **保留**：它是调用者自己的 users._id（不是别人的），
 * 而前端 order-manage / order-detail 的 canShip 判定要用它识别「无归属老订单」——
 * 删掉会让所有订单都显示成不能发货。
 */
function sanitizeOrder(order) {
  if (!order) return null

  const safe = Object.assign({}, order)
  delete safe.operatorOpenid
  delete safe.userId
  delete safe.buyerId
  delete safe._openid
  return safe
}

/** 'YYYY-MM-DD' -> 当天 00:00:00.000；非法输入返回 null（视为不加条件） */
function parseDayStart(value) {
  const matched = String(value == null ? '' : value).match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!matched) return null

  const date = new Date(Number(matched[1]), Number(matched[2]) - 1, Number(matched[3]), 0, 0, 0, 0)
  return isNaN(date.getTime()) ? null : date
}

/** 'YYYY-MM-DD' -> 当天 23:59:59.999；非法输入返回 null */
function parseDayEnd(value) {
  const start = parseDayStart(value)
  if (!start) return null
  return new Date(start.getTime() + 24 * 3600 * 1000 - 1)
}

exports.main = async (event = {}) => {
  const { OPENID } = cloud.getWXContext()

  if (!OPENID) {
    return { code: -1, msg: '身份获取失败，请重新登录' }
  }

  const pageSize = Math.min(Math.max(Number(event.pageSize) || 10, 1), MAX_PAGE_SIZE)
  const page = Math.max(Number(event.page) || 1, 1)

  // status 为 -1 / NaN / 未传 表示「全部」，不加状态条件 —— 与 order-manage 的 tab 约定一致
  const status = Number(event.status)
  const hasStatus = VALID_STATUS.indexOf(status) !== -1

  // 关键词：订单号 / 收货人 / 收货电话，三者任一命中即可
  const keyword = String(event.keyword == null ? '' : event.keyword).trim().slice(0, 30)
  const dateFrom = parseDayStart(event.dateFrom)
  const dateTo = parseDayEnd(event.dateTo)

  try {
    // ---- 身份校验：role 以数据库为准，绝不信任前端传入 ----
    const userRes = await users.where({ openid: OPENID }).limit(1).get()
    const user = userRes.data[0]
    if (!user || user.role !== 'seller') {
      return { code: -1, msg: '无权限：仅商家可查看商家订单列表' }
    }

    /*
      归属键 = 这个账号的 users._id（上面那条 users 记录自己的 _id）。
      openid 只在这一步用一次：把请求定位到「当前登录的是哪个账号」。
    */
    const sellerUserId = user._id

    /*
      「属于本店」的三种情况（与 getSellerStats 的 ownerVariants 逐字一致）：
        1. sellerId === 本账号 users._id —— 真正属于本店的订单
        2. sellerId === ''               —— 商品无归属时 createOrder 写入的空串
        3. sellerId 字段不存在            —— 改造前写入的老订单

      2/3 是必须保留的兼容项：CLAUDE.md 与 createOrder 的注释都写明，老订单
      （在商品带上 sellerId 之前下单的）没有归属信息，若严格过滤，它们会从商家端
      彻底消失、永远发不出去。代价是老订单对所有商家可见 —— 彻底收紧需要数据迁移。
    */
    /*
      归属条件的写法：把「属于本店」的三种情况平铺成一个数组，交给顶层 _.or。
      筛选条件（状态 / 日期）直接合并进每个分支，避免把 _.or 与 _.and 嵌套着用 ——
      平铺只用一种命令形式，行为最好预期，也不依赖嵌套逻辑命令的兼容性。
    */
    const ownerVariants = [
      { sellerId: sellerUserId },
      { sellerId: '' },
      { sellerId: _.exists(false) }
    ]

    /** 归属 + 一组平铺筛选条件 */
    const buildOwnerWhere = (filter) => _.or(
      ownerVariants.map((variant) => Object.assign({}, variant, filter || {}))
    )

    // 单条模式与角标模式不需要兜底；列表第一页才顺手跑一次超时清理
    if (!event.orderId && event.counts !== true && page === 1) {
      await maybeRunTimeoutSweep()
    }

    // ==================== 单条模式 ====================
    const orderId = typeof event.orderId === 'string' ? event.orderId.trim() : ''
    if (orderId) {
      const orderRes = await orders.doc(orderId).get().catch(() => null)
      const order = orderRes && orderRes.data
      if (!order) {
        return { code: -1, msg: '订单不存在' }
      }

      /*
        单条模式用**严格**归属（sellerId === 本账号 _id），与 shipOrder 的判定一致：
        能在这里看到，就能在发货页发货，不会出现「看得见却发不了」的半开门。
        老订单（空 sellerId）在列表里看得见，但这里会被拒 —— 是刻意的取舍。
      */
      if (!order.sellerId || order.sellerId !== sellerUserId) {
        console.warn('[getSellerOrders] 单条读取被拒：订单不属于当前商家', {
          orderId,
          openid: maskOpenid(OPENID),
          sellerUserId,
          orderSellerId: order.sellerId || ''
        })
        return { code: -2, msg: '无权限查看该订单' }
      }

      return { code: 0, msg: 'ok', order: sanitizeOrder(order) }
    }

    // ==================== 角标模式：一次拿齐 6 个状态的订单数 ====================
    if (event.counts === true) {
      const counts = {}

      const results = await Promise.all(
        VALID_STATUS.map((value) => orders.where(buildOwnerWhere({ status: value })).count())
      )
      VALID_STATUS.forEach((value, index) => {
        counts[value] = (results[index] && results[index].total) || 0
      })

      return { code: 0, msg: 'ok', counts }
    }

    // ==================== 列表模式 ====================
    /*
      筛选条件合并成一个平铺对象（同一字段只能出现一次）：
        status      单值
        createTime  起止合并成 _.gte(a).and(_.lte(b))，避免两条同字段条件
    */
    const filter = {}
    if (hasStatus) filter.status = status
    if (dateFrom && dateTo) filter.createTime = _.gte(dateFrom).and(_.lte(dateTo))
    else if (dateFrom) filter.createTime = _.gte(dateFrom)
    else if (dateTo) filter.createTime = _.lte(dateTo)

    const baseWhere = buildOwnerWhere(filter)

    /*
      多取一条判断还有没有下一页：`list.length === pageSize` 在总数正好是
      页大小整数倍时会误判，用户上拉一次只换来一个空请求。
    */
    const fetchList = (where) => orders
      .where(where)
      .orderBy('createTime', 'desc')
      .skip((page - 1) * pageSize)
      .limit(pageSize + 1)
      .get()

    let res
    if (keyword) {
      const pattern = db.RegExp({ regexp: escapeRegExp(keyword), options: 'i' })

      /*
        关键词要同时命中「订单号 / 收货人 / 收货电话」，只能写成 _.or 嵌在 _.and 里。
        这是本函数唯一用到嵌套逻辑命令的地方，因此加一层退化：
        若运行环境不支持这种组合，就退化成「只按订单号搜」（把条件平铺进归属分支，
        不涉及嵌套），而不是让整页报错。
      */
      try {
        res = await fetchList(_.and([
          baseWhere,
          _.or([
            { orderNo: pattern },
            { receiverName: pattern },
            { receiverPhone: pattern }
          ])
        ]))
      } catch (queryErr) {
        console.warn('[getSellerOrders] 组合搜索失败，退化为按订单号搜索', {
          keyword,
          errMessage: (queryErr && queryErr.errMessage) || (queryErr && queryErr.message) || String(queryErr)
        })
        res = await fetchList(buildOwnerWhere(Object.assign({}, filter, { orderNo: pattern })))
      }
    } else {
      res = await fetchList(baseWhere)
    }

    const rows = res.data || []
    const hasMore = rows.length > pageSize
    const list = (hasMore ? rows.slice(0, pageSize) : rows).map(sanitizeOrder)

    return {
      code: 0,
      msg: 'ok',
      list,
      hasMore
    }
  } catch (err) {
    console.error('[getSellerOrders] 查询失败', {
      openid: maskOpenid(OPENID),
      status,
      keyword,
      dateFrom,
      dateTo,
      err
    })
    return { code: -1, msg: '订单加载失败，请稍后重试' }
  }
}

/*
  ---- 归属键从 openid 改成 users._id 的存量影响（务必知悉）----

  改动前：products.sellerId 与 orders.sellerId 存的是**商家 openid**
  改动后：两者存的都是**商家 users._id**

  于是库里存在两类「旧值」，本函数的处理方式不同：

    a) 空串 / 字段缺失（商品还没带 sellerId 那个时期的老订单）
       —— 上面 ownerVariants 的 2/3 兼容项覆盖，仍对所有商家可见。

    b) 存着 openid 字符串的老订单与老商品（上一次改造到本次改造之间产生的）
       —— **不在兼容范围内**。这类值不等于任何账号的 _id，本函数一条都匹配不上，
        因此那些订单不再出现在商家端列表里（也不再能发货）。
        老商品的归属由 assignSellerId 批量脚本统一改写成 _id，已覆盖；
        但已经产生的订单不会自己变化 —— 与之前那条「老订单看得见发不了货」的
        遗留问题同类，属于预期的取舍，不做隐式兼容。
*/
