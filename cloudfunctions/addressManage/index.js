// cloudfunctions/addressManage —— 买家地址簿（列表 / 新增 / 编辑 / 删除 / 设默认）
//
// 为什么需要它：原先只有一个 users.address 默认地址，下单页每次都得重填或从微信地址簿拉，
// 家里和公司两个地址无法并存。本函数把地址升级成地址簿（users.addresses[]），
// 同时**继续维护 users.address**，让旧的下单页预填逻辑（读 userInfo.address）无需改动。
//
// 为什么地址的新增/删除也要走云函数：CLAUDE.md「前端开发规范」要求所有写操作走云函数，
// 且归属必须由服务端用 getWXContext() 解析，前端不能指定要改谁的地址簿。
//
// 入参：
//   { action: 'list' }
//   { action: 'save', addressId?, address: {...}, isDefault? }
//   { action: 'remove', addressId }
//   { action: 'setDefault', addressId }
// 出参：{ code, msg, addresses, defaultAddressId }
//
// 地址结构与 users.address / orders.address 完全同构（CLAUDE.md「收货地址约定」）：
//   { name, phone, province, city, district, detail, postalCode }
const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()

const users = db.collection('users')

/** 地址簿上限：够用，也避免单文档被撑大 */
const MAX_ADDRESSES = 10

/** 必填字段与中文名（postalCode 非必填，wx.chooseAddress 可能返回空串） */
const REQUIRED_FIELDS = ['name', 'phone', 'province', 'city', 'district', 'detail']
const FIELD_LABEL = {
  name: '收货人',
  phone: '手机号',
  province: '省份',
  city: '城市',
  district: '区县',
  detail: '详细地址'
}

/**
 * 联系方式规则：与 order-confirm.js / createOrder 内保持同一份口径。
 * 改这里时必须同步那两处，否则会出现「前端放行、云端报错」。
 */
const MOBILE_RE = /^1[3-9]\d{9}$/
const TEL_RE = /^0\d{2,3}-?\d{7,8}$/

function isValidPhone(raw) {
  const phone = String(raw == null ? '' : raw).replace(/\s/g, '').replace(/^\+?86/, '')
  return MOBILE_RE.test(phone) || TEL_RE.test(phone)
}

/**
 * 白名单式重建地址对象。
 * 直接存 event.address 会让前端夹带 _id / _openid 等字段进库，所以逐字段取值。
 *
 * @return {{ok: boolean, msg: string, address: Object|null}}
 */
function normalizeAddress(input) {
  if (!input || typeof input !== 'object') {
    return { ok: false, msg: '缺少地址信息', address: null }
  }

  const address = {}
  for (const key of REQUIRED_FIELDS) {
    address[key] = String(input[key] == null ? '' : input[key]).trim()
  }
  address.postalCode = String(input.postalCode == null ? '' : input.postalCode).trim()

  const missing = REQUIRED_FIELDS.find((key) => !address[key])
  if (missing) {
    return { ok: false, msg: `请补全${FIELD_LABEL[missing]}`, address: null }
  }
  if (!isValidPhone(address.phone)) {
    return { ok: false, msg: '手机号格式不正确', address: null }
  }

  return { ok: true, msg: '', address }
}

/** 把默认地址同步回 users.address（旧逻辑的读取入口），保证两处永远一致 */
async function persist(userId, addresses, defaultAddressId) {
  const fallback = addresses.filter((item) => item.id === defaultAddressId)[0] || addresses[0] || null

  const addressSnapshot = fallback
    ? {
        name: fallback.name,
        phone: fallback.phone,
        province: fallback.province,
        city: fallback.city,
        district: fallback.district,
        detail: fallback.detail,
        postalCode: fallback.postalCode || ''
      }
    : {}

  await users.doc(userId).update({
    data: {
      addresses,
      defaultAddressId,
      address: addressSnapshot,
      updateTime: new Date()
    }
  })
}

