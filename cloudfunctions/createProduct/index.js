// cloudfunctions/createProduct —— 商家新增商品
//
// 为什么必须有这个云函数：CLAUDE.md「前端开发规范 → API调用」规定所有写操作
// （增删改）必须走云函数，禁止前端直接调数据库 add/update。商品入库尤其如此 ——
// 商品上的 sellerId 决定这笔商品产生的订单归谁，前端能写它就等于能伪造归属。
//
// 本函数的两条硬性要求：
//   1. sellerId 一律取**登录账号的 users._id**，**不接受前端传入**。
//      openid 只用来把请求定位到当前账号，不做归属键（见下方说明）。
//      createOrder 会把这个值原样继承给 orders.sellerId，商家端（getSellerOrders）
//      与 shipOrder 再按它过滤/校验 —— 归属链的源头就在这里，被伪造的话整条链都失效。
//   2. 调用者身份以 users 集合里的 role 为准，不信任前端传来的 role
//      （见 CLAUDE.md「越权校验约定」）。
//
// 归属键用 users._id 而不是 openid：openid 会被账号密码登录的 bindOpenid
// 在账号之间转移（一个微信身份只有一个 openid），拿它当归属键，同一台设备
// 换个账号登录就能看到上一个账号的数据。_id 是账号的稳定标识，不随登录变化。
//
// ⚠️ 前置说明：sub-seller/pages/product-edit 目前还是【空骨架】，没有表单、
//    也没有调用本函数，所以这个云函数暂时没有前端入口。
//    当前只能在开发者工具的「云函数 → 云端测试」里手工传参调用（见文件末尾示例）。
//    页面表单由同伴 B 填充后即可直接对接，无需改动本函数。
const cloud = require('wx-server-sdk')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })

const db = cloud.database()
const products = db.collection('products')
const users = db.collection('users')

/** 字段长度 / 取值上限，防止把整段文本或异常数字写进库 */
const MAX_NAME_LENGTH = 60
const MAX_PRICE = 1000000
const MAX_STOCK = 999999
const MAX_IMAGES = 9

/** status：1 上架 / 0 下架，缺省为上架 */
const VALID_STATUS = [0, 1]

/**
 * 归一成去空白的字符串。
 * 前端传 null / undefined / 数字都统一成字符串，避免库里出现混合类型 ——
 * 商品名在 getProducts 的排序、createOrder 的报错文案里都会直接拼接展示。
 */
function toText(value) {
  return String(value == null ? '' : value).trim()
}

/**
 * 校验并规整前端提交的商品字段。
 *
 * 与 createOrder 的校验口径对齐（那边按 price / stock / status 计算与判库存），
 * 这里漏校验的字段会在下单时才暴露，所以两边要一起看。
 *
 * @return {{ok: boolean, msg: string, data: Object|null}}
 */
function normalizeProduct(input) {
  const name = toText(input.name)
  if (!name) {
    return { ok: false, msg: '请填写商品名称', data: null }
  }
  if (name.length > MAX_NAME_LENGTH) {
    return { ok: false, msg: `商品名称不能超过 ${MAX_NAME_LENGTH} 个字`, data: null }
  }

  const category = toText(input.category)
  if (!category) {
    return { ok: false, msg: '请选择商品分类', data: null }
  }

  const price = Number(input.price)
  if (!Number.isFinite(price) || price < 0) {
    return { ok: false, msg: '请输入正确的商品价格', data: null }
  }
  if (price > MAX_PRICE) {
    return { ok: false, msg: '商品价格超出允许范围', data: null }
  }

  // 库存取整：小数库存会让 createOrder 的「剩余 N 件」和扣减都出现半件
  const stock = Math.floor(Number(input.stock))
  if (!Number.isFinite(stock) || stock < 0) {
    return { ok: false, msg: '请输入正确的商品库存', data: null }
  }
  if (stock > MAX_STOCK) {
    return { ok: false, msg: '商品库存超出允许范围', data: null }
  }

  /*
    图片：库中只存 fileID（CLAUDE.md「图片处理」），前端应先用
    wx.cloud.uploadFile 上传再传 fileID 数组过来。
    这里逐项去空白并丢掉空串，避免出现 ['', 'xxx'] 这种首位为空的数组 ——
    createOrder 取的是 images[0]，首位为空会让订单里没有商品图。
  */
  const rawImages = Array.isArray(input.images) ? input.images : []
  const images = rawImages.map(toText).filter(Boolean)
  if (images.length === 0) {
    return { ok: false, msg: '请至少上传一张商品图片', data: null }
  }
  if (images.length > MAX_IMAGES) {
    return { ok: false, msg: `最多上传 ${MAX_IMAGES} 张商品图片`, data: null }
  }

  // 缺省上架：不传 status 时按 1 处理，与 seedProducts 造的测试数据一致
  const rawStatus = input.status == null ? 1 : Number(input.status)
  if (VALID_STATUS.indexOf(rawStatus) === -1) {
    return { ok: false, msg: '商品状态只能是 1（上架）或 0（下架）', data: null }
  }

  return {
    ok: true,
    msg: '',
    data: { name, category, price, stock, images, status: rawStatus }
  }
}

