// sub-buyer/pages/address-list/address-list.js —— 收货地址簿
//
// 两种进入方式：
//   普通模式（从个人中心进）：可新增 / 编辑 / 删除 / 设默认；
//   选择模式（从下单页带 ?pick=1 进）：点一条地址即选中，写入本地缓存后返回下单页。
//
// 所有写操作都走 addressManage 云函数（CLAUDE.md「前端开发规范」），
// 归属由服务端用 OPENID 解析，前端无法指定要改谁的地址簿。
const { parseAddressText, formatRegion } = require('../../utils/address')

// 身份守卫：本页只对买家开放，商家账号进来会被弹窗送回其首页（详见 utils/auth.js）。
const { ROLE } = require('../../../utils/constant')
const { guardPage } = require('../../../utils/auth')

/** 与下单页约定的取址缓存键（order-confirm 的 onShow 读走即删） */
const PICKED_ADDRESS_KEY = 'freshbuy_picked_address'

/** 地址结构固定七字段，与 CLAUDE.md「收货地址约定」一致 */
const EMPTY_FORM = {
  addressId: '',
  name: '',
  phone: '',
  province: '',
  city: '',
  district: '',
  detail: '',
  postalCode: ''
}

/** 必填项，顺序与表单一致，便于把错误落到第一项 */
const REQUIRED = [
  { key: 'name', label: '收货人' },
  { key: 'phone', label: '手机号' },
  { key: 'province', label: '省份' },
  { key: 'city', label: '城市' },
  { key: 'district', label: '区县' },
  { key: 'detail', label: '详细地址' }
]

/** 与 addressManage / createOrder 保持同一套口径 */
const MOBILE_RE = /^1[3-9]\d{9}$/
const TEL_RE = /^0\d{2,3}-?\d{7,8}$/

function isValidPhone(raw) {
  const phone = String(raw == null ? '' : raw).replace(/\s/g, '').replace(/^\+?86/, '')
  return MOBILE_RE.test(phone) || TEL_RE.test(phone)
}

