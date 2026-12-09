/** 虚拟支付交易层（v2.7.0）——下单 / 兜底查单 / 退款 / 账单列表。
 * 从 v2.1.0–v2.4.0 已验证实现迁移（git d0c36f0^），并合并 v2.5.0–v2.6.13 期间的业务规则改进：
 *   - 查单已支付判定 = query_order status 数字枚举 {2,3,4}（v2.1.7 根因修复：2=已支付待发货也算已支付）；
 *   - 兜底查单定位过滤 payChannel='virtual'（避免误捞直连旧单）；
 *   - 补发货后调用 /xpay/notify_provide_goods 回写平台侧「已发货」（交易订单页状态闭环）；
 *   - 退款 24 小时自助窗口期（v2.6.5 口径，与直连通道同规则）与退款原因必填（v2.6.0 口径）；
 *   - listOrders 仅返回已支付及售后中账单（v2.6.2 口径），退款中订单向平台复核并回写。
 * 发货（deliverVirtualOrder）与档位还原（restoreMemberTierVirtual）逻辑与 index.js 的
 * deliverOrder / restoreMemberTier 保持一致（云函数模块内无法共享旧入口文件，修改须双向同步——
 * 与历史 member/payCallback 双份复制约定相同）。 */
const {
  VP_ENV,
  OFFER_ID,
  APP_KEY,
  productForPurchase,
  isConfigured,
  configSummary,
  hmacSha256,
  code2Session,
  xpayRequest
} = require('./vp-core.js');

let _db = null;
/** 由入口（member/index.js）注入云数据库句柄，交易层不自持云开发初始化 */
function bindDb(database) {
  _db = database;
}
function db() {
  if (!_db) throw new Error('VP_DB_NOT_BOUND');
  return _db;
}

const RANK = { free: 0, vip: 1, svip: 2 };
/** query_order 订单状态数字枚举：2=已支付待发货 / 3=发货中 / 4=已发货（均视为已支付，v2.1.7 修复）；
 * 5=商户侧扣款完成（退款在途）/ 7=退款失败 / 8=用户侧收款完成（退款最终成功） */
const PAID_ORDER_STATUS = new Set([2, 3, 4]);
/** v2.6.5：自助退款窗口期 24 小时（自支付成功起算，与前端/直连通道同口径） */
const REFUND_WINDOW_MS = 24 * 60 * 60 * 1000;

const getContextTier = async (openid) => {
  try {
    const res = await db().collection('members').where({ openid }).limit(1).get();
    const doc = res.data && res.data[0];
    if (doc && (doc.tier === 'vip' || doc.tier === 'svip')) return doc.tier;
    return 'free';
  } catch (e) {
    console.error('[vp] 查询会员档位失败：', e.message);
    return 'free';
  }
};

/** 发货（幂等）：订单置 paid + members 写档位（仅升不降）。
 * wxOrderId = 平台内部单号（query_order.wx_order_id 或推送 WeChatPayInfo.MchOrderNo） */
async function deliverVirtualOrder(order, wxOrderId, transactionId) {
  if (order.status === 'paid') return { delivered: false };
  const now = Date.now();
  await db()
    .collection('orders')
    .doc(order._id)
    .update({
      data: {
        status: 'paid',
        paidAt: now,
        wxOrderId: wxOrderId || order.wxOrderId || '',
        ...(transactionId ? { transactionId } : {}),
        updatedAt: now
      }
    });
  const mRes = await db().collection('members').where({ openid: order.openid }).limit(1).get();
  const member = mRes.data && mRes.data[0];
  if (!member) {
    await db().collection('members').add({
      data: {
        openid: order.openid,
        tier: order.tier,
        orderId: order._id,
        paidAt: now,
        createdAt: now,
        updatedAt: now
      }
    });
  } else if (RANK[order.tier] > RANK[member.tier || 'free']) {
    await db()
      .collection('members')
      .doc(member._id)
      .update({ data: { tier: order.tier, orderId: order._id, paidAt: now, updatedAt: now } });
  }
  console.info('[vp] 发货完成 openid =', order.openid, 'tier =', order.tier);
  return { delivered: true };
}

/** 退款档位还原：members.tier = 剩余已支付订单中的最高档位（无 → free）。
 * 跨通道统计（含直连 jsapi 历史已支付单）——与 index.js.restoreMemberTier 口径一致。 */
