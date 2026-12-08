# FreshBuy - 微信小程序生鲜电商（双端分包版）

## 项目简介
一个基于微信云开发的生鲜电商小程序，采用**双端分包架构**。包含**用户端**和**商家端**两个独立模块，共享同一套云开发环境。适合多人协作开发，支持商品浏览、购物车、下单及商家后台管理。

## 技术栈
- 微信小程序原生语法 (WXML, WXSS, JavaScript)
- 微信云开发 (CloudBase)：云数据库、云函数、云存储
- 数据存储：云数据库 (NoSQL, JSON文档型)

## 项目结构
采用主包+分包模式，物理隔离不同角色的代码：

- `app.js / app.json`：小程序入口，初始化云环境，配置分包路径
- `pages/index/`：【主包】启动页与身份选择页
- `sub-buyer/`：【分包A】**用户端**代码目录（同伴A负责）
    - `pages/home/`：商品列表与分类
    - `pages/detail/`：商品详情
    - `pages/cart/`：购物车管理
- `sub-seller/`：【分包B】**商家端**代码目录（同伴B负责）
    - `pages/dashboard/`：数据概览
    - `pages/product-manage/`：商品上下架与库存
    - `pages/order-manage/`：订单发货处理
- `cloudfunctions/`：云函数目录（双端共享逻辑）
    - `login/`：登录鉴权
    - `getProducts/`：获取商品列表
    - `createOrder/`：创建订单（同时回写 `users.address`）
    - `shipOrder/`：商家拍照发货（**1 → 3，发货即配送中**）
    - `confirmShipment/`：**已废弃**（照片确认环节已取消），保留一个返回弃用原因的桩
    - `confirmReceipt/`：买家确认收货（3 → 4）
    - `rejectOrder/`：买家拒收（3 → 6，回补库存，不判责）
    - `cancelOrderByBuyer/` / `cancelOrderBySeller/`：取消未发货订单（1 → 6）
    - `applyReturn/` / `aiJudge/` / `resolveReturn/` / `cancelReturn/`：货损售后
    - `orderTimeout/`：定时兜底（待发货超时关闭、配送中超时自动收货）

## 架构约定
- **分包隔离**：用户端页面放在 `sub-buyer`，商家端页面放在 `sub-seller`，互不干扰，支持并行开发。
- **身份路由**：主包 `index` 页根据 `users` 集合中的 `role` 字段（buyer/seller）自动跳转对应分包首页。
- **数据共享**：双端操作同一套云数据库集合，通过字段权限控制数据安全。
- **逻辑复用**：公共工具函数（如格式化时间、金额计算）放在 `utils/` 目录供双端引用。

## 常用命令/操作
- **部署云函数**：在开发者工具中右键 `cloudfunctions` 目录下的具体函数 -> "上传并部署：云端安装依赖"
- **预览真机**：点击开发者工具顶部 "预览" -> 手机扫码（需添加为体验成员）
- **清除缓存**：开发阶段修改云数据库权限后，需在真机调试中清除缓存生效

## FreshBuy 编码规范

### 数据库规范 (云数据库)

5 个集合就像 FreshBuy 小程序的 5 个「仓库」，各自存放不同种类的数据，分工非常明确。它们组合起来完成一个完整的购物流程：用户（users）通过分类货架（categories）快速找到想买的类别，从商品仓库（products）中挑选商品，放进购物车（cart），结算后生成订单记录（orders）。

