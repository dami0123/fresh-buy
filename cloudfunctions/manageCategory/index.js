// cloudfunctions/manageCategory —— 商家维护商品分类（categories 集合）
//
// 为什么需要它：分类原先只能去云控制台改，商家在端内改不了。
// 分类是买家首页筛选与商品表单的取数来源，改一次要发版/登控制台都不现实。
//
// ⚠️ 权限说明：课程项目里只有一个商家，分类按「全局共享」处理，因此 role === 'seller'
//    即可维护。正式的多商家平台应加管理员角色，否则任一商家都能改全平台分类。
//
// 操作：
//   { action: 'list' }
//   { action: 'save', categoryId?, category: { key, name, sort, icon, enabled } }
//   { action: 'remove', categoryId }        软删除（enabled = false），保留历史商品的分类引用
//
// 关键约束：key 是业务主键（products.category 存的就是它），**创建后不可修改**。
// 改 key 会让存量商品全部失去分类归属，表现为买家端首页按分类筛不到商品。
const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const categories = db.collection('categories')
const users = db.collection('users')

/** key 只允许小写字母/数字/下划线，2-20 位；与 products.category 的取值一致 */
const KEY_RE = /^[a-z][a-z0-9_]{1,19}$/

const MAX_NAME_LENGTH = 20
const MAX_SORT = 999
const MAX_CATEGORIES = 50

function toText(value) {
  return String(value == null ? '' : value).trim()
}

/**
 * 规整分类字段。
 * @param {Object} input
 * @param {boolean} isCreate 创建时 key 必填；编辑时忽略 key（不可修改）
 */
function normalizeCategory(input, isCreate) {
  const name = toText(input.name)
  if (!name) return { ok: false, msg: '请填写分类名称', data: null }
  if (name.length > MAX_NAME_LENGTH) {
    return { ok: false, msg: `分类名称不能超过 ${MAX_NAME_LENGTH} 个字`, data: null }
  }

  let key = toText(input.key).toLowerCase()
  if (isCreate) {
    if (!KEY_RE.test(key)) {
      return { ok: false, msg: '分类标识需为 2-20 位小写字母/数字/下划线，且以字母开头', data: null }
    }
  } else {
    key = ''
  }

  const sort = Math.floor(Number(input.sort)) || 0
  if (sort < 0 || sort > MAX_SORT) {
    return { ok: false, msg: `排序值需在 0-${MAX_SORT} 之间`, data: null }
  }

  const enabled = input.enabled !== false
  const icon = toText(input.icon)

  return { ok: true, msg: '', data: { key, name, sort, enabled, icon } }
}

/** 返回给前端的分类结构（不含内部字段） */
function toClientCategory(item) {
  return {
    _id: item._id,
    key: item.key || '',
    name: item.name || '',
    sort: Number(item.sort) || 0,
    icon: item.icon || '',
    enabled: item.enabled !== false
  }
}

exports.main = async (event = {}) => {
  const { OPENID } = cloud.getWXContext()

  if (!OPENID) {
    return { code: -1, msg: '身份获取失败，请重新登录' }
  }

  const action = toText(event.action || 'list')

  try {
    // ---- 权限：仅商家可维护分类（分类是全局数据，见文件头说明）----
    const userRes = await users.where({ openid: OPENID }).limit(1).get()
    const user = userRes.data[0]
    if (!user || user.role !== 'seller') {
      return { code: -2, msg: '无权限：仅商家可维护商品分类' }
    }

    const categoryId = toText(event.categoryId)
    const now = new Date()

    if (action === 'list') {
      try {
        const res = await categories.orderBy('sort', 'asc').limit(MAX_CATEGORIES).get()
        return { code: 0, msg: 'ok', list: (res.data || []).map(toClientCategory) }
      } catch (err) {
        // 集合还没建（-502005）时返回空列表：让商家看到「还没有分类」，
        // 而不是整页一个「读取分类失败」——新建分类会给出更明确的报错
        const missing = err && (err.errCode === -502005 ||
          /collection not exists|DATABASE_COLLECTION_NOT_EXIST/i.test(String(err.errMsg || err.message || '')))

        if (missing) {
          console.warn('[manageCategory] categories 集合不存在，返回空列表')
          return { code: 0, msg: 'ok', list: [], missingCollection: true }
        }
        throw err
      }
    }

    if (action === 'save') {
      const isCreate = !categoryId
      const check = normalizeCategory(event.category || {}, isCreate)
      if (!check.ok) {
        return { code: -1, msg: check.msg }
      }

      if (isCreate) {
        if (check.data.key === '') {
          return { code: -1, msg: '请填写分类标识' }
        }

        // key 查重：products.category 按 key 关联，重复会导致筛选结果混在一起
        const dupRes = await categories.where({ key: check.data.key }).limit(1).get()
        if (dupRes.data.length > 0) {
          return { code: -1, msg: '该分类标识已存在' }
        }

        const countRes = await categories.count()
        if (countRes.total >= MAX_CATEGORIES) {
          return { code: -1, msg: `最多 ${MAX_CATEGORIES} 个分类` }
        }

        const addRes = await categories.add({
          data: {
            key: check.data.key,
            name: check.data.name,
            sort: check.data.sort,
            icon: check.data.icon,
            enabled: check.data.enabled,
            createTime: now,
            updateTime: now
          }
        })

        return { code: 0, msg: '分类已创建', categoryId: addRes._id }
      }

      // 编辑：key 不可改，只更新名称/排序/图标/启用
      const targetRes = await categories.where({ _id: categoryId }).limit(1).get()
      if (!targetRes.data[0]) {
        return { code: -1, msg: '分类不存在或已删除' }
      }

      await categories.doc(categoryId).update({
        data: {
          name: check.data.name,
          sort: check.data.sort,
          icon: check.data.icon,
          enabled: check.data.enabled,
          updateTime: now
        }
      })

      return { code: 0, msg: '分类已更新', categoryId }
    }

    if (action === 'remove') {
      if (!categoryId) return { code: -1, msg: '缺少分类 ID' }

      const targetRes = await categories.where({ _id: categoryId }).limit(1).get()
      const target = targetRes.data[0]
      if (!target) return { code: -1, msg: '分类不存在' }

      /*
        软删除：保留记录、只置 enabled=false。
        硬删会让存量商品的 category 指向一个不存在的 key ——
        买家首页按分类筛不到它们，商品编辑页也显示不出分类名。
      */
      await categories.doc(categoryId).update({
        data: { enabled: false, updateTime: now }
      })

      return { code: 0, msg: '分类已停用', categoryId }
    }

    return { code: -1, msg: '不支持的操作' }
  } catch (err) {
    console.error('[manageCategory] 操作失败', { action, err })
    return { code: -1, msg: '操作失败，请稍后重试' }
  }
}
