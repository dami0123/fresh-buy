// sub-seller/components/bottom-nav/bottom-nav.js —— 商家端自定义底部导航
//
// 为什么是自定义组件而不是 app.json 里的 tabBar（与买家端同一个原因，见
// sub-buyer/components/bottom-nav/bottom-nav.js 的同类注释）：
//   1. 微信平台规定 tabBar 页面必须位于【主包】，而商家端 4 个 tab 页
//      （dashboard / order-manage / product-manage / seller-center）都在
//      sub-seller 分包里，写进 tabBar.list 编译期直接报错；
//   2. tabBar 只能配在 app.json，而 app.json 是 CLAUDE.md 划定的禁止区，
//      只有项目负责人能改。
// 自定义组件两处都绕开，且天然只作用于引用了它的商家页面，买家端完全不受影响。
//
// 用法：在页面 wxml 的最末尾加一行，current 传本页的 key
//   <bottom-nav current="home" />
// 并在页面 json 的 usingComponents 里注册
//   "bottom-nav": "/sub-seller/components/bottom-nav/bottom-nav"
//
// 四个 tab 与商家端页面一一对应（没有为 tab 之外的用途新建页面）：
//   home    → dashboard      本店商品网格（商家端首页，默认页）
//   order   → order-manage   订单管理（发货入口在这里）
//   product → product-manage 商品管理（上下架 / 改库存入口在这里）
//   center  → seller-center  个人中心（退出登录 / 换账号的唯一入口）
//
// ⚠️ key 是 home / order / product / center，**与页面名不完全同名**：
//    center 对应的是 seller-center 页。改 key 时必须同步改四处页面的
//    `<bottom-nav current="..." />`，漏改的表现是「那个 tab 点不动
//    或者本页不高亮」，不会报错。
const ITEMS = [
  { key: 'home', text: '商品首页', icon: '🏪', url: '/sub-seller/pages/dashboard/dashboard' },
  { key: 'order', text: '订单管理', icon: '📋', url: '/sub-seller/pages/order-manage/order-manage' },
  { key: 'product', text: '商品管理', icon: '🏷️', url: '/sub-seller/pages/product-manage/product-manage' },
  { key: 'center', text: '个人中心', icon: '👤', url: '/sub-seller/pages/seller-center/seller-center' }
]

Component({
  properties: {
    // 当前页面的 key，与上面 ITEMS 的 key 对应，用于高亮
    current: {
      type: String,
      value: ''
    }
  },

  data: {
    items: ITEMS
  },

  methods: {
    onTap(e) {
      const key = e.currentTarget.dataset.key
      if (key === this.data.current) return

      const target = ITEMS.find((item) => item.key === key)
      if (!target) return

      /*
        用 redirectTo 而不是 navigateTo：底部导航是【同级切换】，
        不该把页面压进页面栈。否则「商品首页 → 订单管理 → 商品管理 → 个人中心」
        连点几次后，返回键要按好几下方能退出小程序。
        redirectTo 是替换当前页，页面栈始终只有一层，行为与真 tabBar 一致。

        这条不变量要成立，进入这四个 tab 页的入口也必须用 redirectTo：
        dashboard 的商品卡片与快捷入口、seller-center 的功能入口都遵守了
        这一点（见各自的注释）—— 若哪天改成 navigateTo，
        从商品管理再点「商品首页」就会得到 [dashboard, dashboard] 两层同页。
      */
      wx.redirectTo({
        url: target.url,
        fail: (err) => {
          console.error('[FreshBuy] 商家端底部导航跳转失败', target.url, err)
          wx.showToast({ title: '页面跳转失败，请稍后重试', icon: 'none' })
        }
      })
    }
  }
})
