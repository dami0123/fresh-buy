// cloudfunctions/aiJudge —— 生鲜售后责任判定（商家发货图 vs 买家退货图 双图对比）
//
// ===================== 本次判定逻辑 =====================
// 不再使用「收货时长」作为判责条件 —— 时间相关的判责代码已整体删除，
// 本文件内不存在任何时间判断。改为：把**商家发货时拍的照片组**与**买家申请售后上传的退货照片**
// 一起交给阿里云百炼（DashScope）的通义千问多模态模型 qwen3.8-flash，由模型一次性完成
// 四项判断：
//
// ⚠️ 商家发货照片是**数组**（orders.shipPhotos，最多 3 张 fileID），入参字段名是复数
//    shipPhotos，不是单数 shipPhoto。上游 applyReturn 传的就是这个数组，
//    本函数把每张都下载下来、按序一并交给模型当对比基准（见 pickShipPhotos / askModel）。
//   1. 图片真伪校验：买家退货图是否为 AI 生成 / 明显合成伪造
//   2. 商品匹配校验：退货图里的果蔬与发货图是否为同一批 / 同一订单的商品
//   3. 损坏原因识别：区分「运输/发货自带腐烂磕碰」与「买家人为啃咬、自行弄破、存放变质」
//   4. 综合判定：结合前三项给出最终责任方，只能是「商家责任」或「买家责任」
//
// 判定规则（前三项里前两项是**硬规则**，由代码强制，不交给模型自由裁量）：
//   退货图为 AI 生成            -> 买家责任
//   退货图商品与发货图不是同一商品 -> 买家责任
//   以上都通过，则看损坏原因：
//     运输/发货自带（transport） -> 商家责任
//     买家所致（buyer）          -> 买家责任
//     未发现损坏（none）         -> 买家责任
//
// ===================== 与调用方 applyReturn 的契约（不可破坏）=====================
// applyReturn 是这样消费本函数返回值的：
//     const aiResult = res.result
//     if (!aiResult || aiResult.code !== 0 || typeof aiResult.liable !== 'boolean')
//       -> 判为「判责失败」
// 于是它返回「鉴别服务暂不可用」并**保持订单状态不变、不写任何数据**。
//
// ⚠️ 由此得出一条硬约束：**失败时绝不能带布尔型 liable**。
//    若失败时返回 liable:false，applyReturn 会把它当成「售后不成立」，
//    把买家订单自动回退到「已完成」，买家被误判且再也点不了申请售后。
//    故失败一律返回 { code: -1, error: true, msg }，**不含 liable 字段**。
//
// 成功时返回 { code: 0, liable, reason, photoHit, confidence, raw }：
//   code      0 成功 / -1 失败（模型接口挂掉、超时、网络错误、图片下载失败、图片损坏、返回无法解析）
//   liable    布尔值，最终责任方（true = 商家责任）
//   reason    模型给出的详细分析文字，前端页面直接展示判责理由
//   photoHit  图片校验结果（true = 退货图通过校验：非 AI 生成 且 与发货图商品一致）
//   confidence / raw  沿用一期同名字段，applyReturn 会把整个返回对象写进
//                     orders.return.aiResult，商家端只读展示与答辩追溯都读它，故不能删
//
// ===================== 为什么不装 dashscope 包 =====================
// 此前需求曾要求「依赖包安装：dashscope」，但该 npm 包实测不可用，故改为**直接请求**
// 官方 OpenAI 兼容接口（HTTP 客户端用 axios，见「依赖与部署」一节）。
// 实测证据（dashscope@1.0.1，最后更新 2023-10）：
//   1. package.json 声明 "type": "module"，是纯 ESM 包，CommonJS 云函数 require() 加载不了；
//   2. index.js 写 `export * from "./src/chat"`（缺 .js 扩展名），按 ESM 严格解析必然抛
//      ERR_MODULE_NOT_FOUND —— 它自己就是加载即崩的包；
//   3. 即便能加载，它的 chat() 里 model 写死 'qwen-plus'（纯文本模型）、打的是
//      text-generation 端点，完全没有图片输入能力；
//   4. src/request.js 的 config() 写成 `API_KEY = key`，key 未定义，调用即 ReferenceError。
// 结论：不依赖 DashScope 官方 SDK，自己按 OpenAI 兼容协议拼请求即可 —— 协议很简单
// （一条 user 消息 + content 数组 + base64 data URI），不值得为它引入一个坏包。
//
// ===================== 依赖与部署（重要，改部署方式）=====================
// 本函数用 **axios**（见 package.json）请求 DashScope 的 OpenAI 兼容接口，
// 并用它下载云存储/直链图片。
//
// ⚠️ 部署方式必须改为：右键 aiJudge → 「**上传并部署：云端安装依赖**」。
//    若用「上传并部署：所有文件」或「仅上传文件」，云端不会执行 npm install，
//    调用时会直接抛 `Cannot find module 'axios'`，所有判责全部失败（code = -1）。
//    这也是加依赖换来的代价：多一个「部署方式选错就整个函数不可用」的失败点。
//
// ⚠️ 云函数运行时需 **Node.js 12 及以上**（axios 1.x 的要求），
//    在云开发控制台的函数配置里确认。

// ===================== 密钥与部署 =====================
// ⚠️ API Key 一律从**云函数环境变量** DASHSCOPE_API_KEY 读取，严禁写进代码或提交 Git。
//    配置路径：微信云开发控制台 → 云函数 → aiJudge → 配置 → 环境变量。
// ⚠️ 云函数默认超时仅 **3 秒**，而本函数要「下载最多 4 张图 + 等模型比对返回」，
//    必须把 aiJudge 的**超时时间调到 60 秒**，否则必然超时失败。
const axios = require('axios')

const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

