// cloudfunctions/getSellerProducts —— 商家端商品列表（只返回自己的商品）
//
// 为什么不走前端直查：products 集合若配置为「所有人可读」，任何商家都能读到别人
// 的在售商品、库存与定价。用云函数查询可以强制用 getWXContext() 拿到的可信 OPENID
// 在服务端推导 sellerId 过滤 —— **sellerId 永远不由前端传入**，
// 与 CLAUDE.md「越权校验约定」一致（不得信任前端传入的身份参数）。
//
// 与 getProducts 的区别（两者不能混用）：
//   getProducts        —— 买家侧，只返回上架商品，且不分商家
//   getSellerProducts  —— 商家侧，返回**自己**的全部商品，**含已下架**
//                        商家必须能看到自己下架的商品才能重新上架，
//                        所以这里不能照抄 getProducts 的 status: _.neq(0)
const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const _ = db.command
const users = db.collection('users')
const products = db.collection('products')

const MAX_PAGE_SIZE = 20 // 单次请求上限，防止被恶意拉取全表

/**
 * 解析调用者的商家身份。
 *
 * sellerId 取 users._id 而不是 openid：openid 是「当前会话绑定」的，会被
 * loginByPwd / registerByPwd 改绑到别的微信号上，_id 才是稳定的账号标识。
 *
 * ⚠️ 本段在三个 getSeller* 云函数中必须保持一致（云函数目录相互独立，无法共享模块）。
 *
 * @returns {Promise<{ok: boolean, code?: number, msg?: string, sellerId?: string}>}
 */
async function resolveSeller(OPENID) {
  const userRes = await users.where({ openid: OPENID }).limit(1).get()
  const user = userRes.data[0]

  if (!user) {
    return { ok: false, code: -1, msg: '账号未登录，请重新进入小程序' }
  }
  if (user.role !== 'seller') {
    return { ok: false, code: -2, msg: '无权限操作，仅商家可查看' }
  }
  return { ok: true, sellerId: user._id }
}

/**
 * 归属过滤：自己的商品 + 改造前的旧商品。
 *
 * ⚠️ { sellerId: '' } **匹配不到字段不存在的记录**，必须用 _.exists(false)。
 * 12 条种子商品与所有改造前建的商品都没有这个字段，少写一项它们就会从商家端消失。
 *
 * ⚠️ 字段级 _.or 里只能放**查询指令**，不能放裸值，所以要用 _.eq() 包一层。
 * 用字段级形式而非顶层 _.or([{...}, {...}])：后者必须是整个 where，
 * 一旦要叠加 status 就得再包一层顶层 _.and，多一处语法面。
 *
 * 每次调用都新建指令对象，不复用同一个 command（同 getMyOrders 里「分开写」的注释）。
 */
function sellerScope(sellerId) {
  return _.or([
    _.eq(sellerId),
    _.eq(''),
    _.exists(false)
  ])
}

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext()

  const pageSize = Math.min(Math.max(Number(event.pageSize) || 10, 1), MAX_PAGE_SIZE)
  const page = Math.max(Number(event.page) || 1, 1)
  const status = Number(event.status)

  try {
    const seller = await resolveSeller(OPENID)
    if (!seller.ok) {
      return { code: seller.code, msg: seller.msg, list: [], total: 0, hasMore: false }
    }

    // status 为 -1、NaN 或未传时表示「全部」，不加状态条件
    const where = { sellerId: sellerScope(seller.sellerId) }
    if (Number.isFinite(status) && status >= 0) {
      where.status = status // 与 sellerId 是隐式 AND，不需要顶层 _.and
    }

    const [listRes, countRes] = await Promise.all([
      products
        .where(where)
        .orderBy('createTime', 'desc')
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .get(),
      products.where(where).count()
    ])

    const total = countRes.total

    return {
      code: 0,
      list: listRes.data,
      total,
      page,
      pageSize,
      hasMore: page * pageSize < total
    }
  } catch (err) {
    console.error('[getSellerProducts] 查询失败', err)
    return {
      code: -1,
      msg: '商品列表加载失败',
      list: [],
      total: 0,
      page,
      pageSize,
      hasMore: false
    }
  }
}
