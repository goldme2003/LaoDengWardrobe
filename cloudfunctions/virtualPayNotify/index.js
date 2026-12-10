/** 虚拟支付消息推送云函数（v2.7.0 新增，独立于旧 payCallback HTTP 回调端点）
 * 接入：MP 后台「开发管理 → 消息推送」新增推送，接收方式选「云函数」，函数名 virtualPayNotify；
 * 事件路由（官方《虚拟支付》2.4 消息推送）：
 *   xpay_goods_deliver_notify（道具发货推送）→ 订单置 paid + members 写档位（幂等 + 金额/归属/道具交叉校验）；
 *   xpay_refund_notify（退款完成推送）→ 订单置 refunded + 档位还原（显式失败标记置 refund_failed）；
 *   其他事件（xpay_coin_pay_notify / xpay_complaint_notify / xpay_wxpay_callback_notify 等）→ 记日志 + 应答成功。
 * 应答（v2.1.9 根因修复，务必遵守）：云开发「云函数接收」模式下返回对象 { ErrCode: 0, ErrMsg: 'success' }
 *   （由云开发层序列化回传）；v2.1.1 曾误用「自建服务器 URL 模式」的 XML 字符串应答，被平台判发货失败
 *   （重试 15 次后放弃），导致 MP 后台订单长期停留「未发货」。返回非 0 平台最多重试 15 次。
 * 安全说明：消息推送无商户级验签（不同于 APIv3 回调验签+解密），发货以「订单归属 openid + 金额
 * ActualPrice vs totalFee + 道具档位交叉校验 + 状态幂等」四重业务校验兜底；推送不可信时以
 * member.queryOrder（/xpay/query_order 查单）为权威发货依据。 */
const cloud = require('wx-server-sdk');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const RANK = { free: 0, vip: 1, svip: 2 };

/** 道具 ID → 档位（与 member 云函数 PRODUCT_REGISTRY 默认值一致：vip_member / svip_member /
 * svip_upgrade，v2.7.1 对齐需求方后台命名；支持 VP_PRODUCT_* 环境变量覆盖；
 * 未知道具返回 ''，不参与交叉校验，按订单登记档位发货） */
const TIER_BY_PRODUCT = {
  [process.env.VP_PRODUCT_VIP || 'vip_member']: 'vip',
  [process.env.VP_PRODUCT_SVIP || 'svip_member']: 'svip',
  [process.env.VP_PRODUCT_SVIP_UPGRADE || 'svip_upgrade']: 'svip'
};

/** 从任意形态的推送中提取字段：对象直取（支持嵌套/命名空间键）；字符串按 XML 标签正则提取
 * （与 v2.1.0–v2.4.0 payCallback 已验证实现一致） */
function pickField(source, tag) {
  if (source && typeof source === 'object') {
    const keys = Object.keys(source);
    for (const k of keys) {
      if (k === tag || k.endsWith(':' + tag)) {
        const v = source[k];
        if (v !== null && typeof v !== 'object') return String(v);
        if (v && typeof v === 'object') {
          const hit = pickField(v, tag);
          if (hit) return hit;
        }
      }
    }
    for (const k of keys) {
      const v = source[k];
      if (v && typeof v === 'object') {
        const hit = pickField(v, tag);
        if (hit) return hit;
      }
    }
    return '';
  }
  const text = String(source || '');
  const re = new RegExp(
    `<[^>]*:?${tag}[^>]*><!\\[CDATA\\[([^\\]]*)\\]\\]></[^>]*:?${tag}[^>]*>|<[^>]*:?${tag}[^>]*>([^<]*)</[^>]*:?${tag}[^>]*>`
  );
  const m = re.exec(text);
  return m ? (m[1] !== undefined ? m[1] : m[2]) : '';
}

/** 在 event 中定位推送内容（对象或 XML 字符串；云开发消息推送常见包装形态兼容） */
function locatePayload(event) {
  if (!event) return '';
  if (typeof event === 'string') return event;
  if (typeof event.xml === 'string') return event.xml;
  if (event.Event || event.event) return event;
  for (const k of ['data', 'Message', 'message', 'pushData', 'body']) {
    if (event[k]) return event[k];
  }
  return event;
}

/** 发货（幂等 + 四重校验）：订单置 paid + members 写档位（仅升不降）。
 * 返回 { delivered, reason }——reason 非空表示拒绝发货（推送不可信），由查单兜底路径权威处理 */
