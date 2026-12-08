// cloudfunctions/cancelOrderBySeller —— 商家取消订单（缺货 / 无法发货）
//
// 场景：买家下单后商家发现没货、或地址无法配送。原流程里商家没有任何出口，
// 订单只能永远挂在「待发货」；买家端也看不到原因，只能反复催。
//
// 状态流转：1 待发货 → 6 已关闭（终态），写 cancelReason / cancelBy / closedAt。
// 归属：order.sellerId === 调用者 users._id（严格相等，拒绝无归属老订单）。
//
// 库存回补：createOrder 已经扣过库存，取消意味着货没出去，必须按订单 items 逐项补回。
// 补不回去不算失败 —— 订单取消是主操作，库存回补失败只记日志（需人工核对）。
const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const _ = db.command
const users = db.collection('users')
const orders = db.collection('orders')
const products = db.collection('products')

/** 只有「待发货」能被商家取消 */
const STATUS_PENDING_SHIP = 1
const STATUS_CLOSED = 6

/** 与前端 reason 输入框的 maxlength 保持一致 */
const MAX_REASON_LEN = 100

/** openid 脱敏：日志只留前 6 后 4 */
function maskOpenid(openid) {
  const value = String(openid || '')
  if (value.length <= 10) return value ? '***' : ''
  return value.slice(0, 6) + '***' + value.slice(-4)
}

/**
 * 把订单里的商品数量补回库存。
 * 用 _.inc 原子写，避免「先读再写回」把并发中的其它扣减覆盖掉。
 * 失败只记日志：商品可能已被软删除，但库存回补失败不应让订单取消回滚。
 */
async function restoreStock(items) {
  for (const item of items) {
    const productId = item && item.productId
    const count = Number(item && item.count) || 0
    if (!productId || count <= 0) continue

    try {
      await products.doc(productId).update({ data: { stock: _.inc(count) } })
    } catch (err) {
      console.error('[cancelOrderBySeller] 库存回补失败，需人工核对', {
        productId,
        name: item.name || '',
        count,
        errMessage: (err && err.errMessage) || (err && err.message) || String(err)
      })
    }
  }
}

exports.main = async (event = {}) => {
  const { OPENID } = cloud.getWXContext()

  if (!OPENID) {
    return { code: -1, msg: '身份获取失败，请重新登录后再试' }
  }

  const orderId = String(event.orderId == null ? '' : event.orderId).trim()
  const reason = String(event.reason == null ? '' : event.reason).trim()

  if (!orderId) return { code: -1, msg: '缺少订单 ID' }
  if (!reason) return { code: -1, msg: '请填写取消原因' }
  if (reason.length > MAX_REASON_LEN) {
    return { code: -1, msg: `取消原因最多 ${MAX_REASON_LEN} 字` }
  }

  try {
    const userRes = await users.where({ openid: OPENID }).limit(1).get()
    const user = userRes.data[0]
    if (!user || user.role !== 'seller') {
      return { code: -2, msg: '无权限：仅商家可取消订单' }
    }

    const sellerUserId = user._id

    const orderRes = await orders.doc(orderId).get().catch(() => null)
    const order = orderRes && orderRes.data
    if (!order) {
      return { code: -1, msg: '订单不存在' }
    }

    if (!order.sellerId || order.sellerId !== sellerUserId) {
      console.warn('[cancelOrderBySeller] 越权拦截：订单不属于当前商家', {
        orderId,
        openid: maskOpenid(OPENID),
        sellerUserId,
        orderSellerId: order.sellerId || ''
      })
      return { code: -2, msg: '无权限操作，该订单不属于当前商家' }
    }

    if (Number(order.status) !== STATUS_PENDING_SHIP) {
      return { code: -1, msg: '只有「待发货」的订单可以取消' }
    }

    const now = new Date()

    // 条件更新：状态必须仍是 1，避免与买家/系统其它操作并发时把已完成订单改成关闭
    const updateRes = await orders
      .where({ _id: orderId, sellerId: sellerUserId, status: STATUS_PENDING_SHIP })
      .update({
        data: {
          status: STATUS_CLOSED,
          cancelReason: reason,
          cancelBy: 'seller',
          // 6「已关闭」有五种成因，必须写 closeType 才能区分文案与库存处理
          closeType: 'seller_cancel',
          closeReason: reason,
          closedAt: now,
          updateTime: now,
          operatorOpenid: OPENID
        }
      })

    const updated = (updateRes.stats && updateRes.stats.updated) || 0
    if (updated === 0) {
      return { code: -1, msg: '订单状态已变化，请下拉刷新后重试' }
    }

    await restoreStock(Array.isArray(order.items) ? order.items : [])

    console.log('[cancelOrderBySeller] 订单已取消并回补库存', {
      orderId,
      orderNo: order.orderNo,
      accountId: sellerUserId,
      reason
    })

    return {
      code: 0,
      msg: '订单已取消，库存已回补',
      orderId,
      status: STATUS_CLOSED
    }
  } catch (err) {
    console.error('[cancelOrderBySeller] 取消订单失败', { orderId, err })
    return { code: -1, msg: '取消订单失败，请稍后重试' }
  }
}