- **users（用户档案）**：存放所有使用小程序的人的档案。关键字段：`_id`, `openid`, `role` ('buyer'/'seller'), `phone`, `avatar`, `address` (Object, **用户默认收货地址**，供下单页预填；结构见下)；规划扩展字段（当前代码尚未实现，勿在逻辑中假设其存在）：`nickname` 微信昵称, `balance` 账户余额。首次登录由 login 云函数自动建档，默认角色为 buyer。
  - `address` 结构固定为 `{ name, phone, province, city, district, detail, postalCode }`，前六项依次为收货人、联系号码、省、市、区、详细地址；`postalCode` 允许为空串（`wx.chooseAddress` 本就可能返回空串）。存的是**用户默认地址**，下单时由 `createOrder` 回写覆盖。
  - 该结构与订单里的 `address` 对象**同源同构**，都由 `createOrder` 内的 `normalizeAddress()` 产出（见「收货地址约定」）。
  - 只允许用户改自己的记录：`createOrder` 用 `getWXContext()` 的可信 OPENID 解析出 `users._id` 后才 `doc(_id).update()`，归属不取自前端入参（见「越权校验约定」）。
- **地址快照原则**：下单时必须把地址内容复制进订单（`orders.address` 对象 + `receiverXxx` 平铺字段，两者都写，见「orders」），**不得**在订单里只存 users 的引用或 `_id`。否则用户事后修改收货地址，历史订单的地址会跟着变。
- **categories（分类货架）**：存放商品的分类信息，比如「新鲜水果」「肉禽蛋品」「粮油调味」。有了它，用户就能在首页快速找到想要购买的类别。关键字段：`key` (与 `products.category` 对应的英文标识), `name` (中文名), `sort` (Number, 升序排列), `icon` (可选, 云存储 fileID), `enabled` (Boolean, 是否启用)。
- **products（商品仓库）**：存放所有售卖的生鲜信息，比如西红柿、牛肉卷的名称、价格、图片和库存。关键字段：`name`, `price` (Number), `stock` (Number), `category` (对应 `categories.key`), `images` (Array), `status` (1 上架 / 0 下架), `createTime`。
- **cart（购物车）**：存放用户还没下单、准备购买的商品信息，比如加了 1 斤排骨和 2 个苹果。关键字段：`userId`, `_openid` (云函数建档时必须显式写入，供「仅创建者可读写」权限比对), `productId`, `count`。
- **orders（订单记录）**：存放用户的历史订单和当前订单，记录他买了什么、花了多少钱、订单现在是什么状态。关键字段：`orderNo`, `buyerId` (String, **买家归属键 = `users._id`，买家侧查询一律按它过滤**；见「越权校验约定」), `userId` (openid, 下单时的微信身份；**会随登录在账号之间转移，不得用作归属过滤条件**), `items` (Array), `totalPrice`, `status` (1:待发货, 2:**已废弃**, 3:配送中, 4:已完成, 5:售后中, 6:已关闭；**无支付环节，0 已废弃**), `closeType` / `closeReason` / `closedAt` (String/String/Date, 关闭原因，见「订单状态机」), `returnApplyCount` / `returnAppealUsed` (Number/Boolean, 售后申请次数与复核标记，**必须放顶层**), `returnJudgeFailCount` (Number, 判责服务失败次数), `address` (Object, 下单时的收货地址快照，**兼容原有订单详情页读取逻辑**), `receiverName` / `receiverPhone` / `receiverProvince` / `receiverCity` / `receiverDistrict` / `receiverDetail` (String, 收货信息快照的**平铺形态**), `shipPhotos` (Array, 商家发货照片 fileID, 固定 3 张), `shipPhotoHistory` (Array, 归档的历史发货轮次，每项结构 `{photos[], archivedAt}`), `shipRejectReason` (String, 买家驳回原因；买家确认后或商家重拍后由云函数清空为空串，不留失效的驳回理由), `shipTime` (Date, 最近一次商家提交发货照片的时间), `shipRejectAt` (Date, 最近一次买家驳回的时间), `shipConfirmTime` (Date, 买家确认发货照片的时间), `return` (Object, 售后子对象: photos[] / applyReason (String, 买家填写的退货申请文字原因) / aiResult{} / liable / resolution / refundAt), `reshipCount` (Number, 重发次数), `createTime`, `updateTime`。
  - **订单同时保留两套地址存储**，内容同源（都来自 `createOrder` 内 `normalizeAddress()` 的结果）、互不共享引用：
    - **平铺字段**：`receiverName`、`receiverPhone`、`receiverProvince`、`receiverCity`、`receiverDistrict`、`receiverDetail`。
    - **`address` 对象**：结构同 `users.address`，保留是为了兼容原有订单详情页的读取逻辑（`order-detail.js` 的 `formatAddressText` 及库中历史订单都按 `order.address.province/city/district/detail` 读，去掉它历史订单的地址展示会变空）。
    - 同源冗余是为了不破坏既有读方；**后续新增读方请优先用平铺字段 `receiverXxx`**。

