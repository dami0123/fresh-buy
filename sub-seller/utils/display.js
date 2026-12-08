/**
 * sub-seller/utils/display.js —— 商家端展示层工具（薄封装）
 *
 * 实现已统一到主包 utils/display.js：
 *   - 分包可以引用主包资源，但两个分包之间不能互相 require；
 *   - 之前买家端与商家端各维护一份，改动只能靠注释约束同步，容易漂移。
 *
 * 这里保留同名导出，是为了让页面里的 `require('../../utils/display')` 不必改路径。
 * 额外导出 buildShipHistory：商家订单详情要按轮次展示历史发货照片。
 */
module.exports = require('../../utils/display')
