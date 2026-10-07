// sub-seller/pages/product-edit/product-edit.js —— 商品新增 / 编辑
// 【空骨架】由负责人预建，页面逻辑由同伴 B 填充。
// 本页职责：商品表单 + 图片上传（wx.cloud.uploadFile 传云存储，库中只存 fileID）。
// 提交调 createProduct / updateProduct 云函数（云函数内二次校验 role === 'seller'）。

// 身份守卫：本页只对商家开放，买家账号进来会被弹窗送回其首页（详见 utils/auth.js）。
const { ROLE } = require('../../../utils/constant')
const { guardPage } = require('../../../utils/auth')
Page(guardPage(ROLE.SELLER, {
  data: {},

  onLoad() {}
}))
