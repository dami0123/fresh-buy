// cloudfunctions/createOrder —— 下单（一次做完两件事）
//   1) 把本次填写的收货地址存回**当前登录账号**的 users.address，供下次预填
//   2) 用同一份地址快照 + 服务端重算的金额，写入 orders
//
// 安全约定（CLAUDE.md「商家端特别约定」）：前端只传 productId 与数量，
// 商品单价与订单总价一律在服务端依据数据库现价重新计算，杜绝前端篡改金额。
//
// 订单归属：orders.sellerId 同样在服务端从**订单里的商品**推导得出，前端不传。
// 口径是**商家的 users._id**（不是 openid）—— 商家端（getSellerOrders）与 shipOrder
// 都拿调用者自己的 users._id 与它比对，保证商家只看得到、也只操作得了自己的订单。
// 推导不出（商品没 sellerId）或推出多个（混商家）一律拒单，
// 保证**新订单的 sellerId 必定非空** —— 空 sellerId 的单没有任何商家发得了货。
//
// 买家归属（buyerId）：订单挂到**账号**（users._id）上，不是挂到微信 openid 上。
// 起因是一个真实故障：A 账号下单、B 账号登录后能看到 A 的订单。根因是账号密码登录
// 的 bindOpenid 会把 openid 从旧账号挪到最后登录的账号，而一个微信身份只有一个 openid
// —— 同一台设备换账号，openid 根本不变，按它过滤必然串号。
// 详见本文件内解析账号那段注释与 CLAUDE.md「越权校验约定」。
const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const _ = db.command
const products = db.collection('products')
const orders = db.collection('orders')
const users = db.collection('users')
const carts = db.collection('cart')

const MAX_ITEM_KINDS = 20 // 单笔订单最多包含的商品种类（受 where _id in 查询上限约束）

/**
 * 收货地址必填字段（见 CLAUDE.md「收货地址约定」）。
 * postalCode 不在其中：wx.chooseAddress 本就可能返回空串，缺失不算错。
 */
const ADDRESS_REQUIRED = ['name', 'phone', 'province', 'city', 'district', 'detail']

/** 字段中文名，用于拼出「请补全××」这种能直接照着改的提示 */
const ADDRESS_LABEL = {
  name: '收货人',
  phone: '手机号',
  province: '省份',
  city: '城市',
  district: '区县',
  detail: '详细地址'
}

/**
 * 联系方式格式：手机号 或 座机。只做「简单格式校验」，不追求号段权威性。
 *
 * 为什么连座机一起收：下单页的手机号输入框本就允许填座机（wxml 的 placeholder
 * 写的是「手机号或座机」，且刻意没用 type="number" 以免数字键盘吃掉 '-'）。
 * 只认 11 位手机号会把原本能下的单变成下不了，属于功能回归。
 */
const MOBILE_RE = /^1[3-9]\d{9}$/
const TEL_RE = /^0\d{2,3}-?\d{7,8}$/

/**
 * 校验联系方式是否合法。先剥掉空格与 +86 前缀再判断，
 * 让「138 1234 5678」「+8613812345678」这类常见写法都能通过。
 *
 * @return {boolean} true 表示格式合法
 */
function isValidPhone(raw) {
  const phone = String(raw == null ? '' : raw).replace(/\s/g, '').replace(/^\+?86/, '')
  return MOBILE_RE.test(phone) || TEL_RE.test(phone)
}

/**
 * 把前端传来的地址规整成一份**新的**地址对象。
 *
 * 为什么要白名单式重建而不是直接存 event.address：前端可被绕过，
 * 传入的对象可能夹带 _id、_openid 等字段。逐字段取值能保证结果里
 * 只有约定的 7 个字段，且类型统一为字符串。
 *
 * 返回值有两个去处（内容同源、互不共享引用）：
 *   1) users.address —— 记住本次填写的地址，供下次下单预填
 *   2) orders 的地址快照 —— address 对象 + receiverXxx 平铺字段
 *
 * @return {{ok: boolean, msg: string, address: Object|null}}
 */
function normalizeAddress(input) {
  if (!input || typeof input !== 'object') {
    return { ok: false, msg: '缺少收货地址', address: null }
  }

  const address = {}
  ADDRESS_REQUIRED.forEach((key) => {
    address[key] = String(input[key] == null ? '' : input[key]).trim()
  })
  address.postalCode = String(input.postalCode == null ? '' : input.postalCode).trim()

  const missing = ADDRESS_REQUIRED.find((key) => !address[key])
  if (missing) {
    return { ok: false, msg: `收货地址不完整，请补全${ADDRESS_LABEL[missing]}`, address: null }
  }

  // 格式校验放在必填校验之后：空值应提示「请补全手机号」而不是「格式不正确」
  if (!isValidPhone(address.phone)) {
    return { ok: false, msg: '手机号格式不正确，请检查后重试', address: null }
  }

  return { ok: true, msg: '', address }
}

