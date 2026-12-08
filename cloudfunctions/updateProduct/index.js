// cloudfunctions/updateProduct —— 商家修改自己的商品
//
// 支持的 operation：
//   toggleSale      上下架切换（服务端按库里的 status 取反）
//   editStock       改库存（绝对值）
//   editInfo        改商品信息（名称 / 分类 / 价格 / 库存 / 图片 / 上下架）—— 商品编辑页用
//   remove          软删除（deleted = true），已产生的订单不受影响
//   batchSetStatus  批量上下架（productIds[] + status）
//
// 为什么写操作必须在这里做（CLAUDE.md「前端开发规范」）：
//   sellerId 决定这笔商品产生的订单归谁，前端能写它就等于能伪造归属；
//   库存能被改成负数，会把 createOrder 的库存校验整个绕过去。
//
// ---- 三条硬性要求 ----
//   1. 归属：products.sellerId 必须等于调用者账号的 users._id（不是 openid，
//      openid 会随账号密码登录在账号之间转移）；
//   2. 身份：以 users.role === 'seller' 为准，不信任前端传入；
//   3. 并发：读-判断-写之间可能被别人插进来，所以**关键写操作都带条件**
//      （where 里带上「读到的旧值」），命中 0 条就报「状态已变化，请刷新」，
//      而不是把别人的修改覆盖掉。
//
// ---- 返回码（本次统一口径，与 createProduct 一致）----
//    0  成功
//   -1  参数 / 业务错误（缺参、商品不存在、库存非法、并发冲突……）
//   -2  权限错误（非商家、商品不属于本店）
// ⚠️ 历史版本里这两个码是相反的（-1 权限 / -2 参数），本次统一成上面的口径。
//    调用方都只判 `code !== 0`，因此不影响前端；但新增调用方请按新口径理解。
const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const _ = db.command
const products = db.collection('products')
const users = db.collection('users')

/** 操作类型白名单 */
const OP_TOGGLE_SALE = 'toggleSale'
const OP_EDIT_STOCK = 'editStock'
const OP_EDIT_INFO = 'editInfo'
const OP_REMOVE = 'remove'
const OP_BATCH_STATUS = 'batchSetStatus'

/** products.status：1 上架 / 0 下架 */
const STATUS_ON_SALE = 1
const STATUS_OFF_SALE = 0

/** 字段上限，与 createProduct 保持同一套口径 */
const MAX_NAME_LENGTH = 60
const MAX_PRICE = 1000000
const MAX_STOCK = 999999
const MAX_IMAGES = 9

/** 批量操作上限：一次请求最多改 20 个商品 */
const MAX_BATCH = 20

/** 返回码 */
const CODE_OK = 0
const CODE_BAD_PARAM = -1
const CODE_DENIED = -2

function toText(value) {
  return String(value == null ? '' : value).trim()
}

/** 日志用：把值连引号一起打出来，隐形空格 / 空串 / 字段缺失一眼可辨 */
function describeValue(value) {
  if (typeof value === 'undefined') return '<字段不存在>'
  return JSON.stringify(value)
}

/** openid 脱敏：日志只留前 6 后 4 */
function maskOpenid(openid) {
  const value = String(openid || '')
  if (value.length <= 10) return value ? '***' : ''
  return value.slice(0, 6) + '***' + value.slice(-4)
}

/**
 * 校验并规整「商品信息」表单（editInfo 用）。
 * 规则与 createProduct 的 normalizeProduct 逐条对齐 —— 两处不一致时，
 * 会出现「新增能过、编辑不能过」这种说不清的问题。
 */
function normalizeInfo(input) {
  const name = toText(input.name)
  if (!name) return { ok: false, msg: '请填写商品名称', data: null }
  if (name.length > MAX_NAME_LENGTH) {
    return { ok: false, msg: `商品名称不能超过 ${MAX_NAME_LENGTH} 个字`, data: null }
  }

  const category = toText(input.category)
  if (!category) return { ok: false, msg: '请选择商品分类', data: null }

  const price = Number(input.price)
  if (!Number.isFinite(price) || price < 0) {
    return { ok: false, msg: '请输入正确的商品价格', data: null }
  }
  if (price > MAX_PRICE) return { ok: false, msg: '商品价格超出允许范围', data: null }

  const stock = Math.floor(Number(input.stock))
  if (!Number.isFinite(stock) || stock < 0) {
    return { ok: false, msg: '请输入正确的商品库存', data: null }
  }
  if (stock > MAX_STOCK) return { ok: false, msg: '商品库存超出允许范围', data: null }

  const images = (Array.isArray(input.images) ? input.images : [])
    .map(toText)
    .filter(Boolean)

  if (images.length === 0) return { ok: false, msg: '请至少上传一张商品图片', data: null }
  if (images.length > MAX_IMAGES) {
    return { ok: false, msg: `最多上传 ${MAX_IMAGES} 张商品图片`, data: null }
  }

  const rawStatus = input.status == null ? STATUS_ON_SALE : Number(input.status)
  if ([STATUS_ON_SALE, STATUS_OFF_SALE].indexOf(rawStatus) === -1) {
    return { ok: false, msg: '商品状态只能是 1（上架）或 0（下架）', data: null }
  }

  return {
    ok: true,
    msg: '',
    data: { name, category, price, stock, images, status: rawStatus }
  }
}

