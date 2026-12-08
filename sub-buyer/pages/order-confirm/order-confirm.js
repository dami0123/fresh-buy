// sub-buyer/pages/order-confirm/order-confirm.js —— 确认下单
// 本页职责：收货地址（地址簿 / 微信地址 / 粘贴解析 / 逐项手改）+ 商品清单（按**现价**）
//         + 提交。提交调 createOrder 云函数。
//
// 三个关键约定：
//   1. 地址是快照：提交时把表单内容整体复制进订单，不引用 users.address
//      （CLAUDE.md「地址快照原则」）；
//   2. 金额以云函数为准：本页只负责展示，createOrder 会按数据库现价重算，
//      所以进页面时必须先用现价刷新清单，否则会出现「看到的价格 ≠ 成交的价格」；
//   3. 提交带 requestId：同一次进入页面重复提交（连点、弱网重试）在云端会命中幂等，
//      不会下出两张订单。
const { formatPrice, calcTotal } = require('../../../utils/format')
const { parseAddressText, formatRegion } = require('../../utils/address')

// 身份守卫：本页只对买家开放，商家账号进来会被弹窗送回其首页（详见 utils/auth.js）。
const { ROLE } = require('../../../utils/constant')
const { guardPage } = require('../../../utils/auth')

const db = wx.cloud.database()
const _ = db.command

/** 地址簿页选中地址后写在这里，本页 onShow 读走即删（见 onShow） */
const PICKED_ADDRESS_KEY = 'freshbuy_picked_address'

/**
 * 地址结构固定七字段（见 CLAUDE.md「收货地址约定」）。
 * postalCode 允许为空串，不参与必填校验 —— wx.chooseAddress 本就可能返回空串。
 */
const EMPTY_ADDRESS = {
  name: '',
  phone: '',
  province: '',
  city: '',
  district: '',
  detail: '',
  postalCode: ''
}

/** 必填项：顺序与表单从上到下一致，便于把提示落到第一个缺失的字段上 */
const ADDRESS_FIELDS = [
  { key: 'name', label: '收货人' },
  { key: 'phone', label: '手机号' },
  { key: 'province', label: '省份' },
  { key: 'city', label: '城市' },
  { key: 'district', label: '区县' },
  { key: 'detail', label: '详细地址' }
]

/** 地址不完整时的统一提示文案 */
const ADDRESS_INCOMPLETE_MSG = '请填写完整的收货地址（收货人、手机号、省市区与详细地址）'

/** 联系方式格式不合法时的提示文案 */
const PHONE_INVALID_MSG = '手机号格式不正确，请检查后重试'

/**
 * 联系方式格式：手机号 或 座机。
 * 规则与 createOrder / addressManage 云函数内的 isValidPhone 保持一致 ——
 * 前端拦下的和云端拦下的必须是同一批数据，否则会出现「前端放行、云端报错」。
 * 改这里时记得同步那两处。
 */
const MOBILE_RE = /^1[3-9]\d{9}$/
const TEL_RE = /^0\d{2,3}-?\d{7,8}$/

/**
 * 校验联系方式。先剥掉空格与 +86 前缀再判断，
 * 让「138 1234 5678」「+8613812345678」这类常见写法都能通过。
 *
 * @return {boolean} true 表示格式合法
 */
function isValidPhone(raw) {
  const phone = String(raw == null ? '' : raw).replace(/\s/g, '').replace(/^\+?86/, '')
  return MOBILE_RE.test(phone) || TEL_RE.test(phone)
}

/**
 * 一次提交的幂等标识。
 * 用「时间戳 + 随机串」即可：它的作用只是在一次页面生命周期内稳定，
 * 不需要全局唯一（云端的查重条件里还带着 buyerId）。
 */
function makeRequestId() {
  return 'req_' + Date.now() + '_' + Math.random().toString(36).slice(2, 10)
}