/** 生成订单号：年月日时分秒 + 4 位随机数 */
function generateOrderNo() {
  const now = new Date()
  const pad = (n) => (n < 10 ? '0' + n : '' + n)
  const stamp = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds())
  ].join('')
  const rand = Math.floor(Math.random() * 10000)
  return stamp + String(rand).padStart(4, '0')
}

/**
 * 生成一个当前库里不存在的订单号。
 *
 * 原来的「时间戳 + 4 位随机数」在并发下单时有概率撞号，撞号后客服/商家按单号
 * 搜到两笔订单会非常难查。这里在写入前查重，最多重试 3 次；仍撞号时再补两位随机数。
 * 注：云数据库不支持唯一索引，极端并发下仍可能重复，属于可接受范围（注释备查）。
 */
async function generateUniqueOrderNo() {
  for (let i = 0; i < 3; i += 1) {
    const orderNo = generateOrderNo()
    const dupRes = await orders.where({ orderNo }).limit(1).get()
    if (!dupRes.data.length) return orderNo
  }
  return generateOrderNo() + Math.floor(Math.random() * 90 + 10)
}

/**
 * 把已扣掉的库存补回去（下单中途失败时的补偿）。
 *
 * 为什么需要它：库存扣减用的是一条条「条件更新」，扣到第 3 件时失败，
 * 前两件已经扣了。没有补偿的话，一次失败的下单会凭空吃掉库存。
 * 补偿本身失败只记日志 —— 此时订单没建成，库存对不上属于数据问题，
 * 必须在日志里留下可核对的商品与数量，让人工能修。
 *
 * @param {Array<{productId: string, name: string, count: number}>} items
 */
async function restoreStock(items) {
  for (const item of items) {
    try {
      await products.doc(item.productId).update({
        data: { stock: _.inc(item.count) }
      })
    } catch (err) {
      console.error('[createOrder] 回滚库存失败，需人工核对', {
        productId: item.productId,
        name: item.name,
        count: item.count,
        errMessage: (err && err.errMessage) || (err && err.message) || String(err)
      })
    }
  }
}

