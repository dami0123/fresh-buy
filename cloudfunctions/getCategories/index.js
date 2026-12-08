// cloudfunctions/getCategories —— 买家首页分类（读操作）
//
// 为什么要单独一个云函数而不是前端直查：
//   categories 集合可能还没建、或权限配成「仅创建者可读」，前端直查会直接抛错，
//   首页就只能退回写死的静态分类。走云函数读没有这些限制，集合为空时返回空数组，
//   前端再用内置分类兜底 —— 两种失败都不会让首页白屏。
//
// 返回：{ code, list: [{ key, name, sort, icon, enabled }] }
// 排序：sort 升序（与 CLAUDE.md「数据库规范 → categories」一致）
//
// 入参：{ includeDisabled?: boolean }
//   买家首页用默认（只返回启用中的分类）；
//   商家商品编辑页传 true —— 商品可能挂在已停用的分类下，编辑时得能显示出来。
const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const _ = db.command

const categories = db.collection('categories')

/** 分类数量上限：分类是给用户点的小列表，不需要分页，也不该无限拉 */
const MAX_CATEGORIES = 50

exports.main = async (event = {}) => {
  // includeDisabled 只用于商家侧（商品编辑），买家首页拿不到停用分类
  const includeDisabled = event.includeDisabled === true

  try {
    const query = includeDisabled
      ? categories
      : categories.where({ enabled: _.neq(false) })

    const res = await query
      .orderBy('sort', 'asc')
      .limit(MAX_CATEGORIES)
      .get()

    const list = (res.data || []).map((item) => ({
      _id: item._id,
      key: String(item.key || ''),
      name: String(item.name || ''),
      sort: Number(item.sort) || 0,
      icon: String(item.icon || ''),
      enabled: item.enabled !== false
    })).filter((item) => item.key && item.name)

    return { code: 0, list }
  } catch (err) {
    // 集合不存在（-502005）或权限未配好：当作「暂无分类」，由前端用内置分类兜底
    console.warn('[getCategories] 读取分类失败，返回空列表', {
      errCode: (err && err.errCode) || '',
      errMessage: (err && err.errMessage) || (err && err.message) || String(err)
    })
    return { code: 0, list: [], fallback: true }
  }
}