#### categories 使用说明
- **关联方式**：`categories.key` 是业务主键，`products.category` 存的就是这个值（如 `vegetable`）。不使用自动生成的 `_id` 做关联，因为 `_id` 不可读且无法在代码里硬编码。
- **「全部」不入库**：分类栏首位的「全部」是前端 UI 的伪分类（`key` 为空串），由页面代码自行拼接，数据库中不存这条记录。
- **当前状态**：`sub-buyer/pages/home/home.js` 已接入 `getCategories`（集合为空时用内置 4 个分类兜底）；商家端「分类管理」页走 `manageCategory` 云函数维护。
- **接入方式**：买家端按 `enabled: true` 过滤、`sort` 升序返回，前端在结果首位拼上「全部」；商家端商品编辑页传 `includeDisabled: true`，以便显示挂在停用分类下的商品。

### 前端开发规范
- **样式隔离**：分包内的页面样式尽量写在页面级 `.wxss` 中，避免污染全局。
- **API调用**：所有涉及写操作（增删改）必须通过**云函数**调用，禁止在前端直接调用数据库 `add/update` 方法（防止越权）。
- **图片处理**：商品图片统一上传至云存储，数据库仅保存 `fileID`。

### 商家端特别约定
- **敏感操作**：涉及金额修改、库存扣减的操作，必须在云函数端进行二次校验。
- **列表分页**：商家端商品/订单列表必须使用云数据库的 `skip` 和 `limit` 实现分页加载，避免一次性拉取全量数据。

### 订单状态机（已拍板，双端必须一致）

主流程：**确认下单 → 商家拍照发货（即配送中）→ 买家确认收货 → 货损售后（AI 判责）→ 退款或补发**

> **2026-12 状态机重构**：取消「买家确认发货照片」这一环。原 `2 待确认发货` 已废弃，商家发货即 `3 配送中`；
> 买家在 3 只能「拒收」或「确认收货」，货损售后只能在 `4 已完成` 发起。
> 存量老数据用 `cloudfunctions/migrateOrderStatus` 把 2 改成 3，并补齐 `closeType`。

**本项目无支付环节**：下单成功后订单直接进入「待发货」，不存在「待支付」状态，也不需要 `mockPay` 云函数。

| status | 含义 | 由哪个云函数推进 | 归属 |
|--------|------|------------------|------|
| 1 | 待发货 | `createOrder` 下单时写入；售后「补发」时回退 | A / B |
| 2 | **已废弃** | 不再写入。仅 `migrateOrderStatus` 用它识别待迁移老订单 | — |
| 3 | 配送中 | `shipOrder` 商家拍照发货（1 → 3，发货即配送中） | B |
| 4 | 已完成 | `confirmReceipt` 买家确认收货（3 → 4）；`orderTimeout` 超时自动确认；售后不成立时回退 | A |
| 5 | 售后中 | `applyReturn` 且系统判定为商家责任（4 → 5） | A |
| 6 | 已关闭 | `resolveReturn` 退款 / `rejectOrder` 拒收 / `cancelOrderByBuyer` / `cancelOrderBySeller` / `orderTimeout` 超时 | A / B |

