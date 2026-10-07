// sub-seller/pages/return-handle/return-handle.js —— 售后查看
// 【空骨架】由负责人预建，页面逻辑由同伴 B 填充。
// 本页为**只读**页：展示退货照片与系统判定结果（return.aiResult / return.liable）。
// ⚠️ 责任判定由系统自动完成，商家不能改判，本页不得出现任何判定或退款按钮，
//    也不执行任何写操作。见 CLAUDE.md「售后判定约定」。

// 身份守卫：本页只对商家开放，买家账号进来会被弹窗送回其首页（详见 utils/auth.js）。
const { ROLE } = require('../../../utils/constant')
const { guardPage } = require('../../../utils/auth')
Page(guardPage(ROLE.SELLER, {
  data: {},

  onLoad() {}
}))
