// sub-seller/pages/product-manage/product-manage.js —— 商品上下架与库存
// 列表走 getSellerProducts 云函数：skip / limit 分页、商家身份校验与归属过滤
// 都在函数内完成，本页不再直查数据库。
//
// ⚠️ 不要改回 db.collection('products') 直查：那种写法没有任何归属过滤，
// 任何登录用户（含买家）打开本页都能看到全平台的商品。归属过滤
// （sellerId === 本店 users._id）与身份校验（role === 'seller'）都在云函数内，
// 前端绕不过去。
//
// 上下架与库存修改属于写操作，必须走云函数二次校验 ——
// 走 updateProduct 云函数（role === 'seller' 与 sellerId === 本店 users._id 的
// 校验都在函数内完成，前端绕不过去；库存为负、商品不属于本店一律被拒）。
// 本页只负责收集参数、给出反馈，判断与写入都不在这里。
const { formatPrice } = require('../../../utils/format')

// 身份守卫：本页只对商家开放，买家账号进来会被弹窗送回其首页（详见 utils/auth.js）。
const { ROLE } = require('../../../utils/constant')
const { guardPage } = require('../../../utils/auth')

const PAGE_SIZE = 10 // 与 getSellerProducts 的默认值一致，上限为 20

Page(guardPage(ROLE.SELLER, {
  data: {
    products: [],
    page: 1,
    hasMore: true,
    loading: false,
    refreshing: false,
    error: '',
    // 有一笔 updateProduct 正在飞：用来挡住连点。
    // 之所以不在 wxml 上给按钮加 disabled —— 那要改商品卡片的 wxml，
    // 而本次约定前端页面（wxml / wxss）保持原样不动。
    updating: false
  },

  onLoad() {
    this.loadProducts(true)
  },

  /**
   * 返回本页时刷新列表。
   * 从商品编辑页返回时商品信息可能已经变了，不刷新会看到旧数据。
   * 首次 onShow 紧跟 onLoad，靠 hasLoadedOnce 跳过，避免首屏请求两次。
   */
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

  /** 分页加载商品；reset 为 true 时回到第一页 */
  loadProducts(reset, done) {
    const page = reset ? 1 : this.data.page + 1
    this.setData({ loading: true, error: '' })

    wx.cloud.callFunction({
      name: 'getSellerProducts',
      data: { page, pageSize: PAGE_SIZE },
      success: (res) => {
        const result = res.result || {}

        if (result.code !== 0) {
          this.setData({ loading: false, error: result.msg || '加载失败' })
          return
        }

        const list = (result.list || []).map((item) => ({
          ...item,
          priceText: formatPrice(item.price),
          // 列表里只取首图作为封面，避免 WXML 中直接下标访问 undefined
          cover: (item.images && item.images[0]) || '',
          // status 已在 CLAUDE.md「数据库规范 → products」中约定：1 上架 / 0 下架
          onSale: Number(item.status) === 1
        }))

        this.setData({
          products: reset ? list : this.data.products.concat(list),
          page,
          hasMore: !!result.hasMore,
          loading: false
        })

        // 标记已加载过，onShow 据此决定是否需要刷新
        this.hasLoadedOnce = true
      },
      fail: (err) => {
        console.error('[FreshBuy] 读取商品列表失败', err)
        this.setData({ loading: false, error: '网络异常，请稍后重试' })
      },
      complete: () => {
        // 成功失败都要收起下拉刷新的动画
        if (typeof done === 'function') done()
      }
    })
  },

  /**
   * 从已加载的列表里按 _id 取商品。
   *
   * 为什么要查而不是直接用 dataset：本页 wxml 只传了 data-id（没传 stock / name），
   * 而改库存要在弹窗里回显当前库存、上下架要在确认框里显示商品名，
   * 这两样都得从列表里取。走 this.data.products 而不是再调一次云函数 ——
   * 列表就在手上，没必要为一句话多跑一趟网络。
   */
  findProduct(id) {
    const product = this.data.products.filter((item) => item._id === id)[0]
    if (!product) {
      // 正常点不到这里（按钮就在卡片上）。真出现说明列表与本条不同步，
      // 让用户下拉刷新并留下日志，好过用 undefined 去拼提示文案。
      console.error('[FreshBuy] 列表中找不到该商品，已中断操作', {
        productId: id,
        loadedCount: this.data.products.length
      })
      wx.showToast({ title: '商品信息已变化，请下拉刷新后重试', icon: 'none' })
      return null
    }
    return product
  },

  /**
   * 上架 / 下架。
   *
   * 先弹确认框再调云函数：这是会立刻影响买家端可见性的操作，
   * 误点一次的代价（商品从买家商城消失）比多一次确认大得多。
   * 确认框里带上商品名，避免在两列卡片里点串了行还不知道。
   *
   * 状态取反由 updateProduct 云函数按库里的 status 计算 ——
   * 前端算好再传会被「读到旧值」和并发覆盖坑到（两次点击都基于同一个旧值，
   * 结果只切一次），所以这里只传 operation，不传目标状态。
   */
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
        // 只认「确定」：success 在两种按钮上都会触发，靠 res.confirm 区分。
        // res 兜底判空，弹窗异常时不至于当成用户确认过而误改商品状态。
        if (!res || !res.confirm) return
        this.callUpdateProduct({ productId: id, operation: 'toggleSale' })
      }
    })
  },

  /**
   * 修改库存。
   *
   * 用 wx.showModal 的 editable 输入框收集新库存，而不是 wx.showActionSheet：
   * 库存是任意整数，「加一 / 减一」之类的固定选项满足不了。
   * 这条也是本次不改 wxml 的前提 —— 输入框由 API 提供，页面上不需要新增元素。
   *
   * 前端这一遍校验只为少跑一趟网络；真正的把关在 updateProduct 云函数内
   * （两端各存一份同样的规则：值必须是不小于 0 的整数）。改一处要同步另一处。
   */
  onEditStock(e) {
    const { id } = e.currentTarget.dataset
    const product = this.findProduct(id)
    if (!product) return

    wx.showModal({
      title: '修改库存',
      editable: true,
      // 把当前库存写进占位文案：商家才知道是从多少改到多少
      placeholderText: `当前库存 ${product.stock}，请输入新的库存数量`,
      confirmText: '确定',
      cancelText: '取消',
      success: (res) => {
        if (!res || !res.confirm) return

        const raw = String(res.content == null ? '' : res.content).trim()
        // 空输入单独判：Number('') === 0，直接放行会把「没填」当成「改成 0」，
        // 商品静默变成零库存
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

  /**
   * 调用 updateProduct 云函数（上下架与改库存共用）。
   *
   * 失败原因由云函数的 msg 原样透出，不在本页替换文案 ——
   * 「无权操作：该商品不属于当前商家」与「库存不能为负数」是两回事，
   * 靠云函数返回的文案区分，本地另写一套只会两边说法不一致。
   *
   * @param {{productId: string, operation: string, stockNum?: number}} payload
   */
  callUpdateProduct(payload) {
    if (this.data.updating) return
    this.setData({ updating: true })
    wx.showLoading({ title: '提交中…', mask: true })

    /*
      收尾统一走这里：必须**先关 loading 再弹提示** —— showLoading 与 showToast
      用的是同一个浮层，反过来（把 hideLoading 放在 complete 里）会把刚弹出的
      提示一起收走，用户看不到任何结果。order-detail / return-apply 记的是同一条规矩。
    */
    const finish = (after) => {
      wx.hideLoading()
      this.setData({ updating: false })
      if (typeof after === 'function') after()
    }

    console.log('[FreshBuy] 准备调用 updateProduct', payload)

    wx.cloud.callFunction({
      name: 'updateProduct',
      data: payload,
      success: (res) => {
        const result = (res && res.result) || {}
        // 措辞用「已返回」而非「调用成功」：这里只代表云函数回来了，
        // 业务成败要看 code，写「成功」会让扫日志的人误判。
        console.log('updateProduct 已返回', {
          payload,
          code: result.code,
          msg: result.msg,
          status: result.status,
          stock: result.stock,
          result
        })

        if (result.code !== 0) {
          finish(() => wx.showToast({ title: result.msg || '操作失败', icon: 'none' }))
          return
        }

        finish(() => wx.showToast({ title: result.msg || '操作成功', icon: 'success' }))

        /*
          重新拉第一页，不用本地改内存值。

          原因：本地只改得了这一个字段，而卡片上「已上架 / 已下架」标签与按钮文案
          都由 onSale 推导，得连着一起维护；一旦漏掉某处，页面就会显示成
          「已上架」却挂着「上架」按钮。以库为准最省事 —— 何况 updateProduct
          已经把写入后的 status / stock 回显了，真要乐观更新也该拿它来改，
          而不是自己算。
        */
        this.loadProducts(true)
      },
      fail: (err) => {
        finish(() => {
          console.error('[FreshBuy] 调用 updateProduct 失败', { payload, err })
          wx.showToast({ title: '网络异常，请稍后重试', icon: 'none' })
        })
      }
    })
  },

  /** 新增商品（空壳阶段仅提示） */
  onCreate() {
    wx.showToast({ title: '待接入新增商品页', icon: 'none' })
  }
}))
