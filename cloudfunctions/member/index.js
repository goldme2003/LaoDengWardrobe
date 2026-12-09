/** 会员中心云函数（v1.9.0，F-19；v2.5.0 改造为微信支付「直连商户模式」APIv3 通道）
 * 入参：{ action: 'ping' | 'getMember' | 'createOrder' | 'queryOrder' | 'listOrders' | 'refundOrder', tier?, orderId?, reason? }
 * 出参：
 *   getMember   → { code:'OK', tier:'free'|'vip'|'svip' }
 *   createOrder → { code:'OK', orderId, payData: { timeStamp, nonceStr, package, signType:'RSA', paySign } }
 *              或 { code:'ALREADY_MEMBER'|'NOT_CONFIGURED'|'BAD_PARAM'|'PAY_ERROR'|'DB_ERROR', message?, provider? }
 *   queryOrder  → { code:'OK'|'NOT_PAID'|'BAD_PARAM'|'NOT_CONFIGURED', delivered?, tier?, message?, provider? }
 *   listOrders  → { code:'OK', orders:[...] }
 *   refundOrder → { code:'OK'|'REFUND_IN_PROGRESS'|'ALREADY_REFUNDED'|'REFUND_WINDOW_EXPIRED'|'REFUND_FAILED'|..., ... }
 *   （v2.6.5：refundOrder 自助退款窗口期为支付成功后 24 小时——超期返回 REFUND_WINDOW_EXPIRED，须联系客服说明原因人工处理）
 * 模式说明（v2.5.0）：需求方商户号为「普通商户（直连）」，无下属特约商户——按需求方确认由最初的
 * 服务商模式（/v3/pay/partner/...）改为直连模式：
 *   1. JSAPI 下单：POST /v3/pay/transactions/jsapi（appid + mchid + payer.openid，无 sp/sub 字段）；
 *   2. 查单：GET /v3/pay/transactions/out-trade-no/{out_trade_no}?mchid=；
 *   3. 退款：POST /v3/refund/domestic/refunds（全额退款）；退款单查询 GET /v3/refund/domestic/refunds/out-refund-no/{单号}；
 *   4. 回调：与直连模式一致（payCallback 云函数，验签 + AES-256-GCM 解密），notify_url 为云开发 HTTP 访问服务地址；
 *   5. 凭据（云函数环境变量，禁止写入代码/文档）：
 *      WP_MCHID（直连商户号）、WP_MCH_SERIAL_NO（商户 API 证书序列号）、
 *      WP_MCH_PRIVATE_KEY（商户 API 私钥 PEM，换行以 \\n 转义）、WP_APIV3_KEY（32 位）、
 *      WP_NOTIFY_URL（回调地址）、WX_APPID（小程序 AppID）；
 *   6. 请求签名：Authorization: WECHATPAY2-SHA256-RSA2048（五段式签名串，商户私钥 RSA-SHA256）；
 *   7. 发货：以回调推送（TRANSACTION.SUCCESS）为主，推送丢失由 queryOrder 查单兜底补发货；
 *      发货前校验金额与订单一致（防篡改）；会员档位以云端 members 集合为唯一权威。
 * 价格说明：VIP 1990 分 / SVIP 2990 分（与 src/config/membership.ts 一致，v2.6.11 起固定正式价）；
 *   VIP 升级 SVIP 补差价 = 两档差额。 */
const cloud = require('wx-server-sdk');
const crypto = require('crypto');
const https = require('https');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();

/** 档位价格（分）：正式价 VIP 1990（¥19.9）/ SVIP 2990（¥29.9），与 MP 端 src/config/membership.ts 保持一致。
 * v2.6.11 上线版起固定为正式价，不再经 WP_PRICE_* 环境变量覆盖（测试期覆盖机制已移除，避免遗留测试价导致误收款）。 */
const TIERS = {
  vip: { label: 'VIP', totalFee: 1990 },
  svip: { label: 'SVIP', totalFee: 2990 }
};

