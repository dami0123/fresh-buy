// cloudfunctions/getSellerProducts —— 商家商品列表（只返回本店商品）
//
// 替代 sub-seller/pages/product-manage 原先的**前端直查** products：
// 那种写法没有归属过滤，**任何登录用户打开商品管理页都能看到全平台的商品**，
// 与本项目「商家只看得到自己的数据」的隔离要求相冲突
// （同类问题在 dashboard 上已修，这里是剩下的一处）。
//
// 两处过滤都在服务端完成：
//   1. 身份：查 users 确认调用者 role === 'seller'
//      （不信任前端传入的 role —— 那是可以伪造的）
//   2. 归属：products.sellerId === 调用者的 **users._id**
//
// 归属键用 users._id 而不是 openid：openid 会被 bindOpenid 在账号之间转移，
// 拿它当归属键，同一台设备换个账号登录就能看到上一个账号的数据。
// openid 只用于「把请求定位到当前账号」这一步。
//
// 与 getSellerOrders 的一处刻意差异：本函数**不**兼容「无归属」的旧数据。
// 那边保留 `sellerId: ''` / 字段缺失的兼容项，是为了不让老订单从商家端消失；
// 但商品没有 sellerId 时不属于任何商家，若也放进来，每个商家都会看到同一批
// 无主商品 —— 而本页有「上下架 / 改库存」这些写操作的入口，比只读的订单列表
// 更需要严守归属。存量无主商品请用 assignSellerId / bindAllSellerId 补归属。
//
// 这与 getSellerStats 的 productTotal 口径一致（同样是严格过滤本店），
// 因此概览的「本店商品数」与本列表的条数是对得上的。
const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const products = db.collection('products')
const users = db.collection('users')

/** 单次请求上限，防止被恶意拉取全表（与 getSellerOrders 取同一个值） */
const MAX_PAGE_SIZE = 20

/** 诊断时最多回看多少条商品的 sellerId（只为看取值分布，不必拉全表） */
const DIAGNOSTIC_SAMPLE_LIMIT = 1000

/** 取值分布最多返回几个不同的值，防止返回体过大 */
const DIAGNOSTIC_VALUE_LIMIT = 8

/** 前缀探测取多少个字符：够分开「完全不同的值」与「只有尾部不同」，又不易误命中 */
const DIAGNOSTIC_PREFIX_LENGTH = 12

/**
 * 把任意值转成能看出「隐形差异」的字符串。
 *
 * 直接 String(v) 会把结尾的空格、制表符、\n 一起吞掉，而归属值对不上最常见
 * 的原因恰恰是复制时带进了不可见字符（或字段压根不存在）。所以统一用
 * JSON.stringify 显式暴露：「引号内多一个空格」在这种写法下是看得见的。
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
 * 第一页查不出商品时，采集一组**只读**的诊断信息。
 *
 * 为什么需要它：本页「空列表」有几种完全不同的成因，从页面上看却一模一样
 * （都只是「暂无商品」），只靠肉眼比对库里的 sellerId 很难定位：
 *   1. products 集合里根本没有商品（云环境选错、数据没入库）
 *   2. 有商品，但没有任何一条的 sellerId 等于**本函数解析出的** _id
 *      —— 值不同、多了空格，或解析出的账号不是预期的那条 users 记录
 *   3. 条件能匹配到商品，列表却为空 —— 问题在分页 / 排序层
 *   4. openid 同时挂在多条 users 记录上（bindOpenid 的「先清后设」不变量
 *      被破坏），limit(1) 任选了一条 —— CLAUDE.md 对此有明确记录
 *
 * 关键的一项是 sellerIdValues：它取回库里**真实存着的** sellerId 取值分布
 * （带引号、带长度），而不是控制台里「看起来一样」的样子。所以「两边的值
 * 明明相同却匹配不上」这个矛盾，在这里能被直接看到底差在哪个字符。
 *
 * 采集的都是**数字与调用者自己的标识**，不含任何其他商家的 id 或商品内容，
 * 因此不会把跨商家的信息泄露给调用者。
 *
 * @return {Promise<Object>} 诊断字段；探测失败不抛出，只记录 probeError
 */