async function restoreMemberTierVirtual(openid) {
  let tier = 'free';
  try {
    const res = await db().collection('orders').where({ openid, status: 'paid' }).limit(100).get();
    (res.data || []).forEach((o) => {
      if (RANK[o.tier] > RANK[tier]) tier = o.tier;
    });
  } catch (e) {
    console.error('[vp] 退款档位还原（查订单）失败：', e.message);
    return null;
  }
  const now = Date.now();
  const mRes = await db().collection('members').where({ openid }).limit(1).get();
  const member = mRes.data && mRes.data[0];
  if (member) {
    await db().collection('members').doc(member._id).update({ data: { tier, updatedAt: now } });
  } else {
    await db().collection('members').add({ data: { openid, tier, createdAt: now, updatedAt: now } });
  }
  console.info('[vp] 退款还原档位 openid =', openid, 'tier =', tier);
  return tier;
}

/** 兜底查单（POST /xpay/query_order；access_token + pay_sig 由 vp-core.xpayRequest 统一携带） */
async function queryXpayOrder(openid, outTradeNo) {
  const res = await xpayRequest('/xpay/query_order', { openid, env: VP_ENV, order_id: outTradeNo });
  const order = res && res.order;
  const status =
    order && order.status !== undefined && order.status !== null ? Number(order.status) : NaN;
  const paid = !!(res && res.errcode === 0 && !isNaN(status) && PAID_ORDER_STATUS.has(status));
  return { res, paid, status };
}

/** 补发货后向平台回写「已发货」（POST /xpay/notify_provide_goods）——推送丢失时由查单路径闭环
 * 平台侧订单状态；失败仅告警不阻塞（权益已按订单+查单发放） */
async function notifyProvideGoods(outTradeNo, wxOrderId) {
  try {
    await xpayRequest('/xpay/notify_provide_goods', {
      order_id: outTradeNo,
      ...(wxOrderId ? { wx_order_id: wxOrderId } : {}),
      env: VP_ENV
    });
  } catch (e) {
    console.warn('[vp] notify_provide_goods 失败（不影响发货）:', e.message);
  }
}

// ==================== 下单 ====================

async function vpCreateOrder(event, OPENID) {
  const tier = event.tier;
  if (tier !== 'vip' && tier !== 'svip') {
    return { code: 'BAD_PARAM', message: '无效的会员档位' };
  }
  if (!isConfigured()) {
    console.error('[vp] 虚拟支付凭据缺失（VP_OFFER_ID / VP_APP_KEY / WX_APP_SECRET）');
    return { code: 'NOT_CONFIGURED', message: '虚拟支付开通配置中，请稍后再试' };
  }
  // 已开通同档位或更高档位：无需重复购买（SVIP 为最高档）
  const current = await getContextTier(OPENID);
  if (current === 'svip' || current === tier) {
    return {
      code: 'ALREADY_MEMBER',
      message: current === 'svip' ? '已开通 SVIP，无需重复开通' : '已开通该档位'
    };
  }
  if (!event.jsCode) {
    return { code: 'BAD_PARAM', message: '缺少登录凭据（jsCode），请重试' };
  }
  // 实时换 session_key（用户态签名 signature 的密钥；code2Session 校验 openid 与当前用户一致）
  let sessionKey = '';
  try {
    const session = await code2Session(event.jsCode);
    sessionKey = session.session_key;
    if (session.openid && session.openid !== OPENID) {
      return { code: 'BAD_PARAM', message: '登录凭据与当前用户不符，请重试' };
    }
  } catch (e) {
    console.error('[vp] code2Session 失败：', e.message);
    return { code: 'SIGN_ERROR', message: '支付初始化失败，请重试' };
  }
  // v2.2.0：VIP 升级 SVIP 补差价——改用升级道具（价格与道具 ID 均须与 MP 后台一致）
  const isUpgrade = tier === 'svip' && current === 'vip';
  const product = productForPurchase(tier, isUpgrade);
  if (!product) {
    console.error('[vp] 道具注册表缺少购买项:', tier, isUpgrade);
    return { code: 'BAD_PARAM', message: '支付道具配置缺失，请联系开发者' };
  }
  const totalFee = product.priceFen;
  if (!Number.isInteger(totalFee) || totalFee < 1) {
    console.error('[vp] 道具价格非法:', product.productId, totalFee);
    return { code: 'BAD_PARAM', message: '价格配置错误（须为整数分），请联系开发者' };
  }
  // 业务单号：8–32 位、唯一、不以下划线开头（官方要求）
  const outTradeNo = `LDW${Date.now()}${Math.floor(Math.random() * 1000)
    .toString()
    .padStart(3, '0')}`.slice(0, 32);
  let orderId = '';
  try {
    const res = await db()
      .collection('orders')
      .add({
        data: {
          openid: OPENID,
          tier,
          totalFee,
          upgrade: isUpgrade,
          payMode: 'once',
          payChannel: 'virtual',
          productId: product.productId,
          outTradeNo,
          status: 'created',
          createdAt: Date.now()
        }
      });
    orderId = res._id || '';
  } catch (e) {
    console.error('[vp] 订单登记失败：', e.message);
    return { code: 'DB_ERROR', message: '订单登记失败' };
  }
  // signData：固定键序 JSON 串（官方要求，不得格式化/改键序；attach 必填，发货推送原样透传）
  const signData = JSON.stringify({
    offerId: OFFER_ID,
    buyQuantity: 1,
    env: VP_ENV,
    currencyType: 'CNY',
    productId: product.productId,
    goodsPrice: totalFee,
    outTradeNo,
    attach: JSON.stringify({ tier, openid: OPENID, upgrade: isUpgrade })
  });
  try {
    // paySig = HMAC-SHA256(AppKey, 'requestVirtualPayment' + '&' + signData)；
    // signature = HMAC-SHA256(session_key, signData)（官方签名详解）
    const paySig = hmacSha256(APP_KEY, 'requestVirtualPayment&' + signData);
    const signature = hmacSha256(sessionKey, signData);
    return {
      code: 'OK',
      orderId,
      payData: { signData, mode: 'short_series_goods', paySig, signature }
    };
  } catch (e) {
    console.error('[vp] 签名失败：', e.message);
    return { code: 'SIGN_ERROR', orderId, message: '支付签名失败，请重试' };
  }
}