/** 模型名固定为 qwen3.8-flash（多模态，支持图片输入） */
const MODEL_NAME = 'qwen3-vl-flash'

/**
 * DashScope 的 OpenAI 兼容接口。
 * 走兼容模式而不是原生端点：原生端点要求 {input:{messages:[{content:[{image}]}]}}
 * 这套自有结构，而兼容模式是标准 OpenAI 结构，文档明确支持用 data URI 传 base64 图片，
 * 且 qwen3.8-flash 官方标注兼容 OpenAI 协议。
 * 地域：北京（dashscope.aliyuncs.com）。换地域需同步改这里。
 */
const API_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions'

/** 单张图片大小上限（DashScope 限制 10MB，且 base64 会让体积再涨约 1/3） */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024

/** 全部图片 base64 之后的合计上限，防止请求体过大被网关拒或干脆超时 */
const MAX_TOTAL_BASE64_BYTES = 20 * 1024 * 1024

/**
 * 商家发货照片最多取几张送检。
 * 3 张是 orders.shipPhotos 的约定张数（CLAUDE.md「发货照片约定」：
 * 整体外观 / 问题部位特写 / 包装与面单）。多出来的直接截断并打日志 ——
 * 不设上限的话，一个异常大的数组会让请求体撑爆、整单判责失败。
 */
const MAX_SHIP_PHOTOS = 3

/** 下载单张图片的超时（毫秒） */
const DOWNLOAD_TIMEOUT_MS = 15000

/** 调用大模型的超时（毫秒）。云函数超时时间必须大于它，否则永远等不到这个报错 */
const MODEL_TIMEOUT_MS = 25000

/** 损坏成因的三种取值（与提示词里约定的英文枚举一一对应） */
const DAMAGE_TRANSPORT = 'transport' // 运输 / 发货自带
const DAMAGE_BUYER = 'buyer' // 买家所致
const DAMAGE_NONE = 'none' // 未发现损坏

const RESP_SELLER = '商家责任'
const RESP_BUYER = '买家责任'

/**
 * 按**发货图张数**动态生成判责提示词。
 *
 * 几个刻意的设计：
 *   1. 明确交代每张图的**顺序与身份**（前 N 张发货图、最后 1 张退货图）—— 模型只能靠顺序
 *      区分谁是基准，所以组 content 时必须严格按「发货图组在前、退货图在后」排列；
 *   2. 把三条硬规则写进提示词，让模型的判断方向与代码里的强制规则一致，
 *      减少「模型自行发挥、代码再覆盖」造成的结论冲突；
 *   3. 要求只输出一个 JSON 对象 —— 结构化输出才能稳定解析出四个维度的结论，
 *      一大段自然语言没法可靠地拆出「是否 AI 生成」「损坏成因」这些字段。
 *
 * 为什么不能写死「第 1 张是发货图、第 2 张是退货图」：
 * 商家发货照片是**最多 3 张的数组**（整体外观 / 问题部位特写 / 包装与面单），
 * 全部发给模型时它拿到的是 3 张发货图 + 1 张退货图，一共 4 张。
 * 提示词里的序号必须与实际张数对齐，否则模型会把某张发货图当成退货图比对，
 * 结论直接反掉 —— 这类错误在返回的 JSON 里看不出来，极难排查。
 *
 * @param {number} shipCount 本次实际送检的商家发货照片张数（已下载成功的有效图）
 * @return {string} 提示词全文
 */
function buildVisionPrompt(shipCount) {
  // 退货图永远排在最后一张，序号随发货图数量浮动
  const returnIndex = shipCount + 1
  // 单张时用「第 1 张」，多张时用「第 1 张至第 N 张」，措辞与实情一致
  const shipWord = shipCount === 1 ? '第 1 张' : `第 1 张至第 ${shipCount} 张`
  const returnWord = `第 ${returnIndex} 张`

  return [
    '你是生鲜电商平台的售后责任鉴定专家。',
    `下面会给你 ${shipCount + 1} 张图片，请严格按顺序区分，不要弄反：`,
    `${shipWord}是【商家发货时】拍摄的同一批商品照片（对比基准图，通常是同一箱商品的不同角度：整体外观、问题部位特写、包装与快递面单）；`,
    `${returnWord}是【买家申请售后时】拍摄的退货照片。`,
    '',
    '请依次完成以下四项判断：',
    `1. 图片真伪校验：判断${returnWord}（买家退货照片）是否为 AI 生成、明显合成或伪造的图片。`,
    `2. 商品匹配校验：对比${returnWord}与前面的发货照片，判断其中的果蔬是否与发货商品属于同一批 / 同一订单的商品。`,
    `3. 损坏原因识别：若${returnWord}中的果蔬存在腐烂、发霉、压坏、磕碰、破损，判断其成因属于哪一类：`,
    '   transport = 运输途中或发货时就已存在的腐烂、磕碰、压坏；',
    '   buyer    = 买家人为啃咬、自行弄破、收货后存放不当导致的变质；',
    '   none     = 未发现任何损坏，果蔬完好新鲜。',
    '4. 综合判定：结合以上三项给出最终责任方，只能是「商家责任」或「买家责任」。',
    '',
    '判定规则（必须遵守）：',
    `- 若${returnWord}为 AI 生成或伪造 -> 买家责任；`,
    `- 若${returnWord}的商品与发货照片明显不是同一商品 -> 买家责任；`,
    '- 以上都不成立时：损坏成因为 transport -> 商家责任；为 buyer 或 none -> 买家责任。',
    '',
    '只输出一个 JSON 对象，不要输出任何解释文字，也不要用 markdown 代码块包裹，格式如下：',
    '{',
    '  "isAIGenerated": 布尔值，买家退货照片是否为 AI 生成或伪造,',
    '  "isSameProduct": 布尔值，退货照片与发货照片是否为同一商品,',
    '  "damageType": "transport" 或 "buyer" 或 "none",',
    '  "responsibility": "商家责任" 或 "买家责任",',
    '  "analysis": "用一段中文说明判断依据，写清每张图分别观察到了什么、对比后得出什么结论"',
    '}'
  ].join('\n')
}

