/**
 * utils/display.js —— 双端共用的展示层工具（主包）
 *
 * 为什么放在主包：分包可以引用主包的资源，但两个分包之间不能互相 require。
 * 之前买家端与商家端各有一份 display.js（`toDate` / `toDisplayUrls` / `buildShipHistory`
 * 逻辑完全相同），改动时只能靠注释约束「记得同步另一份」—— 这正是要消灭的重复。
 *
 * 现在：
 *   sub-buyer/utils/display.js 与 sub-seller/utils/display.js 只做 re-export，
 *   两个分包里的页面仍然按原路径 require，不必改 import。
 */

const { formatTime } = require('./format')

/** getTempFileURL 单次最多接受 50 个 fileID（微信云开发接口限制） */
const TEMP_URL_BATCH_SIZE = 50

/**
 * 把云函数返回的时间统一转成 Date，再交给 formatTime 格式化。
 *
 * 为什么需要它：云函数返回值经 JSON 序列化后，Date 会变成 ISO 字符串
 * （如 '2026-09-19T06:30:00.000Z'）。而 formatTime 内部会把 '-' 替换成 '/' 再交给
 * new Date()，这个结果在 iOS（JavaScriptCore）与 V8 下都无法解析，会静默返回空串。
 * 时间戳数字同样不被 formatTime 支持。这里先归一化，规避该问题。
 *
 * @param {Date|string|number} value
 * @return {Date|null} 无法解析时返回 null（formatTime 收到 null 会返回空串）
 */
function toDate(value) {
  if (!value) return null
  if (value instanceof Date) return isNaN(value.getTime()) ? null : value
  if (typeof value === 'number') return new Date(value)

  const str = String(value)

  // ISO 8601 各端均可直接解析，优先走这条路
  let date = new Date(str)
  if (!isNaN(date.getTime())) return date

  // 兜底：'2026-09-19 06:30:00' 这类 iOS 不认的格式，换成 '/' 分隔再试
  date = new Date(str.replace(/-/g, '/'))
  return isNaN(date.getTime()) ? null : date
}

/**
 * 把照片列表转成 <image> 能直接用的地址。
 *
 * 正式规范要求数据库只存云存储 fileID，展示时换临时链接；
 * 开发期 seedProducts 造的是网络占位图，两类都要兼容：
 *   cloud:// 前缀 -> 调 getTempFileURL 换临时链接
 *   其余（http/https）-> 原样返回，不浪费一次接口调用
 *
 * ⚠️ getTempFileURL 单次最多 50 个 fileID，超了整个请求失败，
 * 结果是**整页的图都退回 fileID、一张都显示不出来**。
 * 补发单的发货照片是「每轮 3 张 × N 轮 + 退货照片」，很容易超过 50，
 * 所以必须分批并发换链。
 *
 * @param {Array<string>} fileList
 * @return {Promise<Array<string>>} 与入参等长；转换失败时保留原值，不阻断页面展示
 */
function toDisplayUrls(fileList) {
  const list = (fileList || []).filter(Boolean)
  if (list.length === 0) return Promise.resolve([])

  const result = list.slice()
  const cloudIndexes = []
  const cloudIds = []

  list.forEach((item, index) => {
    if (typeof item === 'string' && item.indexOf('cloud://') === 0) {
      cloudIndexes.push(index)
      cloudIds.push(item)
    }
  })

  if (cloudIds.length === 0) return Promise.resolve(result)

  const chunks = []
  for (let i = 0; i < cloudIds.length; i += TEMP_URL_BATCH_SIZE) {
    chunks.push(cloudIds.slice(i, i + TEMP_URL_BATCH_SIZE))
  }

  return Promise.all(chunks.map(fetchTempUrls)).then((chunkResults) => {
    // 分批时下标要跨批连续推进：cloudIndexes 是按原数组顺序收集的
    let cursor = 0
    chunkResults.forEach((urls) => {
      urls.forEach((url) => {
        if (url) result[cloudIndexes[cursor]] = url
        cursor += 1
      })
    })
    return result
  })
}

