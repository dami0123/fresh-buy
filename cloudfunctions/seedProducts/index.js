// cloudfunctions/seedProducts —— 开发期测试数据：商品造数
// 依据 CLAUDE.md「开发期测试数据约定」：12 条商品覆盖 vegetable / fruit / meat / seafood 四个分类。
//
// ⚠️ 开发期专用，上线前删除本函数：
//   商品图使用网络占位 URL（picsum.photos）而非云存储 fileID，与「图片处理」规范冲突，
//   属已拍板的开发期临时妥协。上线前必须换成云存储 fileID，届时 <image> 取值方式同步调整。
//   开发者工具需勾选「不校验合法域名」才能显示占位图。
//
// 幂等：执行前按 name 查重，已存在的跳过，可反复执行而不产生脏数据。
//
// 除造数外，本函数还兼作几个数据维护脚本（见各自函数的注释）：
//   { action: 'assignSellerId' }   —— 补缺失归属 / 按商品名把指定商品划给调用者
//   { action: 'bindAllSellerId', sellerId: 'xxx' } —— 整批绑定到指定商家（users._id）
//   { action: 'migrateBuyerId' }   —— 给历史订单补买家归属键 buyerId（users._id）
// 这些分支都在下面的 role === 'seller' 校验之后，非商家调用一律拒绝。
//
// 归属键口径：products.sellerId / orders.sellerId 一律存**商家的 users._id**，
// 不用 openid —— openid 会被 bindOpenid 在账号之间转移，而一个微信身份只有一个
// openid，拿它当归属键，同一台设备换个账号登录就能看到上一个账号的数据。
// openid 只用于「把请求定位到当前账号」这一步（users.where({ openid: OPENID })）。
const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const _ = db.command
const products = db.collection('products')
const users = db.collection('users')
const orders = db.collection('orders')

/**
 * 12 条商品，每分类 3 条。
 * category 取值与 home.js 的静态分类、categories.key 严格对齐。
 * 字段遵循 CLAUDE.md「数据库规范 → products」：name / price / stock / category / images / status / createTime。
 *
 * sellerId 是归属字段，取调用者（商家）的 users._id（不是 openid）。
 * 没有它，createOrder 推导出的 orders.sellerId 恒为空串，
 * 商家端「只看本店订单」就无从过滤 —— 详见 assignSellerId 的说明。
 */
const SEED_PRODUCTS = [
  // ---- vegetable 蔬菜 ----
  {
    name: '有机西红柿',
    price: 5.8,
    stock: 120,
    category: 'vegetable',
    images: [
      'https://picsum.photos/seed/fb-tomato-1/600/600',
      'https://picsum.photos/seed/fb-tomato-2/600/600'
    ]
  },
  {
    name: '新鲜黄瓜',
    price: 3.5,
    stock: 200,
    category: 'vegetable',
    images: [
      'https://picsum.photos/seed/fb-cucumber-1/600/600',
      'https://picsum.photos/seed/fb-cucumber-2/600/600'
    ]
  },
  {
    name: '上海青',
    price: 4.2,
    stock: 150,
    category: 'vegetable',
    images: [
      'https://picsum.photos/seed/fb-greens-1/600/600',
      'https://picsum.photos/seed/fb-greens-2/600/600'
    ]
  },

  // ---- fruit 水果 ----
  {
    name: '红富士苹果',
    price: 12.8,
    stock: 80,
    category: 'fruit',
    images: [
      'https://picsum.photos/seed/fb-apple-1/600/600',
      'https://picsum.photos/seed/fb-apple-2/600/600'
    ]
  },
  {
    name: '海南香蕉',
    price: 8.9,
    stock: 100,
    category: 'fruit',
    images: [
      'https://picsum.photos/seed/fb-banana-1/600/600',
      'https://picsum.photos/seed/fb-banana-2/600/600'
    ]
  },
  {
    name: '阳光玫瑰葡萄',
    price: 25.6,
    stock: 60,
    category: 'fruit',
    images: [
      'https://picsum.photos/seed/fb-grape-1/600/600',
      'https://picsum.photos/seed/fb-grape-2/600/600'
    ]
  },

  // ---- meat 肉禽蛋 ----
  {
    name: '黑猪五花肉',
    price: 32.0,
    stock: 50,
    category: 'meat',
    images: [
      'https://picsum.photos/seed/fb-pork-1/600/600',
      'https://picsum.photos/seed/fb-pork-2/600/600'
    ]
  },
  {
    name: '精选牛腩块',
    price: 45.5,
    stock: 40,
    category: 'meat',
    images: [
      'https://picsum.photos/seed/fb-beef-1/600/600',
      'https://picsum.photos/seed/fb-beef-2/600/600'
    ]
  },
  {
    name: '农家土鸡蛋',
    price: 15.8,
    stock: 90,
    category: 'meat',
    images: [
      'https://picsum.photos/seed/fb-egg-1/600/600',
      'https://picsum.photos/seed/fb-egg-2/600/600'
    ]
  },

  // ---- seafood 水产 ----
  {
    name: '鲜活基围虾',
    price: 58.0,
    stock: 30,
    category: 'seafood',
    images: [
      'https://picsum.photos/seed/fb-shrimp-1/600/600',
      'https://picsum.photos/seed/fb-shrimp-2/600/600'
    ]
  },
  {
    name: '冰鲜三文鱼排',
    price: 68.5,
    stock: 25,
    category: 'seafood',
    images: [
      'https://picsum.photos/seed/fb-salmon-1/600/600',
      'https://picsum.photos/seed/fb-salmon-2/600/600'
    ]
  },
  {
    name: '大连生蚝',
    price: 39.9,
    stock: 35,
    category: 'seafood',
    images: [
      'https://picsum.photos/seed/fb-oyster-1/600/600',
      'https://picsum.photos/seed/fb-oyster-2/600/600'
    ]
  }
]