/**
 * 从入参里取**商家发货照片数组**（判责的对比基准图组）。
 *
 * 主字段是 shipPhotos —— **数组、最多 3 个 fileID**，上游 applyReturn 就是从
 * orders.shipPhotos 原样传过来的（那边是复数字段，见其 pickShipPhotos）。
 *
 * 单数 shipPhoto 只作兜底保留：手工在云开发控制台单测时传一张图更方便。
 * 正常流程走不到这条分支 —— 它排在数组之后，不会遮蔽真正的发货图组。
 *
 * @return {string[]} 去空后的有效 fileID 数组，可能为空（由调用方决定如何失败）
 */
function pickShipPhotos(event) {
  const list = Array.isArray(event.shipPhotos) ? event.shipPhotos : []
  const fromArray = list
    .map((item) => String(item == null ? '' : item).trim())
    .filter(Boolean)

  if (fromArray.length > MAX_SHIP_PHOTOS) {
    // 超量不是正常数据（约定就是 3 张），截断但要喊出来，免得日后有人疑惑「第 4 张哪去了」
    console.warn('[aiJudge] 商家发货照片超过上限，已截断', {
      received: fromArray.length,
      used: MAX_SHIP_PHOTOS
    })
  }
  if (fromArray.length > 0) {
    return fromArray.slice(0, MAX_SHIP_PHOTOS)
  }

  const single = event.shipPhoto == null ? '' : String(event.shipPhoto).trim()
  return single ? [single] : []
}

/**
 * 从入参里取**买家退货照片**（单张）。
 *
 * 兼容三种字段名：returnPhoto（需求描述里的单数）、returnPhotos（applyReturn 传的数组）、
 * photoFileId / photoFileIds（更早一版约定的字段）。取第一张。
 */
function pickReturnPhoto(event) {
  const direct = [event.returnPhoto, event.photoFileId]
  for (const candidate of direct) {
    const value = candidate == null ? '' : String(candidate).trim()
    if (value) return value
  }

  const list = Array.isArray(event.returnPhotos)
    ? event.returnPhotos
    : Array.isArray(event.photoFileIds)
      ? event.photoFileIds
      : []
  const first = list.map((item) => String(item == null ? '' : item).trim()).filter(Boolean)[0]
  return first || ''
}

/**
 * 由文件头几个字节判断图片 MIME 类型，识别不出返回 null。
 *
 * 为什么必须真判而不能写死 image/jpeg：DashScope 文档明确要求 data URI 的 MIME
 * 与图片真实格式一致，不一致会编码错误或被**静默截断** —— 表现为模型「看图但看不到」，
 * 判责结果莫名其妙且极难排查。
 *
 * 返回 null 表示这不是一张能识别的图片（下载到的是错误页 HTML、文件损坏等），
 * 上层据此走失败兜底，**不猜格式硬送**——猜错等于把一张坏图送给模型再拿到一个假结论。
 */
function detectMime(buffer) {
  if (!buffer || buffer.length < 4) return null

  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg'
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png'
  if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46) return 'image/gif'
  if (buffer[0] === 0x42 && buffer[1] === 0x4d) return 'image/bmp'
  if (
    buffer.length > 12 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'image/webp'
  }

  return null
}

/**
 * 发起一个 JSON POST 请求，返回状态码与响应体（**不因非 2xx 而抛异常**）。
 *
 * 交给 axios 处理，几个必须显式指定的选项，每一个漏掉都会变成难查的故障：
 *
 *   validateStatus: () => true
 *     放开状态码校验，非 2xx 也照样 resolve。DashScope 的报错信息**全在响应体里**
 *     （error.code / error.message）。用 axios 默认行为的话，非 2xx 会直接 throw，
 *     拿到的只有一句「Request failed with status code 400」，
 *     完全看不出是模型名写错了、Key 失效了还是配额用完了。
 *
 *   timeout
 *     axios 默认不超时，请求会一直挂着直到云函数被杀（表现是「无任何日志就超时」）。
 *
 *   maxBodyLength / maxContentLength = Infinity
 *     本项目要送最多 4 张图的 base64，请求体能到几 MB。显式声明不限制体积，
 *     避免不同 axios 版本的默认值差异把大请求悄悄截断（截断的表现是模型说
 *     「没看到图片」，比报错更难查）。
 *
 *   proxy: false
 *     云函数环境没有代理；关掉以免 axios 读到环境里的 proxy 变量后走错出口。
 *
 * @return {Promise<{statusCode: number, body: Object|null, rawBody: string}>}
 */
