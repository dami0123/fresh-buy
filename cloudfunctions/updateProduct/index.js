// cloudfunctions/updateProduct —— 商家修改自己的商品：上架/下架、改库存
//
// 为什么必须有这个云函数：CLAUDE.md「前端开发规范 → API调用」规定所有写操作
// （增删改）必须走云函数，禁止前端直接调数据库 add/update。商品尤其如此 ——
// sellerId 决定这笔商品产生的订单归谁，前端能写它就等于能伪造归属；
// 库存更是能被改成负数，把 createOrder 的库存校验整个绕过去。
// sub-seller/pages/product-manage 的「改库存 / 上架下架」两个按钮原先只弹
// 「待接入 updateProduct 云函数」的提示，本函数就是补上的那一环。
//
// ---- 两条硬性要求（与 createProduct / getSellerProducts 同一套口径）----
//   1. 归属：商品的 sellerId 必须等于**调用者账号的 users._id**。
//      openid 只用于「把请求定位到当前账号」这一步，不做归属键 ——
//      openid 会被账号密码登录的 bindOpenid 在账号之间转移（一个微信身份只有
//      一个 openid），拿它当归属键，同一台设备换个账号登录就能改上一个账号的商品。
//   2. 身份：以 users 集合里的 role 为准，不信任前端传入的 role（可被伪造）。
//
// ---- 入参 ----
//   productId  String  商品的 _id
//   operation  String  'toggleSale'（切换上架/下架）| 'editStock'（修改库存）
//   stockNum   Number  仅 operation = 'editStock' 时需要，新的库存值，须 ≥ 0
//
// ---- 返回码 ----
//    0  成功
//   -1  权限不足（非商家 / 商品不属于本店 / 写入未命中）
//   -2  参数非法（productId、operation、stockNum 缺失或非法；商品不存在）
//
// ⚠️ 与 createProduct 的返回码**正好相反**：那边 -1 是参数错、-2 是权限错。
//    本函数按需求方明确指定的口径写（-1 权限、-2 参数）。两端页面都只判
//    `code !== 0`，所以不影响调用；但将来改调用方的错误分支时，
//    务必先看清楚这个返回值来自哪个函数，别照抄 createProduct 的分支。
const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const products = db.collection('products')
const users = db.collection('users')

/** 操作类型白名单。用常量而不是到处写字符串字面量 —— 拼错时能一眼看出来 */
const OP_TOGGLE_SALE = 'toggleSale'
const OP_EDIT_STOCK = 'editStock'
const VALID_OPERATIONS = [OP_TOGGLE_SALE, OP_EDIT_STOCK]

/** products.status：1 上架 / 0 下架（CLAUDE.md「数据库规范 → products」） */
const STATUS_ON_SALE = 1
const STATUS_OFF_SALE = 0

/** 库存上限与 createProduct 取同一个值 —— 两处的口径必须一致 */
const MAX_STOCK = 999999

/** 返回码 */
const CODE_OK = 0
const CODE_DENIED = -1
const CODE_BAD_PARAM = -2

/**
 * 归一成去空白的字符串。
 * 与 createProduct 的 toText 同款：前端传 null / undefined / 数字都统一成字符串，
 * 免得把 undefined 当成合法值一路带下去。
 */
function toText(value) {
  return String(value == null ? '' : value).trim()
}

/**
 * 把任意值转成「能看出隐形差异」的字符串，专供日志使用。
 *
 * 归属对不上最常见的原因是值里带了不可见字符，或字段压根不存在。
 * String(v) 会把结尾的空格、\n 吞掉，所以统一用 JSON.stringify 显式暴露 ——
 * 「引号内多一个空格」在这种写法下是看得见的。
 * （与 getSellerProducts 的诊断日志同一个思路。）
 */
function describeValue(value) {
  if (typeof value === 'undefined') return '<字段不存在>'
  return JSON.stringify(value)
}

