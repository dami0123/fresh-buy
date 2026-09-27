// cloudfunctions/getSellerStats —— 商家端数据概览（只统计自己的数据）
//
// 为什么单独开一个函数、而不是复用 getSellerProducts / getSellerOrders 的 total：
//   1) 那两个函数的分页上限是 20 条，为了读三个整数要把最多 20 条文档传回小程序端；
//   2) 分四次调用拿到的不是同一时刻的快照，四个数字可能对不上；
//   3) dashboard 原本就是一次并发发起四个 count，这里只是把同一个模式搬到服务端，
//      顺带补上 sellerId 过滤 —— 这也是唯一一次网络往返。
//
// 归属过滤口径与 getSellerProducts / getSellerOrders 完全一致（含旧数据兼容），
// 否则会出现「概览说 12 件、列表只有 1 件」这种对不上的界面。
const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const _ = db.command
const users = db.collection('users')
const products = db.collection('products')
const orders = db.collection('orders')

/** 与 utils/constant.js 的 ORDER_STATUS 保持一致（云函数不能 require 小程序端的 utils） */
const STATUS_PENDING_SHIP = 1
const STATUS_FINISHED = 4

/**
 * 解析调用者的商家身份。
 *
 * sellerId 取 users._id 而不是 openid：openid 是「当前会话绑定」的，会被
 * loginByPwd / registerByPwd 改绑到别的微信号上，_id 才是稳定的账号标识。
 *
 * ⚠️ 本段在三个 getSeller* 云函数中必须保持一致（云函数目录相互独立，无法共享模块）。
 *
 * @returns {Promise<{ok: boolean, code?: number, msg?: string, sellerId?: string}>}
 */
async function resolveSeller(OPENID) {
  const userRes = await users.where({ openid: OPENID }).limit(1).get()
  const user = userRes.data[0]

  if (!user) {
    return { ok: false, code: -1, msg: '账号未登录，请重新进入小程序' }
  }
  if (user.role !== 'seller') {
    return { ok: false, code: -2, msg: '无权限操作，仅商家可查看' }
  }
  return { ok: true, sellerId: user._id }
}

/**
 * 归属过滤：自己的数据 + 改造前的旧数据。
 *
 * ⚠️ { sellerId: '' } **匹配不到字段不存在的记录**，必须用 _.exists(false)。
 * 12 条种子商品与改造前的订单都没有这个字段，少写一项概览数字就会比列表少。
 *
 * ⚠️ 字段级 _.or 里只能放**查询指令**，不能放裸值，所以要用 _.eq() 包一层。
 *
 * ⚠️ 每次查询都**新建**一个指令对象，不要在四个 count 之间复用同一个返回值 ——
 * 与 getMyOrders 里「分开写更不容易踩到复用查询的坑」是同一个理由。
 */
function sellerScope(sellerId) {
  return _.or([
    _.eq(sellerId),
    _.eq(''),
    _.exists(false)
  ])
}

exports.main = async () => {
  const { OPENID } = cloud.getWXContext()

  try {
    const seller = await resolveSeller(OPENID)
    if (!seller.ok) {
      return { code: seller.code, msg: seller.msg }
    }

    const mine = () => ({ sellerId: sellerScope(seller.sellerId) })

    // 四个 count 一次并发，保证四个数字来自同一时刻的近似快照
    const [productRes, orderRes, pendingRes, finishedRes] = await Promise.all([
      products.where(mine()).count(),
      orders.where(mine()).count(),
      orders.where({ ...mine(), status: STATUS_PENDING_SHIP }).count(),
      orders.where({ ...mine(), status: STATUS_FINISHED }).count()
    ])

    return {
      code: 0,
      productTotal: productRes.total,
      orderTotal: orderRes.total,
      pendingShipTotal: pendingRes.total,
      finishedTotal: finishedRes.total
    }
  } catch (err) {
    console.error('[getSellerStats] 统计失败', err)
    return { code: -1, msg: '数据加载失败，请稍后重试' }
  }
}