async function postJson(url, body, headers, timeoutMs) {
  let res

  try {
    res = await axios.post(url, body, {
      headers: Object.assign({ 'Content-Type': 'application/json' }, headers),
      timeout: timeoutMs,
      validateStatus: () => true,
      maxBodyLength: Infinity,
      maxContentLength: Infinity,
      proxy: false
    })
  } catch (err) {
    /*
      网络层错误（连不上、DNS 失败、TLS 握手失败、超时）才会走到这里 ——
      HTTP 状态码错误已被 validateStatus 放行，不会进这里。

      这一层必须打**完整异常**：message 往往只有一句「timeout」或「socket hang up」，
      分不清是 DNS、证书还是真超时；code（ECONNABORTED / ENOTFOUND / ECONNREFUSED…）
      和 stack 才能指明断在哪一跳。只返回一句笼统错误是最难查的那种失败。
    */
    console.error('[aiJudge][DashScope] 请求异常（网络层，未拿到响应）', {
      url,
      timeoutMs,
      errMessage: (err && err.message) || String(err),
      errCode: (err && err.code) || '',
      errStack: (err && err.stack) || '(无 stack)'
    })

    const wrapped =
      err && err.code === 'ECONNABORTED'
        ? new Error(`请求模型接口超时（${timeoutMs}ms）`)
        : new Error(`请求模型接口失败：${(err && err.message) || String(err)}`)

    // 把原始 stack 接到新 Error 上：否则外层 main 的 catch 打出来的 stack 指向本行，
    // 真正出错的那一层调用链就丢了。拼起来两段都能看到。
    wrapped.stack = `${wrapped.stack}\n--- 原始异常 ---\n${(err && err.stack) || '(无 stack)'}`
    throw wrapped
  }

  // 正常是 JSON 对象（axios 自动解析）；网关返回 HTML 错误页时是字符串
  const rawBody = typeof res.data === 'string' ? res.data : JSON.stringify(res.data)
  const parsed = res.data && typeof res.data === 'object' ? res.data : null

  // 拿到响应也记一条：排查超时时需要先确认「请求确实发出去了、确实回来了」，
  // 有这条就说明卡在别处（比如模型思考太久），而不是根本没连上。
  console.log('[aiJudge][DashScope] 已收到 HTTP 响应', {
    status: res.status,
    responseBytes: rawBody ? rawBody.length : 0
  })

  return { statusCode: res.status, body: parsed, rawBody }
}

/**
 * 下载一张图片，返回 Buffer。
 *
 * 支持两种来源：
 *   - cloud://   微信云存储 fileID。**云函数里是 cloud.downloadFile，不是 wx.cloud.downloadFile**
 *                （后者是客户端 API，云函数里不存在）。它直接返回 fileContent 缓冲，
 *                省掉「落临时文件再读盘」那一步，不用 fs。
 *   - http(s):// 直链。开发期发货图/商品图是网络占位图 URL（CLAUDE.md「开发期测试数据约定」），
 *                保留这条分支让开发期不必先把图传上云存储也能自测。
 */
async function downloadImage(src) {
  if (/^https?:\/\//i.test(src)) {
    return downloadByHttp(src)
  }

  const res = await cloud.downloadFile({ fileID: src })
  const buffer = res && res.fileContent
  if (!buffer || !buffer.length) {
    throw new Error(`云存储图片下载为空：${src}`)
  }
  return buffer
}

/**
 * 下载 http(s) 直链图片，返回 Buffer。
 *
 * ⚠️ responseType 必须显式设为 'arraybuffer'：axios 默认按文本处理响应，
 *    图片二进制会被 utf8 解码破坏 —— 而魔数前几个字节往往是 ASCII 安全区，
 *    detectMime 仍能识别出格式，于是「格式对、内容是坏的」这张废图被送去模型，
 *    结果莫名其妙且几乎无法排查。
 *
 * 重定向交给 axios 默认跟随（最多 5 跳）：占位图服务（如 picsum）常用 302 跳转，
 * 跟随才能拿到真图。若跳到的是 HTML 页面，下游 detectMime 会认不出格式而拦下，
 * 不会把一页 HTML 当图片送检。
 */
async function downloadByHttp(url) {
  let res

  try {
    res = await axios.get(url, {
      timeout: DOWNLOAD_TIMEOUT_MS,
      responseType: 'arraybuffer',
      proxy: false,
      // 同样放开状态码校验，由下面自行判断，便于把状态码写进错误信息
      validateStatus: () => true,
      maxContentLength: Infinity
    })
  } catch (err) {
    if (err && err.code === 'ECONNABORTED') {
      throw new Error(`图片下载超时（${DOWNLOAD_TIMEOUT_MS}ms）：${url}`)
    }
    throw new Error(`图片下载失败：${(err && err.message) || String(err)}`)
  }

  if (res.status < 200 || res.status >= 300) {
    throw new Error(`图片下载失败，HTTP ${res.status}：${url}`)
  }

  const buffer = Buffer.from(res.data)
  if (!buffer.length) {
    throw new Error(`图片下载为空：${url}`)
  }
  return buffer
}

/**
 * 从模型回答里抠出那个 JSON 对象。
 *
 * 模型的输出未必干净：可能被 ```json 包裹、可能前后带一句「好的，我的分析如下」，
 * 也可能 analysis 字段里本身含花括号。故先剥 markdown 围栏，再用**括号配平扫描**
 * 定位第一个完整的 {...}（不能简单取「第一个 { 到最后一个 }」，那样会把 JSON 之后的
 * 说明文字一起吞进来导致解析失败）。
 *
 * @return {Object|null} 解析不出返回 null，由上层走失败兜底
 */
function extractJsonObject(text) {
  const source = String(text == null ? '' : text)

  // 优先尝试整体就是 JSON 的情况（提示词要求如此，模型多数时候会照做）
  const trimmed = source.trim()
  try {
    return JSON.parse(trimmed)
  } catch (e) {
    /* 落到下面的扫描逻辑 */
  }

  const start = source.indexOf('{')
  if (start === -1) return null

  let depth = 0
  let inString = false
  let escaped = false

  for (let i = start; i < source.length; i += 1) {
    const char = source[i]

    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }

    if (char === '"') inString = true
    else if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) {
        try {
          return JSON.parse(source.slice(start, i + 1))
        } catch (e) {
          return null
        }
      }
    }
  }

  return null
}

/**
 * 把模型给的损坏成因归一化成三个合法枚举之一。
 * 模型可能输出 "transport"、"运输损坏"、"transport_damage" 等变体，这里统一收敛；
 * 认不出时返回 null（视为解析失败，绝不默认成 none —— 那等于白白替买家免责或替商家背责）。
 */