/**
 * 换一批临时链接。失败时返回与入参等长的空串数组，
 * 调用方据此保留原 fileID，页面不会因为一次网络抖动整块白掉。
 *
 * @param {Array<string>} ids 本批 fileID
 * @return {Promise<Array<string>>}
 */
function fetchTempUrls(ids) {
  return new Promise((resolve) => {
    wx.cloud.getTempFileURL({
      fileList: ids,
      success: (res) => {
        const fileList = res.fileList || []
        resolve(ids.map((id, index) => {
          const file = fileList[index]
          return (file && file.tempFileURL) || ''
        }))
      },
      fail: (err) => {
        console.error('[FreshBuy] 获取图片临时链接失败，保留原始 fileID', { count: ids.length, err })
        resolve(ids.map(() => ''))
      }
    })
  })
}

/**
 * 整理归档的历史发货轮次（orders.shipPhotoHistory），转成可直接渲染的结构。
 *
 * 该字段由 shipOrder 维护：每覆盖一轮 shipPhotos 前，把被覆盖的那一轮整体追加进数组，
 * 所以「数组下标 + 1」就是商家心里的第几轮。这里先按原始下标编号、再滤掉没图的空项，
 * 保证轮次编号不会因为中间某轮缺图而整体前移（编号错了比少一张图更难排查）。
 *
 * 返回**由新到旧**：页面最关心最新一轮，历史轮次排在它后面。
 *
 * @param {Array} raw orders.shipPhotoHistory 原始值，可能缺失或不是数组
 * @return {Array<{round: number, archivedAtText: string, photos: string[]}>}
 */
function buildShipHistory(raw) {
  return (Array.isArray(raw) ? raw : [])
    .map((item, index) => ({
      round: index + 1,
      archivedAtText: formatTime(toDate(item && item.archivedAt)),
      photos: ((item && item.photos) || []).filter(Boolean)
    }))
    .filter((round) => round.photos.length > 0)
    .reverse()
}

/**
 * 把 aiJudge 的原始结论整理成页面能直接渲染的四个维度（买卖两端共用）。
 *
 * aiJudge 返回 { code, liable, reason, photoHit, confidence, raw }，
 * 其中 raw.vision 存着模型对三个子问题的判断：
 *   isAIGenerated  退货图是否为 AI 生成 / 伪造
 *   isSameProduct  退货图与发货图是否同一商品
 *   damageType     transport（运输/发货自带）| buyer（买家所致）| none（未发现损坏）
 *
 * 老订单可能没有 raw（一期 mock 时的结构），hasData 为 false 时页面不渲染这一块，
 * 而不是画一排「未通过」误导用户。
 *
 * @param {Object} aiResult orders.return.aiResult
 * @return {Object}
 */
function buildJudgeDetail(aiResult) {
  const raw = (aiResult && aiResult.raw) || {}
  const vision = raw.vision || {}

  const damageType = String(vision.damageType || '')
  const damageText = {
    transport: '运输 / 发货时已损坏',
    buyer: '买家所致（啃咬、自行弄破或存放不当）',
    none: '未发现腐烂、破损'
  }[damageType] || ''

  const hasData = typeof vision.isAIGenerated === 'boolean' ||
    typeof vision.isSameProduct === 'boolean' ||
    !!damageType

  return {
    hasData,
    isAIGenerated: vision.isAIGenerated === true,
    isSameProduct: vision.isSameProduct === true,
    damageType,
    damageText,
    // photoHit=true 表示退货图通过了「非 AI 生成 + 同一商品」两项硬规则
    photoHit: !!(aiResult && aiResult.photoHit),
    conflict: String(vision.conflict || '')
  }
}

module.exports = {
  toDate,
  toDisplayUrls,
  buildShipHistory,
  buildJudgeDetail
}