async function deliver(openid, outTradeNo, wxOrderId, productId, actualPrice, transactionId) {
  const res = await db.collection('orders').where({ outTradeNo }).limit(1).get();
  const order = res.data && res.data[0];
  if (!order) {
    console.error('[vpNotify] 订单不存在:', outTradeNo);
    return { delivered: false, reason: 'ORDER_NOT_FOUND' };
  }
  if (order.status === 'paid') return { delivered: true }; // 幂等
  // 校验①归属：推送 OpenId 必须与订单 openid 一致
  if (openid && order.openid && openid !== order.openid) {
    console.error('[vpNotify] 推送 OpenId 与订单归属不一致:', openid, order.openid, outTradeNo);
    return { delivered: false, reason: 'OPENID_MISMATCH' };
  }
  // 校验②金额：GoodsInfo.ActualPrice（分）必须与订单金额一致（防篡改）
  const price = Number(actualPrice);
  if (!isNaN(price) && price > 0 && Number(order.totalFee) !== price) {
    console.error('[vpNotify] 推送金额与订单不一致:', price, order.totalFee, outTradeNo);
    return { delivered: false, reason: 'AMOUNT_MISMATCH' };
  }
  // 校验③道具档位交叉校验：已知道具映射档位必须与订单档位一致
  const pushTier = TIER_BY_PRODUCT[String(productId || '')] || '';
  if (pushTier && order.tier && pushTier !== order.tier) {
    console.error('[vpNotify] 道具档位与订单档位不一致:', productId, pushTier, order.tier, outTradeNo);
    return { delivered: false, reason: 'PRODUCT_TIER_MISMATCH' };
  }
  const now = Date.now();
  await db.collection('orders').doc(order._id).update({
    data: {
      status: 'paid',
      paidAt: now,
      wxOrderId: wxOrderId || '',
      ...(transactionId ? { transactionId } : {}),
      updatedAt: now
    }
  });
  const mRes = await db.collection('members').where({ openid: order.openid || openid }).limit(1).get();
  const member = mRes.data && mRes.data[0];
  const tier = order.tier; // 档位以订单登记为权威（④幂等：已 paid 单不再重复处理）
  if (!member) {
    await db.collection('members').add({
      data: {
        openid: order.openid || openid,
        tier,
        orderId: order._id,
        paidAt: now,
        createdAt: now,
        updatedAt: now
      }
    });
  } else if (RANK[tier] > RANK[member.tier || 'free']) {
    await db.collection('members').doc(member._id).update({
      data: { tier, orderId: order._id, paidAt: now, updatedAt: now }
    });
  }
  console.info('[vpNotify] 发货完成 openid =', order.openid || openid, 'tier =', tier);
  return { delivered: true, reason: '' };
}

/** 退款档位还原：members.tier = 剩余已支付订单中的最高档位（无 → free；跨通道统计） */
async function restoreMemberTier(openid) {
  let tier = 'free';
  try {
    const res = await db.collection('orders').where({ openid, status: 'paid' }).limit(100).get();
    (res.data || []).forEach((o) => {
      if (RANK[o.tier] > RANK[tier]) tier = o.tier;
    });
  } catch (e) {
    console.error('[vpNotify] 退款档位还原（查订单）失败：', e.message);
    return null;
  }
  const now = Date.now();
  const mRes = await db.collection('members').where({ openid }).limit(1).get();
  const member = mRes.data && mRes.data[0];
  if (member) {
    await db.collection('members').doc(member._id).update({ data: { tier, updatedAt: now } });
  } else {
    await db.collection('members').add({ data: { openid, tier, createdAt: now, updatedAt: now } });
  }
  console.info('[vpNotify] 退款还原档位 openid =', openid, 'tier =', tier);
  return tier;
}

/** 退款终态处理：推送触发时机 = 退款完成后；显式失败标记（RefundStatus 含 FAIL/ABNORMAL）置 refund_failed，
 * 其余（含缺省）按退款成功回写（推送丢失仍有 member.listOrders 查单复核兜底）。
 * v2.8.0：状态回写改为条件更新（status 未达终态才写入）——与用户侧 listOrders 复核 / member 定时
 * 对账（refundStatusSyncTimer）并发时防重复覆盖、防旧值覆盖新值；成功回写后档位还原兜底。 */
