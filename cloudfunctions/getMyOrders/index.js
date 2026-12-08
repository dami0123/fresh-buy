// cloudfunctions/getMyOrders —— 买家订单查询（只返回调用者自己的订单）
//
// 为什么必须走云函数、不能前端直查 orders：
//   1. 订单由 createOrder 云函数写入，**不带 _openid**（云函数写入不会自动附加该字段），
//      所以「仅创建者可读写」这条数据库权限对订单根本不起作用 ——
//      前端直查要么一条都查不到，要么（集合配成所有用户可读时）把全平台订单
//      原样返回给任何人。
//   2. 归属过滤条件必须由服务端拼上去。若由前端传身份参数，改一行代码就能查别人的订单。
//
// 归属键是 buyerId（users._id），**不是** openid —— 这里踩过坑，别再改回去：
//   身份仍由 cloud.getWXContext() 的 OPENID 取（前端无从伪造），但 OPENID 只能用来
//   「定位当前登录的是哪个账号」，不能直接当归属键。原因是账号密码登录的 bindOpenid
//   会把 openid 从旧账号挪到最后登录的账号，而一个微信身份只有一个 openid ——
//   同一台设备上换账号时 openid 根本不变，用它过滤就会让 B 看到 A 的订单。
//   所以先 OPENID → users._id，再用 _id 过滤：_id 稳定，且账号之间互不相同。
//
// 两种模式（order-list 与 order-detail 共用一个云函数）：
//   - 传 orderId：单条模式，返回 { code, order }，并校验该单的 buyerId
//   - 不传：列表模式，返回 { code, list, hasMore }，支持分页与 status 筛选
const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const orders = db.collection('orders')
const users = db.collection('users')

/** 单次请求上限，防止被恶意拉取全表（与 order-list.js 的 PAGE_SIZE 注释一致：上限 20） */
const MAX_PAGE_SIZE = 20

/** 合法订单状态：1-6。0 已废弃永不写入，见 CLAUDE.md「订单状态机」 */
const VALID_STATUS = [1, 2, 3, 4, 5, 6]

/**
 * openid 脱敏：日志里只留前 6 位与后 4 位。
 *
 * 原实现把完整 OPENID 与整个 event 打进日志（代码里自己写着「上线前请删除本行」）。
 * 云开发日志对项目成员可见，完整 openid 属于可定位到具体用户的标识，
 * 不该为了排查方便长期留存 —— 脱敏后既能看到「是不是同一个人」，又不泄露标识。
 */
function maskOpenid(openid) {
  const value = String(openid || '')
  if (value.length <= 10) return value ? '***' : ''
  return value.slice(0, 6) + '***' + value.slice(-4)
}

/**
 * 懒执行订单超时兜底（与 getSellerOrders 同一实现）。
 *
 * 部分环境没有「定时触发器」入口，所以把 orderTimeout 挂到「我的订单第一页」上：
 * 每个实例最多每 30 分钟触发一次，orderTimeout 内部全是条件更新，重复执行安全。
 * 必须 await —— 云函数返回后容器可能被冻结，未完成的调用会丢。
 */
const TIMEOUT_SWEEP_INTERVAL = 30 * 60 * 1000
let lastTimeoutSweepAt = 0

async function maybeRunTimeoutSweep() {
  const now = Date.now()
  if (now - lastTimeoutSweepAt < TIMEOUT_SWEEP_INTERVAL) return
  lastTimeoutSweepAt = now

  try {
    const res = await cloud.callFunction({ name: 'orderTimeout' })
    console.log('[getMyOrders] 懒执行超时清理完成', res && res.result)
  } catch (err) {
    console.warn('[getMyOrders] 懒执行超时清理失败（不影响本次列表）', err)
  }
}

/**
 * 剔除订单里的内部字段再返回前端。
 *
 * orders 文档里带 operatorOpenid（最近一次操作人）、userId（下单时的 openid）、
 * buyerId / sellerId（账号归属键）。这些前端一个都用不到，
 * 但一旦原样下发，就等于把其他账号的 openid 与商家内部 _id 交到了客户端。
 * 用 JS 删字段而不是数据库投影：投影写法容易连 items / return 子对象一起裁掉，
 * 而订单详情要读它们。
 */
function sanitizeOrder(order) {
  if (!order) return null

  const safe = Object.assign({}, order)
  delete safe.operatorOpenid
  delete safe.userId
  delete safe.buyerId
  delete safe.sellerId
  delete safe._openid
  return safe
}