exports.main = async (event = {}) => {
  const { OPENID } = cloud.getWXContext()

  // 缺 openid 时下面解析不出账号，写出的单将无法归属给任何人（userId/buyerId 都是空）
  if (!OPENID) {
    return { code: -1, msg: '身份获取失败，请重新登录后再下单' }
  }

  const { items = [], address: rawAddress } = event || {}

  // ---- 参数校验 ----
  if (!Array.isArray(items) || items.length === 0) {
    return { code: -1, msg: '订单商品不能为空' }
  }
  if (items.length > MAX_ITEM_KINDS) {
    return { code: -1, msg: `单笔订单最多支持 ${MAX_ITEM_KINDS} 种商品` }
  }

  // 地址与商品同属下单的必要信息，必须一起校验。
  // 前端下单页也校验一次，但那只为尽早给用户提示 —— 前端可被绕过，以这里的校验为准。
  const addressCheck = normalizeAddress(rawAddress)
  if (!addressCheck.ok) {
    return { code: -1, msg: addressCheck.msg }
  }
  const address = addressCheck.address

  try {
    /*
      解析下单者的**账号**，作为订单归属键（buyerId）。

      为什么不能用 OPENID 当归属键：一个微信身份只有一个 openid，而账号密码登录
      （loginByPwd / registerByPwd 的 bindOpenid）会把当前 openid 从旧账号上摘下来、
      挂到最后登录的那个账号上 —— 即 openid 会在**账号之间转移**。用它当归属键，
      同一台设备上换个账号登录就能看到上一个账号的订单（正是本次要修的故障）。
      users._id 是账号的稳定标识，账号间互不相同，也不随登录变化。

      这里能唯一定位账号，依赖 bindOpenid「先清后设」这一不变量：任一时刻至多
      有一条 users 文档持有该 openid。若不变量被破坏（同时两条持有），下面的
      limit(1) 会任选一条，订单会挂错账号。
    */
    const accountRes = await users.where({ openid: OPENID }).limit(1).get()
    const account = accountRes.data[0]
    if (!account) {
      return { code: -1, msg: '账号信息缺失，请重新登录后再下单' }
    }

    /*
      ---- 幂等：同一次提交只生成一张订单 ----

      前端每次进入下单页生成一个 requestId，弱网重试 / 用户连点 / 杀进程后回到页面
      再次提交时都带同一个 requestId。命中已有订单就直接返回那张单，
      不再扣库存、不再写订单 —— 否则一次网络抖动就能下出两单，而买家只想要一件。

      ⚠️ 这是「先查后写」，并发下两个同时到达的请求仍可能都查不到。
      彻底解决需要一个以 requestId 为 _id 的独立集合（_id 天然唯一），
      但云数据库不会自动建集合、部署前要手工建表，课程项目暂不做，
      代价是极端并发下仍可能重复，属于可接受范围（注释在此备查）。
    */
    const requestId = String(event.requestId == null ? '' : event.requestId).trim().slice(0, 64)
    if (requestId) {
      const dupRes = await orders.where({ buyerId: account._id, requestId }).limit(1).get()
      const dup = dupRes.data[0]
      if (dup) {
        console.warn('[createOrder] 命中重复提交，返回已有订单', {
          openid: OPENID,
          requestId,
          orderId: dup._id
        })
        return {
          code: 0,
          msg: '下单成功',
          orderId: dup._id,
          orderNo: dup.orderNo,
          totalPrice: dup.totalPrice,
          duplicate: true
        }
      }
    }

    // ---- 拉取涉及的商品，以数据库中的数据为准 ----
    const ids = items.map((item) => item.productId).filter(Boolean)
    if (ids.length !== items.length) {
      return { code: -1, msg: '订单商品参数不完整' }
    }
    // 同一商品在本单里出现多次，会被拆成多条 orderItems 且各自判库存，
    // 合计数量可能超过实际库存。购物车已按 productId 合并，正常不会出现，直接拦下。
    if (new Set(ids).size !== ids.length) {
      return { code: -1, msg: '订单中存在重复商品，请返回购物车重新提交' }
    }

    const productRes = await products.where({ _id: _.in(ids) }).get()
    const productMap = {}
    productRes.data.forEach((product) => {
      productMap[product._id] = product
    })

    // ---- 逐项校验并重新计价 ----
    const orderItems = []
    // 金额按「分」累加再换算回元：Number 直接累加 0.1 + 0.2 会出 0.30000000000000004，
    // 订单总额是要展示给用户、也要写进库的，不能靠 toFixed 兜住中间误差
    let totalCents = 0

    for (const item of items) {
      const product = productMap[item.productId]
      if (!product) {
        return { code: -1, msg: '订单中包含不存在的商品' }
      }

      const count = Math.floor(Number(item.count))
      if (!Number.isFinite(count) || count <= 0) {
        return { code: -1, msg: `「${product.name}」的购买数量不合法` }
      }

      // 三项服务端校验：下架 / 价格合法性 / 库存。
      // 必须在 count 校验之后 —— 下面用到了 count，而它是本块内的 const。
      if (Number(product.status) === 0 || product.deleted === true) {
        return { code: -1, msg: `【${product.name}】已下架` }
      }

      const price = Number(product.price)
      if (!Number.isFinite(price) || price < 0) {
        return { code: -1, msg: `【${product.name}】价格异常` }
      }

      // 缺 stock 字段时按 0 处理：原写法 Number(undefined) < count 恒为 false，
      // 会让没有库存字段的商品蒙混过关（NaN 与任何数比较都是 false）。
      const stock = Number(product.stock) || 0
      if (stock < count) {
        return { code: -1, msg: `【${product.name}】库存不足，仅剩 ${stock} 件` }
      }

      // 金额一律取服务端的 product.price，忽略前端传入的任何价格字段
      totalCents += Math.round(price * 100) * count

      orderItems.push({
        productId: product._id,
        name: product.name,
        price: Number(product.price),
        count,
        image: (product.images && product.images[0]) || ''
      })
    }

    /*
      ---- 订单归属：sellerId 从订单里的商品推导，不由前端传入 ----
      前端能传 sellerId 就等于能伪造订单归属，所以一律取库中商品上的值，
      原样继承给订单 —— 订单的 sellerId 就是商品的 sellerId，不做任何换算。

      ⚠️ 这个值的口径是**商家的 users._id**（不是 openid）。整条链上必须一致：
        products.sellerId（_id）→ orders.sellerId（继承）→ getSellerOrders /
        shipOrder 用调用者自己的 users._id 比对。
      若写入方写的是 openid，订单会归到一个不等于任何账号 _id 的值上，
      商家端一条都查不到 —— 且不报错，属于最难排查的那类问题。

      订单的 sellerId **必须非空**，为此下面两种商品直接拒单：

        1) 商品没有 sellerId —— 改造前建的、或还没归户的。
           没有归属信息，推导不出该记谁。
        2) 同一单混了两个及以上商家的商品 —— 订单只有一个 sellerId 字段，
           混商家的单会有一半商品永远不出现在对应商家的订单列表里（也就永远发不出去）。

      为什么宁可拒单，也不「推导不出就空着」：
      orders.sellerId 为空串的订单，getSellerOrders 的**列表**模式查得到
      （那是为不让老订单彻底消失的兼容条件），但 shipOrder 取严格相等、
      对空串一律拒绝，而 getSellerOrders 的单条模式同样拒绝 ——
      结果是没有任何商家能给它发货，订单永久卡在「待发货」。
      与其生成一张谁都发不出去的死单，不如在这里明确告诉买家这件商品不可买，
      剩下能买的商品照常下单。
    */
    const sellerIds = []
    for (const item of orderItems) {
      const product = productMap[item.productId]
      const owner = (product && product.sellerId) || ''
      if (!owner) {
        // 商品名取自 orderItems（服务端从库里读的），不是前端传入的，可安全回显
        return { code: -1, msg: `【${item.name}】暂不可购买，请从购物车中移除后再提交` }
      }
      if (sellerIds.indexOf(owner) === -1) {
        sellerIds.push(owner)
      }
    }

    if (sellerIds.length > 1) {
      return { code: -1, msg: '同一订单仅支持购买同一商家的商品，请分开下单' }
    }

    // 到此 sellerIds 恰有一个元素：上面已保证每件商品都有非空 owner，
    // 而 items 非空（本函数开头校验过），故下面取到的 sellerId 必不为空。
    const sellerId = sellerIds[0]

    // 总额：分 → 元（累加过程全用整数分，见上方 totalCents 的说明）
    const totalPrice = Number((totalCents / 100).toFixed(2))

    /*
      ---- 库存扣减：条件更新 + 补偿回滚 ----

      每件商品用一条 `where({_id, stock: _.gte(count)}).update({stock: _.inc(-count)})`：
      条件判定与写入在数据库里是**同一个原子操作**，并发下只有一方能扣成功，
      从根上堵住「两个人同时买最后一件」的超卖。

      为什么不用 db.startTransaction()：本项目 wx-server-sdk 2.x 的事务只支持
      文档级操作（doc().get/update/remove），而这里需要「以库存足够为条件」的扣减；
      条件更新本身在单文档上就是原子的，配合失败补偿，效果等价且更稳。

      扣到一半失败 → 把前面已扣的补回去，绝不留下「库存扣了、订单没建」的半成品。
    */
    const deducted = []
    for (const item of orderItems) {
      let updated = 0
      try {
        const res = await products
          .where({ _id: item.productId, stock: _.gte(item.count) })
          .update({ data: { stock: _.inc(-item.count) } })
        updated = (res.stats && res.stats.updated) || 0
      } catch (err) {
        await restoreStock(deducted)
        throw err
      }

      if (updated === 0) {
        await restoreStock(deducted)
        console.warn('[createOrder] 并发下库存不足，已回滚本次扣减', {
          productId: item.productId,
          name: item.name,
          count: item.count
        })
        return {
          code: -1,
          msg: `【${item.name}】库存不足，请返回购物车调整数量后再提交`
        }
      }

      deducted.push(item)
    }

    // ---- 写入订单 ----
    const now = new Date()
    const order = {
      orderNo: await generateUniqueOrderNo(),
      // 前端每次进下单页生成的提交标识，用于幂等（见上方请求去重那段）
      requestId,
      /*
        两个身份字段并存，含义不同，别混用：
          - buyerId：账号归属键（users._id）。买家侧一律按它过滤（getMyOrders）。
          - userId：下单时的微信 openid。保留是为了不改动既有读方，
            但它会随登录在账号之间转移，**不得**再当作归属过滤条件（会串号）。
      */
      buyerId: account._id,
      userId: OPENID,
      /*
        商家侧按这个字段过滤（getSellerOrders），口径是**商家的 users._id**。
        本单的 sellerId 从商品的 sellerId 原样继承，在上面已保证非空。

        库里更早的订单是两种旧值，都不能被本函数影响：
          - 空串 / 字段缺失：getSellerOrders 的列表模式保留兼容条件，仍对所有商家可见
            （但 shipOrder 严格拒绝，发不了货）；
          - openid 字符串（归属键改成 _id 之前下的单）：不等于任何账号 _id，
            从本次改动起不再出现在任何商家的列表里，属预期的取舍，不做模糊兼容。
      */
      sellerId,
      items: orderItems,
      totalPrice,
      status: 1, // 1:待发货 2:待确认发货 3:配送中 4:已完成 5:售后中 6:已关闭
      /*
        地址快照：这里存的是下单时复制过来的内容副本，不是 users.address 的引用。
        否则用户事后修改收货地址，历史订单的地址会跟着变（CLAUDE.md「地址快照原则」）。

        同一份内容按两种形态各写一遍，两者都不与 users.address 共享引用：
          - address      对象形态。order-detail 的 formatAddressText 与库中已有的
                         历史订单都按 order.address.province/city/district/detail 读，
                         去掉它会让历史订单的地址展示变空，故保留。
          - receiverXxx  平铺形态，需求要求订单里单独存一份收货信息字段。
        同源冗余是为了不破坏既有读方；后续新增读方请优先用 receiverXxx。
      */
      address,
      receiverName: address.name,
      receiverPhone: address.phone,
      receiverProvince: address.province,
      receiverCity: address.city,
      receiverDistrict: address.district,
      receiverDetail: address.detail,
      createTime: now,
      updateTime: now
    }

    /*
      ---- 同步更新用户档案里的默认收货地址 ----
      只写「当前登录账号」自己的记录：account 是用 getWXContext() 拿到的**可信** OPENID
      查出来的，update 又指定 doc(account._id)，因此归属完全不取自前端传入的参数 ——
      前端再怎么伪造 event 也换不掉这个 _id，越权改他人 users 文档在此结构上不可能发生
      （CLAUDE.md「越权校验约定」）。

      失败不阻断下单：这只是「记住上次填的地址」的便利功能，为它让下单失败得不偿失。
      故独立 try/catch，失败只记日志，订单照常创建。
    */
    try {
      await users.doc(account._id).update({
        data: { address, updateTime: new Date() }
      })
    } catch (err) {
      console.error('[createOrder] 更新用户默认收货地址失败（不影响下单）', err)
    }

    let addRes
    try {
      addRes = await orders.add({ data: order })
    } catch (err) {
      // 订单没写成功 → 把刚扣掉的库存补回去，避免「库存少了、订单没建」
      await restoreStock(deducted)
      throw err
    }

    /*
      ---- 清空已下单的购物车条目（由服务端做）----

      原先由前端在下单成功后单独调 removeCart。那一步失败（断网、页面被销毁、
      用户直接退出）时条目会留在库里，买家再进来还能把同一批商品再提交一次 —— 重复下单。
      改成在订单落库成功后由本函数顺手清掉，前端不再负责收尾。

      归属校验仍然做：只删「本次提交的 cartIds 里、确实属于当前账号」的那些。
      兼容两种归属值：新行 userId 是 users._id，历史行是 openid（CLAUDE.md
      「已知限制」第 6 条），迁移脚本跑完之前两种都要认。
      清购物车失败不阻断下单 —— 订单已经建成，这只是收尾动作。
    */
    const cartIds = (Array.isArray(event.cartIds) ? event.cartIds : [])
      .map((id) => String(id == null ? '' : id).trim())
      .filter(Boolean)
      .slice(0, MAX_ITEM_KINDS)

    if (cartIds.length > 0) {
      try {
        const ownedRes = await carts.where({ _id: _.in(cartIds) }).get()
        const ownedIds = (ownedRes.data || [])
          .filter((row) => row.userId === account._id || row._openid === OPENID)
          .map((row) => row._id)

        if (ownedIds.length > 0) {
          await carts.where({ _id: _.in(ownedIds) }).remove()
        }
      } catch (err) {
        console.error('[createOrder] 清理购物车条目失败（不影响下单）', {
          cartIds,
          errMessage: (err && err.errMessage) || (err && err.message) || String(err)
        })
      }
    }

    return {
      code: 0,
      msg: '下单成功',
      orderId: addRes._id,
      orderNo: order.orderNo,
      totalPrice
    }
  } catch (err) {
    console.error('[createOrder] 创建订单失败', err)
    return { code: -1, msg: '下单失败，请稍后重试' }
  }
}