exports.main = async (event = {}) => {
  const { OPENID } = cloud.getWXContext()

  if (!OPENID) {
    return { code: CODE_DENIED, msg: '身份获取失败，请重新登录' }
  }

  const productId = toText(event.productId)
  const operation = toText(event.operation)

  // ==================== 1. 参数校验（在动数据库之前做完） ====================
  if (!productId) {
    return { code: CODE_BAD_PARAM, msg: '缺少商品 ID' }
  }
  if (VALID_OPERATIONS.indexOf(operation) === -1) {
    return {
      code: CODE_BAD_PARAM,
      msg: `操作类型只能是 ${VALID_OPERATIONS.join(' 或 ')}`
    }
  }

  /*
    stockNum 只在 editStock 时校验。

    为什么 toggleSale 不校验它：切换上下架根本用不到库存，
    前端若顺手多传一个（哪怕是 undefined）也不该因此被拒 ——
    校验范围跟着操作类型走，才不会出现「上架按钮因为库存参数没带而报错」。

    ⚠️ '' 必须单独判：Number('') === 0 是有限数，只判 isFinite 会把
       「没填」当成「库存改成 0」，商品会静默变成零库存。
  */
  let stockNum = null
  if (operation === OP_EDIT_STOCK) {
    if (event.stockNum === '' || event.stockNum == null) {
      return { code: CODE_BAD_PARAM, msg: '请输入库存数量' }
    }

    stockNum = Number(event.stockNum)
    if (!Number.isFinite(stockNum)) {
      return { code: CODE_BAD_PARAM, msg: '库存必须是数字' }
    }
    // 负数校验：这是需求点名要加的一条，也是 createOrder 扣减的前提
    if (stockNum < 0) {
      return { code: CODE_BAD_PARAM, msg: '库存不能为负数' }
    }
    if (stockNum > MAX_STOCK) {
      return { code: CODE_BAD_PARAM, msg: `库存不能超过 ${MAX_STOCK}` }
    }
    // 取整：小数库存会让 createOrder 的「剩余 N 件」和扣减都出现半件
    stockNum = Math.floor(stockNum)
  }

  console.log('[updateProduct] 收到请求', { openid: OPENID, productId, operation, stockNum })

  try {
    // ==================== 2. 身份校验：role 以数据库为准 ====================
    const userRes = await users.where({ openid: OPENID }).limit(1).get()
    const user = userRes.data[0]

    if (!user) {
      console.warn('[updateProduct] 拒绝：该 openid 没有对应的 users 记录', { openid: OPENID })
      return { code: CODE_DENIED, msg: '用户不存在，请先进入小程序完成一次登录' }
    }
    if (user.role !== 'seller') {
      console.warn('[updateProduct] 拒绝：非商家账号', {
        openid: OPENID, userId: user._id, role: describeValue(user.role)
      })
      return { code: CODE_DENIED, msg: '无权限：仅商家可修改商品' }
    }

    const sellerUserId = user._id

    // ==================== 3. 读取商品 ====================
    /*
      用 where + limit(1) 而不是 doc(productId).get()：
      后者在文档不存在时会直接抛异常，把「商品被删了」这个正常业务分支
      混进 catch 的「服务端异常」里，日志上分不清。
    */
    const productRes = await products.where({ _id: productId }).limit(1).get()
    const product = productRes.data[0]

    if (!product) {
      console.warn('[updateProduct] 商品不存在', { openid: OPENID, productId })
      return { code: CODE_BAD_PARAM, msg: '商品不存在或已删除' }
    }

    /*
      ==================== 4. 归属校验：本函数存在的主要理由 ====================

      不匹配就拒，并把**双方的原始取值**都打进日志。
      归属对不上时，「看起来一样却匹配不上」与「压根不是同一个值」从现象上
      没法区分，所以日志里都用 describeValue 带引号输出、带上长度。

      ⚠️ sellerId 为空 / 字段缺失的是「建商品时还没有归属字段」时期的老数据。
      这里**刻意不做兼容**（与 getSellerProducts 对无主商品的处理一致）：
      放行等于任何商家都能改无主商品，而本函数是写操作，比只读列表更需要严守
      归属。存量无主商品请用 assignSellerId 云函数补归属。
    */
    if (product.sellerId !== sellerUserId) {
      console.error('[updateProduct] 越权拦截：商品不属于当前商家', {
        openid: OPENID,
        operatorUserId: sellerUserId,
        operatorUserIdRaw: describeValue(sellerUserId),
        operatorUserIdLength: typeof sellerUserId === 'string' ? sellerUserId.length : -1,
        productId,
        productSellerIdRaw: describeValue(product.sellerId),
        productSellerIdLength:
          typeof product.sellerId === 'string' ? product.sellerId.length : -1
      })
      return { code: CODE_DENIED, msg: '无权操作：该商品不属于当前商家' }
    }

    // ==================== 5. 按操作类型算出要写的新值 ====================
    const data = {}
    let successMsg = ''

    if (operation === OP_TOGGLE_SALE) {
      /*
        ⚠️ 取反的是 products.**status**（1 上架 / 0 下架），不是 onSale。

        库里没有 onSale 这个字段 —— onSale 只是前端 product-manage.js 从 status
        映射出来的展示字段（onSale: Number(item.status) === 1）。
        往库里写 onSale 不会报错，但没有任何读方认它，表现是「点了按钮没反应」，
        而且极难排查。改这里前先确认 CLAUDE.md「数据库规范 → products」的字段表。

        status 缺失、或取到 0/1 之外的值时按「当前是下架」处理 → 置为 1 上架，
        与 createProduct「不传 status 时缺省为 1 上架」的倾向一致。
      */
      const currentStatus = Number(product.status)
      const nextStatus = currentStatus === STATUS_ON_SALE ? STATUS_OFF_SALE : STATUS_ON_SALE

      data.status = nextStatus
      successMsg = nextStatus === STATUS_ON_SALE ? '已上架' : '已下架'

      console.log('[updateProduct] 切换上下架', {
        productId,
        name: product.name,
        currentStatusRaw: describeValue(product.status),
        currentStatus,
        nextStatus
      })
    } else {
      data.stock = stockNum
      successMsg = '库存已更新'

      console.log('[updateProduct] 修改库存', {
        productId,
        name: product.name,
        currentStockRaw: describeValue(product.stock),
        nextStock: stockNum
      })
    }

    // updateTime 与 createProduct 保持一致，用 new Date() 而不是 db.serverDate()：
    // 同一个集合里的时间字段写法要统一，否则两处写出来的类型不同、没法直接比较
    data.updateTime = new Date()

    // ==================== 6. 写入 ====================
    /*
      写条件里再带一次 sellerId，而不是只 doc(productId).update()：
      归属校验在第 4 步读过一次，写入时再带一次，两步之间即使 sellerId 被改动
      （正常流程不会，但代价只有几个字符），这次写也会匹配不到任何文档而失效 ——
      越权校验不依赖「读与写之间没有别人动过」这个前提。

      where().update() 只改匹配到的文档，返回 stats.updated 为命中条数。
    */
    const updateRes = await products
      .where({ _id: productId, sellerId: sellerUserId })
      .update({ data })

    const updated = (updateRes && updateRes.stats && updateRes.stats.updated) || 0

    if (updated === 0) {
      // 第 4 步已确认归属，这里还命中 0 条说明写入瞬间条件不再成立，
      // 按越权处理并留全量日志，不猜
      console.error('[updateProduct] 写入未命中任何文档，已按越权处理', {
        openid: OPENID,
        operatorUserId: sellerUserId,
        productId,
        data,
        updateRes
      })
      return { code: CODE_DENIED, msg: '操作未生效，请下拉刷新后重试' }
    }

    /*
      回显写入后的值：前端拿它打日志，也可与控制台里的记录直接比对。
      两个字段都回显（不是只回显本次改的那个），前端不必再判断 operation。
    */
    const result = {
      code: CODE_OK,
      msg: successMsg,
      productId,
      updated,
      status: typeof data.status === 'number' ? data.status : Number(product.status),
      stock: typeof data.stock === 'number' ? data.stock : Number(product.stock)
    }

    console.log('[updateProduct] 修改成功', {
      openid: OPENID,
      operatorUserId: sellerUserId,
      operation,
      name: product.name,
      result
    })

    return result
  } catch (err) {
    /*
      兜底分支：数据库连接、写入失败等未预期异常。

      码归到 -1 只是因为它不属于「参数非法」；它并不是权限问题。
      需求只定义了 0 / -1 / -2 三个码，这里不擅自新增第四个 ——
      调用方（product-manage.js）只判 `code !== 0`，不受影响。
      要区分具体成因，看日志里的 errCode / errMessage / errStack。
    */
    console.error('[updateProduct] 执行失败', {
      openid: OPENID,
      productId,
      operation,
      stockNum,
      errCode: err && err.errCode,
      errMessage: (err && err.message) || String(err),
      errStack: err && err.stack
    })
    return { code: CODE_DENIED, msg: '操作失败，请稍后重试' }
  }
}

/*
  云端测试入参示例（开发者工具 → 云函数 → updateProduct → 云端测试）：

  上架 / 下架（来回切，跑两次就回到原状态）：
    { "productId": "把商品 _id 粘这里", "operation": "toggleSale" }

  改库存：
    { "productId": "把商品 _id 粘这里", "operation": "editStock", "stockNum": 50 }

  注意不要传 sellerId / role —— 归属与身份都由本函数按调用者账号判定，
  传了也会被忽略（前端能写 sellerId 就等于能伪造归属）。

  想看结果：调完回数据库 products 集合确认 status / stock 已变，
  同时「云开发控制台 → 云函数 → updateProduct → 日志」里能看到
  完整的入参、归属比对与写入结果。
*/