- **买家侧动作**：
  - 3 配送中 → `rejectOrder`（拒收，3 → 6，回补库存，**不判责**）或 `confirmReceipt`（3 → 4）；
  - 4 已完成 → `applyReturn`（货损售后，AI 判责）；判定非商家责任后可在 7 天内复核一次；
  - 5 售后中 → `resolveReturn`（退款 / 补发）或 `cancelReturn`（撤回，回退到 4）。
- **商家侧动作**：1 待发货 → `shipOrder`（1 → 3）或 `cancelOrderBySeller`（1 → 6，回补库存）。3 之后商家只读。
- **库存口径**：下单、补发各扣一次；买家取消 / 商家取消 / 拒收 / 超时关闭回补；货损退款不回补（货不退回）。
- **`closeType` 必写**：所有进入 6 的路径都要写 `closeType`（`refund` / `rejected` / `seller_cancel` / `buyer_cancel` / `timeout`），
  买家端文案、统计口径与库存处理都依赖它。
- **售后次数与复核标记在订单顶层**（`returnApplyCount` / `returnAppealUsed`），**不能**放进 `return` 子对象：
  撤回售后会整块删除子对象，放在里面会被重置，买家就能「申请 → 撤回 → 再申请」无限调用 AI 判责。
- **禁止前端直接改 status**：所有状态变更必须经云函数，云函数内校验身份与当前状态。
- `updateOrderStatus`、`confirmShipment` 均已废弃。`confirmShipment` 保留一个返回弃用原因的桩，
  确认全仓库无调用方后，可在云开发控制台删除该云函数。
- **超时兜底**：`orderTimeout` 待发货超 48 小时自动关闭并回补库存、配送中超 7 天自动确认收货。
  触发方式有两种，互为补充：
  1. 定时触发器：`config.json` 里声明了每天 03:00 的 timer（在能上传触发器的环境里生效）；
  2. **懒执行**：`getMyOrders` / `getSellerOrders` 在「订单列表第一页」会调用它，
     每个云函数实例最多每 30 分钟一次。没有定时触发器时，只要小程序被使用，超时订单也会被处理。
  两种方式同时存在也没问题：`orderTimeout` 内全是条件更新，重复执行幂等。

### 支付环节移除的改造点（三处必须同时改，缺一不可）
1. `cloudfunctions/createOrder/index.js`：`status: 0` → `status: 1`，并更新同行注释。
2. `utils/constant.js`：删除 `ORDER_STATUS.PENDING_PAY`，以及 `ORDER_STATUS_TEXT`、`ORDER_STATUS_THEME` 中 key 为 `0` 的两条。
3. `sub-seller/pages/order-manage/order-manage.js`：删除 tabs 数组里的「待支付」项。

> ⚠️ 第 2、3 条有强依赖：若只删常量不删 tab，`ORDER_STATUS.PENDING_PAY` 会变成 `undefined`，订单列表的「待支付」筛选项会失效且难排查。改完必须重新部署 `createOrder` 云函数。

### 售后判定约定（已拍板：系统自动终局判定）
- 责任判定**由系统自动完成**。商家端流程图中「查看 AI 判定结果 → 是否商家责任」表示商家只是**查看**系统给出的结论，**不提供人工判定按钮**，商家不能改判。
- **只有 `4 已完成` 能发起货损售后**（`applyReturn` 的 `RETURNABLE_STATUS = [4]`）；配送中要退货走 `rejectOrder`（不判责）。
- `applyReturn` 内同步调用 `aiJudge` 得出结论，写入 `return.aiResult`（原始输出，**永不覆盖**）与 `return.liable`。
- `liable = true`：订单停留在 5，由**买家**选择「退款」或「重发货」，调 `resolveReturn` 执行。
- `liable = false`：售后不成立，订单**自动回退到 4（已完成）**，写入 `return.resolution = 'rejected'` 与理由。买家端必须展示「售后未通过」提示——否则订单会卡在售后中无人能处理。
- 重发货：5→1，`reshipCount` 累加，**同时再扣一次库存**，订单重新走商家拍照发货。
- 退款：5→6，写入 `return.refundAt`，订单终结。