// ==================== 兜底查单 ====================

async function vpQueryOrder(event, OPENID) {
  if (!isConfigured()) {
    return { code: 'NOT_CONFIGURED', message: '虚拟支付开通配置中' };
  }
  let order = null;
  try {
    if (event.orderId) {
      const res = await db().collection('orders').doc(event.orderId).get();
      order = res.data;
      if (order && order.openid !== OPENID) order = null;
    } else {
      // 缺省自动定位最近一笔虚拟支付未完成订单（7 天内）；过滤 payChannel 避免误捞直连旧单
      const res = await db()
        .collection('orders')
        .where({ openid: OPENID, status: 'created', payChannel: 'virtual' })
        .orderBy('createdAt', 'desc')
        .limit(1)
        .get();
      const candidate = res.data && res.data[0];
      if (candidate && Date.now() - candidate.createdAt <= 7 * 24 * 3600 * 1000) {
        order = candidate;
      }
    }
  } catch (e) {
    return { code: 'BAD_PARAM', message: '订单不存在' };
  }
  if (!order) {
    return { code: 'BAD_PARAM', message: '订单不存在' };
  }
  if (order.status === 'paid') {
    return { code: 'OK', delivered: false, tier: order.tier, message: '订单已完成' };
  }
  try {
    const { paid, status, res } = await queryXpayOrder(order.openid, order.outTradeNo);
    if (!paid) {
      // 携带平台原始应答摘要，便于前端与日志定位（签名错误 / 状态未到已支付 / 凭据错误）
      return {
        code: 'NOT_PAID',
        message: '订单未支付完成',
        tier: order.tier,
        status: isNaN(status) ? '' : status,
        provider: {
          errcode: res && res.errcode,
          errmsg: String((res && res.errmsg) || '').slice(0, 120),
          orderRaw: res && res.order ? JSON.stringify(res.order).slice(0, 2000) : ''
        }
      };
    }
    // 发货前金额校验（防篡改）：平台侧 order_fee 必须与本地订单一致
    const platformFee = res.order && res.order.order_fee !== undefined ? Number(res.order.order_fee) : NaN;
    if (!isNaN(platformFee) && platformFee !== Number(order.totalFee)) {
      console.error('[vp] 查单金额与订单不一致:', platformFee, order.totalFee, order.outTradeNo);
      return { code: 'AMOUNT_MISMATCH', tier: order.tier, message: '订单金额校验失败，请联系开发者处理' };
    }
    const wxOrderId = (res.order && res.order.wx_order_id) || '';
    const { delivered } = await deliverVirtualOrder(order, wxOrderId);
    if (delivered) await notifyProvideGoods(order.outTradeNo, wxOrderId);
    return { code: 'OK', delivered, tier: order.tier, message: delivered ? '已补发货' : '订单已完成' };
  } catch (e) {
    console.error('[vp] 查单失败：', e.message);
    return { code: 'QUERY_ERROR', message: '查单失败，请稍后重试' };
  }
}

