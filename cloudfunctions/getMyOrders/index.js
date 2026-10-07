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

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext()

  // ---- 排查用日志：打印调用者身份与原始入参 ----
  // OPENID 为空说明身份没取到（典型场景：在云开发控制台「云端测试」里直接调用，
  // 而非从小程序端调起），此时后续查询条件会全是 undefined，
  // 数据库会报「查询参数对象值不能均为undefined」—— 看到这行就能立刻区分是身份问题还是数据问题。
  // ⚠️ OPENID 可定位到具体用户，仅开发期排查用，上线前请删除本行。
  console.log('[getMyOrders] 调用者 OPENID =', OPENID, '| event =', JSON.stringify(event))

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

    // ---- 排查用日志：打印本次查询归属的业务账号 ----
    // 这是隔离是否生效的**唯一判据**：同一微信身份下 A / B 两个业务账号的 OPENID
    // 完全相同，只有这里的 buyerId 不同才说明隔离真的生效了。
    // 放在单条 / 列表两个分支之前，两种模式都会打印。上线前连同上面两处日志一并删除。
    console.log('[getMyOrders] 当前业务账号 buyerId =', account._id)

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
      return { code: 0, msg: 'ok', order }
    }

    /*
      列表模式。归属条件恒为当前账号的 _id，不接受前端传入的任何身份参数。
      status 命中 1-6 才追加状态条件 —— tab 筛选语义与改造前完全一致。
    */
    const where = hasStatus ? { buyerId: account._id, status } : { buyerId: account._id }

    // ---- 排查用日志：打印最终拼出的查询条件 ----
    // 与上一行日志配合使用：两个账号的 OPENID 通常**相同**（同一微信身份），
    // 但这里打印的 buyerId 必须**不同** —— 不同才说明隔离生效。
    // 上线前连同上一行一并删除。
    console.log(
      '[getMyOrders] 查询条件 where =',
      JSON.stringify(where),
      '| page =', page,
      '| pageSize =', pageSize
    )

    const res = await orders
      .where(where)
      .orderBy('createTime', 'desc')
      .skip((page - 1) * pageSize)
      .limit(pageSize)
      .get()

    const list = res.data || []

    return {
      code: 0,
      msg: 'ok',
      list,
      // 取满一页就认为还有下一页，与前端的上拉加载判断保持一致
      hasMore: list.length === pageSize
    }
  } catch (err) {
    console.error('[getMyOrders] 查询失败', err)
    return { code: -1, msg: '订单加载失败，请稍后重试' }
  }
}