/**
 * 给存量商品补 / 改 sellerId 归属。
 *
 * 背景：orders.sellerId 由 createOrder 从商品推导，但商品此前**从来没写过** sellerId
 * —— 唯一会写商品的 seedProducts 漏了这个字段，而 createProduct 云函数尚未实现，
 * 于是所有订单的 sellerId 都是空串，商家端的归属过滤等于没有过滤。
 *
 * 两种用法：
 *   1. 不传 names：只补「sellerId 为空或字段不存在」的商品。幂等，可反复执行，
 *      用来把历史商品归到当前商家名下。
 *   2. 传 names（商品名数组）：无条件改写这几条。用于验收「A 商家看不到 B 商家的单」——
 *      先用商家 A 执行一次把商品划给 A，再用商家 B 带上一部分商品名执行一次，
 *      商品就分属两个商家，两个账号各自只看得到自己的订单。
 *
 * 注意：这只改商品归属。**已经产生的老订单** sellerId 仍是空串，
 * 在 getSellerOrders 的兼容规则下对所有商家可见；要看到干净的隔离结果，
 * 需要补完归属之后重新下一单。
 *
 * @param {string} sellerUserId 调用者（商家）的 users._id，已由 main 校验过 role === 'seller'
 * @param {string[]} [names] 指定要改写的商品名；缺省表示只补缺失归属的
 */
async function assignSellerId(sellerUserId, names) {
  const targeted = Array.isArray(names) && names.length > 0

  const query = targeted
    ? products.where({ name: _.in(names) })
    : products.where(_.or([{ sellerId: '' }, { sellerId: _.exists(false) }]))

  // 云函数内单次 get 默认上限 100 条，这里显式放宽；本函数只服务开发期造数，量级很小
  const res = await query.field({ name: true }).limit(500).get()
  const targets = res.data || []

  if (targets.length === 0) {
    return {
      code: 0,
      msg: targeted ? '没有匹配到这些商品名，未做改动' : '所有商品都已有 sellerId，无需补齐',
      names: []
    }
  }

  const now = new Date()
  for (let i = 0; i < targets.length; i++) {
    // 逐条 update 而不是批量：云开发的批量更新需要 where().update()，
    // 而这里的目标集合是上面查出来的 _id，逐条写最直白，12 条商品的开销可以忽略
    await products.doc(targets[i]._id).update({
      data: { sellerId: sellerUserId, updateTime: now }
    })
  }

  return {
    code: 0,
    msg: `已把 ${targets.length} 条商品的 sellerId 设为当前商家（${
      targeted ? '按商品名指定' : '补齐缺失归属'
    }）`,
    names: targets.map((item) => item.name)
  }
}

