// cloudfunctions/shipOrder —— 商家发货（拍照）
//
// 2026-12 状态机重构后的流转：**1 待发货 → 3 配送中**（商家发货即配送中）。
//
// 为什么去掉「买家确认发货照片」那一环：
//   中间那一步不改变任何物理状态，买家在没收到货之前也无法判断照片真伪，
//   却让每笔订单多出一次点击、一次状态流转。现在发货照片纯粹作为**发货凭证**保留：
//   买家在「配送中」能看，发起货损售后时 aiJudge 也拿它当对比基准（CLAUDE.md「aiJudge 判定依据」）。
//
// 买家侧的对应动作：
//   - 收到货 → confirmReceipt（3 → 4）
//   - 拒收   → rejectOrder（3 → 6，回补库存）
//
// 重发场景（售后判定重发）会把订单退回 1，商家再走一次本函数；
// 每轮的照片仍会被归档进 shipPhotoHistory，买家端能按轮次回看。
const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const _ = db.command
const users = db.collection('users')
const orders = db.collection('orders')

/** 发货照片固定 3 张（CLAUDE.md「发货照片约定」） */
const PHOTO_COUNT = 3

/** 只有「待发货」能发货（2 已废弃，老订单由 migrateOrderStatus 改成 3） */
const SHIPPABLE_STATUS = 1

/** 发货成功后的目标状态：配送中 */
const TARGET_STATUS = 3

/** 状态文案，仅用于报错，与 utils/constant.js 的 ORDER_STATUS_TEXT 一致 */
const STATUS_TEXT = {
  1: '待发货',
  2: '待确认发货（旧）',
  3: '配送中',
  4: '已完成',
  5: '售后中',
  6: '已关闭'
}

/** openid 脱敏：日志只留前 6 后 4 */
function maskOpenid(openid) {
  const value = String(openid || '')
  if (value.length <= 10) return value ? '***' : ''
  return value.slice(0, 6) + '***' + value.slice(-4)
}

/**
 * 归一化发货照片入参，兼容两种字段名：
 *   photos    —— 发货页实际在传的名字，数组
 *   shipPhoto —— 需求文档里约定的名字
 */
function pickPhotoInput(event) {
  if (Array.isArray(event.photos)) return event.photos
  if (Array.isArray(event.shipPhoto)) return event.shipPhoto
  if (event.shipPhoto != null) return [event.shipPhoto]
  return event.photos
}

/** 校验照片：必须是 3 个非空字符串（不校验 cloud://，开发期允许网络占位图） */
function validatePhotos(input) {
  if (!Array.isArray(input)) {
    return { ok: false, msg: '发货照片格式不正确' }
  }

  const photos = input.map((item) => String(item == null ? '' : item).trim())

  if (photos.length !== PHOTO_COUNT) {
    return { ok: false, msg: `发货照片必须是 ${PHOTO_COUNT} 张` }
  }
  if (photos.some((photo) => !photo)) {
    return { ok: false, msg: `发货照片必须是 ${PHOTO_COUNT} 张，当前有空缺` }
  }
  // 三张完全相同的图会让「多角度凭证」失去意义，直接拒绝
  if (new Set(photos).size !== PHOTO_COUNT) {
    return { ok: false, msg: '请拍摄 3 张不同的照片（整体 / 问题部位 / 包装面单）' }
  }

  return { ok: true, msg: '' }
}

exports.main = async (event = {}) => {
  const { OPENID } = cloud.getWXContext()
  const orderId = event.orderId

  if (!orderId || typeof orderId !== 'string') {
    return { code: -1, msg: '缺少订单 ID' }
  }

  const photoInput = pickPhotoInput(event)
  const photoCheck = validatePhotos(photoInput)
  if (!photoCheck.ok) {
    return { code: -1, msg: photoCheck.msg }
  }

  const nextPhotos = photoInput.map((item) => String(item).trim())

  try {
    // ---- 身份校验：以数据库中的 role 为准 ----
    const userRes = await users.where({ openid: OPENID }).limit(1).get()
    if (userRes.data.length === 0) {
      return { code: -2, msg: '用户不存在' }
    }

    const caller = userRes.data[0]
    if (caller.role !== 'seller') {
      console.warn('[shipOrder] 非商家尝试发货', {
        orderId,
        openid: maskOpenid(OPENID),
        role: caller.role
      })
      return { code: -2, msg: '无权限操作，仅商家可发货' }
    }

    // 归属键 = 调用者账号的 users._id（openid 会在账号之间转移，不能当归属键）
    const sellerUserId = caller._id

    const orderRes = await orders.doc(orderId).get().catch(() => null)
    if (!orderRes || !orderRes.data) {
      return { code: -1, msg: '订单不存在' }
    }

    const order = orderRes.data
    const currentStatus = Number(order.status)

    if (!order.sellerId) {
      return { code: -2, msg: '该订单为历史订单，缺少归属信息，无法确认属于当前商家' }
    }
    if (order.sellerId !== sellerUserId) {
      console.warn('[shipOrder] 越权尝试：订单不属于当前商家', {
        orderId,
        openid: maskOpenid(OPENID),
        sellerUserId,
        orderSellerId: order.sellerId
      })
      return { code: -2, msg: '无权限操作，该订单不属于当前商家' }
    }

    if (currentStatus !== SHIPPABLE_STATUS) {
      return {
        code: -1,
        msg: `当前订单为「${STATUS_TEXT[currentStatus] || '未知'}」，不能发货`
      }
    }

    /*
      ---- 归档上一轮照片 ----
      重发（售后补发）会把订单退回 1，商家再发一次。覆盖前把旧一轮整体归档，
      买家端按原始下标编号展示「第几轮」。首次发货时 shipPhotos 为空，不追加空记录。
    */
    const prevPhotos = (Array.isArray(order.shipPhotos) ? order.shipPhotos : []).filter(Boolean)
    const history = Array.isArray(order.shipPhotoHistory) ? order.shipPhotoHistory.slice() : []
    if (prevPhotos.length > 0) {
      history.push({ photos: prevPhotos, archivedAt: new Date() })
    }

    const now = new Date()

    /*
      条件更新：where 带「调用者是本店 + 状态仍是待发货」。
      两台设备同时提交时只有一次能成功，避免重复归档 / 覆盖照片。
    */
    const updateRes = await orders
      .where({ _id: orderId, sellerId: sellerUserId, status: SHIPPABLE_STATUS })
      .update({
        data: {
          status: TARGET_STATUS,
          shipPhotos: nextPhotos,
          shipPhotoHistory: history,
          // 旧流程遗留字段：新流程不再产生驳回，这里只负责把历史值清掉
          shipRejectReason: '',
          shipTime: now,
          updateTime: now,
          operatorOpenid: OPENID
        }
      })

    const updated = (updateRes.stats && updateRes.stats.updated) || 0
    if (updated === 0) {
      return { code: -1, msg: '订单状态已变化，请下拉刷新后重试' }
    }

    console.log('[shipOrder] 发货成功', {
      orderId,
      orderNo: order.orderNo,
      sellerUserId,
      fromStatus: SHIPPABLE_STATUS,
      toStatus: TARGET_STATUS,
      photoCount: nextPhotos.length,
      archivedRounds: history.length
    })

    return {
      code: 0,
      msg: '发货成功，订单进入配送中',
      orderId,
      status: TARGET_STATUS,
      shipPhotos: nextPhotos,
      shipPhotoHistory: history
    }
  } catch (err) {
    console.error('[shipOrder] 发货失败', { orderId, openid: maskOpenid(OPENID), err })
    return { code: -1, msg: '发货失败，请稍后重试' }
  }
}
