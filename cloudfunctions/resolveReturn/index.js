// cloudfunctions/resolveReturn —— 买家选择售后的收尾方式（退款 / 补发商品）
//
// 为什么需要它：AI 判责判定为商家责任后，订单停在 5「售后中」，
// 买家端订单详情会给出「申请退款 / 补发商品」两个按钮，但仓库里一直没有这个函数，
// 点下去必然失败，订单永远卡在售后中 —— 售后链路的最后一环是断的。
//
// 状态流转（CLAUDE.md「订单状态机」）：
//   退款 refund：5 售后中 → 6 已关闭（终态，写 return.refundAt / closedAt）
//   补发 reship：5 售后中 → 1 待发货（reshipCount+1，商家重新走拍照发货环）
//
// 三个实现要点：
//   1. 归属键 = order.buyerId === 账号 users._id；
//   2. 只在「系统已判定商家责任（return.liable === true）且尚未收尾」时允许，
//      与买家端 canResolveReturn 的渲染条件一一对应；
//   3. **条件更新**（where 带 status=5）保证同一订单只能被收尾一次。
//
// 补发时为什么要把当前这轮发货照片归档：
//   shipOrder 的归档逻辑是「覆盖 shipPhotos 前把旧一轮 push 进 shipPhotoHistory」。
//   补发把 shipPhotos 清空、状态退回 1，商家下次发货面对的是空数组，
//   若不在这里先归档，这一轮照片就永远丢了 —— 而它正是下一轮售后判责的基准图。
const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const _ = db.command
const users = db.collection('users')
const orders = db.collection('orders')
const returnOrders = db.collection('returnOrder')
const products = db.collection('products')

/** 售后中 */
const STATUS_AFTER_SALE = 5
/** 退款终态 */
const STATUS_CLOSED = 6
/** 补发后回到待发货 */
const STATUS_PENDING_SHIP = 1

/** 允许的收尾方式 */
const RESOLUTION_REFUND = 'refund'
const RESOLUTION_RESHIP = 'reship'
const VALID_RESOLUTIONS = [RESOLUTION_REFUND, RESOLUTION_RESHIP]

const STATUS_TEXT = {
  1: '待发货',
  2: '待确认发货',
  3: '配送中',
  4: '已完成',
  5: '售后中',
  6: '已关闭'
}

/** 售后单（returnOrder 附属流水）的状态：2 已完成 */
const RETURN_ORDER_DONE = 2

/** 订单 closeType：售后退款（与 utils/constant.js 的 CLOSE_TYPE.REFUND 一致） */
const CLOSE_TYPE_REFUND = 'refund'

/**
 * 更新售后流水（best-effort）。
 * returnOrder 是附属记录，前端不读它；集合不存在或写入失败都不该影响订单收尾，
 * 所以整段包 try/catch，失败只记日志（与 applyReturn 的处理口径一致）。
 */
async function markReturnOrderDone(orderId, extra) {
  try {
    await returnOrders.where({ orderId }).update({
      data: Object.assign({ status: RETURN_ORDER_DONE, updateTime: new Date() }, extra || {})
    })
  } catch (err) {
    console.error('[resolveReturn] 更新售后流水失败（不影响订单收尾）', {
      orderId,
      errMessage: (err && err.errMessage) || (err && err.message) || String(err)
    })
  }
}

/**
 * 把补发要发的货从库存里扣掉。
 *
 * 为什么补发要再扣一次库存：补发是**真实再发一份货**，而库存只在下单时扣过一次。
 * 「首次下单已扣，补发不再扣」会让同一笔订单发两次货、库存只减一次，库存虚高。
 * 扣减用条件更新（stock >= count）保证并发下不会扣成负数；
 * 任一件不足就把已扣的补回去，并返回是哪件不足，让买家改选退款。
 *
 * @return {Promise<{ok: boolean, name?: string}>}
 */
async function deductStock(items) {
  const deducted = []

  for (const item of items) {
    const productId = item && item.productId
    const count = Number(item && item.count) || 0
    if (!productId || count <= 0) continue

    const res = await products
      .where({ _id: productId, stock: _.gte(count) })
      .update({ data: { stock: _.inc(-count) } })

    const updated = (res.stats && res.stats.updated) || 0
    if (updated === 0) {
      await restoreStock(deducted)
      return { ok: false, name: String(item.name || '') }
    }

    deducted.push(item)
  }

  return { ok: true }
}

