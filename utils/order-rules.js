/**
 * utils/order-rules.js —— 订单状态相关的共用判定（双端可 require）
 *
 * 2026-12 状态机重构后，规则简化成：
 *   商家：只有「待发货」能发货；只有「待发货」能取消。
 *   买家：只有「配送中」能拒收 / 确认收货；只有「已完成」能发起货损售后。
 *
 * 为什么抽出来：这些判定原先在 order-manage / order-detail / ship 各写一份，
 * 注释里写着「两处必须同步改」。改一处漏一处就会造成
 * 「列表里能发货、详情里不能」这类问题。
 *
 * 这里只放**纯函数**（不碰 wx / 不碰数据库），两端与单元测试都能直接用。
 */

const { ORDER_STATUS } = require('./constant')

/**
 * 商家能否发货。
 * 只有 status=1 待发货：2 已废弃（商家发货即 3 配送中），3 之后不可能再发。
 * 另要求 sellerId 非空：空 sellerId 是商品还没带归属那个时期的老订单，
 * 它们会出现在列表里（getSellerOrders 的兼容项），但 shipOrder 严格拒绝。
 *
 * @param {Object} order
 * @return {boolean}
 */
function canShip(order) {
  if (!order || !order.sellerId) return false
  return Number(order.status) === ORDER_STATUS.PENDING_SHIP
}

/** 发货按钮文案：补发单再发一次时叫「再次发货」，普通单叫「发货」 */
function shipBtnText(order) {
  if (!order) return '发货'
  return Number(order.reshipCount) > 0 ? '再次发货' : '发货'
}

/** 商家能否取消订单（缺货 / 无法发货）：仅待发货 */
function canCancelBySeller(order) {
  if (!order || !order.sellerId) return false
  return Number(order.status) === ORDER_STATUS.PENDING_SHIP
}

/** 买家能否取消订单：商家发货前（status=1） */
function canCancelByBuyer(order) {
  if (!order) return false
  return Number(order.status) === ORDER_STATUS.PENDING_SHIP
}

/** 买家能否拒收：配送中（3） */
function canRejectByBuyer(order) {
  if (!order) return false
  return Number(order.status) === ORDER_STATUS.DELIVERING
}

/** 买家能否确认收货：配送中（3） */
function canConfirmReceipt(order) {
  if (!order) return false
  return Number(order.status) === ORDER_STATUS.DELIVERING
}

module.exports = {
  canShip,
  shipBtnText,
  canCancelBySeller,
  canCancelByBuyer,
  canRejectByBuyer,
  canConfirmReceipt
}