async function collectDiagnostics(OPENID, sellerUserId) {
  const info = {
    // 本函数**实际运行**所在的云环境 ID。与控制台顶部的环境 ID 比对：
    // 两者不一致就是「连错环境」—— 函数读的库和控制台看的库根本不是同一个，
    // 而两边的商品总数又可能都是 61，所以只看总数发现不了。
    env: cloud.getWXContext().ENV,
    openid: OPENID,                 // 调用者自己的微信身份
    resolvedUserId: sellerUserId,   // 本函数实际用来过滤的 users._id
    // 下面两项是「逐字比对」的依据：值相同却对不上时，先比 length
    resolvedUserIdRaw: describeValue(sellerUserId),
    resolvedUserIdLength: typeof sellerUserId === 'string' ? sellerUserId.length : -1
  }

  try {
    info.accountCountForOpenid = (await users.where({ openid: OPENID }).count()).total
    info.productsTotal = (await products.count()).total
    info.matchedTotal = (await products.where({ sellerId: sellerUserId }).count()).total

    /*
      前缀探测：只用 resolvedUserId 的前 12 个字符去匹配，看能不能命中。

      这是区分两类成因的关键一问，而它俩从日志上长得几乎一样：
        prefixMatchedTotal === 0
          → 库里存的压根不是这个值（最可能是函数读的云环境和控制台不是同一个）
        prefixMatchedTotal === productsTotal 而 matchedTotal === 0
          → 前半段完全一样、整串不等 —— 差异在尾部：多了空格/换行，或值更长
      不把前缀取满是因为那样就退化成等值匹配了，失去了区分能力。
    */
    const prefix = String(sellerUserId).slice(0, DIAGNOSTIC_PREFIX_LENGTH)
    if (prefix) {
      info.probePrefix = prefix
      info.prefixMatchedTotal = (await products.where({
        sellerId: db.RegExp({ regexp: '^' + escapeRegExp(prefix), options: '' })
      }).count()).total
    }

    /*
      取一批商品的 sellerId 做取值分布。

      只投影 sellerId 一个字段：够看出差异，又不会把整表商品内容拉进内存。
      直方图的 key 用 JSON.stringify 的结果，所以「空串」会显示成 ""，
      字段缺失会显示成 <字段不存在>，带尾随空格的值会显示成 "xxx "。
    */
    const sample = await products
      .field({ sellerId: true })
      .limit(DIAGNOSTIC_SAMPLE_LIMIT)
      .get()
    const rows = sample.data || []

    info.sampled = rows.length
    // 样本内逐字相等的条数：与 matchedTotal 对照，两者不一致即为查询层异常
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
    distinct.sort((a, b) => b.count - a.count) // 条数多的排前面，一眼看到主流取值
    info.sellerIdValues = distinct.slice(0, DIAGNOSTIC_VALUE_LIMIT)
    info.sellerIdDistinctTotal = distinct.length
  } catch (err) {
    info.probeError = String((err && err.message) || err)
    return info
  }

  /*
    把数字翻译成一句能直接照着查的结论。

    matchedTotal 与本次 get 用的是**同一个条件**，所以「它非 0 而列表为空」
    属于矛盾，必须单独指出来，否则会被误读成归属没绑好。
  */
  if (info.productsTotal === 0) {
    info.hint = 'products 集合为空 —— 确认云环境是否是商品所在的那个，以及商品是否已入库'
  } else if (info.sampleEqualCount > 0 && info.matchedTotal === 0) {
    info.hint =
      `样本里有 ${info.sampleEqualCount} 条商品的 sellerId 与 resolvedUserId 完全相等，` +
      '但同一条件的 count 却是 0 —— 这是查询层的矛盾，请把这份诊断完整发出来'
  } else if (info.matchedTotal === 0 && info.prefixMatchedTotal > 0) {
    info.hint =
      `前 ${DIAGNOSTIC_PREFIX_LENGTH} 个字符能命中 ${info.prefixMatchedTotal} 条，` +
      '但整串等值匹配为 0 —— 差异在字符串**尾部**。' +
      '对比 sellerIdValues[].length 与 resolvedUserIdLength：' +
      '库里多一个空格或换行，length 就会大 1'
  } else if (info.matchedTotal === 0) {
    info.hint =
      '连前缀都匹配不上，说明库里存的**根本不是这个值**（不是空格问题）。' +
      '先比对 env 与控制台顶部的环境 ID 是否一致 —— 不一致就是函数连错了云环境；' +
      '一致的话看 sellerIdValues，那就是库里真实的取值'
  } else {
    info.hint =
      `归属条件能匹配到 ${info.matchedTotal} 条商品，但本次列表返回空 —— ` +
      '问题在分页或排序层，不在归属条件'
  }

  // 这条与上面几类正交，可能同时成立，所以是追加而不是 else
  if (info.accountCountForOpenid > 1) {
    info.hint +=
      `；另注意 openid 同时挂在 ${info.accountCountForOpenid} 条 users 记录上，` +
      'limit(1) 任选了一条，可能选中的不是预期账号 —— 需修数据，只保留一条'
  }

  return info
}

