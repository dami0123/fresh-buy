// cloudfunctions/migrateOrderStatus —— 开发期一次性迁移：状态机重构后的存量数据
//
// 2026-12 重构要点：2 待确认发货被废弃，商家发货即 3 配送中。
// 本脚本做两件事：
//   1. 把 status=2 的老订单改成 3（它们本来就已经发了货、只差买家确认照片）；
//   2. 给 status=6 的老订单补 closeType（重构前关闭的订单没有这个字段）。
//
// ⚠️ 开发期脚本，上线前删除。执行一次即可，重复执行是幂等的
//    （第二次 2→3 会命中 0 条；closeType 已存在的不会再被改）。
const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const _ = db.command
const orders = db.collection('orders')

/** 6 状态关闭原因的推断顺序（老数据可用的线索只有 cancelBy 与 return.resolution） */
const CLOSE_SCAN_LIMIT = 100

exports.main = async () => {
  const now = new Date()
  const result = {
    migrated23: 0,
    backfilledCloseType: 0,
    unknownClose: 0
  }

  try {
    // ---- 1. 2 → 3 ----
    const migrateRes = await orders.where({ status: 2 }).update({
      data: {
        status: 3,
        statusMigratedAt: now,
        updateTime: now
      }
    })
    result.migrated23 = (migrateRes.stats && migrateRes.stats.updated) || 0

    // ---- 2. 补 closeType ----
    const closedRes = await orders
      .where({ status: 6, closeType: _.exists(false) })
      .limit(CLOSE_SCAN_LIMIT)
      .get()

    for (const order of closedRes.data || []) {
      let closeType = 'unknown'

      if (order.return && order.return.resolution === 'refund') closeType = 'refund'
      else if (order.cancelBy === 'seller') closeType = 'seller_cancel'

      if (closeType === 'unknown') result.unknownClose += 1

      await orders.doc(order._id).update({
        data: { closeType, closeReason: order.cancelReason || '', updateTime: now }
      })
      result.backfilledCloseType += 1
    }

    console.log('[migrateOrderStatus] 迁移完成', result)
    return { code: 0, msg: '迁移完成', ...result }
  } catch (err) {
    console.error('[migrateOrderStatus] 迁移失败', err)
    return { code: -1, msg: '迁移失败，请查看云函数日志', ...result }
  }
}