Page(guardPage(ROLE.BUYER, {
  data: {
    mode: '',            // '' 普通管理 | 'pick' 选择模式
    addresses: [],
    defaultAddressId: '',
    loading: true,
    error: '',

    // 表单（新增 / 编辑共用一份）
    formVisible: false,
    editing: false,      // true 表示在改已有地址
    form: { ...EMPTY_FORM },
    region: [],
    regionText: '',
    formError: '',
    saving: false
  },

  onLoad(options) {
    this.setData({ mode: (options && options.pick) === '1' ? 'pick' : '' })
  },

  onShow() {
    // 从微信地址簿 / 其它页面返回都可能带来字段变化，统一重拉
    this.loadList()
  },

  onPullDownRefresh() {
    this.loadList(() => wx.stopPullDownRefresh())
  },

  /** 拉地址簿 */
  loadList(done) {
    const finish = () => {
      if (typeof done === 'function') done()
    }

    this.setData({ loading: true, error: '' })

    wx.cloud.callFunction({
      name: 'addressManage',
      data: { action: 'list' },
      success: (res) => {
        const result = res.result || {}
        if (result.code !== 0) {
          this.setData({ loading: false, error: result.msg || '读取地址失败' })
          return
        }

        this.setData({
          addresses: result.addresses || [],
          defaultAddressId: result.defaultAddressId || '',
          loading: false
        })
      },
      fail: (err) => {
        console.error('[FreshBuy] 读取地址簿失败', err)
        this.setData({ loading: false, error: '网络异常，请稍后重试' })
      },
      complete: finish
    })
  },

  /** 打开表单：新增 */
  onAdd() {
    this.setData({
      formVisible: true,
      editing: false,
      form: { ...EMPTY_FORM },
      region: [],
      regionText: '',
      formError: ''
    })
  },

  /** 打开表单：编辑 */
  onEdit(e) {
    const addressId = e.currentTarget.dataset.id
    const target = this.data.addresses.filter((item) => item.id === addressId)[0]
    if (!target) return

    const filled = target.province && target.city && target.district

    this.setData({
      formVisible: true,
      editing: true,
      form: {
        addressId: target.id,
        name: String(target.name || ''),
        phone: String(target.phone || ''),
        province: String(target.province || ''),
        city: String(target.city || ''),
        district: String(target.district || ''),
        detail: String(target.detail || ''),
        postalCode: String(target.postalCode || '')
      },
      region: filled ? [target.province, target.city, target.district] : [],
      regionText: formatRegion(target.province, target.city, target.district),
      formError: ''
    })
  },

  /** 关闭表单 */
  onCancelForm() {
    this.setData({ formVisible: false, formError: '', saving: false })
  },

  /** 表单字段输入 */
  onFormInput(e) {
    const field = e.currentTarget.dataset.field
    if (!field) return

    this.setData({ [`form.${field}`]: e.detail.value, formError: '' })
  },

  /** 省市区选择 */
  onRegionChange(e) {
    const value = e.detail.value || []
    this.setData({
      region: value,
      regionText: formatRegion(value[0] || '', value[1] || '', value[2] || ''),
      'form.province': value[0] || '',
      'form.city': value[1] || '',
      'form.district': value[2] || '',
      formError: ''
    })
  },

  /**
   * 微信地址簿填入表单。
   * 拒绝授权时静默降级为手填（与下单页同一处理）。
   */
  onChooseWxAddress() {
    wx.chooseAddress({
      success: (res) => {
        const province = res.provinceName || ''
        const city = res.cityName || ''
        const district = res.countyName || ''

        this.setData({
          'form.name': res.userName || '',
          'form.phone': res.telNumber || '',
          'form.province': province,
          'form.city': city,
          'form.district': district,
          'form.detail': res.detailInfo || '',
          'form.postalCode': res.postalCode || '',
          region: province && city && district ? [province, city, district] : [],
          regionText: formatRegion(province, city, district),
          formError: ''
        })
      },
      fail: (err) => {
        const msg = String((err && err.errMsg) || '')
        if (/cancel|deny|auth/i.test(msg)) return
        console.error('[FreshBuy] 调起微信地址簿失败', err)
        wx.showToast({ title: '未能获取微信地址，请手动填写', icon: 'none' })
      }
    })
  },

  /** 粘贴并解析一段地址文本（复用下单页那套启发式解析） */
  onPasteAddress() {
    wx.getClipboardData({
      success: (res) => {
        const text = String(res.data || '').trim()
        if (!text) {
          wx.showToast({ title: '剪贴板是空的', icon: 'none' })
          return
        }

        const parsed = parseAddressText(text)
        const patch = {}
        if (parsed.name) patch['form.name'] = parsed.name
        if (parsed.phone) patch['form.phone'] = parsed.phone
        if (parsed.detail) patch['form.detail'] = parsed.detail

        if (parsed.province && parsed.city && parsed.district) {
          patch['form.province'] = parsed.province
          patch['form.city'] = parsed.city
          patch['form.district'] = parsed.district
          patch.region = [parsed.province, parsed.city, parsed.district]
          patch.regionText = formatRegion(parsed.province, parsed.city, parsed.district)
        }

        this.setData(patch)
        wx.showToast({ title: '已尝试识别，请核对', icon: 'none' })
      },
      fail: (err) => {
        console.error('[FreshBuy] 读取剪贴板失败', err)
        wx.showToast({ title: '读取剪贴板失败', icon: 'none' })
      }
    })
  },

  /** 本地校验：必填齐全 + 手机号格式 */
  validateForm() {
    const form = this.data.form || {}

    for (let i = 0; i < REQUIRED.length; i += 1) {
      const { key, label } = REQUIRED[i]
      if (!String(form[key] == null ? '' : form[key]).trim()) {
        return { ok: false, msg: `请填写${label}` }
      }
    }

    if (!isValidPhone(form.phone)) {
      return { ok: false, msg: '手机号格式不正确' }
    }

    return { ok: true, msg: '' }
  },

  /** 保存（新增 / 编辑） */
  onSave() {
    if (this.data.saving) return

    const check = this.validateForm()
    if (!check.ok) {
      this.setData({ formError: check.msg })
      return
    }

    const form = this.data.form
    const address = {
      name: String(form.name || '').trim(),
      phone: String(form.phone || '').trim(),
      province: String(form.province || '').trim(),
      city: String(form.city || '').trim(),
      district: String(form.district || '').trim(),
      detail: String(form.detail || '').trim(),
      postalCode: String(form.postalCode || '').trim()
    }

    this.setData({ saving: true, formError: '' })
    wx.showLoading({ title: '保存中…', mask: true })

    const finish = () => {
      wx.hideLoading()
      this.setData({ saving: false })
    }

    wx.cloud.callFunction({
      name: 'addressManage',
      data: {
        action: 'save',
        addressId: form.addressId || '',
        address,
        // 第一个地址自动成为默认（云函数也会兜底），这里只在编辑时支持手动设默认
        isDefault: this.data.addresses.length === 0
      },
      success: (res) => {
        const result = res.result || {}
        finish()

        if (result.code !== 0) {
          this.setData({ formError: result.msg || '保存失败' })
          return
        }

        this.setData({ formVisible: false })
        wx.showToast({ title: result.msg || '已保存', icon: 'success' })
        this.loadList()
      },
      fail: (err) => {
        finish()
        console.error('[FreshBuy] 保存地址失败', err)
        this.setData({ formError: '网络异常，请稍后重试' })
      }
    })
  },

  /** 删除 */
  onDelete(e) {
    const addressId = e.currentTarget.dataset.id
    if (!addressId) return

    wx.showModal({
      title: '删除地址',
      content: '确定删除这条收货地址吗？',
      confirmColor: '#e64340',
      success: (res) => {
        if (!res.confirm) return

        wx.showLoading({ title: '删除中…', mask: true })
        wx.cloud.callFunction({
          name: 'addressManage',
          data: { action: 'remove', addressId },
          success: (res2) => {
            wx.hideLoading()
            const result = res2.result || {}
            if (result.code !== 0) {
              wx.showToast({ title: result.msg || '删除失败', icon: 'none' })
              return
            }

            this.setData({
              addresses: result.addresses || [],
              defaultAddressId: result.defaultAddressId || ''
            })
            wx.showToast({ title: '已删除', icon: 'success' })
          },
          fail: (err) => {
            wx.hideLoading()
            console.error('[FreshBuy] 删除地址失败', err)
            wx.showToast({ title: '网络异常，请稍后重试', icon: 'none' })
          }
        })
      }
    })
  },

  /** 设为默认 */
  onSetDefault(e) {
    const addressId = e.currentTarget.dataset.id
    if (!addressId || addressId === this.data.defaultAddressId) return

    wx.showLoading({ title: '设置中…', mask: true })
    wx.cloud.callFunction({
      name: 'addressManage',
      data: { action: 'setDefault', addressId },
      success: (res) => {
        wx.hideLoading()
        const result = res.result || {}
        if (result.code !== 0) {
          wx.showToast({ title: result.msg || '设置失败', icon: 'none' })
          return
        }

        this.setData({
          addresses: result.addresses || [],
          defaultAddressId: result.defaultAddressId || ''
        })
        wx.showToast({ title: '已设为默认', icon: 'success' })
      },
      fail: (err) => {
        wx.hideLoading()
        console.error('[FreshBuy] 设置默认地址失败', err)
        wx.showToast({ title: '网络异常，请稍后重试', icon: 'none' })
      }
    })
  },

  /**
   * 点地址卡片：
   *   选择模式 -> 写缓存并返回下单页（下单页 onShow 读走即删）；
   *   普通模式 -> 直接进编辑。
   */
  onAddressTap(e) {
    const addressId = e.currentTarget.dataset.id
    const target = this.data.addresses.filter((item) => item.id === addressId)[0]
    if (!target) return

    if (this.data.mode !== 'pick') {
      this.onEdit(e)
      return
    }

    try {
      wx.setStorageSync(PICKED_ADDRESS_KEY, target)
    } catch (err) {
      console.error('[FreshBuy] 写入已选地址失败', err)
    }

    wx.navigateBack({
      fail: () => {
        // 栈里没有上一页（分享卡直接进本页）时兜底回下单页
        wx.redirectTo({ url: '/sub-buyer/pages/order-confirm/order-confirm' })
      }
    })
  }
}))
