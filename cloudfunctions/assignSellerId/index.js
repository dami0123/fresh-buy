// cloudfunctions/assignSellerId —— 开发期批量脚本：统一改写商品归属
//
// 功能：把 products 集合里**所有**商品的 sellerId 统一设为下面的固定值（新增 / 覆盖都算）。
// 用途：`createOrder` 要求商品必须有 sellerId（推导不出就拒单），所以库里还归户不了的
//       商品必须先用本函数补齐，否则那些商品在买家端会下不了单。
//
// ⚠️ 开发期脚本，上线前随本函数一起删除。
//
// 只读写 products 一个集合：不碰 orders，也不碰 users。
// 因此这里**无法**校验目标值是否真实存在（校验要查 users）—— 那个检查
// seedProducts 的 bindAllSellerId 里有，本函数按需求刻意不做。
//
// ---------------------------------------------------------------------------
// ⚠️ 这个值必须是**商家的 users._id**，不是微信 openid
// ---------------------------------------------------------------------------
// 归属键的口径是 users._id（不用 openid，因为 openid 会随登录在账号之间转移）。
// 链路上比较它的地方：
//   createOrder     把商品的 sellerId 原样继承给 orders.sellerId；
//   getSellerOrders 用调用者自己的 users._id 过滤本店订单（列表与单条都是）；
//   shipOrder       用调用者自己的 users._id 做严格相等校验，决定能否发货。
//
// 若这里写成了 openid，后果是**静默**的（不报错，只是全线查不到）：
//   商品归到一个不等于任何账号 _id 的值上 → createOrder 抄进 orders.sellerId
//   → getSellerOrders 一条都匹配不上，商家看到**空列表**；
//   shipOrder 的严格相等校验也会拒绝发货，订单永远卡在待发货。
// 症状与「没绑定」几乎一样，很难反查，所以务必确认值的来源：
//   云控制台 → users 集合 → 目标商家那条记录 → 复制它的 **_id**（不是 openid 字段）。
// ---------------------------------------------------------------------------
const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const _ = db.command
const products = db.collection('products')

/*
  users 只用来做**写前自检**（确认 TARGET_SELLER_ID 是真实存在的账号），
  全程只读、不写入 —— 本函数对 users 与 orders 没有任何写操作。
  加它的理由见下方 preflight 注释：本脚本最容易出错的地方就是常量写错，
  而写错的后果是静默的。
*/
const users = db.collection('users')

/**
 * 入口动作名。
 *
 * 接受两个名字：函数目录叫 assignSellerId，而调用方习惯用 bindAllSellerId
 * （seedProducts 里那个同名动作是它的近亲）。两个都认，省得因为叫错名字
 * 得到一个静默的空操作 —— 注意 **seedProducts 也注册了 bindAllSellerId**，
 * 两者的行为不同（那个默认只补无归属的、且会校验 openid 是否存在），
 * 调用时务必看清云函数名，别调错那一个。
 */
const ACTIONS = ['assignSellerId', 'bindAllSellerId']

/**
 * 统一的商品归属值 —— 商家 test01 的 users._id。
 * 见文件顶部警告：这里必须是 _id，不是 openid。
 *
 * ⚠️ 正确值是 **32 位、末尾连续 4 个 5**（…00115555）。请照抄，不要靠数。
 *
 * 这里出过一次事故，值得记下来：常量曾经写成 31 位、末尾只有 3 个 5
 * （…0011555），整批商品就被归到了一个**不存在**的 _id 上。少一位不会报错，
 * 只会让商家端全线查不到数据 —— 症状与「商品没绑归属」一模一样：
 * 控制台里肉眼看两个值完全一致，只有长度差 1。
 * 最后是靠「前 12 个字符能命中 61 条、整串等值匹配 0 条」才定位到是一个字符的差异。
 *
 * 所以这个值**只能**从 users 集合复制，且复制后务必核对长度（见下方常量）。
 */
const TARGET_SELLER_ID = 'df17f1cc6ab8ad460477c53a00115555'

/**
 * 目标值长度，随返回值一起给出来。
 *
 * 整个脚本的价值都压在这一串字符上，而实际故障正是**少一位**。把长度摆到
 * 返回值里，调用者一眼就能和 users._id 的长度对上；同时也供写前自检使用。
 */
const TARGET_SELLER_ID_LENGTH = TARGET_SELLER_ID.length

