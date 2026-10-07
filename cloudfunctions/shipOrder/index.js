// cloudfunctions/shipOrder —— 商家发货（拍照）
//
// 本函数取代已废弃的 updateOrderStatus：那一个的 ALLOWED_STATUS 仍是 [1, 2]，
// 白名单里没有合法终态，商家端「发货」按钮必然返回「目标状态不合法」。
// 按 CLAUDE.md「订单状态机」，发货的正确落点是 2（待确认发货），不是 3（配送中）——
// 1 → 3 会跳过「拍照发货 → 买家确认」整环，而 shipPhotos 是 aiJudge 售后判责
// 唯一站得住脚的依据（见 CLAUDE.md「aiJudge 判定依据」），跳过它判责就没有输入了。
//
// 状态流转：1 待发货 → 2 待确认发货（首次发货）
//           2 待确认发货 → 2 待确认发货（买家驳回后商家重拍，照片整体覆盖）
// 买家确认（2 → 3）由 confirmShipment 负责，不在本函数内。
const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const users = db.collection('users')
const orders = db.collection('orders')

/** 发货照片固定 3 张（CLAUDE.md「发货照片约定」） */
const PHOTO_COUNT = 3

/**
 * 允许发起发货的订单状态：
 *   1 待发货     —— 首次发货；售后判「重发货」时也会回退到这个状态，同样走本函数
 *   2 待确认发货 —— 买家驳回了照片，商家重拍。允许再次提交，否则驳回后无路可走
 * （CLAUDE.md 已知限制 1：驳回无次数上限，一期不做限制）
 */
const SHIPPABLE_STATUS = [1, 2]

/** 状态文案，仅用于日志与报错，与 utils/constant.js 的 ORDER_STATUS_TEXT 保持一致 */
const STATUS_TEXT = {
  1: '待发货',
  2: '待确认发货',
  3: '配送中',
  4: '已完成',
  5: '售后中',
  6: '已关闭'
}

/**
 * 归一化发货照片入参，兼容两种字段名：
 *   photos    —— 发货页（sub-seller/pages/ship/ship.js）实际在传的名字，数组
 *   shipPhoto —— 需求文档里约定了这个名字；aiJudge 的 pickShipPhoto 同样认它，
 *                两处口径保持一致，免得日后按需求文档去接的人对不上
 *
 * 只认一种的代价是静默失败：另一方接上来会得到「发货照片必须是 3 张」，
 * 而调用方明明传了 3 个 fileID，排查起来要绕一圈。
 *
 * 单个 fileID（裸字符串）也当成长度 1 的数组接下来，交给 validatePhotos
 * 给出「必须是 3 张」的明确报错，而不是更含糊的「格式不正确」。
 *
 * @return {*} 候选值原样返回，由 validatePhotos 统一判定格式
 */
function pickPhotoInput(event) {
  if (Array.isArray(event.photos)) return event.photos
  if (Array.isArray(event.shipPhoto)) return event.shipPhoto
  if (event.shipPhoto != null) return [event.shipPhoto]
  return event.photos
}

