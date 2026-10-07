// sub-buyer/pages/order-confirm/order-confirm.js —— 确认下单
// 本页职责：收货地址表单（微信地址预填 + 粘贴解析 + 逐项手改）+ 商品清单 + 提交。
// 提交调 createOrder 云函数，入参 { items, address }；address 必须按下单时的快照写入
// （CLAUDE.md「地址快照原则」），不得只传 users 的引用或 _id，
// 否则用户事后修改收货地址，历史订单的地址会跟着变。
//
// createOrder 一次做完两件事：把这份地址存回**当前登录账号**的 users.address
// （供下次进本页预填），以及用同一份内容生成订单快照。
// 归属由云函数内 getWXContext() 的可信 OPENID 解析，前端无法指定要改谁的记录。
const { formatPrice, calcTotal } = require('../../../utils/format')
const { parseAddressText, formatRegion } = require('../../utils/address')

// 身份守卫：本页只对买家开放，商家账号进来会被弹窗送回其首页（详见 utils/auth.js）。
const { ROLE } = require('../../../utils/constant')
const { guardPage } = require('../../../utils/auth')

const db = wx.cloud.database()

/**
 * 地址结构固定六字段（见 CLAUDE.md「收货地址约定」）。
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
 * 规则与 createOrder 云函数内的 isValidPhone 保持一致 —— 前端拦下的和云端拦下的
 * 必须是同一批数据，否则会出现「前端放行、云端报错」这种用户看不懂的组合。
 * 改这里时记得同步改云函数那一份。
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

Page(guardPage(ROLE.BUYER, {
  data: {
    address: { ...EMPTY_ADDRESS },
    region: [],        // picker mode="region" 的绑定值 [省, 市, 区]
    regionText: '',    // 省市区的展示文案（直辖市去重，见 address.js 的 formatRegion）
    errorField: '',    // 校验未通过的字段，用于把对应行标红
    carts: [],         // 待下单的购物车条目
    totalCount: 0,
    totalText: '0.00',
    loading: true,
    error: '',
    submitting: false
  },

  /**
   * 本页有两个入口，共用同一套地址表单、校验与提交流程：
   *   购物车结算 —— 无参数，商品清单读自 cart 集合
   *   立即购买   —— mode=buyNow + productId/count，只下单这一件
   */
  onLoad(options) {
    this.prefillAddress()

    const opts = options || {}
    if (opts.mode === 'buyNow' && opts.productId) {
      this.loadBuyNowItem(opts.productId, opts.count)
    } else {
      this.loadCart()
    }
  },

  /**
   * 立即购买入口：按商品 id 取当前价与图片，拼成一条商品清单。
   *
   * 为什么不落进购物车再读：这条路径完全不写 cart 集合 —— 用户只是点了一下
   * 「立即购买」，不该在购物车里留下一条他没主动加过的条目（购物车的删除入口
   * 目前仍是 TODO 桩，留下了用户自己也清不掉）。
   *
   * 金额仍由 createOrder 依据数据库现价重算，这里取价只用于展示。
   *
   * @param {string} productId 商品 _id
   * @param {string|number} count 来自 URL query，必然是字符串，需转数字
   */
  loadBuyNowItem(productId, count) {
    const num = Math.max(1, Math.floor(Number(count) || 1))

    this.setData({ loading: true, error: '' })

    db.collection('products')
      .doc(productId)
      .get()
      .then((res) => {
        const product = res.data

        const carts = [{
          // 不来自购物车，因此没有 cartId。留空串而不是删掉该字段：
          // 提交成功后 clearOrderedCart 会用 filter(Boolean) 过滤掉它，
          // 于是单品直购不会去调 removeCart，也就不会误删任何购物车条目。
          _id: '',
          productId: product._id,
          name: product.name,
          price: Number(product.price),
          image: (product.images && product.images[0]) || '',
          count: num,
          priceText: formatPrice(product.price),
          subtotalText: formatPrice(Number(product.price || 0) * num)
        }]

        const total = calcTotal(carts.map((i) => ({ price: i.price, count: i.count })))

        this.setData({
          carts,
          totalCount: num,
          totalText: formatPrice(total),
          loading: false
        })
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
   * 还没跑过，userInfo 为 null。此时补调一次 login 把完整用户记录取回来并
   * 写回 globalData，保证 userInfo 里始终是含 address 的完整文档。
   *
   * login 云函数查的是 users 集合的整条文档（无 .field() 投影），
   * address 就在返回的 userInfo 里，无需额外查询。
   */
  prefillAddress() {
    const app = getApp()
    const userInfo = app.globalData.userInfo

    if (userInfo && userInfo.address) {
      this.applyAddress(userInfo.address)
      return
    }

    wx.cloud.callFunction({
      name: 'login',
      success: (res) => {
        const result = res.result || {}
        if (result.userInfo) {
          // 关键：把完整用户记录（含 address）写回 globalData，
          // 后续其它买家页面读 globalData.userInfo.address 即可拿到地址
          app.globalData.userInfo = result.userInfo
          if (result.userInfo.address) this.applyAddress(result.userInfo.address)
        }
      },
      fail: (err) => {
        // 预填失败不阻断下单：用户仍可手填或粘贴地址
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
   * ⚠️ 注意：`wx.chooseAddress` 属需在 app.json 的 requiredPrivateInfos 中声明的接口，
   * 该文件是项目禁止区（只有负责人能改）。若未声明，此接口会直接走 fail 分支，
   * 页面会提示「请手动填写」——粘贴地址与手工录入仍然可用，不影响下单。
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

  /** 读取待下单的购物车条目（读操作可直接查库；按 userId 过滤保证只取自己的数据） */
  loadCart(done) {
    const openid = getApp().globalData.openid

    if (!openid) {
      this.setData({ loading: false, error: '未获取到登录信息，请返回首页重新登录' })
      if (typeof done === 'function') done()
      return
    }

    this.setData({ loading: true, error: '' })

    db.collection('cart')
      .where({ userId: openid })
      .get()
      .then((res) => {
        const carts = (res.data || []).map((item) => ({
          ...item,
          priceText: formatPrice(item.price),
          subtotalText: formatPrice(Number(item.price || 0) * Number(item.count || 0))
        }))

        const total = calcTotal(carts.map((i) => ({ price: i.price, count: i.count })))
        const totalCount = carts.reduce((sum, i) => sum + Number(i.count || 0), 0)

        this.setData({
          carts,
          totalCount,
          totalText: formatPrice(total),
          loading: false
        })
      })
      .catch((err) => {
        console.error('[FreshBuy] 读取待下单商品失败', err)
        this.setData({ loading: false, error: '加载失败，请稍后重试' })
      })
      .then(() => {
        if (typeof done === 'function') done()
      })
  },

  /**
   * 收货地址校验：六个必填项必须都是非空字符串（trim 后），缺任意一项即拦截；
   * 必填都齐了之后，再单独校验手机号格式。
   *
   * 为什么格式校验放在必填校验之后：手机号为空时应该提示「请补全手机号」，
   * 而不是「格式不正确」—— 后者会让用户以为是已填的内容写错了。
   *
   * 注意：这里只是「尽早给出提示」的前端校验。真正的安全校验以云函数为准，
   * 前端拦截不能替代服务端校验。
   *
   * @return {{ok: boolean, field: string, label: string, msg: string, reason: string}}
   *         field  用于把对应行标红
   *         msg    可直接展示给用户的原因
   *         reason 'missing' 缺必填项 / 'phone' 手机号格式错，供调用方选标题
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
        // 不同步的话，用户跳走再回到本页会预填出**上一次**的地址，与刚存进去的不一致。
        // userInfo 为空时跳过 —— 那种情况下 prefillAddress 本来就会走 login 回退分支
        // 从数据库重新取，拿到的是刚更新过的地址。
        const app = getApp()
        if (app.globalData.userInfo) {
          app.globalData.userInfo = { ...app.globalData.userInfo, address }
        }

        // 下单成功后清空已下单的条目（removeCart 的批量模式正是为此设计）
        this.clearOrderedCart(this.data.carts.map((item) => item._id).filter(Boolean))

        // 同步清空页面上的商品清单：即便后面的跳转失败，本页也不会留着
        // 一份还能再次提交的清单
        this.setData({ carts: [], totalCount: 0, totalText: '0.00' })

        wx.showToast({ title: '下单成功', icon: 'success' })

        //            ← 改动位置：原为 navigateBack（回来源页），现统一跳「我的订单」。
        // 两个入口（购物车结算 / 立即购买）落点一致，不再一个回购物车、一个回详情页。
        //
        // 用 redirectTo 而不是 navigateTo：redirectTo 是「替换当前页」，会把本页
        // 从页面栈里摘掉。若用 navigateTo，栈里会留下这个已经提交过的下单页，
        // 用户从订单列表返回时看到它还停在原样（商品清单仍在），再点一次
        // 「提交订单」就会重复下单。navigateBack 则只能回来源页，两个入口落点
        // 不一致，正是这次要统一掉的问题。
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
  },

  /**
   * 清空已下单的购物车条目。
   * 失败只记日志、不向用户报错：订单已经创建成功，清购物车是收尾动作，
   * 弹一个「清理失败」反而会让用户以为下单没成功。
   */
  clearOrderedCart(cartIds) {
    if (!cartIds.length) return

    wx.cloud.callFunction({
      name: 'removeCart',
      data: { cartIds },
      success: (res) => {
        const result = res.result || {}
        if (result.code !== 0) {
          console.warn('[FreshBuy] 清空购物车失败', result.msg)
        }
      },
      fail: (err) => {
        console.error('[FreshBuy] 清空购物车失败', err)
      }
    })
  }
}))
