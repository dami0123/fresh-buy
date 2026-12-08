// cloudfunctions/applyReturn —— 买家提交售后申请（提交 + 同步调 aiJudge 判责）
//
// 状态流转（CLAUDE.md「订单状态机」「售后判定约定」）：
//   liable = true ：订单 3/4 → 5 售后中，由**买家**在 order-detail 选择「退款」或「补发商品」
//                    （调 resolveReturn 收尾；商家端只读，不能改判）
//   liable = false：售后不成立，订单**自动回退 4 已完成**，写 return.resolution = 'rejected'。
//                    买家端必须能看到「售后未通过」横幅，否则订单会卡在售后中无人能处理。
//
// 判决同步完成，所以不存在「已提交、待判定」的中间态：aiJudge 返回之前不写任何数据。
// returnOrder.status 的 0（待 AI 判定）因此在本流程中不会被写入 ——
// 它留给二期若改成异步判责（先落库、回调再更新）时使用。
//
// ================= 归属校验（CLAUDE.md「越权校验约定」）=================
// 归属键一律用 **users._id**，不用 openid：账号密码登录的 bindOpenid 会把 openid
// 在账号之间转移，拿它当归属键会出现「A 下单、B 登录后看到 A 的订单」。
// openid 只用于「把请求定位到当前账号」这一步。
//
// ================= 入参与出参 =================
// 入参（前端 return-apply 页）：orderId、returnReason、买家退货照片
//   - 退货照片兼容两种写法：photos[]（数组，前端文档里的形态，最多 9 张）
//                           photoFileId（单张，兜底）
//   - 原因为空串直接拒绝：商家看不到原因就只能盲拍一轮再被驳回
//
// 判责的**基准图**不来自前端入参，按以下顺序解析（见 resolveReferencePhotos）：
//   1. orders.shipPhotos        —— 真实发货照片，复数数组、最多 3 张 fileID。**首选**
//   2. products.images          —— 商品原图，按订单 items[].productId 查库取第一张
//   3. orders.items[].image     —— 下单时快照的商品图（商品被删时兜底）
// 三者都取不到则拒绝判责并返回提示，不调用 aiJudge、不写任何数据。
//
// ⚠️ 三者不能等同看待。让买家传基准图等于让他自己挑对照物，所以一律不由前端传；
//    但**商品原图与真实发货照片的可信度差一个量级**：商品原图永远拍的是合格品，
//    用它做基准时，退货图里只要有损伤就会判成「运输破损」→ 商家责任。
//    故日志里会分别标出 source，事后能区分一次判责用的是哪一种基准。
//
// 出参：{ code, msg, liable, aiResult, returnOrderId, orderStatus }
//
// ⚠️ 判责失败一律返回「鉴别服务暂不可用」，**订单状态保持不变、不写 return 子对象**，
//    也不插入 returnOrder 记录 —— 见 CLAUDE.md「AI 调用失败的处理」。
//    禁止失败时降级为「商家责任」：否则服务报错会被买家反复提交刷出退款。
const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const _ = db.command
const users = db.collection('users')
const orders = db.collection('orders')
const returnOrders = db.collection('returnOrder')
const products = db.collection('products')

/** 与 sub-buyer/pages/return-apply/return-apply.js 的 MAX_REASON_LEN 保持一致 */
const MAX_REASON_LEN = 200
/** 与 return-apply 页的 MAX_PHOTOS 保持一致 */
const MAX_PHOTOS = 9
/** 与 return-apply 页本地校验一致：至少 1 张 */
const MIN_PHOTOS = 1

/**
 * 允许发起「货损售后」的状态。
 *
 * 2026-12 状态机重构后只剩 4 已完成：
 *   配送中（3）要退货走的是「拒收」（rejectOrder，3→6，不判责），
 *   货还没到手时不存在「收货后放坏」的问题，拿发货照片跟一张随手拍的图对比没有意义。
 */
const RETURNABLE_STATUS = [4]

/** 货损售后的时间窗口从「确认收货」起算 */
const FINISHED_STATUS = 4

/**
 * 售后申请次数上限（同一订单，含首次申请与复核）。
 * 与 CLAUDE.md「AI 调用失败的处理」里建议的频控对齐：每次申请都会真实调用一次大模型，
 * 不设上限的话，买家可以对着同一张图反复提交，把 AI 调用额度刷光。
 */
const MAX_APPLY = 3

/**
 * 判责服务连续失败多少次后不再受理。
 * 失败也计数（写在订单顶层 returnJudgeFailCount），否则服务端一挂，
 * 买家可以无限重试，每次都是一次真实的模型调用。
 */
const MAX_JUDGE_FAIL = 5

/** 收货后允许申请售后的天数 */
const AFTER_SALE_WINDOW_DAYS = 15

/** 判定为买家责任后，允许申请复核的天数（复核只有一次） */
const APPEAL_WINDOW_DAYS = 7

