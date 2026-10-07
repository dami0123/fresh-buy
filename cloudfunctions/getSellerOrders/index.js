// cloudfunctions/getSellerOrders —— 商家订单列表（只返回本店订单）
//
// 替代 sub-seller/pages/order-manage 原先的**前端直查** orders：
// 那种写法没有任何归属过滤，任何登录用户（包括买家）都读得到全平台的订单，
// 属 CLAUDE.md「越权校验约定」里已记录的缺陷。
//
// 两处过滤都在服务端完成：
//   1. 身份：查 users 确认调用者 role === 'seller'
//      （不信任前端传入的 role —— 那是可以伪造的）
//   2. 归属：orders.sellerId === 调用者的 **users._id**
//
// 归属键用 users._id，不用 openid：openid 会在账号之间转移（账号密码登录的
// bindOpenid 会把它摘给最后登录的账号），拿它当归属键，同一台设备换个账号
// 登录就能看到上一个账号的数据。users._id 是账号的稳定标识，不随登录变化。
// 这与买家侧 orders.buyerId 的口径一致（见 createOrder 内注释）。
//
// ⚠️ 归属条件带「老数据兼容」，见下方 ownerVariants 的说明。
//
// 两种模式：
//   列表模式（默认）—— 返回 { code, list, hasMore }，供 order-manage 分页加载
//   单条模式（传 orderId）—— 返回 { code, order }，供 ship 页加载待发货的那一单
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

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext()

  if (!OPENID) {
    return { code: -1, msg: '身份获取失败，请重新登录' }
  }

  const pageSize = Math.min(Math.max(Number(event.pageSize) || 10, 1), MAX_PAGE_SIZE)
  const page = Math.max(Number(event.page) || 1, 1)

  // status 为 -1 / NaN / 未传 表示「全部」，不加状态条件 —— 与 order-manage 的 tab 约定一致
  const status = Number(event.status)
  const hasStatus = VALID_STATUS.indexOf(status) !== -1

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
      之后的每一次比较都换成 _id —— 因为 openid 会随登录在账号之间转移
      （见文件顶部说明），而 _id 不会。
    */
    const sellerUserId = user._id

    /*
      单条模式：ship（发货拍照）页传 orderId 时走这里，返回 { code, order }。
      与 getMyOrders 的单条模式对称 —— 那边校验 buyerId，这边校验 sellerId。

      ⚠️ 这里用**严格**归属（sellerId === 本账号 _id），与本函数**列表**模式的宽松条件
      刻意不一致：
        列表宽松，是为了不让老订单从商家端彻底消失（CLAUDE.md 已拍板，见下方 ownerVariants）；
        单条严格，是因为它的唯一调用方是发货页，而 shipOrder 已拍板拒绝无归属的老订单。
      若单条也宽松，老订单会变成「能打开发货页、但怎么提交都被拒」的死路，
      比在列表里根本看不到更让人困惑。配套改动：order-manage 的 canShip 也要求
      sellerId 非空，老订单不再显示「发货」按钮 —— 两处一起收紧，不留半开的门。
    */
    const orderId = typeof event.orderId === 'string' ? event.orderId.trim() : ''
    if (orderId) {
      const orderRes = await orders.doc(orderId).get().catch(() => null)
      const order = orderRes && orderRes.data
      if (!order) {
        return { code: -1, msg: '订单不存在' }
      }
      if (!order.sellerId || order.sellerId !== sellerUserId) {
        console.warn('[getSellerOrders] 单条读取被拒：订单不属于当前商家', {
          orderId,
          openid: OPENID,
          sellerUserId,
          orderSellerId: order.sellerId || ''
        })
        return { code: -2, msg: '无权限查看该订单' }
      }
      return { code: 0, msg: 'ok', order }
    }

    /*
      归属条件的写法：把「属于本店」的三种情况平铺成一个数组，交给顶层 _.or(array)，
      而不是把 _.or 与 _.and 两个组合命令嵌套起来用。平铺只用一种命令形式，
      行为最好预期，状态条件也能直接摊进每一项里。

      三种情况：
        1. sellerId === 本账号 users._id —— 真正属于本店的订单
        2. sellerId === ''               —— 商品无归属时 createOrder 写入的空串
        3. sellerId 字段不存在            —— 改造前写入的老订单

      2/3 是必须保留的兼容项：CLAUDE.md 与 createOrder 的注释都写明，老订单
      （在商品带上 sellerId 之前下单的）没有归属信息，若严格按 sellerId 过滤，
      它们会从商家端彻底消失、永远发不出去。代价是老订单对所有商家可见 ——
      要彻底收紧，需等这些订单被重新下单，或另做一次数据迁移补归属。

      ⚠️ 兼容项盖不住另一种老订单：归属键从 openid 改成 users._id **之前**下的单，
      sellerId 存的是一个 openid 字符串（既不是空串也不是缺失）。它不等于任何
      账号的 _id，因此从本次改动起不再出现在任何商家的列表里 —— 见文件末尾说明。
    */
    const ownerVariants = [
      { sellerId: sellerUserId },
      { sellerId: '' },
      { sellerId: _.exists(false) }
    ]
    const orList = ownerVariants.map((variant) =>
      hasStatus ? { ...variant, status } : variant
    )

    const res = await orders
      .where(_.or(orList))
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
    console.error('[getSellerOrders] 查询失败', err)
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
       因此那些订单从本次改动起**不再出现在商家端列表里**（也不再能发货）。
       老商品的归属由 assignSellerId 批量脚本统一改写成 _id，已覆盖；
       但已经产生的订单不会自己变化 —— 与之前那条「老订单看得见发不了货」的
       遗留问题同类，属于预期的取舍，不做隐式兼容（用 _.or 去模糊匹配 openid
       会让归属判断退化成猜，风险大于收益）。
*/