#### aiJudge 判定依据（已拍板：两组照片 + 时间差）
`aiJudge` 的输入固定为以下三项，**一期二期都不变**：
1. `shipPhotos`：商家发货时拍的 3 张照片（来自订单，云函数内自行读取，不由前端传入）
2. `return.photos`：买家上传的退货照片
3. `hoursSinceReceive`：从「买家确认收货」到「发起售后」的时间差（小时），由云函数依据 `receiveAt` 计算，**不由前端传入**

判定逻辑：对比发货照片与退货照片，判断损坏在发货时是否已存在；时间差作为辅助参考（间隔越长，越可能是买家侧存放导致）。

> 之所以必须对比两组照片：单看买家一张退货照片，无法区分「商家发出时就坏了」与「买家收货后放坏了」。`shipPhotos` 是这个判定唯一站得住脚的依据，也是发货拍照环存在的核心价值。

#### 一期 mock 与二期真 AI 的边界（已拍板）
- **一期做 mock**，但**接口必须按真 AI 的形态设计**：入参三项固定、出参结构固定，二期只替换 `aiJudge` 内部实现，`applyReturn` 与双端页面**一行都不用改**。
- `aiJudge` 出参统一为：`{ liable: Boolean, reason: String, confidence: Number, raw: Object }`。`raw` 存放模型原始返回，一期 mock 时填规则命中说明。
- mock 规则必须**确定性、可复现**（同样输入必得同样结论），**禁止用随机数**——否则同一订单反复提交会得到不同结果，无法调试也无法答辩。
- mock 规则建议（可调整，但须写死在代码里而非硬编码结论）：退货照片 ≥2 张且 `hoursSinceReceive ≤ 48` 判 `liable=true`；其余判 `false`。**必须让两条分支都能被测到**，否则 `liable=false → 自动回退已完成` 这条防卡死逻辑等于没验证过。

#### 二期接入真 AI 的技术路线（调研结论，暂不实施）
- **优先验证微信云开发内置 AI**（`cloud.ai()`）：有「微信 AI 小程序成长计划」赠送 10 亿 Token 免费额度、混元 Hy3 模型。⚠️ 但官方文档只明确了文本生成与文生图，**是否支持图片输入（视觉理解）未获确认**，须先写测试云函数验证。
- 若内置 AI 不支持图片输入，**退回阿里云通义千问 VL**（百炼平台，文档明确支持单图/多图输入，有 OpenAI 兼容接口）。需注册阿里云 + 实名认证 + 创建 `DASHSCOPE_API_KEY`。
- **SDK 版本隔离（重要）**：内置 AI 要求 `wx-server-sdk` 3.0.5-beta.1+，而现有 4 个云函数均为 `~2.6.3`，2.x→3.x 有 breaking change（BigInt 序列化行为改变）。**只在 `aiJudge` 这个新函数里用新版 SDK，不得升级现有云函数**，避免连带影响已跑通的 login。
- **密钥管理**：API Key 一律放**云函数环境变量**，**严禁写进代码或提交到 Git 仓库**。
- **有利条件**：AI 调用在云函数内发起，**不受小程序 request 合法域名白名单限制**，无需去公众平台配域名。

#### AI 调用失败的处理（已拍板：提示重试，不自动判责）
- 超时、限流、返回格式错误等失败情况，`applyReturn` 返回 `{ code: -1, msg: '鉴别服务暂不可用，请稍后重试' }`，**订单状态保持不变**（仍为 4），不写入 `return` 子对象；同时把订单顶层 `returnJudgeFailCount` +1，连续失败 5 次后不再受理。
- **禁止**失败时降级为「商家责任」——否则服务报错会被利用，买家反复提交即可刷出退款。
- **禁止**失败时转人工判定——与「系统自动终局判定」的拍板结论冲突，且商家端页面已按只读设计。
- 需限制同一订单的售后提交重试次数（建议 5 次/天），防止刷接口。