/** 回滚 deductStock 已扣的数量（订单没改成时调用） */
async function restoreStock(items) {
  for (const item of items) {
    const productId = item && item.productId
    const count = Number(item && item.count) || 0
    if (!productId || count <= 0) continue

    try {
      await products.doc(productId).update({ data: { stock: _.inc(count) } })
    } catch (err) {
      console.error('[resolveReturn] 回滚补发库存失败，需人工核对', {
        productId,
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
  const resolution = String(event.resolution == null ? '' : event.resolution).trim()

  if (!orderId) {
    return { code: -1, msg: '缺少订单 ID' }
  }
  if (VALID_RESOLUTIONS.indexOf(resolution) === -1) {
    return { code: -1, msg: '处理方式只能是 refund（退款）或 reship（补发）' }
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
      console.warn('[resolveReturn] 越权尝试：订单不属于当前账号', {
        orderId,
        accountId: account._id,
        orderBuyerId: order.buyerId || ''
      })
      return { code: -2, msg: '无权限操作，该订单不属于当前账号' }
    }

    const currentStatus = Number(order.status)
    if (currentStatus !== STATUS_AFTER_SALE) {
      return {
        code: -1,
        msg: `当前订单为「${STATUS_TEXT[currentStatus] || '未知'}」，不能处理售后`
      }
    }

    const afterSale = order.return || {}
    if (afterSale.liable !== true) {
      return { code: -1, msg: '该订单未被判定为商家责任，无法选择处理方式' }
    }
    if (afterSale.resolution) {
      return { code: -1, msg: '该订单的售后已处理完毕，不能重复提交' }
    }

    const now = new Date()

    if (resolution === RESOLUTION_REFUND) {
      const updateRes = await orders
        .where({ _id: orderId, buyerId: account._id, status: STATUS_AFTER_SALE })
        .update({
          data: {
            status: STATUS_CLOSED,
            'return.resolution': RESOLUTION_REFUND,
            'return.refundAt': now,
            closedAt: now,
            // 6「已关闭」有多种成因，必须写 closeType 才能区分文案与后续处理
            closeType: CLOSE_TYPE_REFUND,
            closeReason: '售后退款',
            updateTime: now,
            operatorOpenid: OPENID
          }
        })

      const updated = (updateRes.stats && updateRes.stats.updated) || 0
      if (updated === 0) {
        return { code: -1, msg: '订单状态已变化，请下拉刷新后重试' }
      }

      await markReturnOrderDone(orderId, { resolution: RESOLUTION_REFUND, refundAt: now })

      console.log('[resolveReturn] 退款完成', {
        orderId,
        orderNo: order.orderNo,
        fromStatus: STATUS_AFTER_SALE,
        toStatus: STATUS_CLOSED
      })

      return {
        code: 0,
        msg: '已退款，订单关闭',
        orderId,
        status: STATUS_CLOSED,
        resolution: RESOLUTION_REFUND
      }
    }

    // ---- 补发 ----
    // 先扣库存：补发是再发一份货，库存必须跟着减。不足时让买家改选退款。
    const items = Array.isArray(order.items) ? order.items : []
    const stockCheck = await deductStock(items)
    if (!stockCheck.ok) {
      return {
        code: -1,
        msg: `【${stockCheck.name}】库存不足，暂时无法补发，请选择退款`
      }
    }

    // 当前这一轮发货照片先归档，再清空 shipPhotos，让商家重新拍一轮
    const prevPhotos = (Array.isArray(order.shipPhotos) ? order.shipPhotos : []).filter(Boolean)
    const history = Array.isArray(order.shipPhotoHistory) ? order.shipPhotoHistory.slice() : []
    if (prevPhotos.length > 0) {
      history.push({ photos: prevPhotos, archivedAt: now })
    }

    let updateRes
    try {
      updateRes = await orders
        .where({ _id: orderId, buyerId: account._id, status: STATUS_AFTER_SALE })
        .update({
          data: {
            status: STATUS_PENDING_SHIP,
            'return.resolution': RESOLUTION_RESHIP,
            'return.reshipAt': now,
            reshipCount: _.inc(1),
            shipPhotos: [],
            shipPhotoHistory: history,
            // 旧流程遗留字段：新流程不再有「驳回照片」，只负责清掉历史值
            shipRejectReason: '',
            // 补发单要重新走一遍「发货 → 收货」，旧的收货时间不能留着
            receiveAt: _.remove(),
            updateTime: now,
            operatorOpenid: OPENID
          }
        })
    } catch (err) {
      // 订单没改成功 → 把刚扣的补发库存还回去
      await restoreStock(items)
      throw err
    }

    const updated = (updateRes.stats && updateRes.stats.updated) || 0
    if (updated === 0) {
      // 订单在扣库存与改状态之间被别人动了：库存必须回滚
      await restoreStock(items)
      return { code: -1, msg: '订单状态已变化，请下拉刷新后重试' }
    }

    await markReturnOrderDone(orderId, { resolution: RESOLUTION_RESHIP, reshipAt: now })

    console.log('[resolveReturn] 补发已确认', {
      orderId,
      orderNo: order.orderNo,
      fromStatus: STATUS_AFTER_SALE,
      toStatus: STATUS_PENDING_SHIP,
      archivedRounds: history.length
    })

    return {
      code: 0,
      msg: '已通知商家补发，订单重新进入待发货',
      orderId,
      status: STATUS_PENDING_SHIP,
      resolution: RESOLUTION_RESHIP
    }
  } catch (err) {
    console.error('[resolveReturn] 售后收尾失败', { orderId, resolution, err })
    return { code: -1, msg: '操作失败，请稍后重试' }
  }
}
