// cloudfunctions/rejectOrder —— 买家拒收（3 配送中 → 6 已关闭）
//
// 为什么单独一个函数、不走售后判责：
//   配送中意味着货还没确认收到，此时不存在「收货后存放变质」的问题，
//   拿买家随手拍的一张图去和发货照片比对，既不成立也容易误判。
//   所以拒收是一条**不判责**的短路径：填原因 → 关闭订单 → 回补库存。
//
// 库存：拒收意味着货退回商家，库存必须加回去（与「货损退款」不同：
//   后者货不退回，不回补）。
const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const _ = db.command
const users = db.collection('users')
const orders = db.collection('orders')
const products = db.collection('products')

const STATUS_DELIVERING = 3
const STATUS_CLOSED = 6
const MAX_REASON_LEN = 100

function maskOpenid(openid) {
  const value = String(openid || '')
  if (value.length <= 10) return value ? '***' : ''
  return value.slice(0, 6) + '***' + value.slice(-4)
}

/** 拒收 → 货退回商家 → 按订单 items 逐项补回库存 */
async function restoreStock(items) {
  for (const item of items) {
    const productId = item && item.productId
    const count = Number(item && item.count) || 0
    if (!productId || count <= 0) continue

    try {
      await products.doc(productId).update({ data: { stock: _.inc(count) } })
    } catch (err) {
      console.error('[rejectOrder] 库存回补失败，需人工核对', {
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
  if (!reason) return { code: -1, msg: '请填写拒收原因' }
  if (reason.length > MAX_REASON_LEN) {
    return { code: -1, msg: `拒收原因最多 ${MAX_REASON_LEN} 字` }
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
      console.warn('[rejectOrder] 越权尝试：订单不属于当前账号', {
        orderId,
        openid: maskOpenid(OPENID),
        accountId: account._id
      })
      return { code: -2, msg: '无权限操作，该订单不属于当前账号' }
    }

    if (Number(order.status) !== STATUS_DELIVERING) {
      return { code: -1, msg: '只有「配送中」的订单可以拒收' }
    }

    const now = new Date()

    // 条件更新：状态必须仍是 3，避免与「确认收货」并发时互相覆盖
    const updateRes = await orders
      .where({ _id: orderId, buyerId: account._id, status: STATUS_DELIVERING })
      .update({
        data: {
          status: STATUS_CLOSED,
          closeType: 'rejected',
          closeReason: reason,
          closedAt: now,
          rejection: { reason, time: now },
          updateTime: now,
          operatorOpenid: OPENID
        }
      })

    const updated = (updateRes.stats && updateRes.stats.updated) || 0
    if (updated === 0) {
      return { code: -1, msg: '订单状态已变化，请下拉刷新后重试' }
    }

    await restoreStock(Array.isArray(order.items) ? order.items : [])

    console.log('[rejectOrder] 买家拒收，订单关闭并回补库存', {
      orderId,
      orderNo: order.orderNo,
      accountId: account._id,
      reason
    })

    return {
      code: 0,
      msg: '已拒收，订单关闭；商家会收到通知',
      orderId,
      status: STATUS_CLOSED
    }
  } catch (err) {
    console.error('[rejectOrder] 拒收失败', { orderId, err })
    return { code: -1, msg: '拒收失败，请稍后重试' }
  }
}