### 收货地址约定（已拍板：微信地址预填 + 可手动修改）
- 录入方式：默认调 `wx.chooseAddress` 拉取微信地址簿预填，**允许用户手动修改任意字段**。用户拒绝授权时降级为全手动填写，不得阻断下单流程。
- 地址对象（`users.address` 与 `orders.address` 共用同一结构）固定为：
  ```
  { name, phone, province, city, district, detail, postalCode }
  ```
  其中 `detail` 为街道门牌等详细地址；`postalCode` 可为空串。商家端展示时拼接为 `province + city + district + detail`。
- 订单除该对象外，**还平铺一份** `receiverName` / `receiverPhone` / `receiverProvince` / `receiverCity` / `receiverDistrict` / `receiverDetail`（见「数据库规范 → orders」）。
- **必须是快照**：下单时把地址内容完整复制进订单（`orders.address` 对象 + `receiverXxx` 平铺字段，两者都写），不得只存 users 的引用或 `_id`（见「数据库规范 → 地址快照原则」）。
- **下单同时回写 `users.address`**：`createOrder` 一次做完两件事 ——
  1. 把本次填写的地址存入 `users.address`，作为该账号的**默认地址**，供下次进下单页预填；
  2. 把**同一份**地址快照存入订单（对象 + 平铺两套字段）。

  因此**后续用户修改默认地址，历史订单的收货地址不会跟着变化** —— 订单存的是下单那一刻的副本，不是对 `users.address` 的引用。这正是「地址快照原则」要保证的效果。
  - 回写失败**不阻断下单**：它只是「记住上次地址」的便利功能，独立 `try/catch`，失败只记日志，订单照常创建。
- 手机号/联系号码做**简单格式校验**：手机号 `1[3-9]` 开头的 11 位，或座机 `0xxx(x)-xxxxxxx`（`-` 可有可无）；校验前先剥掉空格与 `+86` 前缀。前端（`order-confirm.js`）与云函数（`createOrder`）各存一份同样的规则，**改一处必须同步改另一处**，否则会出现「前端放行、云端报错」。
- `wx.chooseAddress` 返回的 `postalCode` 可能为空串，写入时按空串处理即可，不要因缺失而报错。

### 发货照片约定（已拍板：开发期允许相册）
- **上线要求**：`ship` 页必须用 `wx.chooseMedia` 且 `sourceType: ['camera']`，强制拍照，`count: 3`，不足 3 张禁用提交按钮。
- **开发期降级**：微信开发者工具模拟器**调不起相机**，照此实现会导致同伴 B 写完立刻无法自测。因此开发期用 `sourceType: ['camera', 'album']`，并在代码中加显式 TODO 标记。
- ⚠️ **上线前必须改成强制相机**：改 `sub-seller/pages/ship/ship.js` 顶部的 `CAMERA_ONLY = true` 即可（`sourceType` 会跟着变），这是已知技术债，负责人在验收时检查此项。
- `shipOrder` 云函数校验「恰好 3 张、非空、三张互不相同」，**不校验是否 `cloud://`** —— 开发期允许网络占位图。
- 归档规则（改 `shipOrder` 或 `order-detail.js` 时必须一起看）：覆盖 `shipPhotos` 前把旧一轮 push 进 `shipPhotoHistory`，**且仅当旧一轮真的存在**。首次发货时 `shipPhotos` 为空，若照样 push 一条空记录，买家端按**原始数组下标**算的轮次编号会整体前移（`order-detail.js` 的 `buildShipHistory` 按原始下标编号、只对「画不画」做过滤）。
- 退货照片（`return-apply` 页）同理：开发期允许相册，上线前评估是否需要强制相机。
- 照片统一 `wx.cloud.uploadFile` 传云存储，数据库只存 `fileID`（符合「图片处理」规范）。展示时用 `wx.cloud.getTempFileURL` 换临时链接。

