// sub-seller/pages/product-edit/product-edit.js —— 商品新增 / 编辑
//
// 本次改造把原先的空骨架填成可用表单：
//   - 新增：调 createProduct（sellerId 由云端按调用者写入）
//   - 编辑：调 updateProduct 的 editInfo（名称/分类/价格/库存/图片/上下架）
//   - 删除：调 updateProduct 的 remove（软删除，已产生的订单不受影响）
//
// 图片走 wx.cloud.uploadFile 上传到云存储，库里只存 fileID（CLAUDE.md「图片处理」）。
// 表单字段的上限与云函数保持同一套口径：改这里要同步 createProduct / updateProduct。
const { ROLE } = require('../../../utils/constant')
const { guardPage } = require('../../../utils/auth')
const { toDisplayUrls } = require('../../utils/display')

const db = wx.cloud.database()

/** 最多 9 张，与云函数 MAX_IMAGES 一致 */
const MAX_IMAGES = 9

/** 分类读取失败时的兜底（与买家端首页一致） */
const FALLBACK_CATEGORIES = [
  { key: 'vegetable', name: '蔬菜' },
  { key: 'fruit', name: '水果' },
  { key: 'meat', name: '肉禽蛋' },
  { key: 'seafood', name: '水产' }
]

/** 允许作为云存储路径后缀的扩展名 */
const IMAGE_EXTS = ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp']

