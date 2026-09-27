// cloudfunctions/shipOrder —— 商家上传 3 张发货照片，订单进入「待确认发货」
//
// 状态机（CLAUDE.md「订单状态机」）：
//   1 待发货     -> 2 待确认发货（首次发货）
//   2 待确认发货 -> 2（买家驳回后重新拍照，旧照片先归档再覆盖）
//
// 越权校验（CLAUDE.md「越权校验约定」）：查 users 集合确认 role === 'seller'，
// 不得信任前端传入的 role（可被伪造）。
//
// 照片约定（CLAUDE.md「发货照片约定」）：照片固定 3 张，不足 3 张前端禁用提交，
// 云函数端同样强校验「恰好 3 张」。照片为云存储 fileID（前端已 uploadFile）。
//
// ---- 发货照片归档（本函数新增，见 main 内「归档上一轮发货照片」段）----
// shipPhotos 是「当前这一轮」的发货照片，每轮提交都被整体覆盖。补发单在覆盖前
// 会把旧的一轮整体追加进 orders.shipPhotoHistory，字段结构：
//   shipPhotoHistory: [
//     { photos: ['cloud://...', ×3], archivedAt: Date },   // 第 1 轮（最早归档）
//     { photos: [...],               archivedAt: Date }    // 第 2 轮
//   ]
// 只追加、不修改既有轮次，所以每一轮的判责依据都能回溯。
// 云存储里的文件本身不会被覆盖删除（只有库里的引用会丢），归档只是把引用留下来。
const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const _ = db.command
const users = db.collection('users')
const orders = db.collection('orders')

const SHIP_PHOTO_COUNT = 3 // 发货照片固定 3 张
const STATUS_PENDING_SHIP = 1
const STATUS_PENDING_CONFIRM_SHIP = 2

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext()
  const { orderId } = event
  const photos = Array.isArray(event.photos) ? event.photos.filter(Boolean) : []

  // ---- 参数校验 ----
  if (!orderId) {
    return { code: -1, msg: '缺少订单 ID' }
  }
  if (photos.length !== SHIP_PHOTO_COUNT) {
    return { code: -1, msg: `请上传 ${SHIP_PHOTO_COUNT} 张发货照片（当前 ${photos.length} 张）` }
  }
  if (photos.some((photo) => typeof photo !== 'string')) {
    return { code: -1, msg: '照片参数不合法' }
  }

  try {
    // ---- 权限校验：以数据库中的 role 为准 ----
    const userRes = await users.where({ openid: OPENID }).limit(1).get()
    const role = userRes.data[0] && userRes.data[0].role
    if (role !== 'seller') {
      return { code: -2, msg: '无权限操作，仅商家可发货' }
    }

    // ---- 确认订单存在 ----
    const orderRes = await orders.doc(orderId).get().catch(() => null)
    if (!orderRes || !orderRes.data) {
      return { code: -1, msg: '订单不存在' }
    }

    // ---- 状态校验：1 首次发货；2 买家驳回后重新拍照 ----
    // 排查用日志：orders.status 在不同写入路径下可能是 Number 也可能是 String
    // （例如控制台手动改数据、或早期 createOrder 写入的是字符串），
    // 这里把「原值 / 类型 / 转型后」一并打出来，状态不符时可据此定位是哪种情况。
    const rawStatus = orderRes.data.status
    const status = Number(rawStatus)
    console.log('[shipOrder] 订单状态校验', {
      orderId,
      rawStatus,
      rawStatusType: typeof rawStatus,
      parsedStatus: status,
      allowed: [STATUS_PENDING_SHIP, STATUS_PENDING_CONFIRM_SHIP],
      openid: OPENID
    })

    if (status !== STATUS_PENDING_SHIP && status !== STATUS_PENDING_CONFIRM_SHIP) {
      return { code: -1, msg: '当前订单状态不可上传发货照片' }
    }

    // ==================== 归档上一轮发货照片（新增） ====================
    // 位置：状态校验通过之后、写入新照片之前 —— 这是本函数里旧 shipPhotos 还在的最后一刻，
    // 紧接着的 update 会用 `shipPhotos: photos` 把它整体覆盖掉。
    //
    // 为什么必须归档：shipPhotos 是 aiJudge 判责的对照物，补发单更要把「上一轮发的是什么」
    // 留证。旧实现只覆盖不归档，旧照片的库内引用就此永久消失（文件还在云存储里，
    // 但没有任何记录再指向它们，等于丢了）。
    //
    // 归档规则：**旧 shipPhotos 非空才归档**，整体作为 shipPhotoHistory 的一项，附带归档时间。
    // 首次发货（status=1 且此前没发过）旧数组为空，不写记录，避免留空条目。
    // 补发单与「买家驳回后重拍」都会命中同一段逻辑，两种场景天然都归档，无需分别判断。
    const previousPhotos = Array.isArray(orderRes.data.shipPhotos)
      ? orderRes.data.shipPhotos.filter(Boolean)
      : []

    const archiveEntry = previousPhotos.length > 0
      ? { photos: previousPhotos, archivedAt: new Date() }
      : null

    console.log('[shipOrder] 发货照片归档', {
      orderId,
      previousCount: previousPhotos.length,
      archived: Boolean(archiveEntry),
      historyRoundsBefore: Array.isArray(orderRes.data.shipPhotoHistory)
        ? orderRes.data.shipPhotoHistory.length
        : 0
    })

    const data = {
      status: STATUS_PENDING_CONFIRM_SHIP,
      shipPhotos: photos,
      shipRejectReason: '', // 重拍时清掉上一轮的驳回原因
      updateTime: new Date()
    }

    // 用 _.push 原子追加，而不是「先读出来 concat 再整体写回去」：
    // 后者在同一订单两次提交并发时会把其中一轮的归档覆盖掉
    // （CLAUDE.md「库存扣减约定」对同类问题的原则是不用读改写）。
    // 字段不存在时 push 会自动创建数组，所以首次归档不需要额外初始化。
    if (archiveEntry) {
      data.shipPhotoHistory = _.push([archiveEntry])
    }

    await orders.doc(orderId).update({ data })

    return { code: 0, msg: '发货照片已提交，等待买家确认', status: STATUS_PENDING_CONFIRM_SHIP }
  } catch (err) {
    console.error('[shipOrder] 上传发货照片失败', err)
    return { code: -1, msg: '操作失败，请稍后重试' }
  }
}
