// cloudfunctions/getSellerStats —— 商家数据概览（只统计本店）
//
// 替代 sub-seller/pages/dashboard 原先的**前端直查 + count**：
//   1. 归属过滤用的是内存里的 globalData.openid，而归属键现已统一为 users._id；
//   2. 前端直查没有身份校验 —— 任何登录用户调用这些 count 都能拿到统计数字，
//      与 CLAUDE.md「前端开发规范 → 所有写操作走云函数」同源的越权问题；
//   3. 前端 count 受数据库权限与单次查询上限约束，商家端不该依赖它。
//
// 两处校验都在服务端完成：
//   1. 身份：查 users 确认调用者 role === 'seller'（不信任前端传入的 role）
//   2. 归属：orders.sellerId === 调用者 users._id（口径与 getSellerOrders 一致）
//
// 归属键用 users._id 而不是 openid：openid 会被 bindOpenid 在账号之间转移，
// 拿它当归属键，同一台设备换个账号登录就能看到上一个账号的数据。
// openid 只用于「把请求定位到当前账号」这一步。
const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const _ = db.command
const orders = db.collection('orders')
const products = db.collection('products')
const users = db.collection('users')

/** 与 utils/constant.js 的 ORDER_STATUS 对齐（2 已废弃，不再统计） */
const STATUS_PENDING_SHIP = 1 // 待发货
const STATUS_DELIVERING = 3 // 配送中
const STATUS_FINISHED = 4 // 已完成
const STATUS_AFTER_SALE = 5 // 售后中

/**
 * 「今日销售额」最多累计多少条订单。
 * 云数据库没有 sum 聚合时最省事的做法是取回当天订单再累加；
 * 课程项目一天几十单，200 条足够；超出时金额会偏小（日志里会标注 truncated）。
 */
const TODAY_SAMPLE_LIMIT = 200

/** 诊断时最多回看多少条商品的 sellerId（只为看取值分布，不必拉全表） */
const DIAGNOSTIC_SAMPLE_LIMIT = 1000

/** 取值分布最多返回几个不同的值，防止返回体过大 */
const DIAGNOSTIC_VALUE_LIMIT = 8

/** 前缀探测取多少个字符：够分开「完全不同的值」与「只有尾部不同」，又不易误命中 */
const DIAGNOSTIC_PREFIX_LENGTH = 12

/**
 * 把任意值转成能看出「隐形差异」的字符串。
 * 直接 String(v) 会把结尾的空格、\n 一起吞掉，而归属值对不上最常见的原因
 * 恰恰是复制时带进了不可见字符 —— 所以统一用 JSON.stringify 显式暴露。
 */
function describeValue(value) {
  if (typeof value === 'undefined') return '<字段不存在>'
  return JSON.stringify(value)
}

/** 转义正则元字符，避免把 _id 里的字符当成模式语法解析 */
function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 本店商品数为 0 时，采集一组**只读**诊断（与 getSellerProducts 同款）。
 *
 * 用途：概览页只显示一个 0，看不出是「本店真没商品」还是「有商品但归属
 * 口径对不上」。后者光看页面无从下手，所以这里把商品 sellerId 的
 * **取值分布**取回来 —— 带引号、带长度，能直接看出是值不同、多了空格，
 * 还是字段根本不存在。
 *
 * 只投影 sellerId、只统计数字与调用者自己的标识，不含其他商家的商品内容。
 */