/** 售后单状态（returnOrder.status），按需求约定 */
const RETURN_STATUS = {
  PENDING_JUDGE: 0, // 待 AI 判定（本流程同步判责，不会写入，留给二期异步方案）
  PENDING_SELLER: 1, // 商家待审核（判定为商家责任）
  DONE: 2, // 售后完成
  REJECTED: 3 // 驳回（判定非商家责任）
}

/** 状态文案，仅用于日志与报错，与 utils/constant.js 的 ORDER_STATUS_TEXT 一致 */
const STATUS_TEXT = {
  1: '待发货',
  2: '待确认发货',
  3: '配送中',
  4: '已完成',
  5: '售后中',
  6: '已关闭'
}

/** 判责服务不可用时的统一文案（CLAUDE.md「AI 调用失败的处理」） */
const JUDGE_FAIL_MSG = '鉴别服务暂不可用，请稍后重试'

/**
 * 订单缺少商家发货照片时的文案，与 JUDGE_FAIL_MSG 分开用。
 *
 * 为什么不共用一句话：那不是「服务挂了」，重试多少次都不会好 ——
 * 对比两组照片是判责唯一站得住脚的依据（CLAUDE.md「aiJudge 判定依据」），
 * 没有基准图就无法区分「商家发出时就坏了」与「买家收货后放坏了」。
 * 混用同一句话会让买家反复点重试，而问题其实出在这单本身的数据上。
 */
const NO_SHIP_PHOTO_MSG = '该订单缺少商家发货照片，暂时无法判定责任，请联系商家或客服'

/**
 * 基准图取不到时，回落到商品原图，最多取几张。
 *
 * 取 1 张而不是把 products.images 全取来：商品原图是「这件商品长什么样」，
 * 多张只是同一商品的不同角度/摆拍，对「是不是同一商品」没有增量信息，
 * 却会让请求体成倍变大（aiJudge 那边 base64 合计上限 20MB）。
 * 需求描述的「【商家原图+买家退货图】双图」也正是 1 + 1。
 */
const FALLBACK_PRODUCT_IMAGE_LIMIT = 1

/**
 * 一单多商品时无法确定买家退的是哪一件，故不做商品原图兜底。
 *
 * 为什么宁可不判也不猜：订单的 return 子对象不记录具体是哪件商品出问题。
 * 一单里有「番茄 + 苹果」而买家退的是番茄时，若拿苹果的原图当基准，
 * aiJudge 对比后会得出「退货图与基准不是同一商品」→ 判买家责任 →
 * 订单自动回退「已完成」且买家再也点不了申请售后（见 aiJudge 的契约注释）。
 * 猜错一次就是一次无法申诉的误判，代价远大于「这单先判不了」。
 */
const MULTI_ITEM_MSG = '该订单包含多个商品，且缺少商家发货照片，暂时无法判定责任，请联系商家或客服'

/**
 * 归一化退货照片入参，兼容 photos[] 与 photoFileId 两种写法。
 *
 * 为什么要兼容两种：需求方给的字段是单个 photoFileId，而 return-apply 页自己
 * 记录的对接约定是 photos 数组（该页最多选 9 张）。只认一种，另一方接上去就是静默丢图。
 *
 * @return {string[]} 去空后的 fileID 数组
 */
function normalizePhotos(event) {
  const list = Array.isArray(event.photos) ? event.photos : []
  const single = event.photoFileId == null ? [] : [event.photoFileId]
  return (list.length ? list : single)
    .map((item) => String(item == null ? '' : item).trim())
    .filter(Boolean)
}

/**
 * 按顺序取第一个去空后非空的字符串值，全为空则返回空串。
 * 用于同一语义的多个候选字段名（如 returnReason / reason）。
 */
function pickFirstNonEmpty(...candidates) {
  for (const candidate of candidates) {
    const value = String(candidate == null ? '' : candidate).trim()
    if (value) return value
  }
  return ''
}

/**
 * 计算「确认收货 → 发起售后」的小时差（aiJudge 三项入参之一）。
 *
 * 依据 orders.receiveAt（由 confirmReceipt 写入）。该函数尚未实现，所以库里
 * 目前拿不到 receiveAt —— 此时退回 shipConfirmTime（买家确认发货照片的时间），
 * 它至少是同一个「买家已确认」的语义，比拿 createTime 算出的虚高时间差更接近事实。
 *
 * 两者都没有时按 0 处理（视为刚收货），与 aiJudge 内「缺失或非法按 0」的口径一致。
 * 不做这个兜底的话，hoursSinceReceive 会变成 undefined，判责结果将取决于
 * aiJudge 的默认值而非订单真实情况。
 *
 * @return {{hours: number, basedOn: string}} basedOn 仅用于日志追溯
 */
function resolveHoursSinceReceive(order) {
  if (order.receiveAt) {
    return { hours: hoursBetween(order.receiveAt), basedOn: 'receiveAt' }
  }
  if (order.shipConfirmTime) {
    return { hours: hoursBetween(order.shipConfirmTime), basedOn: 'shipConfirmTime' }
  }
  return { hours: 0, basedOn: 'none' }
}

/** 距今小时数；时间戳非法或为未来时间时返回 0 */
function hoursBetween(at) {
  const time = new Date(at).getTime()
  if (!Number.isFinite(time)) return 0

  const hours = (Date.now() - time) / 3600000
  return hours > 0 ? hours : 0
}