function normalizeDamageType(raw) {
  const value = String(raw == null ? '' : raw).toLowerCase().trim()
  if (!value) return null

  if (value.indexOf('transport') !== -1 || value.indexOf('运输') !== -1 || value.indexOf('发货') !== -1) {
    return DAMAGE_TRANSPORT
  }
  if (
    value.indexOf('buyer') !== -1 ||
    value.indexOf('人为') !== -1 ||
    value.indexOf('啃咬') !== -1 ||
    value.indexOf('存放') !== -1 ||
    value.indexOf('买家') !== -1
  ) {
    return DAMAGE_BUYER
  }
  if (value === 'none' || value.indexOf('无损坏') !== -1 || value.indexOf('完好') !== -1 || value.indexOf('未发现') !== -1) {
    return DAMAGE_NONE
  }

  return null
}

/** 把模型给的责任方文字归一化成布尔结论；认不出返回 null */
function normalizeResponsibility(raw) {
  const value = String(raw == null ? '' : raw).replace(/\s/g, '')
  if (!value) return null
  if (value.indexOf('商家责任') !== -1 || value.indexOf('商家') !== -1) return true
  if (value.indexOf('买家责任') !== -1 || value.indexOf('买家') !== -1) return false
  return null
}

/**
 * 把请求体整理成「可以打进日志」的形态：图片的 base64 只留长度，不留内容。
 *
 * 为什么不直接 console.log(requestBody)：
 *   1. 4 张图的 base64 动辄几 MB，全打进日志会把云开发日志刷爆，
 *      真正有用的那几行反而被埋掉，而且日志按量计费；
 *   2. 日志里出现完整 base64 在排查时读不出任何信息 —— 几万字符的乱码，
 *      人眼只能看出「有图」，而它有多长、是什么格式才是要确认的。
 *
 * 保留 model / temperature / 消息数量等真正影响请求的字段，便于核对
 * 「发出去的是不是我以为的那个请求」。
 *
 * @param {Object} body 待发送的请求体
 * @return {Object} 可安全打印的副本（不含长 base64）
 */
function summarizeRequestBody(body) {
  const messages = (body.messages || []).map((message) => ({
    role: message.role,
    content: (message.content || []).map((part) => {
      if (part.type !== 'image_url') return part

      const url = String((part.image_url && part.image_url.url) || '')
      // data URI 形如 data:image/jpeg;base64,<内容>，逗号前是格式声明，逗号后才是内容
      const comma = url.indexOf(',')
      const header = comma === -1 ? url : url.slice(0, comma)
      const base64Length = comma === -1 ? 0 : url.length - comma - 1

      return {
        type: 'image_url',
        // 只留 "data:image/jpeg;base64" 这一段，图片内容以长度代替
        dataUriHeader: header,
        base64Length,
        dataUriLength: url.length
      }
    })
  }))

  return {
    model: body.model,
    temperature: body.temperature,
    messageCount: messages.length,
    messages
  }
}

/**
 * 调用 qwen3.8-flash 做对比判责，并解析出四个维度的结论。
 *
 * ⚠️ 图片顺序是硬约束：**全部发货图在前（按原顺序），退货图固定在最后一张**。
 * 提示词就是按这个顺序交代身份的（buildVisionPrompt 用 shipCount 算出退货图是第几张），
 * 两处必须一致 —— 顺序错了模型会把基准图和待检图弄反，结论随之整体反转，
 * 而返回的 JSON 里看不出任何异常。
 *
 * @param {Array<{mime: string, base64: string}>} shipImages 商家发货图组，至少 1 张
 * @param {{mime: string, base64: string}} returnImage 买家退货照片
 * @return {Promise<Object>} 已解析并归一化的判定结果
 * @throws 任何网络/鉴权/配额/结构/解析异常都抛出，由 main 统一转成 code = -1
 */
async function askModel(shipImages, returnImage, apiKey) {
  const content = [
    // 先铺开发货图组，保持与 buildVisionPrompt 里「第 1 张至第 N 张」的说法一一对应
    ...shipImages.map((image) => ({
      type: 'image_url',
      image_url: { url: `data:${image.mime};base64,${image.base64}` }
    })),
    // 退货图必须在最后，序号 = shipImages.length + 1
    { type: 'image_url', image_url: { url: `data:${returnImage.mime};base64,${returnImage.base64}` } },
    { type: 'text', text: buildVisionPrompt(shipImages.length) }
  ]

  /*
    先把请求体构造好再打日志，而不是在 postJson 调用处写行内对象。

    原因：日志要能证明「发出去的就是我打印的这一份」。行内字面量没法既当实参
    又当日志对象 —— 只能复制一份去打，那样两处会各自演化，改一处漏一处，
    日志就成了假证据。抽成变量后，打印的和发出去的是同一个引用。
  */
  const requestBody = {
    model: MODEL_NAME,
    messages: [{ role: 'user', content }],
    // temperature 归零：判责结论不该有随机性，同一组图尽量给同一答案
    temperature: 0
  }

  console.log('[aiJudge][请求体] 即将发送给 DashScope', summarizeRequestBody(requestBody))

  const { statusCode, body, rawBody } = await postJson(
    API_URL,
    requestBody,
    { Authorization: `Bearer ${apiKey}` },
    MODEL_TIMEOUT_MS
  )

  if (statusCode < 200 || statusCode >= 300) {
    const detail = (body && body.error && body.error.message) || rawBody

    /*
      非 2xx 时把 **status + 完整响应体**都打出来。
      DashScope 的失败原因全在响应体里（error.code / error.message）：
      400 可能是模型名写错，401 是 Key 无效，429 是配额/限流，请求体超限也会给具体说明。
      只抛一句「HTTP 400」的话，这些信息全部丢失，排查只能靠猜。
    */
    console.error('[aiJudge][DashScope] 接口返回非 2xx', {
      status: statusCode,
      errMessage: detail,
      response: body || String(rawBody || '').slice(0, 2000)
    })

    throw new Error(`模型接口返回 HTTP ${statusCode}：${String(detail || '').slice(0, 300)}`)
  }

  const message = body && body.choices && body.choices[0] && body.choices[0].message
  if (!message) {
    throw new Error(`模型返回结构异常：${String(rawBody || '').slice(0, 300)}`)
  }

  // content 可能是字符串，也可能是 [{type:'text',text:'...'}] 形态，两种都接住
  const answerText = Array.isArray(message.content)
    ? message.content.map((part) => (part && part.text) || '').join('')
    : String(message.content == null ? '' : message.content)

  const parsed = extractJsonObject(answerText)
  if (!parsed) {
    throw new Error(`模型返回内容无法解析为 JSON：${answerText.slice(0, 200)}`)
  }

  const damageType = normalizeDamageType(parsed.damageType)
  if (damageType === null) {
    throw new Error(`模型返回的损坏成因无法识别：${String(parsed.damageType).slice(0, 60)}`)
  }

  // 布尔字段严格按 true 判定：模型给字符串 "true" 之类也接住，给不出就当 false 处理并记进 raw
  const isAIGenerated = parsed.isAIGenerated === true || parsed.isAIGenerated === 'true'
  const isSameProduct = parsed.isSameProduct === true || parsed.isSameProduct === 'true'
  const modelResponsibility = normalizeResponsibility(parsed.responsibility)
  const analysis = String(parsed.analysis == null ? '' : parsed.analysis).trim()

  return {
    isAIGenerated,
    isSameProduct,
    damageType,
    modelResponsibility,
    analysis,
    rawAnswer: answerText.slice(0, 1500),
    requestId: String((body && body.id) || '')
  }
}