/**
 * 批量脚本：把 products 集合里的商品整批绑定到**指定**的商家（users._id）。
 *
 * 与上面 assignSellerId 的区别（别混用）：
 *   - assignSellerId：归到**调用者自己**名下，且默认只补「没有归属」的那些；
 *   - 本函数：归到**event.sellerId 指定的**商家名下，可覆盖已有归属。
 * 之所以要指定而不是取调用者：迁移存量数据时调用者可能是一个临时登录的
 * 调试账号，商品必须归到真正要发货的那个商家账号上。
 *
 * 幂等：不传 force 时只补缺失归属的，重复执行第二次就是「无可更新」；
 * 传 force = true 才会把已有归属的商品也一并改写成目标商家。
 *
 * ⚠️ 开发期脚本，上线前随本函数一起删除。
 *
 * ⚠️ event.sellerId 要传的是**商家的 users._id**，不是 openid ——
 *    与 assignSellerId / createProduct 写入的口径一致。传 openid 会被下面的
 *    存在性校验挡下（users 里没有 _id 等于那个 openid 的记录）。
 *
 * @param {string} rawSellerId 目标商家的 users._id（event.sellerId）
 * @param {boolean} force true 时连已有归属的商品一起改写
 */
async function bindAllSellerId(rawSellerId, force) {
  const sellerId = String(rawSellerId == null ? '' : rawSellerId).trim()
  if (!sellerId) {
    return { code: -1, msg: '请传入目标商家的 users._id：{ action: "bindAllSellerId", sellerId: "xxx" }' }
  }

  /*
    先确认目标 _id 在 users 里确实存在、且 role 为 seller。

    这一步专门用来挡「_id 手抄错一个字符」：绑错的话商品会挂在一个
    不存在的账号 ID 下，该商品后续产生的订单**谁都发不出去**，而且下单环节
    完全不会报错（createOrder 只负责把 sellerId 继承进订单），要到商家端
    发货时才发现，排查起来要绕一大圈。宁可现在直接报错。
  */
  const targetRes = await users.doc(sellerId).get().catch(() => null)
  const target = targetRes && targetRes.data
  if (!target) {
    return { code: -1, msg: `users 集合中找不到 _id 为「${sellerId}」的账号，请核对后重试` }
  }
  if (target.role !== 'seller') {
    return {
      code: -1,
      msg: `账号「${sellerId}」当前 role 为 ${target.role || '未设置'}，请先在云控制台改为 seller 再绑定`
    }
  }

  // 「没有归属」的判据与 getSellerOrders 的兼容条件同源：空串 或 字段不存在
  const unbound = _.or([{ sellerId: '' }, { sellerId: _.exists(false) }])
  // force 时匹配全部文档。用 _id 存在做条件，而不是传空的 where —— 空条件的行为
  // 依赖 SDK 实现，写明确的条件更稳妥
  const targetCond = force ? { _id: _.exists(true) } : unbound

  const total = (await products.count()).total
  const unboundBefore = (await products.where(unbound).count()).total

  /*
    服务端批量更新：云函数内 where().update() 会更新**所有**匹配的文档
    （前端不行，前端只能按 _id 逐条改）。一条请求改完，不受单次 get 1000 条上限影响。

    下面把更新前后的计数一并返回，是为了让这次迁移**自带校验**：
    updated 与 unboundBefore 对不上，或 boundAfter 不等于预期，就说明没改全
    （老版 SDK 若不支持批量改会直接抛错，不会静默少改），照着数字就能判断。
  */
  const updateRes = await products.where(targetCond).update({
    data: { sellerId, updateTime: new Date() }
  })
  const updated = (updateRes.stats && updateRes.stats.updated) || 0

  const boundAfter = (await products.where({ sellerId }).count()).total
  const unboundAfter = (await products.where(unbound).count()).total

  return {
    code: 0,
    msg:
      `批量绑定完成：本次写入 ${updated} 条；当前归属该商家的商品 ${boundAfter} 条，` +
      `仍无归属 ${unboundAfter} 条，商品总数 ${total} 条`,
    sellerId,
    updated,
    total,
    unboundBefore,
    unboundAfter,
    boundAfter
  }
}

