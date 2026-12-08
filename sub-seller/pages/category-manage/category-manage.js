// sub-seller/pages/category-manage/category-manage.js —— 商品分类管理
//
// 分类是买家首页筛选与商品表单的取数来源。此前只能去云控制台改，
// 本页把「新增 / 编辑 / 停用」搬到端内，走 manageCategory 云函数（权限与校验都在云端）。
//
// ⚠️ key 是业务主键（products.category 存的就是它），**创建后不可修改**：
// 改 key 会让存量商品失去分类归属，表现为买家端按分类筛不到商品。
// 所以编辑时 key 只读展示。
const { ROLE } = require('../../../utils/constant')
const { guardPage } = require('../../../utils/auth')

/** key 规则与云函数保持同一套口径 */
const KEY_RE = /^[a-z][a-z0-9_]{1,19}$/

const EMPTY_FORM = {
  categoryId: '',
  key: '',
  name: '',
  sort: '0',
  enabled: true
}

Page(guardPage(ROLE.SELLER, {
  data: {
    categories: [],
    loading: true,
    error: '',
    // categories 集合还没建：列表为空的真实原因，需要提示去控制台建集合
    missingCollection: false,

    formVisible: false,
    editing: false,
    form: { ...EMPTY_FORM },
    formError: '',
    saving: false
  },

  onLoad() {
    this.loadList()
  },

  onShow() {
    // 从商品编辑页返回时不必刷新（本页没有外部改动来源），
    // 但下拉刷新与增删改后会主动重拉
  },

  onPullDownRefresh() {
    this.loadList(() => wx.stopPullDownRefresh())
  },

  loadList(done) {
    const finish = () => {
      if (typeof done === 'function') done()
    }

    this.setData({ loading: true, error: '' })

    wx.cloud.callFunction({
      name: 'manageCategory',
      data: { action: 'list' },
      success: (res) => {
        const result = res.result || {}
        if (result.code !== 0) {
          this.setData({ loading: false, error: result.msg || '读取分类失败' })
          return
        }
        this.setData({
          categories: result.list || [],
          loading: false,
          missingCollection: result.missingCollection === true
        })
      },
      fail: (err) => {
        console.error('[FreshBuy] 读取分类失败', err)
        this.setData({ loading: false, error: '网络异常，请稍后重试' })
      },
      complete: finish
    })
  },

  /** 新增 */
  onAdd() {
    this.setData({
      formVisible: true,
      editing: false,
      form: { ...EMPTY_FORM },
      formError: ''
    })
  },

  /** 编辑（key 只读） */
  onEdit(e) {
    const id = e.currentTarget.dataset.id
    const target = this.data.categories.filter((item) => item._id === id)[0]
    if (!target) return

    this.setData({
      formVisible: true,
      editing: true,
      form: {
        categoryId: target._id,
        key: target.key,
        name: target.name,
        sort: String(target.sort || 0),
        enabled: target.enabled !== false
      },
      formError: ''
    })
  },

  onCancelForm() {
    this.setData({ formVisible: false, formError: '', saving: false })
  },

  onInput(e) {
    const field = e.currentTarget.dataset.field
    if (!field) return
    this.setData({ [`form.${field}`]: e.detail.value, formError: '' })
  },

  onEnabledChange(e) {
    this.setData({ 'form.enabled': !!e.detail.value })
  },

  /** 本地校验：key / 名称 / 排序 */
  validate() {
    const form = this.data.form

    if (!this.data.editing) {
      const key = String(form.key || '').trim().toLowerCase()
      if (!KEY_RE.test(key)) {
        return { ok: false, msg: '分类标识需为 2-20 位小写字母/数字/下划线，且以字母开头' }
      }
    }

    const name = String(form.name || '').trim()
    if (!name) return { ok: false, msg: '请填写分类名称' }
    if (name.length > 20) return { ok: false, msg: '分类名称不能超过 20 个字' }

    const sort = Number(form.sort)
    if (!Number.isFinite(sort) || sort < 0 || Math.floor(sort) !== sort) {
      return { ok: false, msg: '排序需为不小于 0 的整数' }
    }

    return { ok: true, msg: '' }
  },

  onSave() {
    if (this.data.saving) return

    const check = this.validate()
    if (!check.ok) {
      this.setData({ formError: check.msg })
      return
    }

    const form = this.data.form
    const category = {
      key: String(form.key || '').trim().toLowerCase(),
      name: String(form.name || '').trim(),
      sort: Number(form.sort),
      enabled: form.enabled !== false
    }

    this.setData({ saving: true, formError: '' })
    wx.showLoading({ title: '保存中…', mask: true })

    const finish = () => {
      wx.hideLoading()
      this.setData({ saving: false })
    }

    wx.cloud.callFunction({
      name: 'manageCategory',
      data: {
        action: 'save',
        categoryId: this.data.editing ? form.categoryId : '',
        category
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
        console.error('[FreshBuy] 保存分类失败', err)
        this.setData({ formError: '网络异常，请稍后重试' })
      }
    })
  },

  /**
   * 停用分类（软删除）。
   * 不硬删：存量商品的 category 会指向一个不存在的 key，买家端按分类就筛不到它们了。
   */
  onRemove(e) {
    const id = e.currentTarget.dataset.id
    const target = this.data.categories.filter((item) => item._id === id)[0]
    if (!target) return

    wx.showModal({
      title: '停用分类',
      content: `停用后买家端不再显示「${target.name}」，已使用该分类的商品不受影响。确定停用吗？`,
      confirmColor: '#e64340',
      success: (res) => {
        if (!res.confirm) return

        wx.showLoading({ title: '处理中…', mask: true })
        wx.cloud.callFunction({
          name: 'manageCategory',
          data: { action: 'remove', categoryId: id },
          success: (res2) => {
            wx.hideLoading()
            const result = res2.result || {}
            if (result.code !== 0) {
              wx.showToast({ title: result.msg || '操作失败', icon: 'none' })
              return
            }
            wx.showToast({ title: '已停用', icon: 'success' })
            this.loadList()
          },
          fail: (err) => {
            wx.hideLoading()
            console.error('[FreshBuy] 停用分类失败', err)
            wx.showToast({ title: '网络异常，请稍后重试', icon: 'none' })
          }
        })
      }
    })
  }
}))
