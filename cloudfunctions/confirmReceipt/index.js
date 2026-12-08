// cloudfunctions/confirmReceipt —— 买家确认收货（3 配送中 → 4 已完成）
//
// 为什么需要它：买家端订单详情页早就调这个函数了，但仓库里一直没有实现，
// 点「确认收货」必然失败，订单永远停在「配送中」。本函数补上这一环。
//
// 状态流转：3 配送中 → 4 已完成，并写入 receiveAt（售后判责与售后时限都依赖它）。
//
// 两个实现要点：
//   1. 归属键是 order.buyerId === 账号 users._id（不是 openid，openid 会在账号之间转移）；
//   2. **条件更新**：把「状态校验」写进 where，和 update 合成一次原子操作。
//      先 get 判断再 update 的写法在两台设备同时点「确认收货」时都会通过校验，
//      后写的那个会把先写的覆盖掉（这里虽然结果相同，但同一模式在退款/补发上是真事故）。
const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const users = db.collection('users')
const orders = db.collection('orders')

/** 只允许从「配送中」确认收货 */
const STATUS_DELIVERING = 3
const STATUS_FINISHED = 4

/** 状态文案，仅用于报错，与 utils/constant.js 的 ORDER_STATUS_TEXT 一致 */
const STATUS_TEXT = {
  1: '待发货',
  2: '待确认发货',
  3: '配送中',
  4: '已完成',
  5: '售后中',
  6: '已关闭'
}

exports.main = async (event = {}) => {
  const { OPENID } = cloud.getWXContext()

  if (!OPENID) {
    return { code: -1, msg: '身份获取失败，请重新登录后再试' }
  }

  const orderId = String(event.orderId == null ? '' : event.orderId).trim()
  if (!orderId) {
    return { code: -1, msg: '缺少订单 ID' }
  }

  try {
    // openid 只用来「定位当前登录的是哪个账号」，归属比较一律用 _id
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
      console.warn('[confirmReceipt] 越权尝试：订单不属于当前账号', {
        orderId,
        accountId: account._id,
        orderBuyerId: order.buyerId || ''
      })
      return { code: -2, msg: '无权限操作，该订单不属于当前账号' }
    }

    const now = new Date()

    // 条件更新：where 里带 status=3，没命中就说明状态已被别处改过，不会误写
    const updateRes = await orders
      .where({ _id: orderId, buyerId: account._id, status: STATUS_DELIVERING })
      .update({
        data: {
          status: STATUS_FINISHED,
          receiveAt: now,
          updateTime: now,
          operatorOpenid: OPENID
        }
      })

    const updated = (updateRes.stats && updateRes.stats.updated) || 0
    if (updated === 0) {
      const current = Number(order.status)
      console.warn('[confirmReceipt] 状态已变化，确认收货未生效', {
        orderId,
        readStatus: current,
        expectedStatus: STATUS_DELIVERING
      })
      return {
        code: -1,
        msg: current === STATUS_FINISHED
          ? '订单已确认收货，请下拉刷新查看'
          : `当前订单为「${STATUS_TEXT[current] || '未知'}」，不能确认收货`
      }
    }

    console.log('[confirmReceipt] 确认收货成功', {
      orderId,
      orderNo: order.orderNo,
      fromStatus: STATUS_DELIVERING,
      toStatus: STATUS_FINISHED
    })

    return {
      code: 0,
      msg: '已确认收货，订单完成',
      orderId,
      status: STATUS_FINISHED
    }
  } catch (err) {
    console.error('[confirmReceipt] 确认收货失败', { orderId, err })
    return { code: -1, msg: '确认收货失败，请稍后重试' }
  }
}
