// cloudfunctions/cancelOrderByBuyer —— 买家取消订单（1 待发货 → 6 已关闭）
//
// 补齐「未发货可取消」这个最基本的出口：此前买家下错单只能等商家发货后再走售后。
// 状态机重构后 2 已废弃，所以买家能取消的窗口就是「商家发货之前」= status 1。
//
// 库存：下单时已扣，取消意味着货没出去 → 按 items 回补。
// 归属：order.buyerId === 调用者 users._id。
const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const _ = db.command
const users = db.collection('users')
const orders = db.collection('orders')
const products = db.collection('products')

const STATUS_PENDING_SHIP = 1
const STATUS_CLOSED = 6
const MAX_REASON_LEN = 100

function maskOpenid(openid) {
  const value = String(openid || '')
  if (value.length <= 10) return value ? '***' : ''
  return value.slice(0, 6) + '***' + value.slice(-4)
}

async function restoreStock(items) {
  for (const item of items) {
    const productId = item && item.productId
    const count = Number(item && item.count) || 0
    if (!productId || count <= 0) continue

    try {
      await products.doc(productId).update({ data: { stock: _.inc(count) } })
    } catch (err) {
      console.error('[cancelOrderByBuyer] 库存回补失败，需人工核对', {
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
  // 取消原因选填：买家可能只是改主意了，不强制填
  const reason = String(event.reason == null ? '' : event.reason).trim() || '买家取消'

  if (!orderId) return { code: -1, msg: '缺少订单 ID' }
  if (reason.length > MAX_REASON_LEN) {
    return { code: -1, msg: `取消原因最多 ${MAX_REASON_LEN} 字` }
  }

  try {
    const accountRes = await users.where({ openid: OPENID }).limit(1).get()
    const account = accountRes.data[0]
    if (!account) {
      return { code: -1, msg: '账号信息缺失，请重新登录后再试' }
    }

    const orderRes = await orders.doc(orderId).get().catch(() => null)
    const order = orderRes && orderRes.data
    if (!order) {
      return { code: -1, msg: '订单不存在' }
    }

    if (order.buyerId !== account._id) {
      console.warn('[cancelOrderByBuyer] 越权尝试：订单不属于当前账号', {
        orderId,
        openid: maskOpenid(OPENID),
        accountId: account._id
      })
      return { code: -2, msg: '无权限操作，该订单不属于当前账号' }
    }

    if (Number(order.status) !== STATUS_PENDING_SHIP) {
      return {
        code: -1,
        msg: '商家已发货，订单不能直接取消；若不需要可以拒收'
      }
    }

    const now = new Date()

    const updateRes = await orders
      .where({ _id: orderId, buyerId: account._id, status: STATUS_PENDING_SHIP })
      .update({
        data: {
          status: STATUS_CLOSED,
          closeType: 'buyer_cancel',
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

    console.log('[cancelOrderByBuyer] 买家取消订单，库存已回补', {
      orderId,
      orderNo: order.orderNo,
      accountId: account._id,
      reason
    })

    return {
      code: 0,
      msg: '订单已取消，库存已回补',
      orderId,
      status: STATUS_CLOSED
    }
  } catch (err) {
    console.error('[cancelOrderByBuyer] 取消订单失败', { orderId, err })
    return { code: -1, msg: '取消订单失败，请稍后重试' }
  }
}