async function collectProductDiagnostics(OPENID, sellerUserId) {
  const info = {
    // 本函数**实际运行**所在的云环境 ID，与控制台顶部的环境 ID 比对
    env: cloud.getWXContext().ENV,
    openid: OPENID,
    resolvedUserId: sellerUserId,
    // 逐字比对的依据：值相同却对不上时，先比 length
    resolvedUserIdRaw: describeValue(sellerUserId),
    resolvedUserIdLength: typeof sellerUserId === 'string' ? sellerUserId.length : -1
  }

  try {
    info.accountCountForOpenid = (await users.where({ openid: OPENID }).count()).total
    info.productsTotal = (await products.count()).total
    info.matchedTotal = (await products.where({ sellerId: sellerUserId }).count()).total

    /*
      前缀探测：只用前 12 个字符去匹配，区分「值完全不同」与「只有尾部不同」。
      前缀为 0 而整体也为 0 → 库里存的不是这个值；前缀命中而整体不中 → 尾部有隐形字符。
    */
    const prefix = String(sellerUserId).slice(0, DIAGNOSTIC_PREFIX_LENGTH)
    if (prefix) {
      info.probePrefix = prefix
      info.prefixMatchedTotal = (await products.where({
        sellerId: db.RegExp({ regexp: '^' + escapeRegExp(prefix), options: '' })
      }).count()).total
    }

    const sample = await products
      .field({ sellerId: true })
      .limit(DIAGNOSTIC_SAMPLE_LIMIT)
      .get()
    const rows = sample.data || []

    info.sampled = rows.length
    info.sampleEqualCount = rows.filter((row) => row.sellerId === sellerUserId).length

    const histogram = {}
    rows.forEach((row) => {
      const key = describeValue(row.sellerId)
      if (!histogram[key]) {
        histogram[key] = {
          value: key,
          count: 0,
          length: typeof row.sellerId === 'string' ? row.sellerId.length : -1
        }
      }
      histogram[key].count += 1
    })

    const distinct = Object.keys(histogram).map((key) => histogram[key])
    distinct.sort((a, b) => b.count - a.count)
    info.sellerIdValues = distinct.slice(0, DIAGNOSTIC_VALUE_LIMIT)
    info.sellerIdDistinctTotal = distinct.length

    // 把数字翻成一句能照着查的结论（口径与 getSellerProducts 的 hint 一致）
    if (info.productsTotal === 0) {
      info.hint = 'products 集合为空 —— 确认云环境是否是商品所在的那个，以及商品是否已入库'
    } else if (info.prefixMatchedTotal > 0) {
      info.hint =
        `前 ${DIAGNOSTIC_PREFIX_LENGTH} 个字符能命中 ${info.prefixMatchedTotal} 条，` +
        '但整串等值匹配为 0 —— 差异在字符串尾部（库里多一个空格或换行）'
    } else {
      info.hint =
        '连前缀都匹配不上，说明库里存的不是这个值。' +
        '先比对 env 与控制台顶部的环境 ID 是否一致 —— 不一致就是函数连错了云环境'
    }
  } catch (err) {
    info.probeError = String((err && err.message) || err)
  }

  return info
}