exports.main = async (event) => {
  const { action } = event || {}

  // 入口判断：动作名不对就不执行任何写操作。
  // 本函数会覆盖**全表**商品归属，误调的代价是一整批商品改错归属且不报错，
  // 所以宁可要求显式传参，也不做「不传就默认执行」这种便利。
  if (ACTIONS.indexOf(action) === -1) {
    return { code: -1, msg: `请传入 { action: "${ACTIONS[0]}" }` }
  }

  try {
    /*
      ---- 写前自检：目标值必须是 users 集合里真实存在的 _id ----
      只读 users，不写入。放在所有写操作之前，判定为「不存在」时直接返回，
      一个字段都不会改。

      为什么值得加：本脚本最容易出错的地方就是 TARGET_SELLER_ID 写错一位，
      而写错的后果是**静默**的 —— 不报错，只是整批商品归到一个不存在的 _id 上，
      商家端从此查不到任何商品，症状与「从没绑定过」一模一样。实际已经发生过
      一次（常量少了末尾一位），排查代价很高，所以宁可在写之前挡一道。

      判定用 where().count() 而不是 doc().get()：后者在记录不存在时会抛异常，
      与「网络失败」混在一起分不清；count 不存在时安安静静返回 0。

      自检本身失败（比如查询报错）**不阻断**改写 —— 它是护栏，不是前置依赖，
      不该因为它查询异常就让一次合法的批量更新跑不起来。此时 targetExists
      为 null，表示「未能确认」。
    */
    let targetExists = null
    try {
      targetExists = (await users.where({ _id: TARGET_SELLER_ID }).count()).total > 0
    } catch (err) {
      console.warn('[assignSellerId] 目标值自检未能完成（不阻断改写）', err)
    }

    if (targetExists === false) {
      return {
        code: -1,
        msg:
          `目标值 ${TARGET_SELLER_ID} 在 users 集合里不存在 —— 多半是复制时少了或多了字符。` +
          '请到「数据库 → users → 商家那条记录」重新复制它的 _id 后再试。本次未写入任何数据。',
        sellerId: TARGET_SELLER_ID,
        sellerIdLength: TARGET_SELLER_ID_LENGTH,
        targetExists
      }
    }

    const now = new Date()

    /*
      匹配全部文档的条件。用 `_id 存在` 而不是传一个空的 where ——
      空条件的行为依赖 SDK 实现，写明确的条件更稳妥。
      （与 seedProducts 的 bindAllSellerId 用同一种写法。）
    */
    const everyDoc = { _id: _.exists(true) }

    /*
      ---- 更新前的分布统计（只读 products）----
      分三档，用来让这次批量操作**自带校验**：
        alreadyTarget    本来就是这个值的（无需改动）
        emptyBefore      值为空串 / 字段不存在的（本次要补的就是它们）
        reassignedFromOther = total - 上面两项，即原本属于**另一个**值
                          （另一个商家 _id，或改造前留下的 openid）的，
                          本次会被强行改写。这个数字不是 0 就意味着有商品换了归属，
                          属于预期内的覆盖，但值得看一眼确认没绑错。
    */
    const total = (await products.count()).total
    const alreadyTarget = (await products.where({ sellerId: TARGET_SELLER_ID }).count()).total
    const emptyBefore = (await products.where(
      _.or([{ sellerId: '' }, { sellerId: _.exists(false) }])
    ).count()).total
    const reassignedFromOther = total - alreadyTarget - emptyBefore

    /*
      服务端批量更新：云函数内 where().update() 会更新**所有**匹配的文档
      （前端不行，前端只能按 _id 逐条改）。一条请求改完，不受单次 get 默认
      100 条上限影响 —— 这也是不在这里做「分页查 _id 再逐条写」的原因：
      逐条写要自己处理分页边界，而批量写在服务端一次到底。
    */
    const updateRes = await products.where(everyDoc).update({
      data: { sellerId: TARGET_SELLER_ID, updateTime: now }
    })
    const updated = (updateRes.stats && updateRes.stats.updated) || 0

    // 更新后复查一遍：条数对不上说明没改全，必须在返回值里说出来，
    // 不能只报一个 updated 让调用者以为万事大吉
    const boundAfter = (await products.where({ sellerId: TARGET_SELLER_ID }).count()).total
    const fullyApplied = boundAfter === total

    return {
      code: 0,
      msg: fullyApplied
        ? `已将 ${updated} 条商品的 sellerId 统一设为 ${TARGET_SELLER_ID}，覆盖全部 ${total} 条商品`
        : `已更新 ${updated} 条，但复查发现归属该值的商品为 ${boundAfter} 条、总数 ${total} 条，两者不一致，请重跑一次`,
      updated, // 本次成功更新的商品数量
      total, // products 集合总条数
      sellerId: TARGET_SELLER_ID, // 回显写入值，便于与预期比对
      sellerIdLength: TARGET_SELLER_ID_LENGTH, // 应与 users._id 的长度一致（test01 为 32）
      targetExists, // true 已确认存在；null 表示自检未能完成（不阻断）
      alreadyTarget,
      emptyBefore,
      reassignedFromOther,
      boundAfter,
      fullyApplied
    }
  } catch (err) {
    console.error('[assignSellerId] 批量更新商品归属失败', err)
    return { code: -1, msg: '批量更新失败，请稍后重试' }
  }
}
