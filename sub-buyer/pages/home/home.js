// sub-buyer/pages/home/home.js —— 用户端首页：分类 + 搜索 + 排序 + 商品列表
//
// 读操作：分类走 getCategories（集合为空时返回空数组，用内置分类兜底），
//        商品走 getProducts（分页、关键词、排序都在云函数内完成）。
//
// 三个本次改造点：
//   1. 分类不再写死：新分类只需在控制台改 categories 集合，无需发版；
//   2. 支持关键词搜索与价格排序（getProducts 已支持 keyword / sort 参数）；
//   3. 售罄商品给出「已售罄」角标并置底，不再让用户点进去才发现买不了。
const { formatPrice } = require('../../../utils/format')

// 身份守卫：本页只对买家开放，商家账号进来会被弹窗送回其首页（详见 utils/auth.js）。
const { ROLE } = require('../../../utils/constant')
const { guardPage } = require('../../../utils/auth')

const PAGE_SIZE = 10

/** 分类兜底：categories 集合为空或读取失败时用它，保证首页永远可用 */
const FALLBACK_CATEGORIES = [
  { key: 'vegetable', name: '蔬菜' },
  { key: 'fruit', name: '水果' },
  { key: 'meat', name: '肉禽蛋' },
  { key: 'seafood', name: '水产' }
]

/** 排序选项：data-sort 与 getProducts 的 SORT_OPTIONS 一一对应 */
const SORT_OPTIONS = [
  { key: 'default', label: '最新' },
  { key: 'priceAsc', label: '价格 ↑' },
  { key: 'priceDesc', label: '价格 ↓' }
]

/** 搜索防抖：输入停顿后再查，避免每敲一个字打一次云函数 */
const SEARCH_DEBOUNCE = 400

Page(guardPage(ROLE.BUYER, {
  data: {
    categories: [{ key: '', name: '全部' }], // 首位「全部」是前端伪分类，不入库
    activeCategory: '',                      // 当前选中分类，'' 表示全部
    sortOptions: SORT_OPTIONS,
    activeSort: 'default',
    keyword: '',
    products: [],
    page: 1,
    hasMore: true,
    loading: false,
    refreshing: false,
    error: ''
  },

  onLoad() {
    this.loadCategories()
    this.loadProducts(true)
  },

  onUnload() {
    // 离开页面时清掉未触发的搜索定时器，避免它回调到已销毁的页面
    if (this.searchTimer) clearTimeout(this.searchTimer)
  },

  onPullDownRefresh() {
    this.setData({ refreshing: true })
    this.loadProducts(true, () => {
      this.setData({ refreshing: false })
      wx.stopPullDownRefresh()
    })
  },

  onReachBottom() {
    if (this.data.hasMore && !this.data.loading) {
      this.loadProducts(false)
    }
  },

  /**
   * 分类列表：读 categories 集合。
   * 集合不存在 / 权限未配好 / 空集合，都回退到内置分类 —— 首页不能因为分类挂了就白屏。
   */
  loadCategories() {
    const fallback = () => {
      this.setData({
        categories: [{ key: '', name: '全部' }].concat(FALLBACK_CATEGORIES)
      })
    }

    wx.cloud.callFunction({
      name: 'getCategories',
      success: (res) => {
        const result = res.result || {}
        const list = (result.list || [])
          .filter((item) => item.key && item.name)
          .map((item) => ({ key: item.key, name: item.name }))

        if (!list.length) {
          fallback()
          return
        }

        this.setData({
          categories: [{ key: '', name: '全部' }].concat(list)
        })
      },
      fail: (err) => {
        console.warn('[FreshBuy] 读取分类失败，使用内置分类', err)
        fallback()
      }
    })
  },

  /** 切换分类 */
  onCategoryTap(e) {
    const key = e.currentTarget.dataset.key
    if (key === this.data.activeCategory) return

    this.setData({ activeCategory: key })
    this.loadProducts(true)
  },

  /** 切换排序 */
  onSortTap(e) {
    const sort = e.currentTarget.dataset.sort
    if (!sort || sort === this.data.activeSort) return

    this.setData({ activeSort: sort })
    this.loadProducts(true)
  },

  /**
   * 搜索输入（防抖）。
   * 不做「输入即请求」：中文输入法下每敲一个字母都会触发 input，
   * 那样一次搜索能打出十几个云函数调用。
   */
  onSearchInput(e) {
    const keyword = e.detail.value || ''
    this.setData({ keyword })

    if (this.searchTimer) clearTimeout(this.searchTimer)
    this.searchTimer = setTimeout(() => {
      this.loadProducts(true)
    }, SEARCH_DEBOUNCE)
  },

  /** 键盘「搜索」键：跳过防抖，立即查 */
  onSearchConfirm() {
    if (this.searchTimer) clearTimeout(this.searchTimer)
    this.loadProducts(true)
  },

  /** 清空关键词 */
  onClearKeyword() {
    if (this.searchTimer) clearTimeout(this.searchTimer)
    this.setData({ keyword: '' })
    this.loadProducts(true)
  },

  /**
   * 加载商品列表
   * @param {boolean} reset true 表示重置到第一页
   * @param {Function} done 加载结束回调
   */
  loadProducts(reset, done) {
    const finish = () => {
      if (typeof done === 'function') done()
    }

    if (!reset && (this.data.loading || !this.data.hasMore)) {
      finish()
      return
    }

    const page = reset ? 1 : this.data.page + 1

    /*
      请求序号：搜索/debounce/切分类都可能让多个请求同时在飞，
      晚到的旧响应会把新结果覆盖掉（例如搜「苹果」却显示「西红柿」的结果）。
      每次请求带一个自增序号，回调里发现不是最新一次就直接丢弃。
    */
    const seq = (this._seq || 0) + 1
    this._seq = seq

    this.setData({ loading: true, error: '' })

    wx.cloud.callFunction({
      name: 'getProducts',
      data: {
        category: this.data.activeCategory,
        keyword: this.data.keyword.trim(),
        sort: this.data.activeSort,
        page,
        pageSize: PAGE_SIZE
      },
      success: (res) => {
        if (seq !== this._seq) return // 过期响应，丢弃

        const result = res.result || {}
        if (result.code !== 0) {
          this.setData({ loading: false, error: result.msg || '加载失败' })
          return
        }

        const list = (result.list || []).map((item) => ({
          ...item,
          priceText: formatPrice(item.price),
          cover: (item.images && item.images[0]) || '',
          // 库存 0 或字段缺失：标记售罄。列表里仍然展示（用户可能想看看），
          // 但卡片上给角标，详情页会禁用加购/购买按钮。
          soldOut: (Number(item.stock) || 0) <= 0
        }))

        this.setData({
          products: reset ? list : this.data.products.concat(list),
          page,
          hasMore: !!result.hasMore,
          loading: false
        })
      },
      fail: (err) => {
        if (seq !== this._seq) return
        console.error('[FreshBuy] 获取商品列表失败', err)
        this.setData({ loading: false, error: '网络异常，请稍后重试' })
      },
      complete: finish
    })
  },

  /** 进入商品详情 */
  onProductTap(e) {
    const id = e.currentTarget.dataset.id
    wx.navigateTo({ url: `/sub-buyer/pages/detail/detail?id=${id}` })
  },

  /** 进入购物车 */
  onCartTap() {
    wx.navigateTo({ url: '/sub-buyer/pages/cart/cart' })
  }
}))