function guessExt(filePath) {
  const matched = String(filePath || '').match(/\.([a-zA-Z0-9]+)(?:[?#]|$)/)
  const ext = matched ? matched[1].toLowerCase() : ''
  return IMAGE_EXTS.indexOf(ext) !== -1 ? ext : 'jpg'
}

Page(guardPage(ROLE.SELLER, {
  data: {
    productId: '',
    isEdit: false,
    loading: false,
    error: '',

    categories: [],
    categoryNames: [],
    categoryIndex: 0,
    categoryName: '',

    // 表单：价格与库存用字符串，避免输入过程中被 Number 化掉小数点 / 前导 0
    form: {
      name: '',
      category: '',
      price: '',
      stock: '',
      images: [],   // 云存储 fileID（提交给云函数的就是它）
      status: 1
    },
    previews: [],   // 与 images 等长的展示地址

    maxImages: MAX_IMAGES,
    saving: false,
    uploading: false,
    formError: ''
  },

  onLoad(options) {
    const productId = (options && options.id) || ''
    this.setData({ productId, isEdit: !!productId })

    this.loadCategories().then(() => {
      if (productId) this.loadProduct(productId)
    })
  },

  /**
   * 读取分类。
   * includeDisabled: true —— 商品可能挂在已停用的分类下，编辑时得能显示出来。
   * 读取失败或为空时用内置 4 个分类兜底，保证新建商品不会被卡住。
   */
  loadCategories() {
    return new Promise((resolve) => {
      wx.cloud.callFunction({
        name: 'getCategories',
        data: { includeDisabled: true },
        success: (res) => {
          const result = res.result || {}
          let list = (result.list || [])
            .filter((item) => item.key && item.name)
            .map((item) => ({ key: item.key, name: item.name, enabled: item.enabled !== false }))

          if (!list.length) list = FALLBACK_CATEGORIES.slice()

          this.applyCategories(list)
          resolve(list)
        },
        fail: (err) => {
          console.warn('[FreshBuy] 读取分类失败，使用内置分类', err)
          this.applyCategories(FALLBACK_CATEGORIES.slice())
          resolve(FALLBACK_CATEGORIES)
        }
      })
    })
  },

  /** 把分类应用到 data，并尽量选中当前商品的分类 */
  applyCategories(list) {
    const form = this.data.form
    let index = list.findIndex((item) => item.key === form.category)
    if (index < 0) index = 0

    this.setData({
      categories: list,
      categoryNames: list.map((item) => item.name),
      categoryIndex: index,
      categoryName: list[index] ? list[index].name : '',
      'form.category': form.category || (list[index] ? list[index].key : '')
    })
  },

  /** 读取已有商品（读操作允许前端直查；写操作仍全部走云函数） */
  loadProduct(productId) {
    this.setData({ loading: true, error: '' })

    db.collection('products')
      .doc(productId)
      .get()
      .then((res) => {
        const product = res.data || {}
        const images = (Array.isArray(product.images) ? product.images : []).filter(Boolean)

        const index = this.data.categories.findIndex((item) => item.key === product.category)
        const safeIndex = index >= 0 ? index : 0

        this.setData({
          loading: false,
          form: {
            name: String(product.name || ''),
            category: String(product.category || ''),
            price: String(product.price == null ? '' : product.price),
            stock: String(product.stock == null ? '' : product.stock),
            images,
            status: Number(product.status) === 0 ? 0 : 1
          },
          categoryIndex: safeIndex,
          categoryName: this.data.categories[safeIndex] ? this.data.categories[safeIndex].name : ''
        })

        this.refreshPreviews()
      })
      .catch((err) => {
        console.error('[FreshBuy] 读取商品失败', err)
        this.setData({ loading: false, error: '商品不存在或已被删除' })
      })
  },

  /** 把 fileID 换成能显示的临时链接（失败时保留原值） */
  refreshPreviews() {
    const images = this.data.form.images || []
    if (!images.length) {
      this.setData({ previews: [] })
      return
    }

    toDisplayUrls(images).then((urls) => {
      this.setData({ previews: urls })
    })
  },

  /** 输入框通用处理：data-field 指明写回 form 的哪个字段 */
  onInput(e) {
    const field = e.currentTarget.dataset.field
    if (!field) return
    this.setData({ [`form.${field}`]: e.detail.value, formError: '' })
  },

  /** 分类选择 */
  onCategoryChange(e) {
    const index = Number(e.detail.value) || 0
    const target = this.data.categories[index]
    if (!target) return

    this.setData({
      categoryIndex: index,
      categoryName: target.name,
      'form.category': target.key,
      formError: ''
    })
  },

  /** 上下架开关 */
  onStatusChange(e) {
    this.setData({ 'form.status': e.detail.value ? 1 : 0 })
  },

  /** 去分类管理（新建分类后回来会重新拉一次分类） */
  onManageCategory() {
    wx.navigateTo({
      url: '/sub-seller/pages/category-manage/category-manage',
      fail: (err) => {
        console.error('[FreshBuy] 打开分类管理失败', err)
        wx.showToast({ title: '页面跳转失败', icon: 'none' })
      }
    })
  },

  onShow() {
    // 从分类管理返回：刷新分类列表（只刷列表，不动已填的表单）
    if (!this.hasLoadedOnce) {
      this.hasLoadedOnce = true
      return
    }

    this.loadCategories()
  },

  /**
   * 选择并上传商品图片。
   *
   * 先上传到云存储再落表单：这样表单里的 images 一直是可直接提交的 fileID，
   * 不会出现「本地临时路径被当成 fileID 存进库、之后图片全部打不开」。
   */
  onChooseImages() {
    if (this.data.uploading) return

    const remain = MAX_IMAGES - this.data.form.images.length
    if (remain <= 0) {
      wx.showToast({ title: `最多 ${MAX_IMAGES} 张`, icon: 'none' })
      return
    }

    wx.chooseMedia({
      count: remain,
      mediaType: ['image'],
      sourceType: ['camera', 'album'],
      sizeType: ['compressed'],
      success: (res) => {
        const paths = (res.tempFiles || [])
          .map((file) => file.tempFilePath)
          .filter(Boolean)
        if (!paths.length) return

        this.uploadImages(paths)
      },
      fail: (err) => {
        if (err && err.errMsg && err.errMsg.indexOf('cancel') !== -1) return
        console.error('[FreshBuy] 选取商品图片失败', err)
        wx.showToast({ title: '选取图片失败', icon: 'none' })
      }
    })
  },

  /** 逐张上传，返回 fileID 数组（失败整体中止，避免出现半套图片） */
  uploadImages(paths) {
    this.setData({ uploading: true })
    wx.showLoading({ title: '上传中…', mask: true })

    const uploaded = []
    const next = (index) => {
      if (index >= paths.length) return Promise.resolve()

      const filePath = paths[index]
      const cloudPath = `product/${Date.now()}_${index}_${Math.random().toString(36).slice(2, 8)}.${guessExt(filePath)}`

      return wx.cloud
        .uploadFile({ cloudPath, filePath })
        .then((res) => {
          if (res && res.fileID) uploaded.push(res.fileID)
          return next(index + 1)
        })
    }

    next(0)
      .then(() => {
        wx.hideLoading()
        this.setData({
          uploading: false,
          'form.images': this.data.form.images.concat(uploaded).slice(0, MAX_IMAGES)
        })
        this.refreshPreviews()
      })
      .catch((err) => {
        wx.hideLoading()
        console.error('[FreshBuy] 上传商品图片失败', err)
        this.setData({ uploading: false })
        wx.showToast({ title: '图片上传失败，请重试', icon: 'none' })
        // 已上传成功的仍然保留，避免用户重传
        if (uploaded.length) {
          this.setData({
            'form.images': this.data.form.images.concat(uploaded).slice(0, MAX_IMAGES)
          })
          this.refreshPreviews()
        }
      })
  },

  /** 删除某张图片（只从表单移除，不同步删云存储——避免误删其它商品复用的图） */
  onRemoveImage(e) {
    const index = Number(e.currentTarget.dataset.index)
    const images = this.data.form.images.slice()
    if (index < 0 || index >= images.length) return

    images.splice(index, 1)
    this.setData({ 'form.images': images })
    this.refreshPreviews()
  },

  onPreviewImage(e) {
    const index = Number(e.currentTarget.dataset.index)
    const urls = this.data.previews
    if (!urls.length) return
    wx.previewImage({ current: urls[index] || urls[0], urls })
  },

  /** 表单本地校验：只做尽早提示，真正的校验在云函数 */
  validate() {
    const form = this.data.form
    const name = String(form.name || '').trim()
    if (!name) return { ok: false, msg: '请填写商品名称' }
    if (name.length > 60) return { ok: false, msg: '商品名称不能超过 60 个字' }
    if (!form.category) return { ok: false, msg: '请选择商品分类' }

    const price = Number(form.price)
    if (!Number.isFinite(price) || price < 0) return { ok: false, msg: '请输入正确的商品价格' }

    const stock = Number(form.stock)
    if (!Number.isFinite(stock) || stock < 0 || Math.floor(stock) !== stock) {
      return { ok: false, msg: '库存必须是不小于 0 的整数' }
    }

    if (!form.images.length) return { ok: false, msg: '请至少上传一张商品图片' }

    return { ok: true, msg: '' }
  },

  /** 保存（新增 / 编辑） */
  onSave() {
    if (this.data.saving || this.data.uploading) return

    const check = this.validate()
    if (!check.ok) {
      this.setData({ formError: check.msg })
      return
    }

    const form = this.data.form
    const product = {
      name: String(form.name || '').trim(),
      category: form.category,
      price: Number(form.price),
      stock: Number(form.stock),
      images: form.images,
      status: form.status
    }

    this.setData({ saving: true, formError: '' })
    wx.showLoading({ title: '保存中…', mask: true })

    const finish = () => {
      wx.hideLoading()
      this.setData({ saving: false })
    }

    const isEdit = this.data.isEdit
    const payload = isEdit
      ? { name: 'updateProduct', data: { productId: this.data.productId, operation: 'editInfo', product } }
      : { name: 'createProduct', data: product }

    wx.cloud.callFunction({
      name: payload.name,
      data: payload.data,
      success: (res) => {
        const result = res.result || {}
        finish()

        if (result.code !== 0) {
          this.setData({ formError: result.msg || '保存失败' })
          return
        }

        wx.showToast({ title: result.msg || '已保存', icon: 'success' })
        // 返回商品管理页，那边 onShow 会重新拉列表
        setTimeout(() => {
          wx.navigateBack({
            fail: () => wx.redirectTo({ url: '/sub-seller/pages/product-manage/product-manage' })
          })
        }, 600)
      },
      fail: (err) => {
        finish()
        console.error('[FreshBuy] 保存商品失败', err)
        this.setData({ formError: '网络异常，请稍后重试' })
      }
    })
  },

  /** 删除商品（软删除） */
  onDelete() {
    if (this.data.saving) return

    wx.showModal({
      title: '删除商品',
      content: '删除后买家端将不再显示该商品，已产生的订单不受影响。确定删除吗？',
      confirmColor: '#e64340',
      success: (res) => {
        if (!res.confirm) return

        this.setData({ saving: true })
        wx.showLoading({ title: '删除中…', mask: true })

        const finish = () => {
          wx.hideLoading()
          this.setData({ saving: false })
        }

        wx.cloud.callFunction({
          name: 'updateProduct',
          data: { productId: this.data.productId, operation: 'remove' },
          success: (res2) => {
            const result = res2.result || {}
            finish()

            if (result.code !== 0) {
              wx.showToast({ title: result.msg || '删除失败', icon: 'none' })
              return
            }

            wx.showToast({ title: '已删除', icon: 'success' })
            setTimeout(() => {
              wx.navigateBack({
                fail: () => wx.redirectTo({ url: '/sub-seller/pages/product-manage/product-manage' })
              })
            }, 600)
          },
          fail: (err) => {
            finish()
            console.error('[FreshBuy] 删除商品失败', err)
            wx.showToast({ title: '网络异常，请稍后重试', icon: 'none' })
          }
        })
      }
    })
  }
}))