### 开发期测试数据约定（已拍板：云函数造数据 + 网络占位图）
- 新增 `seedProducts` 云函数，插入 12 条商品，覆盖 `vegetable` / `fruit` / `meat` / `seafood` 四个分类（与 `home.js` 静态分类及 `categories.key` 对齐）。
- 字段严格遵循「数据库规范 → products」，含 `status: 1`、`createTime`（`getProducts` 依赖此字段排序）。
- **图片用网络占位图 URL**（如 `https://picsum.photos/...`），`images` 数组存 URL 而非 fileID。开发者工具需勾选「不校验合法域名」才能显示。
- ⚠️ 这与「图片处理」规范（只存 fileID）**存在冲突，属开发期临时妥协**。上线前必须把商品图换成云存储 fileID，届时 `<image>` 的 src 取值方式也要同步调整。负责人在验收时检查此项。
- 幂等要求：执行前先按 `name` 查重，已存在则跳过，避免反复插入产生脏数据。

### 库存扣减约定（已拍板：下单即扣）
- `createOrder` 在写入订单前用**条件更新**完成「校验剩余库存 + 扣减」（`where({_id, stock: _.gte(count)}).update({stock: _.inc(-count)})`），任一件失败则把已扣的补回去；订单写入失败同样回滚。条件更新在单文档上是原子的，并发不会超卖。
- 扣减用 `_.inc(-count)` 原子写法，**禁止**「先读出来再写回去」。
- 事务内重新校验库存，不足时返回带商品名与剩余库存的明确错误信息。
- 售后「补发」**要再扣一次库存**（真实再发一份货）：由 `resolveReturn` 用条件更新扣减，库存不足则拒绝补发并提示买家改选退款，订单更新失败时回滚已扣数量。
- 买家取消 / 商家取消 / 拒收 / 超时关闭都要**回补库存**；货损退款不回补（货不退回）。

### 商家身份授予约定（已拍板：开发期手改数据库）
- `login` 云函数对新用户一律建档为 `role: 'buyer'`，**不做「申请成为商家」入口**（工作量不值，课程项目无需）。
- 需要商家账号时：云控制台 → `users` 集合 → 把目标记录的 `role` 改为 `seller` → 保存 → 开发者工具「清缓存」→「清除数据缓存」→ 重新编译。
- **答辩演示准备**：需两个微信号各自登录一次（生成两条 users 记录），再把其中一个改成 `seller`。启动页的「手动指定身份」按钮是开发期调试入口，**上线前需移除或隐藏**。

### 已知限制（答辩时主动说明，勿被问住）
1. ~~驳回无次数上限~~：2026-12 已删除「买家确认发货照片」与驳回重拍环，该限制不再适用。
2. **售后时间窗**：已完成订单在收货后 15 天内可申请售后（`applyReturn` 校验）；每单最多申请 3 次、复核 1 次；判责服务连续失败 5 次后不再受理。
3. **AI 判定为终局且无申诉入口**：生鲜损坏责任认定本身是行业难题，模型准确率有限，误判无法纠正。一期 mock 规则更是简化实现。若二期接入真 AI，建议同步增加买家申诉 + 管理员仲裁通道。
4. **支付环节不存在**：下单直接进入待发货，无真实资金流转，`totalPrice` 仅为记录值。
5. **开发期技术债**（上线前必须处理，见上文各条 ⚠️ 标记）：发货/退货照片允许相册（`ship.js` 的 `sourceType` 仍含 `'album'`，带显式 TODO）、商品图用网络占位 URL、启动页手动身份按钮、`updateOrderStatus` 已废弃未删除。
6. **商家侧与购物车仍有同类归属串号（买家订单已修，这两处未修）**：订单的**买家**归属已改挂 `users._id`（见「越权校验约定」），但——
   - 商家侧 `sellerId`（`getSellerOrders` 的过滤、`createProduct` 与 `seedProducts` 写入的 `products.sellerId`、以及 `sub-seller/pages/dashboard/dashboard.js` 用内存 `globalData.openid` 的前端直查）；
   - 购物车 `cart.userId`（`addToCart` / `removeCart` / `updateCartCount`，以及 `sub-buyer/pages/cart/cart.js`、`order-confirm.js` 里用内存 `globalData.openid` 的前端直查）

   这两处仍按 openid 归属，**同一微信身份下切换账号会串号**（换商家账号会看到上一家的订单，换买家账号会看到上一账号的购物车）。演示时用两个微信号可规避。改造方法与买家订单一致：先 `OPENID → users._id`，再按 `_id` 过滤，并迁移存量数据。