/**
 * 批量脚本：给历史订单补买家归属键 buyerId（users._id）。
 *
 * 背景：orders 的买家归属原本存在 userId 里，而 userId 是下单时的微信 openid。
 * 账号密码登录上线后，一个微信 openid 会在账号之间转移（loginByPwd / registerByPwd
 * 的 bindOpenid 会把 openid 摘给最后登录的账号），同一台设备换账号登录时 openid
 * 根本不变 —— 按它过滤，B 就能看到 A 的订单（这就是要修的故障）。
 * 订单改挂 users._id 之后，老订单没有 buyerId，会被 getMyOrders 的严格过滤挡在外面
 * （买家看不到自己的历史单），需要本脚本补上。
 *
 * ⚠️ 这次迁移有**先天不足**，必须知情：
 *   老订单里只记了 openid，「下单时是哪个账号」这个信息当年就没写下来，无法还原。
 *   这里只能按**当前**持有该 openid 的账号来归属 —— 对于「下单之后又被切走的账号」，
 *   订单会挂到接手的账号名下（归错）。
 *   但归错不造成泄漏：归属一旦写入就固定下来，不再随登录变化。
 *   相比迁移前（同一 openid 的所有账号都能看到这些单），是严格的改进。
 *
 * 幂等：条件只匹配「buyerId 为空串或字段不存在」的订单，重复执行第二次 updated 为 0。
 *
 * ⚠️ 开发期脚本，上线前随本函数一起删除。
 *
 * @returns {Promise<Object>} 含 scanned / updated / stillUnbound / unresolvable / truncated
 */
async function migrateBuyerId() {
  // 「没有归属」的判据与 getMyOrders 的严格过滤同源：空串 或 字段不存在
  const unbound = _.or([{ buyerId: '' }, { buyerId: _.exists(false) }])

  /*
    先扫后写，分两阶段 —— 边扫边改会让 skip 分页漂移（改过的订单不再匹配条件，
    后续 skip 就把没处理的跳过去了），也容易写出处理不完就不退出的死循环。

    单次 get 默认上限 100 条，这里显式分页把待迁订单读全；并设扫描上限兜底：
    万一行数超出预期，宁可返回 truncated 让人看见再跑一次（本函数幂等），
    也不静默漏数据 —— 漏掉的老订单买家端会看不到。
  */
  const SCAN_PAGE = 100
  const SCAN_MAX = 2000
  const targets = []
  let truncated = false

  for (let skip = 0; skip < SCAN_MAX; skip += SCAN_PAGE) {
    const pageRes = await orders
      .where(unbound)
      .field({ userId: true })
      .skip(skip)
      .limit(SCAN_PAGE)
      .get()
    const batch = pageRes.data || []
    targets.push(...batch)
    if (batch.length < SCAN_PAGE) break // 已取完
    if (targets.length >= SCAN_MAX) {
      truncated = true // 这一页是满的，后面可能还有，如实报告
      break
    }
  }

  // 把用到的 openid 去重后一次解析成账号 _id，避免同一个人重复查库
  const openids = []
  targets.forEach((order) => {
    const openid = String(order.userId == null ? '' : order.userId)
    if (openid && openids.indexOf(openid) === -1) openids.push(openid)
  })

  const idByOpenid = {}
  const unresolvable = []
  for (let i = 0; i < openids.length; i++) {
    const userRes = await users.where({ openid: openids[i] }).limit(1).get()
    const account = userRes.data[0]
    if (account) {
      idByOpenid[openids[i]] = account._id
    } else {
      // 该 openid 目前不属于任何账号（账号被删、或从未登录过）—— 不写入，如实报告
      unresolvable.push(openids[i])
    }
  }

  // 逐条回写。与上面 assignSellerId 同样的取舍：目标已经查出来了，逐条写最直白，
  // 开发期的订单量下开销可以忽略
  const now = new Date()
  let updated = 0
  for (let i = 0; i < targets.length; i++) {
    const openid = String(targets[i].userId == null ? '' : targets[i].userId)
    const buyerId = idByOpenid[openid]
    if (!buyerId) continue
    await orders.doc(targets[i]._id).update({ data: { buyerId, updateTime: now } })
    updated += 1
  }

  const stillUnbound = (await orders.where(unbound).count()).total

  return {
    code: 0,
    msg:
      `买家归属迁移完成：扫描 ${targets.length} 条，写入 ${updated} 条，` +
      `仍无归属 ${stillUnbound} 条` +
      (unresolvable.length ? `，openid 无法解析 ${unresolvable.length} 个` : '') +
      (truncated ? '；⚠️ 达到扫描上限，可能仍有未处理的数据，请再执行一次' : ''),
    scanned: targets.length,
    updated,
    stillUnbound,
    unresolvable,
    truncated
  }
}