// ==================== 售后退款 ====================

/** 「退款中」订单向平台复核最新状态并回写（query_order：8=用户侧收款完成（退款成功）/
 * 7=退款失败 / 其余含 5 视为退款任务进行中）。
 * v2.8.1 超时兜底：实测退款实际完成后平台 status 可能长期停留 5 不翻转为 8（用户已到账、
 * MP 后台已显示「全部退款」、应答 left_fee=0 且 refund_info 有退款单号，status 仍为 5），
 * 而官方无独立退款单查询接口。故 status=5 且 left_fee=0（全额退款已商户侧扣款）超过
 * VP_REFUND_BACKSTOP_HOURS（默认 24，微信退款 SLA 内必到账）仍未见 8/7 时，按退款完成
 * 回写并还原档位，保证最终一致性。 */
const REFUND_BACKSTOP_DEFAULT_HOURS = 24;
function refundBackstopMs() {
  const h = Number(process.env.VP_REFUND_BACKSTOP_HOURS);
  return Number.isFinite(h) && h >= 0 ? h * 3600 * 1000 : REFUND_BACKSTOP_DEFAULT_HOURS * 3600 * 1000;
}

async function refreshVirtualRefundStatus(order) {
  try {
    const { res } = await queryXpayOrder(order.openid, order.outTradeNo);
    const st = res && res.order ? Number(res.order.status) : NaN;
    const now = Date.now();
    if (st === 8) {
      await db()
        .collection('orders')
        .doc(order._id)
        .update({
          data: {
            status: 'refunded',
            refundedAt: now,
            refundFee: Number((res.order && res.order.refund_fee) || 0) || order.totalFee,
            updatedAt: now
          }
        });
      // v2.8.0：退款终态确认时兜底还原档位（幂等）——推送丢失时由本复核/定时对账路径检出，
      // 档位还原不再依赖「发起退款时已还原」的单一路径假设
      await restoreMemberTierVirtual(order.openid);
      return 'refunded';
    }
    if (st === 7) {
      await db()
        .collection('orders')
        .doc(order._id)
        .update({ data: { status: 'refund_failed', updatedAt: now } });
      return 'refund_failed';
    }
    // v2.8.1 平台状态不翻转超时兜底（见函数头注释）
    const leftFee = res && res.order ? Number(res.order.left_fee) : NaN;
    const acceptedAt = Number(order.refundAcceptedAt) || 0;
    if (
      st === 5 &&
      leftFee === 0 &&
      acceptedAt > 0 &&
      now - acceptedAt > refundBackstopMs()
    ) {
      await db()
        .collection('orders')
        .doc(order._id)
        .update({
          data: {
            status: 'refunded',
            refundedAt: now,
            refundFee: Number((res.order && res.order.refund_fee) || 0) || order.totalFee,
            refundSettledBy: 'backstop-timeout',
            updatedAt: now
          }
        });
      await restoreMemberTierVirtual(order.openid);
      console.warn(
        '[vp] 退款超时兜底回写（平台 status 停留 5 超过', refundBackstopMs() / 3600000, 'h）:',
        order.outTradeNo
      );
      return 'refunded';
    }
    return 'refunding';
  } catch (e) {
    console.warn('[vp] 退款状态复核失败：', e.message);
    return 'refunding';
  }
}

