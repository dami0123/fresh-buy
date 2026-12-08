// sub-seller/pages/product-manage/product-manage.js —— 商品管理
//
// 本次改造：
//   - 搜索（名称）+ 分类筛选：商品多了不至于一页页翻；
//   - 批量上下架：多选后一次提交；
//   - 每张卡片可进「编辑」（product-edit）与「删除」（软删除）；
//   - 列表走 getSellerProducts（服务端已做归属过滤、软删除过滤、分页）。
//
// 写操作一律走云函数（CLAUDE.md「前端开发规范」）：上下架 / 改库存 / 批量 / 删除。
const { formatPrice } = require('../../../utils/format')
const { ROLE } = require('../../../utils/constant')
const { guardPage } = require('../../../utils/auth')

const PAGE_SIZE = 10

/** 分类读取失败时的兜底（与商品编辑页一致） */
const FALLBACK_CATEGORIES = [
  { key: 'vegetable', name: '蔬菜' },
  { key: 'fruit', name: '水果' },
  { key: 'meat', name: '肉禽蛋' },
  { key: 'seafood', name: '水产' }
]

/** 搜索防抖：输入停顿后再查 */
const SEARCH_DEBOUNCE = 400

Page(guardPage(ROLE.SELLER, {
  data: {
    products: [],
    page: 1,
    hasMore: true,
    loading: false,
    refreshing: false,
    error: '',

    keyword: '',
    categories: [{ key: '', name: '全部' }],
    activeCategory: '',

    batchMode: false,
    selectedIds: [],
    updating: false
  },

  onLoad() {
    this.loadCategories()
    this.loadProducts(true)
  },

  onUnload() {
    if (this.searchTimer) clearTimeout(this.searchTimer)
  },

  /** 返回本页时刷新：从商品编辑页回来，名称/价格/库存可能都变了 */
  onShow() {
    if (this.hasLoadedOnce) {
      this.loadProducts(true)
    }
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

  /** 分类筛选用的 chips（分类读不到就用内置 4 个） */
  loadCategories() {
    wx.cloud.callFunction({
      name: 'getCategories',
      data: { includeDisabled: false },
      success: (res) => {
        const result = res.result || {}
        let list = (result.list || [])
          .filter((item) => item.key && item.name)
          .map((item) => ({ key: item.key, name: item.name }))

        if (!list.length) list = FALLBACK_CATEGORIES.slice()
        this.setData({ categories: [{ key: '', name: '全部' }].concat(list) })
      },
      fail: (err) => {
        console.warn('[FreshBuy] 读取分类失败，使用内置分类', err)
        this.setData({ categories: [{ key: '', name: '全部' }].concat(FALLBACK_CATEGORIES) })
      }
    })
  },

  /** 关键词输入（防抖） */
  onSearchInput(e) {
    this.setData({ keyword: e.detail.value || '' })

    if (this.searchTimer) clearTimeout(this.searchTimer)
    this.searchTimer = setTimeout(() => this.loadProducts(true), SEARCH_DEBOUNCE)
  },

  onSearchConfirm() {
    if (this.searchTimer) clearTimeout(this.searchTimer)
    this.loadProducts(true)
  },

  onClearKeyword() {
    if (this.searchTimer) clearTimeout(this.searchTimer)
    this.setData({ keyword: '' })
    this.loadProducts(true)
  },

  /** 切换分类 */
  onCategoryTap(e) {
    const key = e.currentTarget.dataset.key
    if (key === this.data.activeCategory) return

    this.setData({ activeCategory: key })
    this.loadProducts(true)
  },

  /** 分页加载商品 */
  loadProducts(reset, done) {
    const finish = () => {
      if (typeof done === 'function') done()
    }

    if (!reset && (this.data.loading || !this.data.hasMore)) {
      finish()
      return
    }

    const page = reset ? 1 : this.data.page + 1

    // 请求序号：搜索/切分类可能让多个请求同时在飞，晚到的旧响应会覆盖新结果
    const seq = (this._seq || 0) + 1
    this._seq = seq

    this.setData({ loading: true, error: '' })

    wx.cloud.callFunction({
      name: 'getSellerProducts',
      data: {
        page,
        pageSize: PAGE_SIZE,
        keyword: this.data.keyword.trim(),
        category: this.data.activeCategory
      },
      success: (res) => {
        if (seq !== this._seq) return

        const result = res.result || {}
        if (result.code !== 0) {
          this.setData({ loading: false, error: result.msg || '加载失败' })
          return
        }

        const list = (result.list || []).map((item) => this.decorateProduct(item))

        this.setData({
          products: reset ? list : this.data.products.concat(list),
          page,
          hasMore: !!result.hasMore,
          loading: false
        })
        this.hasLoadedOnce = true
        finish()
      },
      fail: (err) => {
        if (seq !== this._seq) return
        console.error('[FreshBuy] 读取商品列表失败', err)
        this.setData({ loading: false, error: '网络异常，请稍后重试' })
        finish()
      }
    })
  },

  /** 补展示层字段：价格文案、封面、上下架、是否被批量选中 */
  decorateProduct(item) {
    const onSale = Number(item.status) === 1
    const selected = this.data.selectedIds.indexOf(item._id) !== -1

    return {
      ...item,
      priceText: formatPrice(item.price),
      cover: (item.images && item.images[0]) || '',
      onSale,
      selected
    }
  },

  /** 从已加载列表按 _id 取商品（改库存 / 上下架要回显名称与当前值） */
  findProduct(id) {
    const product = this.data.products.filter((item) => item._id === id)[0]
    if (!product) {
      wx.showToast({ title: '商品信息已变化，请下拉刷新后重试', icon: 'none' })
      return null
    }
    return product
  },

  /** 点卡片：批量模式下切换选中，否则进编辑页 */
  onProductTap(e) {
    const id = e.currentTarget.dataset.id

    if (this.data.batchMode) {
      this.toggleSelect(id)
      return
    }

    wx.navigateTo({
      url: `/sub-seller/pages/product-edit/product-edit?id=${id}`,
      fail: (err) => {
        console.error('[FreshBuy] 打开商品编辑失败', err)
        wx.showToast({ title: '页面跳转失败', icon: 'none' })
      }
    })
  },

  /** 新增商品 */
  onCreate() {
    wx.navigateTo({
      url: '/sub-seller/pages/product-edit/product-edit',
      fail: (err) => {
        console.error('[FreshBuy] 打开商品编辑失败', err)
        wx.showToast({ title: '页面跳转失败', icon: 'none' })
      }
    })
  },

  // ==================== 批量操作 ====================

  /** 进入 / 退出批量模式 */
  onToggleBatch() {
    const next = !this.data.batchMode
    this.setData({
      batchMode: next,
      selectedIds: [],
      products: this.data.products.map((item) => ({ ...item, selected: false }))
    })
  },

  toggleSelect(id) {
    const selectedIds = this.data.selectedIds.slice()
    const index = selectedIds.indexOf(id)

    if (index === -1) selectedIds.push(id)
    else selectedIds.splice(index, 1)

    this.setData({
      selectedIds,
      products: this.data.products.map((item) => ({
        ...item,
        selected: selectedIds.indexOf(item._id) !== -1
      }))
    })
  },

  /** 批量上下架 */
  onBatchStatus(e) {
    if (this.data.updating) return

    const status = Number(e.currentTarget.dataset.status)
    const productIds = this.data.selectedIds.slice()

    if (!productIds.length) {
      wx.showToast({ title: '请先选择商品', icon: 'none' })
      return
    }

    this.callUpdateProduct(
      { operation: 'batchSetStatus', productIds, status },
      status === 1 ? '批量上架' : '批量下架'
    )
  },

  // ==================== 单个商品操作 ====================

  /** 上架 / 下架 */
  onToggleSale(e) {
    const { id } = e.currentTarget.dataset
    const product = this.findProduct(id)
    if (!product) return

    wx.showModal({
      title: product.onSale ? '下架商品' : '上架商品',
      content: `确定要${product.onSale ? '下架' : '上架'}「${product.name}」吗？`,
      confirmText: '确定',
      cancelText: '取消',
      success: (res) => {
        if (!res || !res.confirm) return
        this.callUpdateProduct({ productId: id, operation: 'toggleSale' })
      }
    })
  },

  /** 修改库存 */
  onEditStock(e) {
    const { id } = e.currentTarget.dataset
    const product = this.findProduct(id)
    if (!product) return

    wx.showModal({
      title: '修改库存',
      editable: true,
      placeholderText: `当前库存 ${product.stock}，请输入新的库存数量`,
      confirmText: '确定',
      cancelText: '取消',
      success: (res) => {
        if (!res || !res.confirm) return

        const raw = String(res.content == null ? '' : res.content).trim()
        if (!raw) {
          wx.showToast({ title: '请输入库存数量', icon: 'none' })
          return
        }

        const stockNum = Number(raw)
        if (!isFinite(stockNum) || stockNum < 0 || Math.floor(stockNum) !== stockNum) {
          wx.showToast({ title: '库存必须是不小于 0 的整数', icon: 'none' })
          return
        }

        this.callUpdateProduct({ productId: id, operation: 'editStock', stockNum })
      }
    })
  },

  /** 编辑商品信息 */
  onEdit(e) {
    const { id } = e.currentTarget.dataset
    wx.navigateTo({
      url: `/sub-seller/pages/product-edit/product-edit?id=${id}`,
      fail: (err) => {
        console.error('[FreshBuy] 打开商品编辑失败', err)
        wx.showToast({ title: '页面跳转失败', icon: 'none' })
      }
    })
  },

  /** 删除（软删除） */
  onRemove(e) {
    const { id } = e.currentTarget.dataset
    const product = this.findProduct(id)
    if (!product) return

    wx.showModal({
      title: '删除商品',
      content: `删除后买家端不再显示「${product.name}」，已产生的订单不受影响。确定删除吗？`,
      confirmColor: '#e64340',
      success: (res) => {
        if (!res || !res.confirm) return
        this.callUpdateProduct({ productId: id, operation: 'remove' }, '删除商品')
      }
    })
  },

  /**
   * 调 updateProduct 的统一入口（上下架 / 改库存 / 批量 / 删除共用）。
   * 失败原因原样透出：并发冲突、越权、库存非法由云函数用 msg 区分。
   *
   * @param {Object} payload
   * @param {string} [label] 成功提示前缀
   */
  callUpdateProduct(payload, label) {
    if (this.data.updating) return

    this.setData({ updating: true })
    wx.showLoading({ title: '提交中…', mask: true })

    // 先关 loading 再弹提示：showLoading 与 showToast 共用一个浮层
    const finish = (after) => {
      wx.hideLoading()
      this.setData({ updating: false })
      if (typeof after === 'function') after()
    }

    wx.cloud.callFunction({
      name: 'updateProduct',
      data: payload,
      success: (res) => {
        const result = (res && res.result) || {}

        if (result.code !== 0) {
          finish(() => wx.showToast({ title: result.msg || '操作失败', icon: 'none' }))
          return
        }

        finish(() => wx.showToast({
          title: label ? `${label}成功` : (result.msg || '操作成功'),
          icon: 'none'
        }))

        // 以库为准：批量/删除后列表结构与选中态都会变，重新拉第一页最省事
        if (payload.operation === 'batchSetStatus' || payload.operation === 'remove') {
          this.setData({ batchMode: false, selectedIds: [] })
        }
        this.loadProducts(true)
      },
      fail: (err) => {
        finish(() => {
          console.error('[FreshBuy] 调用 updateProduct 失败', err)
          wx.showToast({ title: '网络异常，请稍后重试', icon: 'none' })
        })
      }
    })
  }
}))