exports.main = async (event = {}) => {
  const { OPENID } = cloud.getWXContext()

  if (!OPENID) {
    return { code: -1, msg: '身份获取失败，请重新登录' }
  }

  const check = normalizeProduct(event)
  if (!check.ok) {
    return { code: -1, msg: check.msg }
  }

  try {
    // ---- 权限校验：role 以数据库为准，绝不信任前端传入 ----
    const userRes = await users.where({ openid: OPENID }).limit(1).get()
    const user = userRes.data[0]
    if (!user) {
      return { code: -2, msg: '用户不存在，请先进入小程序完成一次登录' }
    }
    if (user.role !== 'seller') {
      return { code: -2, msg: '无权限：仅商家可上架商品' }
    }

    /*
      归属键 = 这个账号的 users._id。

      openid 只在上一步用一次：把请求定位到「当前登录的是哪个账号」。
      之后就换成 _id —— 它才是账号的稳定标识。
    */
    const sellerUserId = user._id

    const now = new Date()
    const addRes = await products.add({
      data: {
        name: check.data.name,
        category: check.data.category,
        price: check.data.price,
        stock: check.data.stock,
        images: check.data.images,
        /*
          ---- 归属链的源头，这一行错了整条链都断 ----
          商品归属只认服务端按调用者身份查出的 users._id，
          event 里带什么 sellerId 都忽略。

          ⚠️ 口径必须是 _id，不是 openid：写入方（本函数 / seedProducts /
          assignSellerId）与读取方（getSellerOrders / shipOrder）必须一致。
          写成 openid 的后果是**静默**的 —— 商品归到一个不等于任何账号 _id 的
          值上，createOrder 照抄进订单，商家端一条都查不到，也不报错。
        */
        sellerId: sellerUserId,
        status: check.data.status,
        // 软删除标记：updateProduct 的 remove 会把它置 true；新商品显式写 false，
        // 让「deleted != true」的查询对老数据（无该字段）与新数据口径一致
        deleted: false,
        // getProducts 按 createTime 倒序排，新商品要排在最前面
        createTime: now,
        updateTime: now
      }
    })

    return {
      code: 0,
      msg: '商品已保存',
      productId: addRes._id,
      sellerId: sellerUserId // 回显写入的归属键（users._id），便于与库中记录比对
    }
  } catch (err) {
    console.error('[createProduct] 新增商品失败', err)
    return { code: -1, msg: '保存失败，请稍后重试' }
  }
}

/*
  云端测试入参示例（开发者工具 → 云函数 → createProduct → 云端测试）：

  {
    "name": "测试商品",
    "category": "vegetable",
    "price": 9.9,
    "stock": 10,
    "images": ["cloud://你的环境ID.xxxx/products/test.jpg"],
    "status": 1
  }

  注意 sellerId 不要传、也不该传：它由本函数按调用者身份写入。
  想看结果：调完回数据库 products 集合，确认新记录的 sellerId 等于
  当前登录账号在 users 集合里的 **_id**（不是 openid）。
*/