async function handleRefundNotify(outTradeNo, openid, refundFee, refundStatus) {
  const res = await db.collection('orders').where({ outTradeNo }).limit(1).get();
  const order = res.data && res.data[0];
  if (!order) {
    console.error('[vpNotify] 退款通知订单不存在:', outTradeNo);
    return false;
  }
  if (openid && order.openid && openid !== order.openid) {
    console.error('[vpNotify] 退款推送 OpenId 与订单归属不一致:', openid, order.openid, outTradeNo);
    return false;
  }
  const statusText = String(refundStatus || '').toUpperCase();
  const failed = /FAIL|ABNORMAL|CLOSED/.test(statusText);
  const _ = db.command;
  const now = Date.now();
  if (failed) {
    if (order.status === 'refund_failed') return true;
    const updRes = await db
      .collection('orders')
      .where({ _id: order._id, status: _.neq('refund_failed') })
      .update({ data: { status: 'refund_failed', updatedAt: now } });
    if (!updRes.stats || updRes.stats.updated === 0) {
      console.info('[vpNotify] 退款失败标记并发幂等跳过（已由其他路径回写）:', outTradeNo);
      return true;
    }
    console.info('[vpNotify] 退款失败/异常 outTradeNo =', outTradeNo, 'status =', statusText);
    return true;
  }
  if (order.status === 'refunded') return true; // 幂等
  // v2.8.0：回调返回退款成功 → 直接条件更新为终态 refunded（不依赖定时对账，消除轮询延迟窗口）
  const updRes = await db
    .collection('orders')
    .where({ _id: order._id, status: _.neq('refunded') })
    .update({
      data: {
        status: 'refunded',
        refundedAt: now,
        refundFee: Number(refundFee) || order.refundFee || order.totalFee,
        updatedAt: now
      }
    });
  if (!updRes.stats || updRes.stats.updated === 0) {
    console.info('[vpNotify] 退款完成回写并发幂等跳过（已由其他路径回写）:', outTradeNo);
    return true;
  }
  await restoreMemberTier(order.openid);
  console.info('[vpNotify] 退款完成，档位还原 openid =', order.openid, 'outTradeNo =', outTradeNo);
  return true;
}

exports.main = async (event = {}) => {
  try {
    const payload = locatePayload(event);
    const eventName = pickField(payload, 'Event');
    // v2.8.2 根因修复：xpay 推送的商户订单号实测字段名为 MchOrderId（2026-12-10 日志实锤：
    // {"Event":"xpay_refund_notify","MchOrderId":"LDW...","MchRefundId":...,"RefundFee":"1000",...}），
    // 此前按文档假设取 OutTradeNo 取不到值 → 退款/发货推送全部被拒（MISSING_OUT_TRADE_NO），
    // 重试 15 次耗尽后信号永久丢失。两个字段名均兼容。
    const outTradeNo = pickField(payload, 'OutTradeNo') || pickField(payload, 'MchOrderId');
    const openid = pickField(payload, 'OpenId');
    const wxOrderId = pickField(payload, 'MchOrderNo');
    const transactionId = pickField(payload, 'TransactionId');
    const productId = pickField(payload, 'ProductId');
    const actualPrice = pickField(payload, 'ActualPrice');
    const refundFee = pickField(payload, 'RefundFee');
    const refundStatus = pickField(payload, 'RefundStatus') || pickField(payload, 'refund_status');

    console.info('[vpNotify] 收到推送:', JSON.stringify(event).slice(0, 400));

    if (!eventName) {
      // 无法识别的推送（误路由/探活）：应答成功避免无意义重试
      console.warn('[vpNotify] 无法识别推送事件，event 键:', Object.keys(event || {}).join(','));
      return { ErrCode: 0, ErrMsg: 'success' };
    }
    if (eventName === 'xpay_goods_deliver_notify') {
      if (!outTradeNo) {
        console.error('[vpNotify] 发货推送缺少 OutTradeNo');
        return { ErrCode: 1, ErrMsg: 'MISSING_OUT_TRADE_NO' };
      }
      await deliver(openid, outTradeNo, wxOrderId, productId, actualPrice, transactionId);
      // 拒绝发货（reason 非空）时仍应答 0：停止重试噪音，权威发货由 query_order 查单兜底
      return { ErrCode: 0, ErrMsg: 'success' };
    }
    if (eventName === 'xpay_refund_notify') {
      if (!outTradeNo) {
        console.error('[vpNotify] 退款推送缺少 OutTradeNo');
        return { ErrCode: 1, ErrMsg: 'MISSING_OUT_TRADE_NO' };
      }
      await handleRefundNotify(outTradeNo, openid, refundFee, refundStatus);
      return { ErrCode: 0, ErrMsg: 'success' };
    }
    // 其他事件（代币/投诉/风控/iOS 退款问询）：本期仅记录日志，应答成功
    console.warn('[vpNotify] 未处理的事件类型:', eventName);
    return { ErrCode: 0, ErrMsg: 'success' };
  } catch (e) {
    console.error('[vpNotify] 处理失败:', e.message);
    // 返回非 0 触发平台重试（最多 15 次）；推送丢失仍有 query_order 查单兜底
    return { ErrCode: 1, ErrMsg: 'INTERNAL_ERROR' };
  }
};