/**
 * 统一的失败返回。
 *
 * ⚠️ **刻意不带布尔型 liable**：调用方 applyReturn 对返回值做校验
 * （`code !== 0` 或 `typeof aiResult.liable !== 'boolean'` 即判为判责失败），从而返回
 * 「鉴别服务暂不可用」并**保持订单状态不变、不写数据库** —— 这正是需求要求的
 * 「模型接口挂掉、超时、网络错误时订单状态不改动、不写入数据库、不仲裁」。
 *
 * 若这里带上 liable:false，applyReturn 会把「服务故障」误读成「买家责任」，
 * 把订单自动回退到已完成，买家被误判且再无申请入口。
 */
function failResult(msg, detail) {
  return {
    code: -1,
    error: true,
    msg,
    detail: String(detail == null ? '' : detail).slice(0, 500)
  }
}

exports.main = async (event) => {
  const payload = event || {}

  /*
    phase 记录「当前走到哪一步」，只用于失败时定位阶段。

    没有它的话，最外层 catch 只知道自己接住了一个异常，日志里全是同一个
    「判责失败」，看不出这次是【图片下载失败】还是【DashScope 接口调用失败】——
    而这两者的处理完全相反：前者多半是图片本身有问题（重传照片即可），
    后者是服务侧问题（稍后重试）。有了 phase，扫日志第一行就能分流。
  */
  let phase = '入参校验'

  try {
    // ---- ① 取入参：商家发货图组 + 买家退货图，缺一不可 ----
    const shipSrcs = pickShipPhotos(payload)
    const returnSrc = pickReturnPhoto(payload)

    /*
      打印入参。

      ⚠️ 字段名说明：买家退货照片的入参字段是 **returnPhotos / returnPhoto**
         （上游 applyReturn 传的是 returnPhotos），本函数**没有 buyerPhotos 这个字段**。
         所以下面把「原始入参里都有什么」和「实际解析出了什么」分两条打：
         只打解析结果的话，一旦字段名对不上，日志会显示「0 张」，
         看起来像前端没传图，实际是字段名不匹配 —— 那种误判最费时间。
    */
    console.log('[aiJudge][入参] 收到原始入参', {
      rawShipPhotos: payload.shipPhotos,
      rawShipPhoto: payload.shipPhoto,
      rawReturnPhotos: payload.returnPhotos,
      rawReturnPhoto: payload.returnPhoto,
      rawPhotoFileId: payload.photoFileId,
      rawPhotoFileIds: payload.photoFileIds,
      hoursSinceReceive: payload.hoursSinceReceive
    })

    console.log('[aiJudge][入参] 解析结果', {
      shipPhotoCount: shipSrcs.length,
      shipPhotos: shipSrcs,
      returnPhoto: returnSrc
    })

    if (shipSrcs.length === 0) {
      // 没有发货图就无从对比，此时**不能**只凭退货图下结论（无法区分发货时就坏了与买家弄坏的）
      return failResult('缺少商家发货照片，无法进行对比判责', 'shipPhotos / shipPhoto 均为空')
    }
    if (!returnSrc) {
      return failResult('缺少买家退货照片', 'returnPhoto / returnPhotos / photoFileId 均为空')
    }

    const apiKey = process.env.DASHSCOPE_API_KEY
    if (!apiKey) {
      // 密钥是运维配置问题，明确报出来，别让它伪装成「图片有问题」
      return failResult(
        '未配置 DASHSCOPE_API_KEY 环境变量',
        '请在云开发控制台为 aiJudge 配置环境变量 DASHSCOPE_API_KEY'
      )
    }

    /*
      ---- ② 逐张下载发货图，再下载退货图 ----

      并发下载（Promise.all）而不是串行：3 张图串行最坏要等 3 个下载超时周期，
      而云函数总超时是 60 秒，模型自己还要吃掉 25 秒。

      每张单独 try/catch，**一张失败不影响其余**：下载失败、认不出格式、超过单张上限，
      都只把这张剔除并记进 shipFailed。理由是这几张是同一箱商品的多角度补充证据，
      剔除一张仍可对比；若因其中一张就把整笔售后判成「服务不可用」，
      会让一笔本可判定的售后彻底卡住（买家再也提交不了）。
      但**一张都不剩时必须失败** —— 没有基准图就不能下结论。
    */
    phase = '图片下载（商家发货图）'

    const shipResults = await Promise.all(
      shipSrcs.map(async (src, index) => {
        const tag = `商家发货图 ${index + 1}/${shipSrcs.length}`

        try {
          // 下载前先打文件ID：下载卡住时日志会停在最后一条「准备下载」上，
          // 于是能确定是哪一张的问题，而不是只知道「N 张里挂了一张」
          console.log(`[aiJudge][图片下载] 准备下载 ${tag}`, { fileID: src })

          const buffer = await downloadImage(src)
          console.log(`[aiJudge][图片下载] 下载成功 ${tag}`, {
            fileID: src,
            bytes: buffer.length
          })

          const mime = detectMime(buffer)
          if (!mime) {
            console.error(`[aiJudge][图片下载] 无法识别为有效图片 ${tag}`, {
              fileID: src,
              bytes: buffer.length
            })
            return { ok: false, src, why: '无法识别为有效图片（可能已损坏或不是图片）' }
          }
          if (buffer.length > MAX_IMAGE_BYTES) {
            console.error(`[aiJudge][图片下载] 超过单张体积上限 ${tag}`, {
              fileID: src,
              bytes: buffer.length,
              maxBytes: MAX_IMAGE_BYTES
            })
            return { ok: false, src, why: `单张超过 ${MAX_IMAGE_BYTES / 1024 / 1024}MB 上限` }
          }

          const base64 = buffer.toString('base64')
          // base64 长度单独打：请求体体积是按它算的，
          // 出现「下载才 2MB、请求体却超限」这类账对不上时，这里能直接看出差在哪
          console.log(`[aiJudge][base64] 编码完成 ${tag}`, {
            fileID: src,
            mime,
            bytes: buffer.length,
            base64Length: base64.length
          })

          return { ok: true, src, mime, base64 }
        } catch (err) {
          // message 只有一句「下载失败」，stack 才能指到 cloud.downloadFile 或 HTTP 的哪一跳
          console.error(`[aiJudge][图片下载] 下载失败 ${tag}`, {
            fileID: src,
            errMessage: (err && err.message) || String(err),
            errStack: (err && err.stack) || '(无 stack)'
          })
          return { ok: false, src, why: (err && err.message) || String(err) }
        }
      })
    )

    const shipImages = shipResults.filter((item) => item.ok)
    const shipFailed = shipResults.filter((item) => !item.ok)

    if (shipImages.length === 0) {
      return failResult(
        '商家发货照片全部无法使用',
        shipFailed.map((item) => `${item.src}：${item.why}`).join('；')
      )
    }
    if (shipFailed.length > 0) {
      console.warn('[aiJudge] 部分商家发货照片不可用，已跳过并继续判责', {
        usableCount: shipImages.length,
        failed: shipFailed
      })
    }

    phase = '图片下载（买家退货图）'

    // 退货图是唯一的关键待检图：它拿不到就没有判责对象，下载失败直接抛出走外层统一失败。
    // 与发货图不同，这里**不容忍失败**（发货图少一张还能比，退货图没了就没得比），
    // 故不加本地兜底，但要就地打一条 [图片下载] 日志 —— 否则它的失败会混在
    // 最外层那句笼统的「判责失败」里，扫描日志时无法一眼认出是下载这一环挂的。
    console.log('[aiJudge][图片下载] 准备下载 买家退货图', { fileID: returnSrc })

    let returnBuffer
    try {
      returnBuffer = await downloadImage(returnSrc)
    } catch (err) {
      console.error('[aiJudge][图片下载] 下载失败 买家退货图', {
        fileID: returnSrc,
        errMessage: (err && err.message) || String(err),
        errStack: (err && err.stack) || '(无 stack)'
      })
      throw err
    }

    console.log('[aiJudge][图片下载] 下载成功 买家退货图', {
      fileID: returnSrc,
      bytes: returnBuffer.length
    })

    const returnMime = detectMime(returnBuffer)

    if (!returnMime) {
      console.error('[aiJudge][图片下载] 买家退货图无法识别为有效图片', {
        fileID: returnSrc,
        bytes: returnBuffer.length
      })
      return failResult('买家退货照片无法识别为有效图片', `来源：${returnSrc}`)
    }
    if (returnBuffer.length > MAX_IMAGE_BYTES) {
      console.error('[aiJudge][图片下载] 买家退货图超过单张体积上限', {
        fileID: returnSrc,
        bytes: returnBuffer.length,
        maxBytes: MAX_IMAGE_BYTES
      })
      return failResult(`买家退货照片超过 ${MAX_IMAGE_BYTES / 1024 / 1024}MB 上限`)
    }

    const returnImage = { mime: returnMime, base64: returnBuffer.toString('base64') }

    console.log('[aiJudge][base64] 编码完成 买家退货图', {
      fileID: returnSrc,
      mime: returnMime,
      bytes: returnBuffer.length,
      base64Length: returnImage.base64.length
    })

    const totalBase64 =
      shipImages.reduce((sum, item) => sum + item.base64.length, 0) + returnImage.base64.length
    if (totalBase64 > MAX_TOTAL_BASE64_BYTES) {
      const MB = 1024 * 1024
      return failResult(
        `${shipImages.length + 1} 张图片合计体积过大，无法送检`,
        `base64 合计约 ${Math.round(totalBase64 / MB)}MB，上限 ${MAX_TOTAL_BASE64_BYTES / MB}MB`
      )
    }

    console.log('[aiJudge] 图片下载完成，开始送检', {
      shipPhotoCount: shipImages.length,
      shipImageMimes: shipImages.map((item) => item.mime),
      skippedShipPhotoCount: shipFailed.length,
      returnImageMime: returnMime,
      totalBase64MB: Number((totalBase64 / 1024 / 1024).toFixed(2))
    })

    // ---- ③ 交模型做对比判责（发货图组在前、退货图固定在最后）----
    phase = 'DashScope 接口调用'
    const vision = await askModel(shipImages, returnImage, apiKey)

    /*
      ---- ④ 前三项结论 → 最终责任方 ----
      前两项是需求明确的**硬规则**（AI 生图、商品不符一律驳回），由代码强制执行，
      不交给模型自由裁量，避免模型给出的「综合判定」与它自己的前三项自相矛盾。
      模型的 responsibility 结论仍保留下来做交叉校验，冲突时记进 raw 便于排查。
    */
    let liable
    let reason

    if (vision.isAIGenerated) {
      liable = false
      reason = vision.analysis || '模型判定买家退货照片为 AI 生成或伪造，售后不成立，判定为买家责任'
    } else if (!vision.isSameProduct) {
      liable = false
      reason = vision.analysis || '模型判定退货运货照片中的商品与商家发货照片不是同一商品，售后不成立，判定为买家责任'
    } else if (vision.damageType === DAMAGE_TRANSPORT) {
      liable = true
      reason = vision.analysis || '模型判定商品损坏在运输或发货时就已存在，判定为商家责任'
    } else if (vision.damageType === DAMAGE_BUYER) {
      liable = false
      reason = vision.analysis || '模型判定商品损坏由买家人为啃咬、自行弄破或收货后存放不当导致，判定为买家责任'
    } else {
      liable = false
      reason = vision.analysis || '模型未在退货照片中发现腐烂、发霉或破损，售后不成立，判定为买家责任'
    }

    // 模型自报的责任方与代码按硬规则算出的结论不一致时，记下来备查（以代码为准）
    const conflict =
      vision.modelResponsibility !== null && vision.modelResponsibility !== liable
        ? `模型自报「${vision.modelResponsibility ? RESP_SELLER : RESP_BUYER}」，按硬规则实为「${liable ? RESP_SELLER : RESP_BUYER}」`
        : ''

    /*
      photoHit：图片校验结果。true 表示退货图**通过**校验 ——
      既不是 AI 生成 / 伪造，也与商家发货图属于同一商品。
      这两项正是上面第一、二条硬规则对应的事实，任一不通过都会直接判买家责任。
    */
    const photoHit = !vision.isAIGenerated && vision.isSameProduct

    console.log('[aiJudge] 判责完成', {
      model: MODEL_NAME,
      shipPhotoCount: shipImages.length,
      isAIGenerated: vision.isAIGenerated,
      isSameProduct: vision.isSameProduct,
      damageType: vision.damageType,
      photoHit,
      liable,
      conflict: conflict || undefined,
      requestId: vision.requestId
    })

    return {
      code: 0,
      liable,
      // reason 直接采用模型给出的详细分析文字（需求要求），前端页面据此展示判责理由；
      // 模型没给 analysis 时退回上面按分支生成的标准文案，保证 reason 永不为空
      reason,
      photoHit,
      // confidence / raw 沿用一期同名字段：applyReturn 会把整个返回对象原样写进
      // orders.return.aiResult，商家端只读展示与答辩追溯都读它，不能删。
      // 模型不返回置信度，故沿用一期固定值，仅作展示。
      confidence: liable ? 0.8 : 0.6,
      raw: {
        engine: 'dashscope',
        model: MODEL_NAME,
        // 判定规则只保留硬规则标识，时间相关的规则已随本次改造整体删除
        rules: {
          aiGeneratedToBuyer: true,
          productMismatchToBuyer: true,
          transportToSeller: true
        },
        hit: {
          photoHit
        },
        input: {
          // 记录本次实际参与判责的发货图（张数 + fileID + MIME）与被跳过的，
          // 便于事后回答「这次判责到底看了几张图、哪几张没看上」
          shipPhotoCount: shipImages.length,
          shipPhotos: shipImages.map((item) => item.src),
          shipImageMimes: shipImages.map((item) => item.mime),
          skippedShipPhotos: shipFailed,
          returnPhoto: returnSrc,
          returnImageMime: returnMime
        },
        vision: {
          isAIGenerated: vision.isAIGenerated,
          isSameProduct: vision.isSameProduct,
          damageType: vision.damageType,
          modelResponsibility: vision.modelResponsibility === null ? '' : vision.modelResponsibility,
          conflict,
          analysis: vision.analysis,
          rawAnswer: vision.rawAnswer,
          requestId: vision.requestId
        }
      }
    }
  } catch (err) {
    /*
      图片下载失败、图片损坏（认不出格式）、模型接口挂掉 / 超时 / 报错、
      模型返回内容无法解析 —— 全都在这里收敛。
      云函数**不抛异常**（避免调用方看到一堆栈），而是返回 code = -1 的结构化失败标记，
      由 applyReturn 保持订单状态不变、不写入数据库、不仲裁。

      日志打**完整异常**（message + stack）而不是只留一句笼统错误：
      phase 指明是哪个阶段挂的，stack 指明具体断在哪一行。
      两者合起来，看云开发日志就能直接判「是图片的问题还是接口的问题」，
      不必再去猜或者加一次埋点重跑。

      注意：这里不抛异常是给**调用方**看的（applyReturn 靠返回值分流），
      不抛不等于不打日志 —— 日志是给人看的，返回值是给程序看的，两者互不影响。
    */
    console.error('[aiJudge] 判责失败', {
      model: MODEL_NAME,
      phase,
      errMessage: (err && err.message) || String(err),
      errStack: (err && err.stack) || '(无 stack)'
    })
    return failResult('判责服务调用失败', (err && err.message) || String(err))
  }
}