async function vpRefundOrder(event, OPENID) {
  const reason = String(event.reason || '').trim();
  if (!reason) {
    return { code: 'BAD_PARAM', message: '请填写退款原因' };
  }
  if (!isConfigured()) {
    return { code: 'NOT_CONFIGURED', message: '虚拟支付开通配置中' };
  }
  // 定位订单：orderId 优先（校验归属），缺省取最近一笔虚拟支付已支付订单
  let order = null;
  try {
    if (event.orderId) {
      const res = await db().collection('orders').doc(event.orderId).get();
      order = res.data;
      if (order && order.openid !== OPENID) order = null;
    } else {
      const res = await db()
        .collection('orders')
        .where({ openid: OPENID, status: 'paid', payChannel: 'virtual' })
        .orderBy('createdAt', 'desc')
        .limit(1)
        .get();
      order = (res.data && res.data[0]) || null;
    }
  } catch (e) {
    return { code: 'BAD_PARAM', message: '订单不存在' };
  }
  if (!order) {
    return { code: 'BAD_PARAM', message: '未找到可退款的订单' };
  }
  if (order.status === 'refunded') {
    return { code: 'ALREADY_REFUNDED', message: '该订单已退款' };
  }
  if (order.status === 'refunding') {
    const st = await refreshVirtualRefundStatus(order);
    return st === 'refunded'
      ? { code: 'OK', refundState: 'refunded', message: '退款已完成' }
      : { code: 'REFUND_IN_PROGRESS', message: '退款处理中，请稍后查看结果' };
  }
  if (order.status !== 'paid' && order.status !== 'refund_failed') {
    return { code: 'BAD_PARAM', message: '订单不可退款' };
  }
  // v2.6.5：自助退款窗口期 24 小时（超期须联系客服人工处理；与前端展示口径一致）
  const paidAt = Number(order.paidAt) || 0;
  if (!paidAt || Date.now() - paidAt > REFUND_WINDOW_MS) {
    return {
      code: 'REFUND_WINDOW_EXPIRED',
      message: '已超过支付后 24 小时自助退款期，无法在此直接退款，请联系客服说明原因后由客服处理'
    };
  }
  // 查单：确认支付状态 + 取 left_fee（官方要求与查单一致，否则报 268490016）
  let leftFee = 0;
  let wxOrderId = '';
  try {
    const { paid, res } = await queryXpayOrder(order.openid, order.outTradeNo);
    const platformOrder = res && res.order;
    if (platformOrder) {
      wxOrderId = platformOrder.wx_order_id || '';
      leftFee = Number(platformOrder.left_fee);
      const st = Number(platformOrder.status);
      if (st === 8) {
        // 平台侧退款已完成（此前已发起）：对账回写并还原档位
        const now = Date.now();
        const refundFee = Number(platformOrder.refund_fee) || order.totalFee;
        await db()
          .collection('orders')
          .doc(order._id)
          .update({ data: { status: 'refunded', refundedAt: now, refundFee, updatedAt: now } });
        const restoredTier = await restoreMemberTierVirtual(order.openid);
        return { code: 'OK', refundState: 'refunded', refundFee, restoredTier };
      }
      if (st === 5) {
        // 商户侧扣款完成（退款任务已在途）：标记退款中并还原档位
        await db()
          .collection('orders')
          .doc(order._id)
          .update({ data: { status: 'refunding', updatedAt: Date.now() } });
        const restoredTier = await restoreMemberTierVirtual(order.openid);
        return { code: 'OK', refundState: 'refunding', restoredTier, message: '退款处理中' };
      }
      if (isNaN(leftFee) || leftFee <= 0) {
        leftFee = Number(platformOrder.paid_fee) || order.totalFee;
      }
    }
    if (!paid) {
      return { code: 'NOT_PAID', message: '订单未支付完成，无法退款' };
    }
    if (isNaN(leftFee) || leftFee <= 0) leftFee = order.totalFee;
  } catch (e) {
    console.error('[vp] 退款前查单失败：', e.message);
    return { code: 'QUERY_ERROR', message: '退款初始化失败，请稍后重试' };
  }
  // 发起退款任务（POST /xpay/refund_order；errcode 0 受理，268490014=退款操作已在进行中，等同受理；
  // refund_reason 为固定枚举：3-意愿问题（用户主动退款），用户自述原文存 biz_meta）
  try {
    const refundOrderId = `LDWR${Date.now()}${Math.floor(Math.random() * 1000)
      .toString()
      .padStart(3, '0')}`.slice(0, 32);
    const res = await xpayRequest('/xpay/refund_order', {
      openid: order.openid,
      order_id: order.outTradeNo,
      refund_order_id: refundOrderId,
      left_fee: leftFee,
      refund_fee: leftFee,
      biz_meta: String(reason || '').slice(0, 200),
      refund_reason: '3',
      req_from: '2',
      env: VP_ENV
    });
    if (res && (res.errcode === 0 || res.errcode === 268490014)) {
      const now = Date.now();
      await db()
        .collection('orders')
        .doc(order._id)
        .update({
          data: {
            status: 'refunding',
            refundOrderId: res.refund_order_id || refundOrderId,
            refundWxOrderId: res.refund_wx_order_id || '',
            refundFee: leftFee,
            refundReason: reason,
            refundAcceptedAt: now,
            updatedAt: now,
            ...(wxOrderId ? { wxOrderId } : {})
          }
        });
      const restoredTier = await restoreMemberTierVirtual(order.openid);
      return { code: 'OK', refundState: 'refunding', refundFee: leftFee, restoredTier };
    }
    console.error('[vp] refund_order 失败:', res && res.errcode, res && res.errmsg);
    return {
      code: 'REFUND_FAILED',
      message: '退款发起失败：' + ((res && res.errmsg) || '平台异常'),
      provider: { errcode: res && res.errcode, errmsg: res && res.errmsg }
    };
  } catch (e) {
    console.error('[vp] 退款请求异常：', e.message);
    return { code: 'REFUND_FAILED', message: '退款请求异常，请稍后重试' };
  }
}