exports.main = async (event = {}) => {
  const { OPENID } = cloud.getWXContext()

  if (!OPENID) {
    return { code: -1, msg: '身份获取失败，请重新登录后再试' }
  }

  const action = String(event.action == null ? 'list' : event.action).trim()

  try {
    const accountRes = await users.where({ openid: OPENID }).limit(1).get()
    const account = accountRes.data[0]
    if (!account) {
      return { code: -1, msg: '账号信息缺失，请重新登录后再试' }
    }

    let addresses = Array.isArray(account.addresses) ? account.addresses.slice() : []
    let defaultAddressId = String(account.defaultAddressId || '')

    /*
      ---- 一次性迁移：把旧的 users.address 变成地址簿第一条 ----

      老账号只有 users.address（下单时回写的那一条）。不迁移的话，
      地址簿页面对老用户永远是空的，而下单页却还预填着那条地址 —— 两处对不上。
      迁移结果要**立刻持久化**：否则每次 list 都生成一个新 id，
      用户点编辑时带的 id 在库里不存在，save 会误判成新增、存出重复地址。
    */
    let dirty = false
    if (addresses.length === 0 && account.address && account.address.name) {
      const migrated = normalizeAddress(account.address)
      if (migrated.ok) {
        const id = 'addr_' + Date.now()
        addresses.push(Object.assign({ id }, migrated.address))
        defaultAddressId = id
        dirty = true
      }
    }

    /*
      归一化默认地址：
        - 一条地址都没有 -> 默认置空；
        - 默认 id 指向一条已被删掉的地址 -> 让给第一条。
      不做这一步的话，前端会拿着一个库里不存在的 defaultAddressId，
      表现为「地址簿里一条默认都没有」，而下单页预填的是另一条 —— 两处对不上。
    */
    if (addresses.length === 0) {
      if (defaultAddressId) {
        defaultAddressId = ''
        dirty = true
      }
    } else if (!defaultAddressId || !addresses.some((item) => item.id === defaultAddressId)) {
      defaultAddressId = addresses[0].id
      dirty = true
    }

    if (action === 'list') {
      if (dirty) await persist(account._id, addresses, defaultAddressId)
      return { code: 0, msg: 'ok', addresses, defaultAddressId }
    }

    if (action === 'save') {
      const check = normalizeAddress(event.address)
      if (!check.ok) {
        return { code: -1, msg: check.msg }
      }

      const addressId = String(event.addressId == null ? '' : event.addressId).trim()
      const existingIndex = addresses.findIndex((item) => item.id === addressId)
      let savedId = addressId

      if (existingIndex >= 0) {
        addresses[existingIndex] = Object.assign({ id: addressId }, check.address)
      } else {
        if (addresses.length >= MAX_ADDRESSES) {
          return { code: -1, msg: `最多保存 ${MAX_ADDRESSES} 个收货地址` }
        }
        savedId = 'addr_' + Date.now() + Math.floor(Math.random() * 1000)
        addresses.push(Object.assign({ id: savedId }, check.address))
      }

      // 第一个地址自动成为默认；显式 isDefault 时强制切换
      if (event.isDefault === true || !defaultAddressId) {
        defaultAddressId = savedId
      }

      await persist(account._id, addresses, defaultAddressId)
      return {
        code: 0,
        msg: existingIndex >= 0 ? '地址已更新' : '地址已保存',
        addresses,
        defaultAddressId
      }
    }

    if (action === 'remove') {
      const addressId = String(event.addressId == null ? '' : event.addressId).trim()
      if (!addressId) {
        return { code: -1, msg: '缺少地址 ID' }
      }

      const next = addresses.filter((item) => item.id !== addressId)
      if (next.length === addresses.length) {
        return { code: -1, msg: '地址不存在或已删除' }
      }

      // 删掉的正好是默认地址时，把默认让给剩下的第一条
      let nextDefaultId = defaultAddressId
      if (defaultAddressId === addressId) {
        nextDefaultId = next.length > 0 ? next[0].id : ''
      }

      addresses = next
      defaultAddressId = nextDefaultId
      await persist(account._id, addresses, defaultAddressId)
      return { code: 0, msg: '地址已删除', addresses, defaultAddressId }
    }

    if (action === 'setDefault') {
      const addressId = String(event.addressId == null ? '' : event.addressId).trim()
      if (!addressId) {
        return { code: -1, msg: '缺少地址 ID' }
      }
      if (!addresses.some((item) => item.id === addressId)) {
        return { code: -1, msg: '地址不存在' }
      }

      defaultAddressId = addressId
      await persist(account._id, addresses, defaultAddressId)
      return { code: 0, msg: '已设为默认地址', addresses, defaultAddressId }
    }

    return { code: -1, msg: '不支持的操作' }
  } catch (err) {
    console.error('[addressManage] 地址簿操作失败', { action, err })
    return { code: -1, msg: '操作失败，请稍后重试' }
  }
}