/**
 * 判断某个时间点是否在最近 days 天内。
 *
 * 时间缺失或非法时返回 true（放行）：库里的历史订单没有 receiveAt / rejectedAt，
 * 如果把它们一律判成「超期」，这批订单会连一次售后都提交不了 ——
 * 宁可对未知时间放行，也不要因为缺字段把功能锁死。
 *
 * @param {*} at Date / 时间戳 / ISO 字符串
 * @param {number} days 天数
 * @return {boolean} true 表示仍在期限内
 */
function withinDays(at, days) {
  if (!at) return true

  const time = new Date(at).getTime()
  if (!Number.isFinite(time)) return true

  return Date.now() - time <= days * 24 * 3600 * 1000
}

/**
 * 从订单里取出**商家发货照片**，并做去空校验。
 *
 * 字段是 orders.shipPhotos —— **复数、数组、最多 3 张、存云存储 fileID**
 * （CLAUDE.md「发货照片约定」）。注意不是单数的 shipPhoto：库里没有这个字段，
 * aiJudge 里的 shipPhoto 只是它自己的入参别名。
 *
 * 从订单里读而不是从入参读：这是判责的**基准图**。若让买家传，
 * 他可以随手给一张「发货时就是烂的」的图，判责就没有意义了。
 *
 * @return {{shipPhotos: string[], rawShipPhotos: *}}
 *         shipPhotos     去空后的有效 fileID 数组
 *         rawShipPhotos  库里的原始值，日志里用于区分「字段缺失」与「有值但全是空串」
 */
function pickShipPhotos(order) {
  const rawShipPhotos = order ? order.shipPhotos : undefined
  const shipPhotos = (Array.isArray(rawShipPhotos) ? rawShipPhotos : [])
    .map((item) => String(item == null ? '' : item).trim())
    .filter(Boolean)

  return { shipPhotos, rawShipPhotos }
}

/**
 * 从订单的商品项里取出 productId 列表。
 *
 * ⚠️ orders **没有顶层 productId 字段**：它在 orders.items[] 里，每项形如
 *    { productId, name, price, count, image }（见 createOrder 的 orderItems.push）。
 *    一单可含多个商品（createOrder 有 MAX_ITEM_KINDS 上限）。
 *
 * @return {string[]} 去空后的 productId 列表，可能为空（老订单字段缺失）
 */
function pickItemProductIds(order) {
  const items = Array.isArray(order && order.items) ? order.items : []
  return items
    .map((item) => String((item && item.productId) || '').trim())
    .filter(Boolean)
}

/**
 * 解析判责用的**基准图**，按优先级回落到商品原图。
 *
 * ================= 为什么是「回落」而不是「替换」=================
 * 真实发货照片（orders.shipPhotos）与商品原图（products.images）**不是一回事**：
 *   - 发货照片 = 这一箱货的实际状态，是「发货时是否已损坏」的**唯一**证据；
 *   - 商品原图 = 上架时的宣传图，拍的一定是合格品，跟这一箱货没有关系。
 *
 * 用商品原图当基准会带来一个系统性偏差：原图永远是完好的，退货图里只要有腐烂，
 * 对比结论必然是「基准里没有这个损伤」→ damageType = transport → 商家责任。
 * 于是 buyer / none 两条分支基本走不到，买家人为啃咬、收货后放坏也会被判成运输破损 ——
 * 「人为啃咬 vs 运输破损」这个识别能力直接失效（CLAUDE.md「aiJudge 判定依据」）。
 *
 * 所以商品原图只作为**兜底**：订单里没有真实发货照片时才用，
 * 保证「能判」而不是「判得准」。日志与返回值里都会标明本次用的是哪一种，
 * 便于事后区分一次判责的可信度。
 *
 * ================= 兜底自身的边界 =================
 *   - 商品原图同样取不到（商品已删除、images 为空）→ 回落到订单里的商品图快照
 *     items[].image（下单时已复制进来，不受商品后续改动影响），再取不到就返回空；
 *   - 一单多商品 → 不兜底（见 MULTI_ITEM_MSG 的说明），返回空数组由调用方拦下。
 *
 * @return {Promise<{shipPhotos: string[], source: string, rawShipPhotos: *, productIds: string[], detail: Object}>}
 *         source 取值：'order' 订单发货图 / 'product' 商品原图 / 'product-snapshot' 订单内商品图快照 / 'none'
 */