### 越权校验约定
- **归属键一律用 `users._id`，禁止用 openid**（订单的买家归属字段是 `orders.buyerId`，**不是** `userId`）。
  **为什么**：账号密码登录上线后（`loginByPwd` / `registerByPwd` 的 `bindOpenid` 会把 openid 摘给最后登录的账号），**openid 会在账号之间转移**，而一个微信身份只有一个 openid。拿它当归属键，同一台设备换个账号登录就能看到上一个账号的数据 —— 曾实际出现「A 下单、B 登录后看到 A 的订单」，且**清缓存无效**（不是前端缓存问题，是归属键选错）。
  openid 只用于「把请求定位到当前账号」这一步：`users.where({ openid: OPENID }).limit(1)` → 取 `_id` → 再用 `_id` 过滤。
- 买家侧云函数必须校验订单归属与调用者账号一致，口径为 **`order.buyerId === 账号._id`**（下文旧文写的 `userId === OPENID` 是改造前的口径，已过时，不要照着写）。
- 适用上一条的买家侧函数：`getMyOrders`、`confirmShipment`（已实现），以及后续要实现的 `confirmReceipt` / `applyReturn` / `resolveReturn`。
- **商家侧归属校验有「严格 vs 兼容」的分裂，改动时务必两边一起想**（详见「订单状态机」上方与各函数注释）：
  - `getSellerOrders` **列表模式**对老订单（`sellerId` 为空或字段缺失）宽松 —— 为了不让它们从商家端彻底消失。
  - `getSellerOrders` **单条模式**与 `shipOrder` 对同一批老订单**严格拒绝** —— 放行等于任何商家都能给别人的单发货，是横向越权。
  - `order-manage.js` 的 `canShip` 配套要求 `sellerId` 非空，老订单不显示「发货」按钮。
  - 表现：老订单**看得见、发不了货**，是刻意取舍。彻底解决需给老订单做数据迁移补归属（`seedProducts` 的 `bindAllSellerId` 只能修**商品**，修不了已产生的订单）。
- 商家侧云函数（`createProduct` / `updateProduct` / `shipOrder`）必须在云函数内查 `users` 集合确认 `role === 'seller'`，**不得信任前端传入的 role**（可被伪造）。
- 商家端订单列表改为 `getSellerOrders` 云函数返回，替代现有前端直查全量订单的写法（当前任何买家都能读到所有订单，属安全缺陷）。

### 团队协作约定
- **分支**：同伴 A 用 `feature/buyer`，同伴 B 用 `feature/seller`，完成后合并回 `main`。
- **目录边界**：A 只改 `sub-buyer/` 与买家侧云函数；B 只改 `sub-seller/` 与商家侧云函数。**互不触碰对方目录**。
- **禁止区**（只有项目负责人能改）：`app.json`、`app.js`、`utils/constant.js`、`utils/format.js`、`CLAUDE.md`、`project.config.json`。新页面由负责人预先注册进 `app.json` 并建好空骨架，同伴只填内容，从根本上避免合并冲突。