exports.main = async (event = {}) => {
  const { OPENID } = cloud.getWXContext()

  if (!OPENID) {
    return { code: CODE_DENIED, msg: '身份获取失败，请重新登录' }
  }

  const operation = toText(event.operation)
  const productId = toText(event.productId)
  const validOps = [OP_TOGGLE_SALE, OP_EDIT_STOCK, OP_EDIT_INFO, OP_REMOVE, OP_BATCH_STATUS]

  if (validOps.indexOf(operation) === -1) {
    return { code: CODE_BAD_PARAM, msg: `操作类型只能是 ${validOps.join(' / ')}` }
  }

  // 批量操作走 productIds，其余走 productId
  const productIds = (Array.isArray(event.productIds) ? event.productIds : [])
    .map(toText)
    .filter(Boolean)

  if (operation === OP_BATCH_STATUS) {
    if (productIds.length === 0) return { code: CODE_BAD_PARAM, msg: '请选择要操作的商品' }
    if (productIds.length > MAX_BATCH) {
      return { code: CODE_BAD_PARAM, msg: `单次最多操作 ${MAX_BATCH} 个商品` }
    }
  } else if (!productId) {
    return { code: CODE_BAD_PARAM, msg: '缺少商品 ID' }
  }

  // ---- 参数预校验（在动数据库之前做完）----
  let stockNum = null
  let info = null
  let targetStatus = null

  if (operation === OP_EDIT_STOCK) {
    if (event.stockNum === '' || event.stockNum == null) {
      return { code: CODE_BAD_PARAM, msg: '请输入库存数量' }
    }
    stockNum = Number(event.stockNum)
    if (!Number.isFinite(stockNum)) return { code: CODE_BAD_PARAM, msg: '库存必须是数字' }
    if (stockNum < 0) return { code: CODE_BAD_PARAM, msg: '库存不能为负数' }
    if (stockNum > MAX_STOCK) {
      return { code: CODE_BAD_PARAM, msg: `库存不能超过 ${MAX_STOCK}` }
    }
    stockNum = Math.floor(stockNum)
  }

  if (operation === OP_EDIT_INFO) {
    const check = normalizeInfo(event.product || {})
    if (!check.ok) return { code: CODE_BAD_PARAM, msg: check.msg }
    info = check.data
  }

  if (operation === OP_BATCH_STATUS) {
    targetStatus = Number(event.status)
    if ([STATUS_ON_SALE, STATUS_OFF_SALE].indexOf(targetStatus) === -1) {
      return { code: CODE_BAD_PARAM, msg: '目标状态只能是 1（上架）或 0（下架）' }
    }
  }

  try {
    // ==================== 身份校验 ====================
    const userRes = await users.where({ openid: OPENID }).limit(1).get()
    const user = userRes.data[0]

    if (!user) {
      return { code: CODE_DENIED, msg: '用户不存在，请先进入小程序完成一次登录' }
    }
    if (user.role !== 'seller') {
      console.warn('[updateProduct] 拒绝：非商家账号', {
        openid: maskOpenid(OPENID),
        accountId: user._id,
        role: describeValue(user.role)
      })
      return { code: CODE_DENIED, msg: '无权限：仅商家可修改商品' }
    }

    const sellerUserId = user._id
    const now = new Date()

    // ==================== 批量上下架 ====================
    if (operation === OP_BATCH_STATUS) {
      const updateRes = await products
        .where({
          _id: _.in(productIds),
          sellerId: sellerUserId,
          deleted: _.neq(true)
        })
        .update({ data: { status: targetStatus, updateTime: now } })

      const updated = (updateRes.stats && updateRes.stats.updated) || 0
      if (updated === 0) {
        return { code: CODE_BAD_PARAM, msg: '没有可操作的商品，请下拉刷新后重试' }
      }

      console.log('[updateProduct] 批量修改状态', {
        accountId: sellerUserId,
        count: productIds.length,
        status: targetStatus,
        updated
      })

      return {
        code: CODE_OK,
        msg: targetStatus === STATUS_ON_SALE ? `已上架 ${updated} 个商品` : `已下架 ${updated} 个商品`,
        updated,
        status: targetStatus
      }
    }

    // ==================== 单个商品：读 + 归属校验 ====================
    // 用 where + limit(1) 而不是 doc().get()：后者文档不存在时直接抛异常，
    // 会把「商品被删了」这个正常业务分支混进 catch 的服务端异常里
    const productRes = await products.where({ _id: productId }).limit(1).get()
    const product = productRes.data[0]

    if (!product || product.deleted === true) {
      return { code: CODE_BAD_PARAM, msg: '商品不存在或已删除' }
    }

    if (product.sellerId !== sellerUserId) {
      console.error('[updateProduct] 越权拦截：商品不属于当前商家', {
        openid: maskOpenid(OPENID),
        operatorUserId: sellerUserId,
        operatorUserIdRaw: describeValue(sellerUserId),
        productId,
        productSellerIdRaw: describeValue(product.sellerId)
      })
      return { code: CODE_DENIED, msg: '无权操作：该商品不属于当前商家' }
    }

    // ==================== 软删除 ====================
    if (operation === OP_REMOVE) {
      const updateRes = await products
        .where({ _id: productId, sellerId: sellerUserId, deleted: _.neq(true) })
        .update({
          data: {
            deleted: true,
            // 同时下架：买家端 getProducts 过滤 status != 0，双保险
            status: STATUS_OFF_SALE,
            deleteTime: now,
            updateTime: now
          }
        })

      const updated = (updateRes.stats && updateRes.stats.updated) || 0
      if (updated === 0) {
        return { code: CODE_BAD_PARAM, msg: '操作未生效，请下拉刷新后重试' }
      }

      console.log('[updateProduct] 商品已软删除', {
        accountId: sellerUserId,
        productId,
        name: product.name
      })

      // 已产生的订单里有商品快照（items[].name/price/image），删商品不影响历史订单
      return { code: CODE_OK, msg: '商品已删除', productId, deleted: true }
    }

    // ==================== 改信息 ====================
    if (operation === OP_EDIT_INFO) {
      const updateRes = await products
        .where({ _id: productId, sellerId: sellerUserId, deleted: _.neq(true) })
        .update({ data: { ...info, updateTime: now } })

      const updated = (updateRes.stats && updateRes.stats.updated) || 0
      if (updated === 0) {
        return { code: CODE_BAD_PARAM, msg: '操作未生效，请下拉刷新后重试' }
      }

      return {
        code: CODE_OK,
        msg: '商品已更新',
        productId,
        updated,
        status: info.status,
        stock: info.stock
      }
    }

    // ==================== 改库存（带旧值条件，防覆盖并发修改）====================
    if (operation === OP_EDIT_STOCK) {
      const currentStock = Number(product.stock) || 0
      // 历史数据可能没有 stock 字段：这时用「字段不存在」作为比较条件，
      // 否则 `stock: 0` 永远匹配不到没有该字段的文档，改库存会一直报并发冲突
      const stockCond = typeof product.stock === 'number' ? currentStock : _.exists(false)

      const updateRes = await products
        .where({
          _id: productId,
          sellerId: sellerUserId,
          deleted: _.neq(true),
          stock: stockCond
        })
        .update({ data: { stock: stockNum, updateTime: now } })

      const updated = (updateRes.stats && updateRes.stats.updated) || 0
      if (updated === 0) {
        return {
          code: CODE_BAD_PARAM,
          msg: '库存已被其他操作修改，请下拉刷新后重试'
        }
      }

      return { code: CODE_OK, msg: '库存已更新', productId, updated, stock: stockNum }
    }

    // ==================== 上下架切换（带旧值条件）====================
    const currentStatus = Number(product.status) === STATUS_ON_SALE ? STATUS_ON_SALE : STATUS_OFF_SALE
    const nextStatus = currentStatus === STATUS_ON_SALE ? STATUS_OFF_SALE : STATUS_ON_SALE

    // 同库存：status 字段缺失时用「字段不存在」比较，避免条件永远不命中
    const statusCond = typeof product.status === 'number' ? currentStatus : _.exists(false)

    const updateRes = await products
      .where({
        _id: productId,
        sellerId: sellerUserId,
        deleted: _.neq(true),
        status: statusCond
      })
      .update({ data: { status: nextStatus, updateTime: now } })

    const updated = (updateRes.stats && updateRes.stats.updated) || 0
    if (updated === 0) {
      return { code: CODE_BAD_PARAM, msg: '商品状态已变化，请下拉刷新后重试' }
    }

    return {
      code: CODE_OK,
      msg: nextStatus === STATUS_ON_SALE ? '已上架' : '已下架',
      productId,
      updated,
      status: nextStatus
    }
  } catch (err) {
    console.error('[updateProduct] 执行失败', {
      openid: maskOpenid(OPENID),
      productId,
      operation,
      errCode: err && err.errCode,
      errMessage: (err && err.message) || String(err),
      errStack: err && err.stack
    })
    return { code: CODE_BAD_PARAM, msg: '操作失败，请稍后重试' }
  }
}