Page(guardPage(ROLE.BUYER, {
  data: {
    address: { ...EMPTY_ADDRESS },
    region: [],        // picker mode="region" 的绑定值 [省, 市, 区]
    regionText: '',    // 省市区的展示文案（直辖市去重，见 address.js 的 formatRegion）
    errorField: '',    // 校验未通过的字段，用于把对应行标红
    carts: [],         // 待下单的条目（已按现价刷新）
    totalCount: 0,
    totalText: '0.00',
    loading: true,
    error: '',
    submitting: false,
    priceChanged: false,     // 现价与购物车快照不一致（含下架 / 售罄 / 数量调整）
    priceChangeText: '',     // 具体变了什么，直接展示给用户
    addressBookCount: 0      // 地址簿里有几条（决定是否显示「常用地址」入口）
  },

  /**
   * 本页有两个入口，共用同一套地址表单、校验与提交流程：
   *   购物车结算 —— 无参数，商品清单读自 cart 集合
   *   立即购买   —— mode=buyNow + productId/count，只下单这一件
   */
  onLoad(options) {
    // 幂等标识在进入页面时生成一次，之后的重试都复用它
    this.requestId = makeRequestId()

    this.prefillAddress()
    this.loadAddressBook()

    const opts = options || {}
    if (opts.mode === 'buyNow' && opts.productId) {
      this.loadBuyNowItem(opts.productId, opts.count)
    } else {
      this.loadCart()
    }
  },

  /**
   * 从地址簿页选完地址返回：那边把选中的地址写进本地缓存，
   * 这里读出来应用后立刻删掉 —— 不删的话，用户手动改了表单再过一次本页，
   * 又会被那条缓存覆盖回旧地址。
   */
  onShow() {
    let picked = null
    try {
      picked = wx.getStorageSync(PICKED_ADDRESS_KEY)
      if (picked) wx.removeStorageSync(PICKED_ADDRESS_KEY)
    } catch (err) {
      console.error('[FreshBuy] 读取已选地址失败', err)
    }

    if (picked && picked.name) this.applyAddress(picked)

    // 首次进入由 onLoad 负责拉地址簿；之后每次返回（例如刚在地址簿里新增了一条）
    // 都重新拉一次，保证「常用地址」入口与预填用的是最新数据
    if (this.hasShown) {
      this.loadAddressBook()
    }
    this.hasShown = true
  },

  /** 当前账号的归属条件：_id（新）+ openid（历史购物车行），与 cart.js 同一套口径 */
  ownerWhere() {
    const app = getApp()
    const globalData = (app && app.globalData) || {}
    const userInfo = globalData.userInfo || {}
    const accountId = String(userInfo._id || '')
    const openid = String(globalData.openid || '')

    if (accountId && openid) {
      return _.or([{ userId: accountId }, { userId: openid }])
    }
    const only = accountId || openid
    return only ? { userId: only } : null
  },

  /**
   * 读取地址簿：用于「常用地址」入口与首次进入时用默认地址预填。
   * 失败不阻断下单 —— 手动填写与微信地址仍然可用。
   */
  loadAddressBook() {
    wx.cloud.callFunction({
      name: 'addressManage',
      data: { action: 'list' },
      success: (res) => {
        const result = res.result || {}
        if (result.code !== 0) return

        const addresses = result.addresses || []
        this.addressBook = addresses
        this.setData({ addressBookCount: addresses.length })

        // 表单还是空的（且没有走 users.address 预填）时，用默认地址补上
        if (!this.data.address.name && addresses.length > 0) {
          const target = addresses.filter((item) => item.id === result.defaultAddressId)[0] || addresses[0]
          if (target) this.applyAddress(target)
        }
      },
      fail: (err) => {
        console.warn('[FreshBuy] 读取地址簿失败，降级为手动填写', err)
      }
    })
  },

  /** 打开地址簿选地址（pick=1 表示选完直接带回本页） */
  onPickAddress() {
    wx.navigateTo({ url: '/sub-buyer/pages/address-list/address-list?pick=1' })
  },

  /**
   * 立即购买入口：按商品 id 取当前价与图片，拼成一条商品清单。
   *
   * 这条路径完全不写 cart 集合 —— 用户只是点了一下「立即购买」，
   * 不该在购物车里留下一条他没主动加过的条目。
   */
  loadBuyNowItem(productId, count) {
    const num = Math.max(1, Math.floor(Number(count) || 1))

    this.setData({ loading: true, error: '' })

    db.collection('products')
      .doc(productId)
      .get()
      .then((res) => {
        const product = res.data

        if (Number(product.status) === 0) {
          this.setData({ loading: false, error: '该商品已下架' })
          return
        }
        const stock = Number(product.stock) || 0
        if (stock <= 0) {
          this.setData({ loading: false, error: '该商品已售罄' })
          return
        }

        const limit = Math.min(num, stock)
        const price = Number(product.price) || 0

        const carts = [{
          // 不来自购物车，因此没有 cartId。留空串而不是删掉该字段：
          // 提交时 map(_id).filter(Boolean) 会把它过滤掉，不会误删任何购物车条目。
          _id: '',
          productId: product._id,
          name: product.name,
          price,
          image: (product.images && product.images[0]) || '',
          count: limit,
          priceText: formatPrice(price),
          subtotalText: formatPrice(price * limit)
        }]

        this.setData({ carts, loading: false })
        this.recalc()

        if (limit < num) {
          this.setData({
            priceChanged: true,
            priceChangeText: `「${product.name}」库存仅剩 ${stock} 件，购买数量已调整为 ${limit}`
          })
        }
      })
      .catch((err) => {
        console.error('[FreshBuy] 读取商品失败', err)
        this.setData({ loading: false, error: '商品不存在或已被下架' })
      })
  },

  /**
   * 预填收货地址：优先取 globalData.userInfo.address。
   *
   * 为什么要有 login 这条回退分支：globalData 是内存对象，冷启动时
   * （编译时指定本页为启动页、或被杀后台后从分享卡进入）pages/index 的登录
   * 还没跑过，userInfo 为 null。此时补调一次 login 把完整用户记录取回来并写回 globalData。
   */
  prefillAddress() {
    const app = getApp()
    const userInfo = app.globalData.userInfo

    if (userInfo && userInfo.address && userInfo.address.name) {
      this.applyAddress(userInfo.address)
      return
    }

    wx.cloud.callFunction({
      name: 'login',
      success: (res) => {
        const result = res.result || {}
        if (result.userInfo) {
          app.globalData.userInfo = result.userInfo
          if (result.userInfo.address && result.userInfo.address.name) {
            this.applyAddress(result.userInfo.address)
          }
        }
      },
      fail: (err) => {
        // 预填失败不阻断下单：用户仍可手填、选地址簿或粘贴地址
        console.error('[FreshBuy] 预填收货地址失败，降级为手动填写', err)
      }
    })
  },

  /** 把一份地址应用到表单：字段缺失一律按空串处理，不因缺字段报错 */
  applyAddress(address) {
    const next = { ...EMPTY_ADDRESS }
    Object.keys(EMPTY_ADDRESS).forEach((key) => {
      next[key] = address[key] == null ? '' : String(address[key])
    })

    const filled = next.province && next.city && next.district

    this.setData({
      address: next,
      // picker mode="region" 需要完整的三段值，缺一段就退回未选择，避免控件显示错乱
      region: filled ? [next.province, next.city, next.district] : [],
      regionText: formatRegion(next.province, next.city, next.district),
      errorField: ''
    })
  },

  /** 省市区选择：picker mode="region" 返回 [省, 市, 区] */
  onRegionChange(e) {
    const value = e.detail.value || []
    const province = value[0] || ''
    const city = value[1] || ''
    const district = value[2] || ''

    this.setData({
      region: value,
      regionText: formatRegion(province, city, district),
      'address.province': province,
      'address.city': city,
      'address.district': district,
      errorField: ''
    })
  },

  /** 输入框通用处理：靠 data-field 指明写回 address 的哪个字段 */
  onInput(e) {
    const field = e.currentTarget.dataset.field
    if (!field) return

    const patch = { [`address.${field}`]: e.detail.value }
    // 用户开始修正出错的那一项时，顺手撤掉标红
    if (this.data.errorField === field) patch.errorField = ''

    this.setData(patch)
  },

  /**
   * 微信地址簿预填。
   * 用户拒绝授权时降级为手动填写，不得阻断下单流程（CLAUDE.md「收货地址约定」）。
   *
   * ⚠️ `wx.chooseAddress` 需在 app.json 的 requiredPrivateInfos 中声明（已补），
   * 否则接口会直接走 fail 分支，页面提示「请手动填写」。
   */
  onChooseWxAddress() {
    wx.chooseAddress({
      success: (res) => {
        this.applyAddress({
          name: res.userName || '',
          phone: res.telNumber || '',
          province: res.provinceName || '',
          city: res.cityName || '',
          district: res.countyName || '',
          detail: res.detailInfo || '',
          postalCode: res.postalCode || ''
        })
      },
      fail: (err) => {
        // 用户主动取消/拒绝授权也会走 fail，这种情况静默处理，不弹提示打扰
        const msg = String((err && err.errMsg) || '')
        if (/cancel|deny|auth/i.test(msg)) return

        console.error('[FreshBuy] 调起微信地址簿失败', err)
        wx.showToast({ title: '未能获取微信地址，请手动填写', icon: 'none' })
      }
    })
  },

  /**
   * 粘贴地址：把从微信里复制来的一整段文本拆成各字段。
   * 解析是启发式的（见 address.js），因此只覆盖解析出内容的字段，
   * 不把用户已经填好的部分清空；解析结果一律提示用户核对。
   */
  onPasteAddress() {
    wx.getClipboardData({
      success: (res) => {
        const text = String(res.data || '').trim()
        if (!text) {
          wx.showToast({ title: '剪贴板是空的', icon: 'none' })
          return
        }

        const parsed = parseAddressText(text)
        const next = { ...this.data.address }

        Object.keys(parsed).forEach((key) => {
          if (parsed[key]) next[key] = parsed[key]
        })

        this.applyAddress(next)
        wx.showToast({ title: '已尝试识别，请核对', icon: 'none' })
      },
      fail: (err) => {
        console.error('[FreshBuy] 读取剪贴板失败', err)
        wx.showToast({ title: '读取剪贴板失败', icon: 'none' })
      }
    })
  },

  /**
   * 读取待下单的购物车条目（读操作可直接查库；条件保证只取自己的数据）。
   * 读完后立刻按现价刷新一次，见 refreshPrices。
   */
  loadCart(done) {
    const finish = () => {
      if (typeof done === 'function') done()
    }

    const where = this.ownerWhere()
    if (!where) {
      this.setData({ loading: false, error: '未获取到登录信息，请返回首页重新登录' })
      finish()
      return
    }

    this.setData({ loading: true, error: '' })

    db.collection('cart')
      .where(where)
      .get()
      .then((res) => {
        const carts = (res.data || []).map((item) => ({
          _id: item._id,
          productId: item.productId,
          name: item.name,
          price: Number(item.price) || 0,
          image: item.image || '',
          count: Math.max(1, Number(item.count) || 1)
        }))

        if (carts.length === 0) {
          this.setData({
            carts: [],
            totalCount: 0,
            totalText: '0.00',
            loading: false,
            error: '购物车是空的，请先去挑点商品'
          })
          return
        }

        this.setData({ carts })
        return this.refreshPrices()
      })
      .catch((err) => {
        console.error('[FreshBuy] 读取待下单商品失败', err)
        this.setData({ loading: false, error: '加载失败，请稍后重试' })
      })
      .then(finish)
  },

  /**
   * 按数据库现价刷新清单。
   *
   * 为什么必须做：购物车行里存的是**加购那一刻**的价格快照，而 createOrder
   * 按数据库现价重算。商家改价后，用户看到的合计与最终订单金额会对不上 ——
   * 这是最典型的客诉来源。这里以现价为准重算，并把变动点明确告诉用户。
   *
   * 同时处理三种「不能按原样下单」的情况：
   *   商品已下架 / 已删除 → 从清单移除；
   *   已售罄            → 从清单移除；
   *   库存不足          → 数量下调到库存上限。
   */
  refreshPrices() {
    const ids = this.data.carts.map((item) => item.productId).filter(Boolean)
    if (!ids.length) {
      this.recalc()
      return Promise.resolve()
    }

    return db.collection('products')
      .where({ _id: _.in(ids) })
      .get()
      .then((res) => {
        const productMap = {}
        ;(res.data || []).forEach((product) => {
          productMap[product._id] = product
        })

        const notes = []
        const carts = []

        this.data.carts.forEach((item) => {
          const product = productMap[item.productId]

          if (!product || Number(product.status) === 0) {
            notes.push(`「${item.name}」已下架，已从清单移除`)
            return
          }

          const price = Number(product.price) || 0
          const stock = Number(product.stock) || 0

          if (stock <= 0) {
            notes.push(`「${product.name}」已售罄，已从清单移除`)
            return
          }

          if (price !== Number(item.price)) {
            notes.push(`「${product.name}」价格由 ¥${formatPrice(item.price)} 调整为 ¥${formatPrice(price)}`)
          }

          let count = item.count
          if (count > stock) {
            notes.push(`「${product.name}」库存仅剩 ${stock} 件，数量已调整`)
            count = stock
          }

          carts.push({
            ...item,
            name: product.name,
            price,
            image: (product.images && product.images[0]) || item.image,
            count,
            priceText: formatPrice(price),
            subtotalText: formatPrice(price * count)
          })
        })

        this.setData({
          carts,
          priceChanged: notes.length > 0,
          priceChangeText: notes.join('；')
        })
        this.recalc()

        if (carts.length === 0) {
          this.setData({ error: '清单里的商品都已不可购买，请返回购物车处理' })
        }
      })
      .catch((err) => {
        // 刷新失败不阻断下单：展示的是快照价，最终金额仍以云函数重算为准
        console.error('[FreshBuy] 按现价刷新清单失败', err)
        this.recalc()
      })
  },

  /** 重算合计（件数 / 金额），单价与数量都来自 this.data.carts */
  recalc() {
    const total = calcTotal(this.data.carts.map((item) => ({ price: item.price, count: item.count })))
    const totalCount = this.data.carts.reduce((sum, item) => sum + Number(item.count || 0), 0)

    this.setData({
      totalCount,
      totalText: formatPrice(total)
    })
  },

  /**
   * 收货地址校验：六个必填项必须都是非空字符串（trim 后），缺任意一项即拦截；
   * 必填都齐了之后，再单独校验手机号格式。
   *
   * 为什么格式校验放在必填校验之后：手机号为空时应该提示「请补全手机号」，
   * 而不是「格式不正确」—— 后者会让用户以为是已填的内容写错了。
   *
   * 注意：这里只是「尽早给出提示」的前端校验，真正的安全校验以云函数为准。
   */
  validateAddress() {
    const address = this.data.address || {}

    for (let i = 0; i < ADDRESS_FIELDS.length; i += 1) {
      const { key, label } = ADDRESS_FIELDS[i]
      const raw = address[key]
      const value = String(raw == null ? '' : raw).trim()

      if (!value) {
        return { ok: false, field: key, label, msg: ADDRESS_INCOMPLETE_MSG, reason: 'missing' }
      }
    }

    if (!isValidPhone(address.phone)) {
      return { ok: false, field: 'phone', label: '手机号', msg: PHONE_INVALID_MSG, reason: 'phone' }
    }

    return { ok: true, field: '', label: '', msg: '', reason: '' }
  },

  /** 提交订单 */
  onSubmit() {
    // submitted 是实例属性（不是 data 字段）：与 submitting 的区别在于
    // submitting 在 complete 回调里会被复位，而订单一旦创建成功就不能再提交。
    if (this.data.submitting || this.submitted) return

    if (!this.data.carts.length) {
      wx.showToast({ title: '没有待下单的商品', icon: 'none' })
      return
    }

    // ---- 地址校验（必填 + 手机号格式）----
    const check = this.validateAddress()
    if (!check.ok) {
      console.warn('[FreshBuy] 收货地址校验未通过:', check.label, check.msg)
      this.setData({ errorField: check.field })
      // 提示文案较长，toast 会截断，这里用 showModal 保证完整可读。
      // 标题按失败原因区分，让用户一眼看出是「没填全」还是「填错了」
      wx.showModal({
        title: check.reason === 'phone' ? '手机号格式不正确' : '收货地址不完整',
        content: check.msg,
        showCancel: false,
        confirmText: '去修改'
      })
      return
    }

    this.setData({ errorField: '' })

    // ---- 地址快照：把表单内容整体复制成一份纯对象，不引用 users.address ----
    const address = { ...this.data.address }
    ADDRESS_FIELDS.forEach(({ key }) => {
      address[key] = String(address[key] == null ? '' : address[key]).trim()
    })
    address.postalCode = String(address.postalCode || '').trim()

    this.setData({ submitting: true })
    wx.showLoading({ title: '提交中…', mask: true })

    wx.cloud.callFunction({
      name: 'createOrder',
      data: {
        // 幂等标识：同一次进入页面的重复提交会被云端识别，不会下出两张单
        requestId: this.requestId,
        // 购物车条目 id：订单建成后由云函数一并清掉，前端不再负责收尾
        cartIds: this.data.carts.map((item) => item._id).filter(Boolean),
        // 只传 productId 与数量，单价与总价由云函数依据数据库现价重算
        items: this.data.carts.map((item) => ({
          productId: item.productId,
          count: item.count
        })),
        address
      },
      success: (res) => {
        const result = res.result || {}
        if (result.code !== 0) {
          wx.showToast({ title: result.msg || '下单失败', icon: 'none' })
          return
        }

        // 订单已落库，上锁。complete 会把 submitting 复位，只靠它挡不住
        // 「跳转前连点第二次」
        this.submitted = true

        // 把刚提交的地址写回 globalData：createOrder 已在云端更新了 users.address，
        // 但内存里的 userInfo 还是旧值。而 prefillAddress 优先读 globalData，
        // 不同步的话，用户跳走再回到本页会预填出**上一次**的地址。
        const app = getApp()
        if (app.globalData.userInfo) {
          app.globalData.userInfo = { ...app.globalData.userInfo, address }
        }

        // 同步清空页面上的商品清单：即便后面的跳转失败，本页也不会留着
        // 一份还能再次提交的清单（云端也会按 cartIds 清掉这些条目）
        this.setData({ carts: [], totalCount: 0, totalText: '0.00', priceChanged: false })

        wx.showToast({
          title: result.duplicate ? '订单已提交' : '下单成功',
          icon: 'success'
        })

        // 用 redirectTo 而不是 navigateTo：redirectTo 是「替换当前页」，
        // 会把本页从页面栈里摘掉，避免返回时看到一个还能再点的下单页。
        setTimeout(() => {
          wx.redirectTo({
            url: '/sub-buyer/pages/order-list/order-list',
            fail: (err) => {
              // 跳转失败也必须让用户知道订单已经建好了，否则他会以为没下成功而重复提交
              console.error('[FreshBuy] 跳转我的订单失败', err)
              wx.showToast({ title: '订单已提交，请在「我的订单」中查看', icon: 'none' })
            }
          })
        }, 800)
      },
      fail: (err) => {
        console.error('[FreshBuy] 创建订单失败', err)
        wx.showToast({ title: '网络异常，请稍后重试', icon: 'none' })
      },
      complete: () => {
        wx.hideLoading()
        this.setData({ submitting: false })
      }
    })
  }
}))