exports.main = async (event = {}) => {
  const { OPENID } = cloud.getWXContext()

  // 排查用日志：只保留脱敏后的身份与查询要点，不再打印完整 event
  console.log('[getMyOrders] 请求', {
    openid: maskOpenid(OPENID),
    orderId: typeof event.orderId === 'string' ? event.orderId : '',
    status: event.status,
    page: event.page,
    pageSize: event.pageSize
  })

  if (!OPENID) {
    return { code: -1, msg: '身份获取失败，请重新登录' }
  }

  const pageSize = Math.min(Math.max(Number(event.pageSize) || 10, 1), MAX_PAGE_SIZE)
  const page = Math.max(Number(event.page) || 1, 1)

  // status 为 -1 / NaN / 未传 表示「全部」，不加状态条件 —— 与 order-list 的 tab 约定一致
  const status = Number(event.status)
  const hasStatus = VALID_STATUS.indexOf(status) !== -1

  try {
    /*
      第一步：把 OPENID 换算成账号（users._id）。

      OPENID 只用来「定位当前登录的是哪个账号」，不直接当归属键 ——
      它会随密码登录在账号之间转移（见文件头注释），直接用它过滤会串号。
      这里能唯一定位账号，依赖 bindOpenid「先清后设」这一不变量：
      任一时刻至多有一条 users 文档持有该 openid。
    */
    const accountRes = await users.where({ openid: OPENID }).limit(1).get()
    const account = accountRes.data[0]
    if (!account) {
      return { code: -1, msg: '账号信息缺失，请重新登录' }
    }

    // 排查用日志：只打账号 _id 与脱敏 openid。
    // 同一微信身份下 A / B 两个业务账号的 openid 相同，只有这里的 _id 不同
    // 才说明归属隔离真的生效 —— 这是排查串号时唯一有意义的判据。
    console.log('[getMyOrders] 当前业务账号', {
      openid: maskOpenid(OPENID),
      accountId: account._id
    })

    // 列表第一页才顺手跑一次超时清理；单条模式与角标模式不触发
    if (!event.orderId && event.counts !== true && page === 1) {
      await maybeRunTimeoutSweep()
    }

    /*
      ---- 角标模式：一次请求拿齐各状态的订单数 ----

      个人中心的「待发货 / 待确认 / 配送中 / 已完成 / 售后中」五个入口都要角标。
      若每个入口各查一次，等于开一次个人中心打 5 个云函数；
      这里用一次调用并行 5 个 count()，返回 { counts: { 1: n, ... } }。
    */
    if (event.counts === true) {
      const statuses = [1, 2, 3, 4, 5, 6]
      const counts = {}

      const results = await Promise.all(
        statuses.map((value) => orders.where({ buyerId: account._id, status: value }).count())
      )
      statuses.forEach((value, index) => {
        counts[value] = (results[index] && results[index].total) || 0
      })

      return { code: 0, msg: 'ok', counts }
    }

    /*
      单条模式：order-detail 传 orderId 时走这里，返回 { code, order }。
      归属校验与列表同源 —— 不是本账号的单一律拒绝。

      ⚠️ 这里**不**提供「buyerId 缺失时回退比较 userId」的兼容分支：
      userId 正是要修掉的那个串号键，加上回退等于没修。
      未迁移成功的老订单会落到「无权查看」，这是有意为之。
    */
    const orderId = typeof event.orderId === 'string' ? event.orderId.trim() : ''
    if (orderId) {
      // 文档不存在时 SDK 会抛错，用 catch 兜成 null，与 updateOrderStatus 的写法一致
      const orderRes = await orders.doc(orderId).get().catch(() => null)
      const order = orderRes && orderRes.data
      if (!order) {
        return { code: -1, msg: '订单不存在' }
      }
      if (order.buyerId !== account._id) {
        return { code: -1, msg: '无权查看该订单' }
      }
      return { code: 0, msg: 'ok', order: sanitizeOrder(order) }
    }

    /*
      列表模式。归属条件恒为当前账号的 _id，不接受前端传入的任何身份参数。
      status 命中 1-6 才追加状态条件 —— tab 筛选语义与改造前完全一致。
    */
    const where = hasStatus ? { buyerId: account._id, status } : { buyerId: account._id }

    console.log('[getMyOrders] 列表查询', {
      accountId: account._id,
      status: hasStatus ? status : '全部',
      page,
      pageSize
    })

    /*
      多取一条来判断还有没有下一页。

      原写法 `list.length === pageSize` 在「总数正好是页大小的整数倍」时会误判为
      「还有下一页」，用户上拉一次只换来一个空请求 —— 表现为「滑到底没有提示、也没有新数据」。
      多取 1 条再切掉，判断依据就从「猜」变成了「事实」。
    */
    const res = await orders
      .where(where)
      .orderBy('createTime', 'desc')
      .skip((page - 1) * pageSize)
      .limit(pageSize + 1)
      .get()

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
    console.error('[getMyOrders] 查询失败', err)
    return { code: -1, msg: '订单加载失败，请稍后重试' }
  }
}
