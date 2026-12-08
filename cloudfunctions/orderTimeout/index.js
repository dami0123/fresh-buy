// cloudfunctions/orderTimeout —— 订单超时兜底
//
// 两条规则：
//   1. 待发货（1）超过 PENDING_SHIP_HOURS 小时仍未发货 → 6 已关闭（closeType=timeout），并回补库存；
//   2. 配送中（3）超过 DELIVERING_DAYS 天买家仍未确认收货 → 自动 4 已完成（autoConfirm=true）。
//
// 触发方式（两种，互为补充）：
//   A. 定时触发器：config.json 里声明了 timer 触发器（每天 03:00）。
//      部分开发者工具/控制台版本没有「上传触发器 / 触发器」入口，那就用 B。
//   B. 懒执行：getMyOrders / getSellerOrders 在「订单列表第一页」会调用本函数，
//      每个云函数实例最多每 30 分钟一次。这样即使没有定时器，只要小程序被使用，
//      超时订单也会被处理。
//   两种方式同时存在也没问题：本函数内全是条件更新，重复执行是幂等的。
const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const _ = db.command
const orders = db.collection('orders')
const products = db.collection('products')

/** 待发货超时阈值（小时） */
const PENDING_SHIP_HOURS = 48

/** 配送中自动确认收货阈值（天） */
const DELIVERING_DAYS = 7

/**
 * 单次最多处理多少条。
 * 云函数超时默认只有 3 秒，一次处理太多会在半路被掐断；
 * 没处理完的会留给下一次（懒执行最多 30 分钟后再来一次）。
 */
const BATCH_LIMIT = 20

async function restoreStock(items) {
  for (const item of items) {
    const productId = item && item.productId
    const count = Number(item && item.count) || 0
    if (!productId || count <= 0) continue

    try {
      await products.doc(productId).update({ data: { stock: _.inc(count) } })
    } catch (err) {
      console.error('[orderTimeout] 库存回补失败，需人工核对', {
        productId,
        count,
        errMessage: (err && err.errMessage) || (err && err.message) || String(err)
      })
    }
  }
}

/** 关闭一笔待发货订单（条件更新保证只关一次） */
async function closePendingOrder(order, now) {
  const updateRes = await orders
    .where({ _id: order._id, status: 1 })
    .update({
      data: {
        status: 6,
        closeType: 'timeout',
        closeReason: `超过 ${PENDING_SHIP_HOURS} 小时未发货，系统自动关闭`,
        closedAt: now,
        updateTime: now
      }
    })

  const updated = (updateRes.stats && updateRes.stats.updated) || 0
  if (!updated) return false

  await restoreStock(Array.isArray(order.items) ? order.items : [])
  return true
}

/** 自动确认收货（条件更新保证只完成一次） */
async function autoConfirmOrder(order, now) {
  const updateRes = await orders
    .where({ _id: order._id, status: 3 })
    .update({
      data: {
        status: 4,
        receiveAt: now,
        autoConfirm: true,
        updateTime: now
      }
    })

  return !!((updateRes.stats && updateRes.stats.updated) || 0)
}

exports.main = async () => {
  const now = new Date()
  const shipDeadline = new Date(now.getTime() - PENDING_SHIP_HOURS * 3600 * 1000)
  const deliverDeadline = new Date(now.getTime() - DELIVERING_DAYS * 24 * 3600 * 1000)

  let closed = 0
  let autoConfirmed = 0

  try {
    // ---- 1. 待发货超时关闭 ----
    const pendingRes = await orders
      .where({ status: 1, createTime: _.lt(shipDeadline) })
      .limit(BATCH_LIMIT)
      .get()

    for (const order of pendingRes.data || []) {
      if (await closePendingOrder(order, now)) closed += 1
    }

    // ---- 2. 配送中超时自动确认收货 ----
    // 优先按 shipTime 判断；老订单没有 shipTime 时退回 createTime（分两次查，避免嵌套逻辑命令）
    const deliveringRes = await orders
      .where({ status: 3, shipTime: _.lt(deliverDeadline) })
      .limit(BATCH_LIMIT)
      .get()

    for (const order of deliveringRes.data || []) {
      if (await autoConfirmOrder(order, now)) autoConfirmed += 1
    }

    if (autoConfirmed < BATCH_LIMIT) {
      const legacyRes = await orders
        .where({
          status: 3,
          shipTime: _.exists(false),
          createTime: _.lt(deliverDeadline)
        })
        .limit(BATCH_LIMIT - autoConfirmed)
        .get()

      for (const order of legacyRes.data || []) {
        if (await autoConfirmOrder(order, now)) autoConfirmed += 1
      }
    }

    console.log('[orderTimeout] 执行完成', {
      closed,
      autoConfirmed,
      pendingShipHours: PENDING_SHIP_HOURS,
      deliveringDays: DELIVERING_DAYS
    })

    return {
      code: 0,
      msg: 'ok',
      closed,
      autoConfirmed,
      pendingShipHours: PENDING_SHIP_HOURS,
      deliveringDays: DELIVERING_DAYS
    }
  } catch (err) {
    console.error('[orderTimeout] 执行失败', err)
    return { code: -1, msg: '超时处理失败，请查看云函数日志' }
  }
}
