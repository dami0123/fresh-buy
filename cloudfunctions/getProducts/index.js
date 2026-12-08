// cloudfunctions/getProducts —— 获取商品列表（仅上架商品）
// 分页由云函数内的 skip / limit 完成，避免前端一次性拉取全量数据。
// status 过滤：下架（status = 0）的商品对买家不可见。用 neq(0) 而非 eq(1)，
// 兼容历史数据缺失 status 字段的情况（与 createOrder「仅显式下架才拒绝」的口径一致）。
const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const _ = db.command
const products = db.collection('products')

const MAX_PAGE_SIZE = 50 // 单次请求上限，防止被恶意拉取全表

/**
 * 支持的排序方式。
 * key 与首页筛选条的 data-sort 一一对应，未知值一律退回默认（按上架时间倒序）。
 */
const SORT_OPTIONS = {
  default: { field: 'createTime', order: 'desc' },
  priceAsc: { field: 'price', order: 'asc' },
  priceDesc: { field: 'price', order: 'desc' }
}

/**
 * 转义正则元字符。
 * 用户在搜索框里输入 `.` `*` `(` 这类字符时，不转义会被当成正则语法，
 * 轻则搜不到，重则让整个查询报错。
 */
function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

exports.main = async (event = {}) => {
  const category = String(event.category == null ? '' : event.category).trim()
  // 关键词截断到 30 字：够用，也避免把整段文本拼进正则
  const keyword = String(event.keyword == null ? '' : event.keyword).trim().slice(0, 30)
  const sortKey = SORT_OPTIONS[event.sort] ? event.sort : 'default'

  // 参数兜底与边界限制
  const pageSize = Math.min(Math.max(Number(event.pageSize) || 10, 1), MAX_PAGE_SIZE)
  const page = Math.max(Number(event.page) || 1, 1)

  try {
    /*
      查询条件：分类 / 关键词 / 下架过滤三者可任意组合。
      status 用 neq(0) 而非 eq(1)，兼容历史数据缺失 status 字段的情况
      （与 createOrder「仅显式下架才拒绝」的口径一致）。
    */
    const where = { status: _.neq(0), deleted: _.neq(true) }
    if (category) where.category = category
    if (keyword) where.name = db.RegExp({ regexp: escapeRegExp(keyword), options: 'i' })

    const query = products.where(where)
    const order = SORT_OPTIONS[sortKey]

    const [listRes, countRes] = await Promise.all([
      query
        .orderBy(order.field, order.order)
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .get(),
      query.count()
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
    console.error('[getProducts] 查询失败', err)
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