exports.main = async (event = {}) => {
  const { OPENID } = cloud.getWXContext()

  try {
    // ---- 权限校验：写操作必须确认调用者为商家，role 以数据库为准，不信任前端传入 ----
    const userRes = await users.where({ openid: OPENID }).limit(1).get()
    if (userRes.data.length === 0) {
      return { code: -2, msg: '用户不存在，请先进入小程序完成一次登录' }
    }
    if (userRes.data[0].role !== 'seller') {
      return {
        code: -2,
        msg: '无权限：仅商家可造测试数据。请在云控制台把 users 中本账号的 role 改为 seller，清缓存后重试'
      }
    }

    /*
      归属键 = 调用者账号的 users._id（不用 openid，见文件顶部说明）。
      openid 只在上面那一步用一次，把请求定位到当前账号。
    */
    const sellerUserId = userRes.data[0]._id

    // ---- 分支：把 sellerId 归属补到存量商品上（见 assignSellerId 注释） ----
    if (event.action === 'assignSellerId') {
      return await assignSellerId(sellerUserId, event.names)
    }

    // ---- 分支：批量绑定到指定商家（见 bindAllSellerId 注释） ----
    if (event.action === 'bindAllSellerId') {
      return await bindAllSellerId(event.sellerId, event.force === true)
    }

    /*
      ---- 分支：给历史订单补买家归属键（见 migrateBuyerId 注释） ----

      虽然迁的是买家数据，入口仍沿用本函数既有的「仅商家可调」守卫 ——
      本次改动不放松任何权限，调试脚本也不该成为越权入口。
    */
    if (event.action === 'migrateBuyerId') {
      return await migrateBuyerId()
    }

    // ---- 幂等：按 name 查出已存在的商品，只插入缺失的 ----
    const names = SEED_PRODUCTS.map((item) => item.name)
    const existingRes = await products
      .where({ name: _.in(names) })
      .field({ name: true })
      .get()
    const existingNames = new Set((existingRes.data || []).map((item) => item.name))

    const inserted = []
    const skipped = []

    for (let i = 0; i < SEED_PRODUCTS.length; i++) {
      const item = SEED_PRODUCTS[i]

      if (existingNames.has(item.name)) {
        skipped.push(item.name)
        continue
      }

      // createTime 依次递减，保证 getProducts 的 orderBy('createTime', 'desc') 排序稳定可预期
      const createTime = new Date(Date.now() - i * 60000)

      await products.add({
        data: {
          name: item.name,
          price: item.price,
          stock: item.stock,
          category: item.category,
          images: item.images,
          // 商品归属：createOrder 原样继承给 orders.sellerId，商家端再按它过滤订单。
          // 取调用者的 users._id（上面已校验过 role === 'seller'）。
          // ⚠️ 口径必须是 _id，写入方与读取方不一致会导致订单静默查不到。
          sellerId: sellerUserId,
          status: 1, // 1 上架 / 0 下架
          createTime,
          updateTime: createTime
        }
      })

      inserted.push(item.name)
    }

    return {
      code: 0,
      msg: `造数完成：新增 ${inserted.length} 条，跳过 ${skipped.length} 条（已存在）`,
      inserted,
      skipped
    }
  } catch (err) {
    console.error('[seedProducts] 造数失败', err)
    return {
      code: -1,
      msg: '造数失败，请确认 products 集合已创建且数据库权限配置正确'
    }
  }
}