exports.main = async () => {
  const { OPENID } = cloud.getWXContext()

  if (!OPENID) {
    return { code: -1, msg: '身份获取失败，请重新登录' }
  }

  try {
    // ---- 身份校验：role 以数据库为准，绝不信任前端传入 ----
    const userRes = await users.where({ openid: OPENID }).limit(1).get()
    const user = userRes.data[0]
    if (!user || user.role !== 'seller') {
      return { code: -1, msg: '无权限：仅商家可查看数据概览' }
    }

    const sellerUserId = user._id

    /*
      「属于本店」的三种情况，与 getSellerOrders 的 ownerVariants **逐字一致**：
        1. sellerId === 本账号 users._id —— 真正属于本店的订单
        2. sellerId === ''              —— 商品无归属时 createOrder 写入的空串
        3. sellerId 字段不存在           —— 改造前写入的老订单

      2/3 是兼容项，不是遗漏：这类老订单在商家的订单列表里看得见，
      统计若把它们排除，就会出现「列表里有 3 条、顶部却写 0 条」的矛盾。
      两处的条件必须同步改 —— 注释约束，跨文件无法共用常量。

      ⚠️ 兼容项盖不住归属键从 openid 改成 _id **之前**下的单：那批 sellerId
      存的是 openid 字符串，不等于任何账号 _id，因此既不在列表里也不在统计里。
      属预期取舍，详见 getSellerOrders 文件末尾说明。
    */
    const ownerVariants = [
      { sellerId: sellerUserId },
      { sellerId: '' },
      { sellerId: _.exists(false) }
    ]
    /*
      归属条件平铺成 _.or 的三个分支，筛选条件直接合并进分支里
      （与 getSellerOrders 同一写法，避免嵌套逻辑命令）。
    */
    const buildOwnerWhere = (filter) => _.or(
      ownerVariants.map((variant) => Object.assign({}, variant, filter || {}))
    )

    const startOfDay = new Date()
    startOfDay.setHours(0, 0, 0, 0)

    /*
      商品总数按本店归属统计（sellerId === 本账号 _id，且未软删除）。

      不加空串/缺失的兼容项：商品没有 sellerId 时不属于任何商家，
      把它算进「本店商品」是凭空多算。这个口径与 getSellerProducts 的列表一致，
      因此「本店商品数」与商品管理页的条数是对得上的。
    */
    const [
      productRes,
      orderRes,
      pendingRes,
      pendingConfirmRes,
      afterSaleRes,
      finishedRes,
      todayCountRes,
      todayRowsRes
    ] = await Promise.all([
      products.where({ sellerId: sellerUserId, deleted: _.neq(true) }).count(),
      orders.where(buildOwnerWhere()).count(),
      orders.where(buildOwnerWhere({ status: STATUS_PENDING_SHIP })).count(),
      orders.where(buildOwnerWhere({ status: STATUS_DELIVERING })).count(),
      orders.where(buildOwnerWhere({ status: STATUS_AFTER_SALE })).count(),
      orders.where(buildOwnerWhere({ status: STATUS_FINISHED })).count(),
      orders.where(buildOwnerWhere({ createTime: _.gte(startOfDay) })).count(),
      orders.where(buildOwnerWhere({ createTime: _.gte(startOfDay) }))
        .field({ totalPrice: true, status: true })
        .limit(TODAY_SAMPLE_LIMIT)
        .get()
    ])

    /*
      今日销售额只算「有效成交」：排除 5 售后中 与 6 已关闭。
      不排除的话，已退款 / 已取消 / 拒收的单仍计入营收，数字会虚高。
    */
    const todayRows = todayRowsRes.data || []
    const todaySales = todayRows
      .filter((row) => [5, 6].indexOf(Number(row.status)) === -1)
      .reduce((sum, row) => sum + (Number(row.totalPrice) || 0), 0)

    /*
      商品数为 0 时补一条诊断日志。

      这个 0 有两种成因，从概览页面上看不出来：
        a) 本店确实没有商品；
        b) 商品有，但 sellerId 不等于本函数解析出的 _id（口径不一致或选错账号）。

      诊断内容包含商品 sellerId 的取值分布（带引号、带长度），能直接区分
      「值不同」「多了空格」「字段不存在」这几种从页面上看不出区别的情况。
      日志出现在「云开发控制台 → 云函数 → getSellerStats → 日志」，
      同时随返回值以 debug 字段回传，便于在「云端测试」里直接看到。
    */
    let debug = null
    if (productRes.total === 0) {
      debug = await collectProductDiagnostics(OPENID, sellerUserId)
      console.warn('[getSellerStats] 本店商品数为 0，诊断信息如下', debug)
    }

    const payload = {
      code: 0,
      msg: 'ok',
      stats: {
        productTotal: productRes.total,             // 本店在售商品数（不含软删除）
        orderTotal: orderRes.total,                 // 本店订单总数
        pendingShipTotal: pendingRes.total,         // 待发货（商家待办）
        deliveringTotal: pendingConfirmRes.total,   // 配送中（已发货、等收货）
        afterSaleTotal: afterSaleRes.total,         // 售后中
        finishedTotal: finishedRes.total,           // 已完成
        todayOrderTotal: todayCountRes.total,       // 今日订单数（含当天关闭的）
        todaySales: Number(todaySales.toFixed(2)),  // 今日销售额（不含售后中/已关闭）
        todaySalesTruncated: todayRows.length >= TODAY_SAMPLE_LIMIT
      },
      // 本函数实际用于过滤的归属键（即调用者自己的 users._id），便于与库中商品比对
      sellerUserId
    }

    if (debug) payload.debug = debug

    return payload
  } catch (err) {
    console.error('[getSellerStats] 统计失败', err)
    return { code: -1, msg: '数据加载失败，请稍后重试' }
  }
}
