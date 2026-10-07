// cloudfunctions/confirmShipment —— 买家确认 / 驳回发货照片
//
// 状态流转（CLAUDE.md「订单状态机」）：
//   确认：2 待确认发货 → 3 配送中
//   驳回：停留在 2，写 shipRejectReason，商家在 ship 页重拍（shipOrder 允许 2 → 2）
//
// 这个函数此前根本不存在，而订单详情页（order-detail.js）已经在调它 ——
// 结果是商家发货后订单停在 2，买家点「确认发货」必失败，整条环断在这里。
//
// 归属校验口径（CLAUDE.md「越权校验约定」）：**order.buyerId === 账号._id**。
// 不用 openid —— 账号密码登录的 bindOpenid 会把 openid 在账号之间转移，
// 拿它当归属键会出现「A 下单、B 登录后看到 A 的订单」。
const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const users = db.collection('users')
const orders = db.collection('orders')

/** 与 sub-buyer/pages/order-detail 的 REASON_MAX_LEN 保持一致 */
const REASON_MAX_LEN = 100

/** 只有「待确认发货」这一状态允许确认/驳回 */
const PENDING_CONFIRM_SHIP = 2

/** 状态文案，仅用于日志与报错，与 utils/constant.js 的 ORDER_STATUS_TEXT 一致 */
const STATUS_TEXT = {
  1: '待发货',
  2: '待确认发货',
  3: '配送中',
  4: '已完成',
  5: '售后中',
  6: '已关闭'
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext()
  const { orderId, pass, reason } = event || {}

  if (!OPENID) {
    return { code: -1, msg: '身份获取失败，请重新登录后再试' }
  }
  if (!orderId || typeof orderId !== 'string') {
    return { code: -1, msg: '缺少订单 ID' }
  }

  /*
    pass 用 typeof 严格判断，不做 truthy 转换。
    前端的注释明确约定「pass 必须是布尔值」—— 若用 if (pass) 判断，
    前端漏传时 undefined 会被当成 false，买家点「确认」却变成「驳回」，
    且驳回还要求 reason，表现是一个莫名其妙的「请填写驳回原因」。
    宁可拒绝这次调用，也不能猜他的意图。
  */
  if (typeof pass !== 'boolean') {
    return { code: -1, msg: '参数错误：缺少 pass（确认传 true，驳回传 false）' }
  }

  const rejectReason = String(reason == null ? '' : reason).trim()

  // 驳回必须说明原因，否则商家不知道该重拍什么，只能盲拍一轮再被驳回
  if (pass === false) {
    if (!rejectReason) {
      return { code: -1, msg: '请填写驳回原因' }
    }
    if (rejectReason.length > REASON_MAX_LEN) {
      return { code: -1, msg: `驳回原因最多 ${REASON_MAX_LEN} 字` }
    }
  }

  try {
    /*
      解析买家**账号**（users._id）作为归属键。
      依赖 bindOpenid「先清后设」的不变量：任一时刻至多一条 users 文档持有该 openid。
      不变量被破坏（同时两条持有）时 limit(1) 会任选一条，归属会判错。
    */
    const accountRes = await users.where({ openid: OPENID }).limit(1).get()
    const account = accountRes.data[0]
    if (!account) {
      console.warn('[confirmShipment] 调用者无 users 记录', { orderId, openid: OPENID })
      return { code: -1, msg: '账号信息缺失，请重新登录后再试' }
    }

    const orderRes = await orders.doc(orderId).get().catch(() => null)
    if (!orderRes || !orderRes.data) {
      console.warn('[confirmShipment] 订单不存在', { orderId, openid: OPENID })
      return { code: -1, msg: '订单不存在' }
    }

    const order = orderRes.data
    const currentStatus = Number(order.status)

    // ---- 归属校验：只有下单的那个账号能确认自己订单的发货照片 ----
    if (order.buyerId !== account._id) {
      console.warn('[confirmShipment] 越权尝试：订单不属于当前账号', {
        orderId,
        openid: OPENID,
        accountId: account._id,
        orderBuyerId: order.buyerId || ''
      })
      return { code: -2, msg: '无权限操作，该订单不属于当前账号' }
    }

    // ---- 状态校验：只有「待确认发货」能确认/驳回 ----
    if (currentStatus !== PENDING_CONFIRM_SHIP) {
      console.warn('[confirmShipment] 当前状态不允许确认发货', {
        orderId,
        openid: OPENID,
        currentStatus,
        currentStatusText: STATUS_TEXT[currentStatus] || '未知',
        expectedStatus: PENDING_CONFIRM_SHIP
      })
      return {
        code: -1,
        msg: `当前订单为「${STATUS_TEXT[currentStatus] || '未知'}」，不能确认发货`
      }
    }

    const now = new Date()

    if (pass) {
      console.log('[confirmShipment] 确认发货', {
        orderId,
        orderNo: order.orderNo,
        openid: OPENID,
        fromStatus: currentStatus,
        toStatus: 3
      })

      const updateRes = await orders.doc(orderId).update({
        data: {
          status: 3, // 配送中
          // 确认通过后，之前若有驳回记录就失效了 —— 不清的话买家页面上
          // 会永远挂着一条早已解决的驳回理由
          shipRejectReason: '',
          shipConfirmTime: now,
          updateTime: now,
          operatorOpenid: OPENID // 记录操作人，便于追溯
        }
      })

      if (!updateRes.stats || updateRes.stats.updated === 0) {
        console.error('[confirmShipment] 状态更新未生效', { orderId, openid: OPENID })
        return { code: -1, msg: '确认未生效，请重试' }
      }

      return { code: 0, msg: '已确认发货，订单进入配送中', orderId, status: 3 }
    }

    console.log('[confirmShipment] 驳回发货照片', {
      orderId,
      orderNo: order.orderNo,
      openid: OPENID,
      status: currentStatus,
      reason: rejectReason
    })

    /*
      驳回**不改状态**：订单停在 2（待确认发货），商家在 ship 页重拍。
      shipOrder 允许从 2 再次发货（2 → 2），会把这一轮照片归档进 shipPhotoHistory，
      买卖双方都还能回看这一轮，所以驳回不必单独存一份照片副本。
    */
    const updateRes = await orders.doc(orderId).update({
      data: {
        shipRejectReason: rejectReason,
        shipRejectAt: now,
        updateTime: now,
        operatorOpenid: OPENID
      }
    })

    if (!updateRes.stats || updateRes.stats.updated === 0) {
      console.error('[confirmShipment] 驳回未生效', { orderId, openid: OPENID })
      return { code: -1, msg: '驳回未生效，请重试' }
    }

    return { code: 0, msg: '已驳回，商家将重新拍照', orderId, status: PENDING_CONFIRM_SHIP }
  } catch (err) {
    console.error('[confirmShipment] 操作失败', { orderId, openid: OPENID, err })
    return { code: -1, msg: '操作失败，请稍后重试' }
  }
}