// ==================== 账单列表 ====================

async function vpListOrders(event, OPENID) {
  try {
    // v2.6.2 口径：仅返回「已支付」账单（paid/refunding/refunded/refund_failed），
    // 按支付时间倒序、限额 20 笔；直连历史单（payChannel='wechatpay'）一并返回展示，
    // 其「退款中」状态由 payCallback 退款推送回写终态（此处不再用直连凭据复核）
    const _ = db().command;
    const res = await db()
      .collection('orders')
      .where({ openid: OPENID, status: _.in(['paid', 'refunding', 'refunded', 'refund_failed']) })
      .orderBy('paidAt', 'desc')
      .limit(20)
      .get();
    const out = [];
    for (const o of res.data || []) {
      let status = o.status;
      if (status === 'refunding' && o.payChannel === 'virtual') {
        // 退款中虚拟支付订单向平台复核最新结果并回写（用户重进页面即可看到退款进度）
        status = await refreshVirtualRefundStatus(o);
      }
      out.push({
        orderId: o._id,
        tier: o.tier,
        upgrade: !!o.upgrade,
        totalFee: o.totalFee,
        status,
        paidAt: o.paidAt || 0,
        refundFee: o.refundFee || 0,
        refundReason: o.refundReason || '',
        refundAcceptedAt: o.refundAcceptedAt || 0,
        refundedAt: o.refundedAt || 0
      });
    }
    return { code: 'OK', orders: out };
  } catch (e) {
    console.error('[vp] 订单列表查询失败：', e.message);
    return { code: 'DB_ERROR', message: '订单查询失败' };
  }
}

// ==================== 入口分发 ====================

/** 交易层入口（member/index.js 路由调用；ping 不在此层——由 index.js 旧分支响应） */
async function handleVirtualAction(action, event, OPENID) {
  if (!OPENID) {
    return { code: 'UNAUTHORIZED', message: '无法获取用户身份' };
  }
  if (action === 'ping') {
    return { code: 'OK', channel: 'virtual-pay', ...configSummary() };
  }
  let out;
  switch (action) {
    case 'createOrder':
      out = await vpCreateOrder(event, OPENID);
      break;
    case 'queryOrder':
      out = await vpQueryOrder(event, OPENID);
      break;
    case 'refundOrder':
      out = await vpRefundOrder(event, OPENID);
      break;
    case 'listOrders':
      out = await vpListOrders(event, OPENID);
      break;
    default:
      out = { code: 'BAD_PARAM', message: '未知 action' };
  }
  // v2.7.2 通道握手标记：前端校验响应确来自虚拟支付交易层（旧直连实现无此字段——
  // 「新前端 + 旧云端」组合会把 JSAPI 参数传给 requestVirtualPayment，报晦涩的 parameter error）
  return { channel: 'virtual-pay', ...out };
}

module.exports = {
  bindDb,
  handleVirtualAction,
  deliverVirtualOrder,
  restoreMemberTierVirtual,
  refreshVirtualRefundStatus
};