/**
 * 校验照片数组：必须是 PHOTO_COUNT 个非空字符串。
 * 只校验「够不够、空不空」，不校验是否 cloud:// —— 开发期允许网络占位图，
 * 上线前会统一换成云存储 fileID（见 CLAUDE.md 的技术债清单）。
 *
 * @return {{ok: boolean, msg: string}}
 */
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

  return { ok: true, msg: '' }
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext()
  const payload = event || {}
  const orderId = payload.orderId

  // ---- 入参校验 ----
  if (!orderId || typeof orderId !== 'string') {
    return { code: -1, msg: '缺少订单 ID' }
  }

  // 照片字段名兼容 photos / shipPhoto 两种写法（见 pickPhotoInput）
  const photoInput = pickPhotoInput(payload)

  const photoCheck = validatePhotos(photoInput)
  if (!photoCheck.ok) {
    return { code: -1, msg: photoCheck.msg }
  }

  // 归属与状态在下面统一打日志，这里先留一份规整后的照片数组
  const nextPhotos = photoInput.map((item) => String(item).trim())

  try {
    // ---- 身份校验：以数据库中的 role 为准，不信任前端传入 ----
    const userRes = await users.where({ openid: OPENID }).limit(1).get()
    if (userRes.data.length === 0) {
      console.warn('[shipOrder] 调用者无 users 记录', { orderId, openid: OPENID })
      return { code: -2, msg: '用户不存在' }
    }

    const caller = userRes.data[0]
    const role = caller.role
    if (role !== 'seller') {
      console.warn('[shipOrder] 非商家尝试发货', { orderId, openid: OPENID, role })
      return { code: -2, msg: '无权限操作，仅商家可发货' }
    }

    /*
      归属键 = 调用者账号的 users._id。

      openid 只在上一步用一次：把请求定位到当前登录的是哪个账号。
      之后的归属比较一律用 _id —— openid 会被 bindOpenid 在账号之间转移，
      拿它当归属键，同一台设备换个账号登录就能操作上一个账号的订单。
    */
    const sellerUserId = caller._id

    // ---- 取订单 ----
    const orderRes = await orders.doc(orderId).get().catch(() => null)
    if (!orderRes || !orderRes.data) {
      console.warn('[shipOrder] 订单不存在', { orderId, openid: OPENID })
      return { code: -1, msg: '订单不存在' }
    }

    const order = orderRes.data
    const currentStatus = Number(order.status)

    /*
      ---- 归属校验：商家只能操作自己店铺的订单 ----

      这里取**严格相等**：sellerId 为空串或字段缺失一律拒绝。
      理由：orders.sellerId 由 createOrder 从商品的 sellerId 抄来，而商品的 sellerId
      由归属写入方（createProduct / seedProducts / assignSellerId）写成商家的
      users._id —— 空值只可能来自「商品还没带上 sellerId 那个时期」下的老订单。
      放行它们等于让任何商家都能给别人的老订单发货，是实打实的横向越权，
      与「只能修改自己商品产生的订单」冲突。

      代价（已知且接受）：这类老订单在商家端列表里**看得见却发不了货** ——
      getSellerOrders 为了不让它们彻底消失保留了「无归属」兼容项。CLAUDE.md 要求
      「两条路不要只改一边」，本函数选了严格这一边，因此另一边的兼容项也应在
      后续收紧（或做一次数据迁移给老订单补归属）。assignSellerId 批量脚本
      只能改**商品**归属，改不了已产生的订单，所以老订单需要重新下单才能发货。
    */
    if (!order.sellerId) {
      console.warn('[shipOrder] 订单缺少归属信息，拒绝发货', { orderId, openid: OPENID })
      return {
        code: -2,
        msg: '该订单为历史订单，缺少归属信息，无法确认属于当前商家，已拒绝操作'
      }
    }
    if (order.sellerId !== sellerUserId) {
      console.warn('[shipOrder] 越权尝试：订单不属于当前商家', {
        orderId,
        openid: OPENID,
        sellerUserId,
        orderSellerId: order.sellerId
      })
      return { code: -2, msg: '无权限操作，该订单不属于当前商家' }
    }

    // ---- 状态校验：只允许从「待发货 / 待确认发货」发货 ----
    if (SHIPPABLE_STATUS.indexOf(currentStatus) === -1) {
      console.warn('[shipOrder] 当前状态不允许发货', {
        orderId,
        openid: OPENID,
        currentStatus,
        currentStatusText: STATUS_TEXT[currentStatus] || '未知',
        allowedStatus: SHIPPABLE_STATUS
      })
      return {
        code: -1,
        msg: `当前订单为「${STATUS_TEXT[currentStatus] || '未知'}」，不能发货`
      }
    }

    /*
      ---- 归档上一轮照片 ----

      order-detail.js 期望的行为（见其 buildShipHistory 注释）：
        每覆盖一轮 shipPhotos 前，把**被覆盖的那一轮整体**追加进 shipPhotoHistory，
        数组下标 + 1 就是商家心里的「第几轮」。轮次编号按**原始数组长度**算，
        所以这里必须保证「只有真的存在上一轮时才追加」——
      首次发货（status=1）时 shipPhotos 为空，若照样 push 一条空记录，
      买家端的轮次编号会整体前移，比少一张图更难排查。
    */
    const prevPhotos = (Array.isArray(order.shipPhotos) ? order.shipPhotos : []).filter(Boolean)
    const history = Array.isArray(order.shipPhotoHistory) ? order.shipPhotoHistory.slice() : []

    if (prevPhotos.length > 0) {
      history.push({ photos: prevPhotos, archivedAt: new Date() })
    }

    const now = new Date()

    console.log('[shipOrder] 开始发货', {
      orderId,
      orderNo: order.orderNo,
      openid: OPENID,
      sellerUserId, // 归属键，排查「订单归谁」时看这个，别看 openid
      currentStatus,
      currentStatusText: STATUS_TEXT[currentStatus] || '未知',
      targetStatus: 2,
      targetStatusText: STATUS_TEXT[2],
      photoCount: nextPhotos.length,
      archivedRounds: history.length
    })

    const updateRes = await orders.doc(orderId).update({
      data: {
        status: 2, // 待确认发货
        // 发货照片存 orders.shipPhotos —— 复数、数组、固定 3 张（CLAUDE.md「发货照片约定」）。
        // 买家端 / 商家端订单详情页与 aiJudge 判责都按这个字段读，字段名不可单数化：
        // 改名会让两个详情页渲染不出照片，且 applyReturn 取不到对照图、售后判责全线失败。
        shipPhotos: nextPhotos,
        shipPhotoHistory: history,
        // 上一轮的驳回原因随新照片一起清掉：照片已经重拍过了，
        // 不清的话买家页面上会挂着一个早已失效的驳回理由
        shipRejectReason: '',
        updateTime: now,
        shipTime: now,   // 最近一次发货时间，便于排查「什么时候发的」
        operatorOpenid: OPENID // 记录操作人，便于追溯
      }
    })

    if (!updateRes.stats || updateRes.stats.updated === 0) {
      console.error('[shipOrder] 状态更新未生效', { orderId, openid: OPENID })
      return { code: -1, msg: '发货未生效，请重试' }
    }

    /*
      ---- 更新成功后，把实际写入 orders.shipPhotos 的值打印出来 ----
      需求要求在这一步显式打印存入的 shipPhoto 值：云开发日志里能直接核对
      「这单到底存了哪 3 个 fileID」，不必再进数据库翻记录。
      排查两类问题时尤其有用：照片上传成功但详情页不显示、以及判责报
      「缺少商家发货照片」——两者都能一眼看出是没写进去还是写错了值。
    */
    console.log('[shipOrder] 已写入 orders.shipPhotos', {
      orderId,
      orderNo: order.orderNo,
      shipPhotoCount: nextPhotos.length,
      shipPhotos: nextPhotos,
      shipPhotoHistoryRounds: history.length,
      shipPhotoHistory: history
    })

    console.log('[shipOrder] 发货成功', {
      orderId,
      openid: OPENID,
      sellerUserId,
      fromStatus: currentStatus,
      toStatus: 2
    })

    return {
      code: 0,
      msg: '发货成功',
      orderId,
      status: 2,
      shipPhotos: nextPhotos,
      shipPhotoHistory: history
    }
  } catch (err) {
    console.error('[shipOrder] 发货失败', { orderId, openid: OPENID, err })
    return { code: -1, msg: '发货失败，请稍后重试' }
  }
}