/**
 * 转义正则元字符：搜索框里输入的 `.` `*` `(` 不转义会被当成正则语法。
 * 与 getProducts 的同名函数保持同一实现。
 */
function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 只返回前端需要的字段。
 * sellerId / deleted / _openid 属内部字段，下发到客户端没有用处，
 * 只会扩大信息面（sellerId 是商家账号 _id）。
 */
function toClientProduct(product) {
  return {
    _id: product._id,
    name: product.name,
    price: Number(product.price) || 0,
    stock: Number(product.stock) || 0,
    category: product.category || '',
    images: Array.isArray(product.images) ? product.images : [],
    status: Number(product.status) === 0 ? 0 : 1,
    createTime: product.createTime,
    updateTime: product.updateTime
  }
}

exports.main = async (event = {}) => {
  const { OPENID } = cloud.getWXContext()

  if (!OPENID) {
    return { code: -1, msg: '身份获取失败，请重新登录' }
  }

  const pageSize = Math.min(Math.max(Number(event.pageSize) || 10, 1), MAX_PAGE_SIZE)
  const page = Math.max(Number(event.page) || 1, 1)
  // 关键词截断到 30 字：够用，也避免把整段文本拼进正则
  const keyword = String(event.keyword == null ? '' : event.keyword).trim().slice(0, 30)
  const category = String(event.category == null ? '' : event.category).trim()

  try {
    /*
      ---- 1. 读取当前登录商家的账号，取它的 users._id ----
      openid 只用于这一步：把请求定位到「当前登录的是哪个账号」。
      归属过滤用 _id，不用 openid —— openid 会被 bindOpenid 在账号之间转移，
      拿它当归属键，同一台设备换个账号登录就能看到上一个账号的数据。
    */
    const userRes = await users.where({ openid: OPENID }).limit(1).get()
    const user = userRes.data[0]
    if (!user || user.role !== 'seller') {
      return { code: -1, msg: '无权限：仅商家可查看商品列表' }
    }

    const sellerUserId = user._id

    /*
      ---- 2. 查询本店商品 ----
      条件三件套：
        sellerId === 本账号 _id   归属
        deleted != true           软删除的商品不再出现（老数据没有这个字段，neq 兼容）
        category / keyword        可选筛选
    */
    const where = { sellerId: sellerUserId, deleted: _.neq(true) }
    if (category) where.category = category
    if (keyword) where.name = db.RegExp({ regexp: escapeRegExp(keyword), options: 'i' })

    // 多取一条判断还有没有下一页（与 getMyOrders / getSellerOrders 同一修法）
    const res = await products
      .where(where)
      .orderBy('createTime', 'desc')
      .skip((page - 1) * pageSize)
      .limit(pageSize + 1)
      .get()

    const rows = res.data || []
    const hasMore = rows.length > pageSize
    const list = (hasMore ? rows.slice(0, pageSize) : rows).map(toClientProduct)

    /*
      第一页为空时打一份诊断日志，并把它一并返回。

      只在「没有任何筛选条件」且 page === 1 时做：
      筛选后为空是正常结果，翻到最后一页拿不到数据也正常，都不该触发探测。
    */
    if (list.length === 0 && page === 1 && !keyword && !category) {
      const info = await collectDiagnostics(OPENID, sellerUserId)
      console.warn('[getSellerProducts] 第一页无数据，诊断信息如下', info)
      return { code: 0, msg: 'ok', list, hasMore: false, debug: info }
    }

    return { code: 0, msg: 'ok', list, hasMore }
  } catch (err) {
    console.error('[getSellerProducts] 查询失败', err)
    return { code: -1, msg: '商品加载失败，请稍后重试' }
  }
}
