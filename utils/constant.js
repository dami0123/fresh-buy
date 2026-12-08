/**
 * 全局常量：双端共享的字面量定义，避免各处硬编码
 * 集合字段约定见 CLAUDE.md「数据库规范」
 */

/**
 * 云开发环境 ID（环境名 cloud1）
 * 切换环境（如日后做开发/正式环境分离）时只需改这一处。
 * 查看路径：云开发控制台 -> 设置 -> 权限设置 -> 环境 ID
 * 说明：env ID 是环境标识而非密钥，访问权限由 AppID 与成员权限决定，可安全提交到仓库。
 */
const ENV_ID = 'cloud1-d5gynlrhm38118b88'

/** 用户身份（users.role） */
const ROLE = {
  BUYER: 'buyer',
  SELLER: 'seller'
}

/**
 * 订单状态（orders.status）
 *
 * 2026-12 状态机重构：「商家发货后还要买家确认发货照片」这一环被取消，
 * 商家发货即进入「配送中」。因此：
 *   2 待确认发货 —— **已废弃**，不再写入。仅保留这个常量用于识别待迁移的老订单
 *                    （migrateOrderStatus 会把它们改成 3）。
 *   3 配送中     —— 由 shipOrder 直接写入（1 → 3）。
 * 买家在 3 只能「拒收」或「确认收货」；「货损售后」只能在 4 已完成发起。
 */
const ORDER_STATUS = {
  PENDING_SHIP: 1,         // 待发货
  PENDING_CONFIRM_SHIP: 2, // 已废弃（仅用于识别待迁移的老订单）
  DELIVERING: 3,           // 配送中（商家已发货）
  FINISHED: 4,             // 已完成（买家确认收货）
  AFTER_SALE: 5,           // 售后中
  CLOSED: 6                // 已关闭（退款 / 取消 / 拒收 / 超时）
}

/** 订单状态中文文案（2 保留一个「旧」字样，避免迁移前显示成「未知状态」） */
const ORDER_STATUS_TEXT = {
  1: '待发货',
  2: '待确认发货（旧）',
  3: '配送中',
  4: '已完成',
  5: '售后中',
  6: '已关闭'
}

/**
 * 订单关闭原因（orders.closeType）
 * 6「已关闭」有好几种成因，文案与后续处理（是否回补库存）都不同，
 * 所以每次关闭都必须写这个字段 —— 只靠 cancelReason 无法区分。
 */
const CLOSE_TYPE = {
  REFUND: 'refund',             // 售后成立、买家选退款
  REJECTED: 'rejected',         // 配送中买家拒收
  SELLER_CANCEL: 'seller_cancel', // 商家缺货取消
  BUYER_CANCEL: 'buyer_cancel',   // 买家主动取消（未发货）
  TIMEOUT: 'timeout'              // 超时未发货，系统关闭
}

/** 关闭原因文案（买家端 / 商家端共用） */
const CLOSE_TYPE_TEXT = {
  refund: '售后退款',
  rejected: '买家拒收',
  seller_cancel: '商家取消',
  buyer_cancel: '买家取消',
  timeout: '超时自动关闭'
}

/** 订单状态对应的标签色（供页面样式绑定） */
const ORDER_STATUS_THEME = {
  1: 'primary',
  2: 'warn',
  3: 'primary',
  4: 'done',
  5: 'danger',
  6: 'muted'
}

/** 登录页路径 */
const LOGIN_PATH = '/pages/login/login'

/** 双端首页路径，供身份路由跳转使用 */
const HOME_PATH = {
  buyer: '/sub-buyer/pages/home/home',
  seller: '/sub-seller/pages/dashboard/dashboard'
}

module.exports = {
  ENV_ID,
  ROLE,
  ORDER_STATUS,
  ORDER_STATUS_TEXT,
  ORDER_STATUS_THEME,
  CLOSE_TYPE,
  CLOSE_TYPE_TEXT,
  LOGIN_PATH,
  HOME_PATH
}