async function resolveReferencePhotos(order) {
  // ---- 第一优先：订单里的真实发货照片。原有逻辑，一行未改 ----
  const { shipPhotos: orderShipPhotos, rawShipPhotos } = pickShipPhotos(order)
  if (orderShipPhotos.length > 0) {
    return {
      shipPhotos: orderShipPhotos,
      source: 'order',
      rawShipPhotos,
      productIds: [],
      detail: {}
    }
  }

  const productIds = pickItemProductIds(order)
  if (productIds.length === 0) {
    return { shipPhotos: [], source: 'none', rawShipPhotos, productIds, detail: { reason: '订单内没有 productId' } }
  }
  if (productIds.length > 1) {
    return {
      shipPhotos: [],
      source: 'none',
      rawShipPhotos,
      productIds,
      detail: { reason: '一单多商品，无法确定退货的是哪一件', itemCount: productIds.length }
    }
  }

  const productId = productIds[0]

  // ---- 兜底一：按 productId 查 products 集合的商品原图 ----
  let fromProduct = []
  try {
    const productRes = await products.doc(productId).get()
    const images = (productRes && productRes.data && productRes.data.images) || []
    fromProduct = (Array.isArray(images) ? images : [])
      .map((item) => String(item == null ? '' : item).trim())
      .filter(Boolean)
      .slice(0, FALLBACK_PRODUCT_IMAGE_LIMIT)
  } catch (err) {
    // 商品被删除时 doc().get() 会抛「document.get:fail document does not exist」，
    // 这不是异常情况（老订单的商品可能已下架清理），记一条日志即可，走下一个兜底
    console.warn('[applyReturn] 按 productId 查商品原图失败，尝试订单内快照', {
      productId,
      errMessage: (err && err.message) || String(err)
    })
  }

  if (fromProduct.length > 0) {
    return { shipPhotos: fromProduct, source: 'product', rawShipPhotos, productIds, detail: { productId } }
  }

  // ---- 兜底二：订单里下单时快照的商品图（createOrder 写入的 items[].image）----
  const items = Array.isArray(order.items) ? order.items : []
  const snapshot = String((items[0] && items[0].image) || '').trim()
  if (snapshot) {
    return {
      shipPhotos: [snapshot],
      source: 'product-snapshot',
      rawShipPhotos,
      productIds,
      detail: { productId, reason: '商品原图取不到，改用下单时的商品图快照' }
    }
  }

  return {
    shipPhotos: [],
    source: 'none',
    rawShipPhotos,
    productIds,
    detail: { productId, reason: '商品已删除且订单内无商品图快照' }
  }
}

/**
 * 调用 aiJudge 判责。
 *
 * 入参按 CLAUDE.md「aiJudge 判定依据」固定为三项（一期二期都不变）：
 *   shipPhotos        商家发货照片数组（基准图），已在 main 里从订单取出并校验过非空
 *   returnPhotos      买家本次上传的退货照片
 *   hoursSinceReceive 上面算出的时间差（辅助参考）
 *
 * 出参固定为 { code, liable, reason, photoHit, confidence, raw }。这里对返回值做校验：
 * 云函数调用失败、被改名、或返回结构变了，都要走「判定失败」而不是当成 liable=false ——
 * 把「服务不可用」误当成「售后不成立」，等于把买家的订单直接改回已完成。
 *
 * @return {Promise<{ok: boolean, aiResult: Object|null, err: Error|null}>}
 */