/** 直连商户凭据（全部经云函数环境变量注入；统一 trim 防御粘贴首尾空格污染） */
const MCHID = (process.env.WP_MCHID || '').trim();
const MCH_SERIAL_NO = (process.env.WP_MCH_SERIAL_NO || '').trim();
const APIV3_KEY = (process.env.WP_APIV3_KEY || '').trim();
const NOTIFY_URL = (process.env.WP_NOTIFY_URL || '').trim();
const MINI_APPID = (process.env.WX_APPID || 'wx39b06c23f0c0b71e').trim();

/** 商户 API 私钥（PEM；环境变量中换行以 \\n 存放）。
 * 健壮解析：还原换行 → 清除 \r 与全部空白 → 提取 BEGIN/END 间 Base64（无标记则整体视为主体）
 * → 仅保留 Base64 合法字符 → 按 64 字符/行重建标准 PEM。
 * 误贴证书（apiclient_cert.pem）时抛出明确错误，避免笼统的 no start line。 */
function merchantPrivateKey() {
  const raw = process.env.WP_MCH_PRIVATE_KEY || '';
  if (!raw) return '';
  const text = raw.replace(/\\n/g, '\n').replace(/\r/g, '').trim();
  if (/BEGIN CERTIFICATE/.test(text)) {
    throw new Error(
      'WP_MCH_PRIVATE_KEY_IS_CERT: 粘贴的是证书(apiclient_cert.pem)，请改为私钥(apiclient_key.pem)的内容'
    );
  }
  const m = /-----BEGIN([^-]*)-----([\s\S]*?)-----END[^-]*-----/.exec(text);
  const label = m && /RSA/.test(m[1]) ? 'RSA PRIVATE KEY' : 'PRIVATE KEY';
  const b64 = (m ? m[2] : text).replace(/[^A-Za-z0-9+/=]/g, '');
  if (!b64) return '';
  const lines = b64.match(/.{1,64}/g) || [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----`;
}

const REQUIRED_CONFIG = () => ({
  mchid: MCHID,
  mchSerial: MCH_SERIAL_NO,
  privateKey: process.env.WP_MCH_PRIVATE_KEY || '',
  apiv3Key: APIV3_KEY,
  notifyUrl: NOTIFY_URL
});

const isConfigured = () => {
  const c = REQUIRED_CONFIG();
  return Object.keys(c).every((k) => !!c[k]);
};

const randStr = (len = 32) => {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let s = '';
  for (let i = 0; i < len; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return s;
};

/** RSA-SHA256 商户私钥签名（APIv3 请求签名 / 前端拉起支付 paySign 共用） */
function signRSA(message) {
  const key = merchantPrivateKey();
  if (!key) throw new Error('MERCHANT_PRIVATE_KEY_MISSING');
  return crypto.createSign('RSA-SHA256').update(message, 'utf8').sign(key, 'base64');
}

/** 构造 APIv3 Authorization 头（官方「商户签名」规范：5 段式签名串，末尾含换行） */
function authHeader(method, canonicalUrl, body) {
  const timestamp = Math.floor(Date.now() / 1000);
  const nonce = randStr(32);
  const message = `${method}\n${canonicalUrl}\n${timestamp}\n${nonce}\n${body || ''}\n`;
  const signature = signRSA(message);
  return (
    'WECHATPAY2-SHA256-RSA2048 ' +
    `mchid="${MCHID}",nonce_str="${nonce}",timestamp="${timestamp}",serial_no="${MCH_SERIAL_NO}",signature="${signature}"`
  );
}

/** 微信支付 APIv3 请求封装（api.mch.weixin.qq.com；返回 HTTP 状态码 + JSON 应答） */
function mchRequest(method, urlPathWithQuery, bodyObj) {
  const body = bodyObj ? JSON.stringify(bodyObj) : '';
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: 'api.mch.weixin.qq.com',
        path: urlPathWithQuery,
        method,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': 'LaodengWardrobe/2.5.0',
          Authorization: authHeader(method, urlPathWithQuery, body),
          ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {})
        },
        timeout: 15000
      },
      (res) => {
        let buf = '';
        res.on('data', (c) => (buf += c));
        res.on('error', (e) => reject(new Error('WP_HTTP_ERROR: ' + e.message)));
        res.on('end', () => {
          let json = null;
          try {
            json = buf ? JSON.parse(buf) : null;
          } catch (e) {
            json = null;
          }
          resolve({ status: res.statusCode, json, raw: buf.slice(0, 500) });
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('WP_HTTP_TIMEOUT'));
    });
    req.on('error', (e) => reject(e));
    if (body) req.write(body);
    req.end();
  });
}

const contextTier = async (openid) => {
  try {
    const res = await db.collection('members').where({ openid }).limit(1).get();
    const doc = res.data && res.data[0];
    if (doc && (doc.tier === 'vip' || doc.tier === 'svip')) return doc.tier;
    return 'free';
  } catch (e) {
    console.error('[member] 查询会员档位失败：', e.message);
    return 'free';
  }
};

/** 发货（订单置 paid + members 写入档位；幂等：订单已 paid 直接返回）
 * 发货前须由调用方完成金额校验（transaction.amount.total === order.totalFee） */
async function deliverOrder(order, transactionId) {
  if (order.status === 'paid') return { delivered: false };
  const now = Date.now();
  await db.collection('orders').doc(order._id).update({
    data: {
      status: 'paid',
      paidAt: now,
      transactionId: transactionId || order.transactionId || '',
      updatedAt: now
    }
  });
  const mRes = await db.collection('members').where({ openid: order.openid }).limit(1).get();
  const member = mRes.data && mRes.data[0];
  const RANK = { free: 0, vip: 1, svip: 2 };
  if (!member) {
    await db.collection('members').add({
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
    await db.collection('members').doc(member._id).update({
      data: { tier: order.tier, orderId: order._id, paidAt: now, updatedAt: now }
    });
  }
  console.info('[member] 发货完成 openid =', order.openid, 'tier =', order.tier);
  return { delivered: true };
}

/** 查单（官方 GET /v3/pay/transactions/out-trade-no/{out_trade_no}?mchid=）
 * trade_state 枚举：SUCCESS 已支付 / REFUND 已退款 / NOTPAY 未支付 / CLOSED 已关闭 /
 * USERPAYING 用户支付中 / REVOKED 已撤销 / PAYERROR 支付失败 */
async function queryWxPayOrder(outTradeNo) {
  const path = `/v3/pay/transactions/out-trade-no/${encodeURIComponent(outTradeNo)}?mchid=${encodeURIComponent(MCHID)}`;
  const { status, json, raw } = await mchRequest('GET', path);
  const state = json && json.trade_state ? String(json.trade_state).toUpperCase() : '';
  const paid = status === 200 && state === 'SUCCESS';
  console.info('[member] 查单应答:', status, raw.slice(0, 400));
  return { status, json, raw, paid, state };
}

// ==================== 退款 ====================

/** 退款档位还原：members.tier = 该用户剩余已支付订单（不含退款中/已退款/未支付）中的最高档位 */
async function restoreMemberTier(openid) {
  const RANK = { free: 0, vip: 1, svip: 2 };
  let tier = 'free';
  try {
    const res = await db.collection('orders').where({ openid, status: 'paid' }).limit(100).get();
    (res.data || []).forEach((o) => {
      if (RANK[o.tier] > RANK[tier]) tier = o.tier;
    });
  } catch (e) {
    console.error('[member] 退款档位还原（查订单）失败：', e.message);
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
  console.info('[member] 退款还原档位 openid =', openid, 'tier =', tier);
  return tier;
}

/** 退款单查询（官方 GET /v3/refund/domestic/refunds/out-refund-no/{out_refund_no}）
 * status 枚举：SUCCESS 退款成功 / PROCESSING 退款处理中 / ABNORMAL 退款异常 / CLOSED 退款关闭 */
async function queryWxRefundOrder(outRefundNo) {
  const path = `/v3/refund/domestic/refunds/out-refund-no/${encodeURIComponent(outRefundNo)}`;
  const { status, json, raw } = await mchRequest('GET', path);
  const state = json && json.status ? String(json.status).toUpperCase() : '';
  console.info('[member] 退款单查询应答:', status, raw.slice(0, 400));
  return { status, json, state };
}

/** 「退款中」订单向平台复核最新状态并回写订单（用户重进页面即可看到退款进度）。
 * v2.8.0：历史直连单缺退款单号（早期版本未落库 refundOrderId）时，以支付查单 trade_state
 * 兜底判定——REFUND = 平台侧退款已完成 → 回写 refunded 并还原档位（存量卡单自动修正）。
 * detailSink（可选）：传入对象时回传诊断明细（directTradeState / directQueryError），不改变返回契约。 */
async function refreshRefundStatus(order, detailSink) {
  // v2.8.0 支付查单兜底：trade_state = REFUND 即平台侧退款已完成（退款单号缺失/退款单资源
  // 失效——如换 AppID/商户后历史退款单查不到——均以此判定存量卡单并自动回写终态）
  const tradeStateFallback = async () => {
    try {
      const { state } = await queryWxPayOrder(order.outTradeNo);
      if (detailSink) detailSink.directTradeState = state;
      if (state === 'REFUND') {
        const now = Date.now();
        await db.collection('orders').doc(order._id).update({
          data: { status: 'refunded', refundedAt: order.refundedAt || now, updatedAt: now }
        });
        await restoreMemberTier(order.openid);
        console.info('[member] 历史单退款兜底回写（trade_state=REFUND）:', order.outTradeNo);
        return 'refunded';
      }
    } catch (e) {
      if (detailSink) detailSink.directQueryError = String(e.message).slice(0, 120);
      console.warn('[member] 退款状态兜底（支付查单）失败：', e.message);
    }
    return order.status === 'refunded' ? 'refunded' : 'refunding';
  };
  if (!order.refundOrderId) return tradeStateFallback();
  try {
    const { state } = await queryWxRefundOrder(order.refundOrderId);
    if (detailSink) detailSink.refundState = state;
    const now = Date.now();
    if (state === 'SUCCESS') {
      await db.collection('orders').doc(order._id).update({
        data: { status: 'refunded', refundedAt: now, updatedAt: now }
      });
      return 'refunded';
    }
    if (state === 'ABNORMAL' || state === 'CLOSED') {
      await db.collection('orders').doc(order._id).update({
        data: { status: 'refund_failed', updatedAt: now }
      });
      return 'refund_failed';
    }
    if (!state) return await tradeStateFallback();
    return 'refunding';
  } catch (e) {
    if (detailSink) detailSink.refundQueryError = String(e.message).slice(0, 120);
    console.warn('[member] 退款状态复核失败：', e.message);
    return 'refunding';
  }
}

/** 发起退款（官方 POST /v3/refund/domestic/refunds；全额退款 refund = total） */
async function refundWxPayOrder(outTradeNo, totalFee, reasonText) {
  const outRefundNo = `LDWR${Date.now()}${Math.floor(Math.random() * 1000)
    .toString()
    .padStart(3, '0')}`.slice(0, 64);
  const body = {
    out_trade_no: outTradeNo,
    out_refund_no: outRefundNo,
    amount: { refund: totalFee, total: totalFee, currency: 'CNY' }
  };
  if (reasonText) body.reason = String(reasonText).slice(0, 80);
  if (NOTIFY_URL) body.notify_url = NOTIFY_URL;
  const { status, json, raw } = await mchRequest('POST', '/v3/refund/domestic/refunds', body);
  console.info('[member] refund 应答:', status, raw.slice(0, 400));
  return { status, json, outRefundNo };
}

/** v2.8.0 退款状态定时对账（timer 触发器自动触发，亦可云开发控制台手工触发测试）。
 * 根因背景：退款终态此前仅由两条被动路径修正——xpay_refund_notify 推送（处理失败重试 15 次后
 * 放弃）与用户进账单页触发的 listOrders 复核；推送丢失且用户未回访时，订单将长期停留
 * 「退款处理中」。本任务定期比对平台侧实际退款状态与本地存储状态，实际退款已完成而本地仍为
 * 「退款中」时自动回写终态（并兜底还原档位）。
 * 单笔独立容错：一笔失败不影响其余；全部写入幂等（终态回写，重复执行无副作用）。
 * 触发器配置见本目录 config.json（refundStatusSyncTimer，每 5 分钟）。 */
async function syncRefundOrders() {
  const startedAt = Date.now();
  let scanned = 0;
  let refunded = 0;
  let failed = 0;
  let errors = 0;
  const details = [];
  try {
    const res = await db
      .collection('orders')
      .where({ status: 'refunding' })
      .orderBy('updatedAt', 'asc')
      .limit(100)
      .get();
    const orders = res.data || [];
    scanned = orders.length;
    // 虚拟支付交易层复核（query_order：8=退款成功 / 7=退款失败 / 其余仍在途）；直连历史单走旧通道复核
    const vp = require('./vp-actions.js');
    vp.bindDb(db);
    for (const order of orders) {
      const detail = { outTradeNo: order.outTradeNo || order._id, channel: order.payChannel || '' };
      try {
        detail.result =
          order.payChannel === 'virtual'
            ? await vp.refreshVirtualRefundStatus(order)
            : await refreshRefundStatus(order, detail);
        if (detail.result === 'refunded') refunded++;
        else if (detail.result === 'refund_failed') failed++;
      } catch (e) {
        errors++;
        detail.error = String(e.message).slice(0, 120);
        console.error('[member] 退款定时对账单笔失败:', order.outTradeNo || order._id, e.message);
      }
      details.push(detail);
    }
  } catch (e) {
    console.error('[member] 退款定时对账扫描失败:', e.message);
    return { code: 'SYNC_ERROR', message: e.message };
  }
  console.info(
    '[member] 退款定时对账完成: scanned =', scanned, 'refunded =', refunded,
    'refund_failed =', failed, 'errors =', errors, 'elapsed =', Date.now() - startedAt, 'ms'
  );
  return {
    code: 'OK',
    scanned,
    refunded,
    refundFailed: failed,
    errors,
    details,
    elapsedMs: Date.now() - startedAt
  };
}

exports.main = async (event = {}) => {
  const { OPENID } = cloud.getWXContext();
  const action = event.action || 'getMember';

  // ---------- v2.8.0 timer 触发器路由：定时对账事件不携带 action/openid，先于用户请求分发 ----------
  if (
    event &&
    (event.Type === 'Timer' || event.$Type === 'Timer' || event.TriggerName || event.triggerName)
  ) {
    return await syncRefundOrders();
  }

  // ---------- v2.7.0 支付通道路由（方案 A：双通道并存）----------
  // PAY_CHANNEL=virtual（默认，虚拟支付合规通道）：createOrder/queryOrder/refundOrder/listOrders
  // 统一转调 vp-actions 虚拟支付交易层（vp-core/vp-actions 独立模块，与旧代码无耦合）。
  // PAY_CHANNEL 配置为其他值（如 direct）时落回下方旧直连 JSAPI 分支——旧代码完整保留，
  // 虚拟支付通道下不可达（= 不可用状态，不再对外收款；历史 jsapi 单人工售后仍可走直连凭据）。
  if ((process.env.PAY_CHANNEL || 'virtual').trim() === 'virtual') {
    const vp = require('./vp-actions.js');
    vp.bindDb(db);
    if (action === 'ping') return vp.handleVirtualAction('ping', event, OPENID);
    if (
      action === 'createOrder' ||
      action === 'queryOrder' ||
      action === 'refundOrder' ||
      action === 'listOrders'
    ) {
      return vp.handleVirtualAction(action, event, OPENID);
    }
  }

  if (action === 'ping') {
    const c = REQUIRED_CONFIG();
    return {
      code: 'OK',
      channel: 'wechatpay-direct',
      mode: 'jsapi',
      hasMchid: !!c.mchid,
      hasMchSerial: !!c.mchSerial,
      hasPrivateKey: !!c.privateKey,
      hasApiv3Key: !!c.apiv3Key,
      hasNotifyUrl: !!c.notifyUrl,
      configured: isConfigured(),
      prices: { vip: TIERS.vip.totalFee, svip: TIERS.svip.totalFee },
      collections: ['members', 'orders']
    };
  }

  if (!OPENID) {
    return { code: 'UNAUTHORIZED', message: '无法获取用户身份' };
  }

  if (action === 'getMember') {
    const tier = await contextTier(OPENID);
    return { code: 'OK', tier };
  }

  // ---------- 直连模式 JSAPI 下单：返回 wx.requestPayment 拉起参数 ----------
  if (action === 'createOrder') {
    const tier = event.tier;
    if (!TIERS[tier]) {
      return { code: 'BAD_PARAM', message: '无效的会员档位' };
    }
    if (!isConfigured()) {
      console.error('[member] 直连支付凭据缺失：', JSON.stringify(REQUIRED_CONFIG()).replace(/:"[^"]+"/g, ':"***"'));
      return { code: 'NOT_CONFIGURED', message: '支付能力开通配置中，请稍后再试' };
    }
    // 已开通同档位或更高档位：无需重复购买（SVIP 为最高档）
    const current = await contextTier(OPENID);
    if (current === 'svip' || current === tier) {
      return {
        code: 'ALREADY_MEMBER',
        message: current === 'svip' ? '已开通 SVIP，无需重复开通' : '已开通该档位'
      };
    }
    // v2.2.0 起：VIP 升级 SVIP 仅补差价（升级单金额 = SVIP 价 − VIP 价，权益直接覆盖）
    const isUpgrade = tier === 'svip' && current === 'vip';
    const totalFee = isUpgrade ? TIERS.svip.totalFee - TIERS.vip.totalFee : TIERS[tier].totalFee;
    // 金额守卫：amount.total 须为整数分（配置异常时给出明确提示，而非微信侧晦涩报错）
    if (!Number.isInteger(totalFee) || totalFee < 1) {
      console.error('[member] 价格配置非法:', tier, totalFee);
      return {
        code: 'BAD_PARAM',
        message: `价格配置错误（${tier} = ${totalFee}）：价格须为整数分（VIP 1990 / SVIP 2990）`,
      };
    }
    // 业务单号：8–32 位、仅字母/数字/_/-、不以下划线开头（官方要求）
    const outTradeNo = `LDW${Date.now()}${Math.floor(Math.random() * 1000)
      .toString()
      .padStart(3, '0')}`.slice(0, 32);
    let orderId = '';
    try {
      const res = await db.collection('orders').add({
        data: {
          openid: OPENID,
          tier,
          totalFee,
          upgrade: isUpgrade,
          payMode: 'jsapi',
          payChannel: 'wechatpay',
          outTradeNo,
          status: 'created',
          createdAt: Date.now()
        }
      });
      orderId = res._id || '';
    } catch (e) {
      console.error('[member] 订单登记失败：', e.message);
      return { code: 'DB_ERROR', message: '订单登记失败' };
    }
    // JSAPI 下单（直连模式）：appid = 小程序 AppID，openid = 当前用户
    const orderBody = {
      appid: MINI_APPID,
      mchid: MCHID,
      description: `老登衣柜会员${isUpgrade ? '升级补差价' : ''}`,
      out_trade_no: outTradeNo,
      notify_url: NOTIFY_URL,
      amount: { total: totalFee, currency: 'CNY' },
      attach: JSON.stringify({ tier, openid: OPENID, upgrade: isUpgrade }),
      payer: { openid: OPENID }
    };
    try {
      const { status, json } = await mchRequest('POST', '/v3/pay/transactions/jsapi', orderBody);
      if (status !== 200 || !json || !json.prepay_id) {
        console.error(
          '[member] JSAPI 下单失败:',
          status,
          JSON.stringify(json || {}).slice(0, 400),
          '| 请求体摘要:',
          JSON.stringify({
            appid: orderBody.appid,
            mchid: orderBody.mchid,
            payer: orderBody.payer,
            notify_url: orderBody.notify_url,
            out_trade_no: orderBody.out_trade_no,
            amount: orderBody.amount
          })
        );
        return {
          code: 'PAY_ERROR',
          orderId,
          message: '下单失败，请稍后重试',
          provider: { status, code: json && json.code, msg: json && json.message }
        };
      }
      // 拉起支付签名（官方「小程序调起支付」：appid/时间戳/随机串/prepay_id 五段式，商户私钥 RSA-SHA256）
      const timeStamp = String(Math.floor(Date.now() / 1000));
      const nonceStr = randStr(32);
      const packageVal = `prepay_id=${json.prepay_id}`;
      const paySign = signRSA(`${MINI_APPID}\n${timeStamp}\n${nonceStr}\n${packageVal}\n`);
      return {
        code: 'OK',
        orderId,
        payData: { timeStamp, nonceStr, package: packageVal, signType: 'RSA', paySign }
      };
    } catch (e) {
      console.error('[member] 下单请求异常：', e.message);
      return { code: 'PAY_ERROR', orderId, message: '下单请求异常，请稍后重试', provider: { error: String(e.message || e).slice(0, 200) } };
    }
  }

  // ---------- 兜底查单：发货推送丢失时前端调用，查到已支付即补发货 ----------
  // orderId 缺省时自动定位该用户最近一笔未完成订单（7 天内）；响应携带订单档位 tier，
  // 供前端以该档位为门槛轮询生效（修复 SVIP 被已有 VIP 误判为开通成功的竞态）
  if (action === 'queryOrder') {
    if (!isConfigured()) {
      return { code: 'NOT_CONFIGURED', message: '支付能力开通配置中' };
    }
    let order = null;
    try {
      if (event.orderId) {
        const res = await db.collection('orders').doc(event.orderId).get();
        order = res.data;
        if (order && order.openid !== OPENID) order = null;
      } else {
        const res = await db
          .collection('orders')
          .where({ openid: OPENID, status: 'created' })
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
      const { paid, json, state } = await queryWxPayOrder(order.outTradeNo);
      if (!paid) {
        return {
          code: 'NOT_PAID',
          message: '订单未支付完成',
          tier: order.tier,
          tradeState: state,
          provider: { tradeStateDesc: json && json.trade_state_desc }
        };
      }
      // 发货前金额校验（防回调/查单数据被篡改）
      const paidTotal = json && json.amount ? Number(json.amount.total) : NaN;
      if (isNaN(paidTotal) || paidTotal !== Number(order.totalFee)) {
        console.error('[member] 查单金额与订单不一致:', paidTotal, order.totalFee);
        return {
          code: 'AMOUNT_MISMATCH',
          tier: order.tier,
          message: '订单金额校验失败，请联系开发者处理'
        };
      }
      const transactionId = (json && json.transaction_id) || '';
      const { delivered } = await deliverOrder(order, transactionId);
      return { code: 'OK', delivered, tier: order.tier, message: delivered ? '已补发货' : '订单已完成' };
    } catch (e) {
      console.error('[member] 查单失败：', e.message);
      return { code: 'QUERY_ERROR', message: '查单失败，请稍后重试' };
    }
  }

  // ---------- 订单列表（售后卡展示 + 退款状态复核） ----------
  if (action === 'listOrders') {
    try {
      // v2.6.2：仅返回「已支付」账单（paid/refunding/refunded/refund_failed）——未支付/已关闭
      // 订单（paidAt 为空）不是账单，此前被一并展示为「VIP · ¥0.10 · -」，且可能把真正的
      // 已支付账单挤出 limit(10) 列表；按状态过滤并按支付时间倒序、限额放宽到 20 笔
      const _ = db.command;
      const res = await db
        .collection('orders')
        .where({ openid: OPENID, status: _.in(['paid', 'refunding', 'refunded', 'refund_failed']) })
        .orderBy('paidAt', 'desc')
        .limit(20)
        .get();
      const out = [];
      for (const o of res.data || []) {
        let status = o.status;
        if (status === 'refunding') {
          status = await refreshRefundStatus(o);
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
      console.error('[member] 订单列表查询失败：', e.message);
      return { code: 'DB_ERROR', message: '订单查询失败' };
    }
  }

  // ---------- 申请退款（原因必填；受理后档位自动还原，金额原路退回） ----------
  if (action === 'refundOrder') {
    const reason = String(event.reason || '').trim();
    if (!reason) {
      return { code: 'BAD_PARAM', message: '请填写退款原因' };
    }
    if (!isConfigured()) {
      return { code: 'NOT_CONFIGURED', message: '支付能力开通配置中' };
    }
    // 定位订单：orderId 优先（校验归属），缺省取最近一笔已支付订单
    let order = null;
    try {
      if (event.orderId) {
        const res = await db.collection('orders').doc(event.orderId).get();
        order = res.data;
        if (order && order.openid !== OPENID) order = null;
      } else {
        const res = await db
          .collection('orders')
          .where({ openid: OPENID, status: 'paid' })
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
      const st = await refreshRefundStatus(order);
      return st === 'refunded'
        ? { code: 'OK', refundState: 'refunded', message: '退款已完成' }
        : { code: 'REFUND_IN_PROGRESS', message: '退款处理中，请稍后查看结果' };
    }
    if (order.status !== 'paid' && order.status !== 'refund_failed') {
      return { code: 'BAD_PARAM', message: '订单不可退款' };
    }
    // v2.6.5：自助退款窗口期 24 小时（自支付成功起算，与前端展示口径一致）；超期无自助入口，
    // 须联系客服说明原因后人工处理
    const REFUND_WINDOW_MS = 24 * 60 * 60 * 1000;
    const paidAt = Number(order.paidAt) || 0;
    if (!paidAt || Date.now() - paidAt > REFUND_WINDOW_MS) {
      return {
        code: 'REFUND_WINDOW_EXPIRED',
        message: '已超过支付后 24 小时自助退款期，无法在此直接退款，请联系客服说明原因后由客服处理'
      };
    }
    // 查单：确认支付状态与实付金额（全额退款 refund = total）
    let transactionId = '';
    let totalFee = Number(order.totalFee) || 0;
    try {
      const { paid, json, state } = await queryWxPayOrder(order.outTradeNo);
      if (json) transactionId = json.transaction_id || '';
      if (state === 'REFUND') {
        // 平台侧该单已处于退款流程（此前已发起但未落库）：标记退款中并还原档位
        await db.collection('orders').doc(order._id).update({
          data: { status: 'refunding', updatedAt: Date.now() }
        });
        const restoredTier = await restoreMemberTier(order.openid);
        return { code: 'OK', refundState: 'refunding', restoredTier, message: '退款处理中' };
      }
      if (!paid) {
        return { code: 'NOT_PAID', message: '订单未支付完成，无法退款' };
      }
      const wxTotal = json && json.amount ? Number(json.amount.total) : NaN;
      if (!isNaN(wxTotal) && wxTotal > 0) totalFee = wxTotal;
    } catch (e) {
      console.error('[member] 退款前查单失败：', e.message);
      return { code: 'QUERY_ERROR', message: '退款初始化失败，请稍后重试' };
    }
    // 发起退款任务（HTTP 200 受理）
    try {
      const { status, json, outRefundNo } = await refundWxPayOrder(order.outTradeNo, totalFee, reason);
      if (status === 200 && json) {
        const wxRefundState = String(json.status || '').toUpperCase();
        const now = Date.now();
        const finalRefunded = wxRefundState === 'SUCCESS';
        await db.collection('orders').doc(order._id).update({
          data: {
            status: finalRefunded ? 'refunded' : 'refunding',
            refundOrderId: json.out_refund_no || outRefundNo,
            transactionId: json.transaction_id || transactionId || '',
            refundFee: Number(json.amount && json.amount.refund) || totalFee,
            refundReason: reason,
            refundAcceptedAt: now,
            ...(finalRefunded ? { refundedAt: now } : {}),
            updatedAt: now
          }
        });
        const restoredTier = await restoreMemberTier(order.openid);
        return {
          code: 'OK',
          refundState: finalRefunded ? 'refunded' : 'refunding',
          refundFee: totalFee,
          restoredTier
        };
      }
      console.error('[member] refund 失败:', status, JSON.stringify(json || {}).slice(0, 400));
      return {
        code: 'REFUND_FAILED',
        message: '退款发起失败：' + ((json && json.message) || '平台异常'),
        provider: { status, code: json && json.code, msg: json && json.message }
      };
    } catch (e) {
      console.error('[member] 退款请求异常：', e.message);
      return { code: 'REFUND_FAILED', message: '退款请求异常，请稍后重试' };
    }
  }

  return { code: 'BAD_PARAM', message: '未知 action' };
};
