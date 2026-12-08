// cloudfunctions/cancelReturn —— 买家撤回售后申请
//
// 场景：买家误点「申请退货」并提交，订单立刻进入 5「售后中」（判责已同步完成），
// 但此时买家可能只是点错了，或者发现货其实没问题。原流程没有出口：
// 售后中既不能再申请、也不能取消，只能等 AI 结论（而结论已出），订单被永久卡住。
//
// 状态流转：5 售后中 → 回到发起售后之前的状态（return.fromStatus，3 或 4）。
// 允许撤回的条件（与买家端 canCancelReturn 一一对应）：
//   - 订单属于当前账号；
//   - 当前状态是 5 售后中；
//   - return.resolution 为空 —— 已经选了「退款 / 补发」的不能撤回（那是不可逆决策）。
//
// 撤回时把整个 return 子对象删掉（而不是只打标记）：
//   留着 photos / aiResult 会让订单详情继续画出退货照片和判责结论，
//   而买家已经声明「这次售后不算数」，留着只会误导。
//   撤回动作本身留一条 returnCancelledAt 供追溯。
const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const _ = db.command
const users = db.collection('users')
const orders = db.collection('orders')
const returnOrders = db.collection('returnOrder')

const STATUS_AFTER_SALE = 5
/**
 * 可回退的目标状态：已完成（货损售后只在 4 发起）。
 * 3 仅用于兼容重构前从「配送中」发起售后的老订单。
 */
const REVERTABLE_STATUS = [4, 3]
const DEFAULT_REVERT_STATUS = 4

/** returnOrder 流水：4 = 买家撤回（与 applyReturn 的 0/1/2/3 不冲突） */
const RETURN_STATUS_CANCELED = 4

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
      console.warn('[cancelReturn] 越权尝试：订单不属于当前账号', {
        orderId,
        accountId: account._id,
        orderBuyerId: order.buyerId || ''
      })
      return { code: -2, msg: '无权限操作，该订单不属于当前账号' }
    }

    if (Number(order.status) !== STATUS_AFTER_SALE) {
      return { code: -1, msg: '当前订单不在售后中，无需撤回' }
    }

    const afterSale = order.return || {}
    if (afterSale.resolution) {
      return { code: -1, msg: '已选择退款或补发，不能撤回' }
    }

    // 回到发起售后之前的状态；字段缺失时不猜 3（未收货）而回退到 4，
    // 因为把已经收货的单退回「配送中」会凭空多出一个「确认收货」按钮
    const fromStatus = Number(afterSale.fromStatus)
    const revertTo = REVERTABLE_STATUS.indexOf(fromStatus) !== -1 ? fromStatus : DEFAULT_REVERT_STATUS

    const now = new Date()
    const updateRes = await orders
      .where({ _id: orderId, buyerId: account._id, status: STATUS_AFTER_SALE })
      .update({
        data: {
          status: revertTo,
          return: _.remove(),
          returnCancelledAt: now,
          updateTime: now,
          operatorOpenid: OPENID
        }
      })

    const updated = (updateRes.stats && updateRes.stats.updated) || 0
    if (updated === 0) {
      return { code: -1, msg: '订单状态已变化，请下拉刷新后重试' }
    }

    /*
      同步售后流水（best-effort）：订单上的 return 已删掉，流水若还停在
      PENDING_SELLER / REJECTED，后台看到的就是一条永远处理不完的售后单。
      写失败不影响撤回结果 —— 它只是附属记录。
    */
    try {
      await returnOrders.where({ orderId }).update({
        data: { status: RETURN_STATUS_CANCELED, cancelledAt: now, updateTime: now }
      })
    } catch (err) {
      console.error('[cancelReturn] 同步售后流水失败（不影响撤回）', {
        orderId,
        errMessage: (err && err.errMessage) || (err && err.message) || String(err)
      })
    }

    console.log('[cancelReturn] 售后已撤回', {
      orderId,
      orderNo: order.orderNo,
      fromStatus: STATUS_AFTER_SALE,
      toStatus: revertTo
    })

    return {
      code: 0,
      msg: '售后申请已撤回',
      orderId,
      status: revertTo
    }
  } catch (err) {
    console.error('[cancelReturn] 撤回售后失败', { orderId, err })
    return { code: -1, msg: '撤回失败，请稍后重试' }
  }
}