async function callAiJudge(shipPhotos, returnPhotos, hoursSinceReceive) {
  try {
    const res = await cloud.callFunction({
      name: 'aiJudge',
      data: {
        shipPhotos,
        returnPhotos,
        hoursSinceReceive
      }
    })

    const aiResult = res && res.result

    /*
      两个条件都查，缺一不可：
        code !== 0     明确的失败码 —— aiJudge 失败时返回 { code:-1, error:true, msg, detail }
        liable 非布尔   形状校验，兜住「函数被改名 / 返回结构整个变了」这类情况。
                       aiJudge 的失败返回**刻意不带布尔 liable**，正是为了在这里被挡下。
    */
    if (!aiResult || aiResult.code !== 0 || typeof aiResult.liable !== 'boolean') {
      // 把 aiJudge 自己的失败原因带进日志：否则这里只剩一句「返回结构不符合约定」，
      // 排查时还得跳到 aiJudge 的日志才知道到底是模型超时还是入参不对
      const why = (aiResult && aiResult.msg) || '返回结构不符合约定'
      return { ok: false, aiResult: null, err: new Error('aiJudge 判责失败：' + why) }
    }

    return { ok: true, aiResult, err: null }
  } catch (err) {
    return { ok: false, aiResult: null, err }
  }
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext()
  const payload = event || {}
  const orderId = payload.orderId

  if (!OPENID) {
    return { code: -1, msg: '身份获取失败，请重新登录后再试' }
  }
  if (!orderId || typeof orderId !== 'string') {
    return { code: -1, msg: '缺少订单 ID' }
  }

  // returnReason 是需求约定的字段名，reason 是前端 return-apply 页的写法，两个都认。
  // 取「先 returnReason 后 reason」中第一个非空值，而不是简单按字段是否存在来选 ——
  // 前端若两个都传、其中一个漏填成空串，按存在性选会选到空串，直接把这次提交判成「未填原因」。
  const returnReason = pickFirstNonEmpty(payload.returnReason, payload.reason)

  if (!returnReason) {
    return { code: -1, msg: '请填写退货原因' }
  }
  if (returnReason.length > MAX_REASON_LEN) {
    return { code: -1, msg: `退货原因最多 ${MAX_REASON_LEN} 字` }
  }

  const photos = normalizePhotos(payload)
  if (photos.length < MIN_PHOTOS) {
    return { code: -1, msg: `请至少上传 ${MIN_PHOTOS} 张退货照片` }
  }
  if (photos.length > MAX_PHOTOS) {
    return { code: -1, msg: `最多上传 ${MAX_PHOTOS} 张退货照片` }
  }

  try {
    /*
      解析买家**账号**（users._id）作为归属键。依赖 bindOpenid「先清后设」的不变量：
      任一时刻至多一条 users 文档持有该 openid。不变量被破坏时 limit(1) 会任选一条，
     归属会判错。
    */
    const accountRes = await users.where({ openid: OPENID }).limit(1).get()
    const account = accountRes.data[0]
    if (!account) {
      console.warn('[applyReturn] 调用者无 users 记录', { orderId, openid: OPENID })
      return { code: -1, msg: '账号信息缺失，请重新登录后再试' }
    }

    const orderRes = await orders.doc(orderId).get().catch(() => null)
    if (!orderRes || !orderRes.data) {
      console.warn('[applyReturn] 订单不存在', { orderId, openid: OPENID })
      return { code: -1, msg: '订单不存在' }
    }

    const order = orderRes.data
    const currentStatus = Number(order.status)

    // ---- 归属校验：只有下单的那个账号能对自己的订单发起售后 ----
    if (order.buyerId !== account._id) {
      console.warn('[applyReturn] 越权尝试：订单不属于当前账号', {
        orderId,
        openid: OPENID,
        accountId: account._id,
        orderBuyerId: order.buyerId || ''
      })
      return { code: -2, msg: '无权限操作，该订单不属于当前账号' }
    }

    /*
      ---- 售后准入 ----
        1) 已选择退款 / 补发（resolution = refund | reship）—— 终局，不再受理；
        2) 判定为买家责任（resolution = 'rejected'）—— 允许**一次**复核；
        3) 从未申请过 —— 走正常的时限校验。

      ⚠️ 次数与复核标记放在**订单顶层**（returnApplyCount / returnAppealUsed）：
      撤回售后（cancelReturn）会整块删除 return 子对象，若计数只存里面，
      买家就能「申请 → 撤回 → 再申请」无限重置次数、无限调用 AI 判责。
      读取时兼容旧的 return.applyCount，写入一律写顶层。
    */
    const previous = order.return || {}
    const hasResolution = Boolean(previous.resolution)
    const rejected = previous.resolution === 'rejected'
    const isAppeal = hasResolution && rejected

    if (hasResolution && !rejected) {
      console.warn('[applyReturn] 售后已收尾，拒绝重复申请', {
        orderId,
        openid: OPENID,
        resolution: previous.resolution
      })
      return { code: -1, msg: '该订单的售后已处理完毕，不能重复申请' }
    }

    const applyCount = Number(order.returnApplyCount) || Number(previous.applyCount) || 0
    if (applyCount >= MAX_APPLY) {
      return { code: -1, msg: `该订单售后申请次数已达上限（${MAX_APPLY} 次）` }
    }

    const appealUsed = order.returnAppealUsed === true || previous.appealUsed === true

    if (isAppeal) {
      if (appealUsed) {
        return { code: -1, msg: '该订单的复核机会已使用过，不能再次申请' }
      }
      const rejectedAt = previous.rejectedAt || previous.applyTime
      if (!withinDays(rejectedAt, APPEAL_WINDOW_DAYS)) {
        return { code: -1, msg: `已超过复核期限（${APPEAL_WINDOW_DAYS} 天），无法再次申请` }
      }
    }

    // ---- 状态校验：货损售后只允许在「已完成」发起 ----
    if (RETURNABLE_STATUS.indexOf(currentStatus) === -1) {
      console.warn('[applyReturn] 当前状态不允许发起售后', {
        orderId,
        openid: OPENID,
        currentStatus,
        currentStatusText: STATUS_TEXT[currentStatus] || '未知',
        expectedStatus: RETURNABLE_STATUS
      })

      // 配送中要给的是「拒收」的指引，而不是一句冷冰冰的「不能发起售后」
      if (currentStatus === 3) {
        return {
          code: -1,
          msg: '货还没收到：配送中的订单请用「拒收」；货损售后需在确认收货后发起'
        }
      }

      return {
        code: -1,
        msg: `当前订单为「${STATUS_TEXT[currentStatus] || '未知'}」，不能发起售后`
      }
    }

    /*
      ---- 售后时限 ----
      只有「已完成」能发起，从 receiveAt 起算；老订单没有 receiveAt 时退回 shipConfirmTime
      （与 resolveHoursSinceReceive 的口径一致），两者都没有则按历史数据放行。
      复核不受此限 —— 它有自己的 APPEAL_WINDOW_DAYS。
    */
    if (currentStatus === FINISHED_STATUS && !isAppeal) {
      const since = order.receiveAt || order.shipConfirmTime
      if (since && !withinDays(since, AFTER_SALE_WINDOW_DAYS)) {
        console.warn('[applyReturn] 已超过售后申请期限', {
          orderId,
          openid: OPENID,
          receiveAt: order.receiveAt || '',
          shipConfirmTime: order.shipConfirmTime || '',
          windowDays: AFTER_SALE_WINDOW_DAYS
        })
        return {
          code: -1,
          msg: `已超过售后申请期限（收货后 ${AFTER_SALE_WINDOW_DAYS} 天内可申请）`
        }
      }
    }

    // ---- 取出判责基准图：优先订单发货照片，取不到时回落商品原图 ----
    const reference = await resolveReferencePhotos(order)
    const shipPhotos = reference.shipPhotos

    // 把基准图来源与内容都打出来：判责结论不合理时，第一件事就是确认
    // 「这次到底拿什么当的基准」—— 是真实发货图还是商品原图，可信度完全不同
    console.log('[applyReturn] 解析判责基准图', {
      orderId,
      orderNo: order.orderNo,
      openid: OPENID,
      source: reference.source, // order=真实发货图 / product=商品原图 / product-snapshot=订单内商品图快照
      shipPhotoCount: shipPhotos.length,
      shipPhotos,
      rawShipPhotos: reference.rawShipPhotos,
      itemProductIds: reference.productIds,
      detail: reference.detail
    })

    if (reference.source === 'product' || reference.source === 'product-snapshot') {
      /*
        用商品原图当基准时额外喊一声。

        这不是错误（兜底本来就是为了让这类订单能判），但结论的可信度与「真实发货图」
        是两个量级：商品原图永远是完好的，退货图里只要有损伤就会判成运输破损。
        线上日志里出现这一条，就说明商家端那批订单没有真实发货照片，
        该去查发货拍照环为什么没跑（而不是先怀疑模型）。
      */
      console.warn('[applyReturn] 本次判责基准图为商品原图，非真实发货照片，结论可信度较低', {
        orderId,
        orderNo: order.orderNo,
        source: reference.source,
        shipPhotos
      })
    }

    /*
      ---- 两种来源都取不到基准图，就不判责 ----

      对比两组照片是判责唯一站得住脚的依据：只看买家一张退货照片，无法区分
      「商家发出时就坏了」与「买家收货后放坏了」。所以两个来源都为空时
      **不调用 aiJudge**，也不写任何数据 —— 调了也是白费一次模型请求，
      而且只会拿回一句「缺少商家发货照片」。

      aiJudge 内部有同样的兜底，这里是更早、更省一次云函数调用的一道闸。
      走到这里通常意味着这单是老数据：发货拍照约定落地之前产生的订单没有发货图，
      且对应商品已被删除（或该单含多个商品，见 MULTI_ITEM_MSG）。
    */
    if (shipPhotos.length === 0) {
      // 多商品订单是「无法确定退的是哪一件」，与「单纯缺图」不是一回事，文案要分开，
      // 否则买家看到「缺少发货照片」会反复重试一个不会好的问题
      const isMultiItem = reference.productIds.length > 1

      console.warn('[applyReturn] 两种基准图来源均取不到，已跳过判责且未变更订单', {
        orderId,
        orderNo: order.orderNo,
        openid: OPENID,
        orderStatus: currentStatus,
        orderStatusText: STATUS_TEXT[currentStatus] || '未知',
        itemProductIds: reference.productIds,
        rawShipPhotos: reference.rawShipPhotos,
        detail: reference.detail
      })
      return { code: -1, msg: isMultiItem ? MULTI_ITEM_MSG : NO_SHIP_PHOTO_MSG }
    }

    // ---- 同步判责：失败就在此终止，不写任何数据 ----
    const { hours, basedOn } = resolveHoursSinceReceive(order)
    const judge = await callAiJudge(shipPhotos, photos, hours)
    if (!judge.ok) {
      console.error('[applyReturn] 判责服务调用失败，订单状态未变更', {
        orderId,
        orderNo: order.orderNo,
        openid: OPENID,
        shipPhotoCount: shipPhotos.length,
        returnPhotoCount: photos.length,
        hoursSinceReceive: Number(hours.toFixed(2)),
        hoursBasedOn: basedOn,
        err: judge.err
      })

      /*
        失败也计数：否则服务端一挂，买家可以无限重试，每次都真实打一次模型。
        计数写在订单顶层（returnJudgeFailCount），不写 return 子对象 ——
        失败时不能写入任何售后结论，这是 CLAUDE.md 的硬约束。
      */
      const failCount = (Number(order.returnJudgeFailCount) || 0) + 1
      try {
        await orders.doc(orderId).update({ data: { returnJudgeFailCount: failCount } })
      } catch (countErr) {
        console.error('[applyReturn] 记录判责失败次数失败（不影响本次返回）', {
          orderId,
          err: countErr
        })
      }

      if (failCount >= MAX_JUDGE_FAIL) {
        return { code: -1, msg: '鉴别服务多次不可用，请稍后再试或联系客服' }
      }

      return { code: -1, msg: JUDGE_FAIL_MSG }
    }

    const aiResult = judge.aiResult
    const liable = aiResult.liable === true
    const now = new Date()

    console.log('[applyReturn] 判责完成', {
      orderId,
      orderNo: order.orderNo,
      openid: OPENID,
      fromStatus: currentStatus,
      toStatus: liable ? 5 : 4,
      liable,
      confidence: aiResult.confidence,
      hoursSinceReceive: Number(hours.toFixed(2)),
      hoursBasedOn: basedOn,
      returnPhotoCount: photos.length
    })

    /*
      ---- 写售后单 ----
      userId 存的是 users._id（不是 openid），与订单的 buyerId 同一口径，
      避免 openid 换账号后这条售后单归属到别人头上。

      photoFileId 按需求规格存**单张**（取第一张）；实际参与判责的照片全部留在
      photoFileIds 里 —— 只存一张会让 aiJudge 的「退货照片 ≥2 张」规则永远不成立。

      ⚠️ 不校验是否为 cloud://：开发期允许网络占位图，与 shipOrder 的口径一致
         （CLAUDE.md「发货照片约定」）。上线前随商品图一并换成云存储 fileID。
    */
    /*
      ---- 写售后单（附属记录，失败**不阻断**本次售后）----

      ⚠️ 这里必须包 try/catch，不能让它的异常冒到最外层当成「提交失败」。

      为什么：这条 returnOrder 是**附属流水**，前端一件都不读它 —— 买家端与商家端
      展示售后结论读的都是订单的 orders.return 子对象（见下方 returnPayload）。
      而云开发的**云函数不能自动创建集合**，往一个没在控制台建过的集合 add() 会抛
      `-502005 database collection not exists`。集合一旦漏建，判责明明已经成功，
      买家看到的却是「提交失败，请稍后重试」—— 判责成功与提交失败同时出现，
      现象自相矛盾且极难归因（本次线上问题就是这个）。

      所以：写失败只记日志，继续往下更新订单。真正决定成败的是订单更新那一步。

      ⚠️ 不过这并不代表集合可以不建：漏建会让这条日志每次都刷，
        修复方式是云开发控制台 → 数据库 → 新建集合 `returnOrder`。
    */
    let insertRes = null
    try {
      insertRes = await returnOrders.add({
        data: {
          orderId,
          userId: account._id,
          returnReason,
          photoFileId: photos[0],
          photoFileIds: photos,
          aiResult,
          status: liable ? RETURN_STATUS.PENDING_SELLER : RETURN_STATUS.REJECTED,
          createTime: now,
          updateTime: now
        }
      })
    } catch (insertErr) {
      console.error('[applyReturn] 写入 returnOrder 附属记录失败，已跳过并继续推进订单', {
        orderId,
        orderNo: order.orderNo,
        openid: OPENID,
        errCode: (insertErr && insertErr.errCode) || '',
        errMessage: (insertErr && insertErr.errMessage) || (insertErr && insertErr.message) || String(insertErr),
        hint: (insertErr && insertErr.errCode) === -502005
          ? '集合 returnOrder 不存在，请在云开发控制台新建该集合'
          : '附属记录写入失败，不影响本次售后结论'
      })
    }

    // 附属记录没写成功时，订单更新若也失败就没有东西可回滚，故下面统一用这个取值
    const insertedId = (insertRes && insertRes._id) || ''

    /*
      ---- 组装写入订单的 return 子对象 ----

      字段命名注意（order-detail.js 已经在读，改这里等于改前端行为）：
        - photos      退货照片，order-detail 的 returnPhotos 与照片预览都读它
        - liable      系统判责结论，canResolveReturn / showJudgeCard 依赖它 === true
        - reason      判责理由。「售后未通过」横幅读的正是 **return.reason**
        - applyReason 买家填的退货原因，与 reason 分开存
        - resolution  仅非商家责任时写 'rejected'；退款 / 补发由 resolveReturn 追加
        - fromStatus  发起售后的原状态，cancelReturn 撤回时按它回退
        - applyCount / appealUsed  限流与「只能复核一次」的标记，覆盖写时必须带上
        - rejectedAt  被判买家责任的时间，复核期限从这里起算
    */
    const returnPayload = {
      photos,
      applyReason: returnReason,
      reason: String(aiResult.reason || ''),
      liable,
      aiResult,
      applyTime: now,
      // 撤回售后时按它回退（cancelReturn 读这个字段）
      fromStatus: currentStatus
    }
    if (!liable) {
      returnPayload.resolution = 'rejected'
      returnPayload.rejectedAt = now
    }

    const orderUpdate = {
      return: returnPayload,
      status: liable ? 5 : 4, // 商家责任 → 5 售后中；不成立 → 自动回退 4 已完成
      /*
        次数与复核标记写订单顶层：撤回售后（cancelReturn）会删掉 return 子对象，
        放在里面的计数会跟着消失，买家就能无限「申请 → 撤回 → 再申请」。
        成功一次就把判责失败计数清零。
      */
      returnApplyCount: applyCount + 1,
      returnAppealUsed: isAppeal ? true : appealUsed,
      returnJudgeFailCount: 0,
      updateTime: now,
      operatorOpenid: OPENID // 记录操作人，便于追溯
    }

    let updated = 0
    try {
      /*
        条件更新：where 里带「仍是可售后状态」，保证同一次提交只生效一次。

        判责要等模型返回（最长 25 秒），这期间订单状态可能已被别处改掉
        （例如买家正好点了确认收货，3 → 4）。用 _.in 而不是写死当前状态：
        3 和 4 都是合法的售后起点，只要还落在这两个状态之一就应当受理。
        命中 0 条说明状态已经不在可售后范围（比如已进入售后中），
        此时回滚售后流水并报错，而不是覆盖别人刚写的状态。
      */
      const updateRes = await orders
        .where({ _id: orderId, buyerId: account._id, status: _.in(RETURNABLE_STATUS) })
        .update({ data: orderUpdate })
      updated = (updateRes.stats && updateRes.stats.updated) || 0
    } catch (updateErr) {
      // 订单没改成功，刚插入的售后单就是一条孤儿记录，先删掉再报错，保证两端一致
      console.error('[applyReturn] 订单更新失败，回滚售后单', {
        orderId,
        openid: OPENID,
        returnOrderId: insertedId,
        errCode: (updateErr && updateErr.errCode) || '',
        errMessage: (updateErr && updateErr.errMessage) || (updateErr && updateErr.message) || String(updateErr),
        errStack: (updateErr && updateErr.stack) || '(无 stack)'
      })
      await rollbackReturnOrder(insertedId)
      return { code: -1, msg: '提交失败，请稍后重试' }
    }

    if (updated === 0) {
      // 走到这里说明 update() 没报错但一条都没改到：目标订单在两次操作之间被删了，
      // 或 doc(orderId) 指向不存在的文档。属于数据异常，不能当成功返回。
      console.error('[applyReturn] 订单状态更新未生效（updated=0），回滚售后单', {
        orderId,
        orderNo: order.orderNo,
        openid: OPENID,
        returnOrderId: insertedId,
        targetStatus: orderUpdate.status
      })
      await rollbackReturnOrder(insertedId)
      return { code: -1, msg: '提交失败，请稍后重试' }
    }

    /*
      ================= 成功返回（固定结构，勿改字段名）=================
      前端 return-apply 页按 `result.code !== 0` 判成败，并读 msg 展示结论文案、
      读 liable 决定弹窗标题。六个字段缺一不可：

        code          0 = 成功；异常一律 -1（越权分支另有 -2，见 main 开头）
        msg           结论文案，前端直接展示
        liable        true = 商家责任；false = 售后不成立（订单已回退 4）
        aiResult      模型原始返回，前端透传展示判责理由
        returnOrderId 附属售后单 _id；写失败时是空串（不影响本结构）
        orderStatus   推进后的订单状态码（数字，与 utils/constant.js 同一口径）

      ⚠️ msg 保留动态文案而非写死「提交成功」：前端把它作为弹窗正文展示，
         「判定为商家责任，请在订单详情选择退款或补发」是买家唯一的下一步指引，
         写成固定值会让买家不知道接下来该做什么。
    */
    const successResult = {
      code: 0,
      msg: liable
        ? '判定为商家责任，请在订单详情选择退款或补发'
        : '售后未通过，订单已恢复为已完成',
      liable,
      aiResult,
      returnOrderId: insertedId,
      orderStatus: liable ? 5 : 4
    }

    // 把最终 return 出去的完整对象原样打出来：前端报「提交失败」时，
    // 第一件事就是比对「云函数认为返回了什么」与「前端收到了什么」，
    // 有这条日志就能立刻区分是返回结构不对，还是失败发生在到达 return 之前。
    console.log('[applyReturn] 最终返回给前端', {
      orderId,
      orderNo: order.orderNo,
      openid: OPENID,
      returnOrderWritten: insertedId !== '',
      result: successResult
    })

    return successResult
  } catch (err) {
    console.error('[applyReturn] 提交售后失败', {
      orderId,
      openid: OPENID,
      errCode: (err && err.errCode) || '',
      errMessage: (err && err.errMessage) || (err && err.message) || String(err),
      errStack: (err && err.stack) || '(无 stack)'
    })
    return { code: -1, msg: '提交失败，请稍后重试' }
  }
}

/**
 * 回滚刚插入的售后单。
 *
 * 失败只记日志：这是尽力而为的补偿，回滚不掉也不该把已经报错的请求再变成一次异常。
 * 库里遗留的孤儿 returnOrder 不影响任何前端读方（订单侧的 return 子对象才是展示来源）。
 */
async function rollbackReturnOrder(returnOrderId) {
  // 附属记录压根没写成功（集合不存在等）时无事可回滚。不判空的话
  // doc('').remove() 会再抛一次异常，把「订单更新失败」这条关键日志淹掉。
  if (!returnOrderId) return

  try {
    await returnOrders.doc(returnOrderId).remove()
  } catch (err) {
    console.error('[applyReturn] 回滚售后单失败（不影响订单，需人工清理）', {
      returnOrderId,
      errCode: (err && err.errCode) || '',
      errMessage: (err && err.errMessage) || (err && err.message) || String(err)
    })
  }
}
