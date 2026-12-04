/** 微信支付「直连商户模式」回调通知云函数（v2.5.0 重写；v2.5.0 后期由服务商模式改为直连模式——
 * 验签/解密/事件处理两种模式完全一致，仅 member 下单侧接口不同）
 * 接入方式：微信云开发「HTTP 访问服务」（云接入）将本函数暴露为 HTTPS 端点，
 * 地址经 member 云函数环境变量 WP_NOTIFY_URL 注入（下单 notify_url / 退款 notify_url 共用）。
 * 官方规范（APIv3 回调通知）：
 *   1. 请求头携带 Wechatpay-Timestamp / Wechatpay-Nonce / Wechatpay-Signature / Wechatpay-Serial；
 *   2. 验签：签名串 = '时间戳\n随机串\n请求体\n'，用「微信支付公钥」（WP_PLATFORM_PUBLIC_KEY，
 *      公钥 ID WP_PLATFORM_SERIAL）做 RSA-SHA256 验签；时间戳与当前偏差超过 300 秒判为失败；
 *   3. 报文体 { id, event_type, resource: { algorithm, ciphertext, nonce, associated_data } }，
 *      resource 用 APIv3 密钥 AES-256-GCM 解密（iv = nonce，aad = associated_data，末 16 字节为 authTag）；
 *   4. 处理事件：
 *      - TRANSACTION.SUCCESS：支付成功 → 订单置 paid + members 写档位（幂等 + 金额一致性校验）；
 *      - REFUND.SUCCESS / REFUND.ABNORMAL / REFUND.CLOSED：退款终态 → 订单置 refunded / refund_failed，
 *        退款成功时还原会员档位；
 *      - 其余事件直接应答 SUCCESS（避免平台无意义重试）。
 *   5. 应答规范：HTTP 200 + { code:'SUCCESS', message:'成功' }；处理失败返回 5xx + { code:'FAIL' }
 *      触发平台重试（官方 15s/15s/30s/…/最长 24h），推送丢失仍有 member.queryOrder 查单兜底。
 * 兼容：云接入 event 为 { headers, body, isBase64Encoded, ... }；headers 键可能为小写，均兼容。 */
const cloud = require('wx-server-sdk');
const crypto = require('crypto');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const RANK = { free: 0, vip: 1, svip: 2 };

/** 微信支付公钥（环境变量注入，PEM，\n 用 \\n 转义；公钥 ID 形如 PUB_KEY_ID_xxx）。
 * 健壮解析：还原换行 → 清除 \r 与全部空白 → 提取 BEGIN/END 间 Base64（无标记则整体视为主体）
 * → 仅保留 Base64 合法字符 → 按 64 字符/行重建标准 PEM（与 member 私钥解析同方案）。
 * 误贴私钥/证书时抛出明确错误，避免笼统的 no start line。 */
function platformPublicKey() {
  const raw = process.env.WP_PLATFORM_PUBLIC_KEY || '';
  if (!raw) return '';
  const text = raw.replace(/\\n/g, '\n').replace(/\r/g, '').trim();
  if (/BEGIN (RSA )?PRIVATE KEY/.test(text)) {
    throw new Error(
      'WP_PLATFORM_PUBLIC_KEY_IS_PRIVATE: 粘贴的是私钥，请改为商户平台「微信支付公钥」页面的公钥内容'
    );
  }
  if (/BEGIN CERTIFICATE/.test(text)) {
    throw new Error(
      'WP_PLATFORM_PUBLIC_KEY_IS_CERT: 粘贴的是证书，请改为商户平台「API 安全 → 微信支付公钥」页面的公钥内容'
    );
  }
  const m = /-----BEGIN([^-]*)-----([\s\S]*?)-----END[^-]*-----/.exec(text);
  const b64 = (m ? m[2] : text).replace(/[^A-Za-z0-9+/=]/g, '');
  if (!b64) return '';
  const lines = b64.match(/.{1,64}/g) || [];
  return `-----BEGIN PUBLIC KEY-----\n${lines.join('\n')}\n-----END PUBLIC KEY-----`;
}

/** 大小写不敏感取请求头 */
function getHeader(headers, name) {
  if (!headers) return '';
  const target = name.toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === target) return String(headers[k] || '');
  }
  return '';
}

/** 验签：签名串 = '时间戳\n随机串\n请求体\n'，微信支付公钥 RSA-SHA256 */
function verifySignature(rawBody, timestamp, nonce, signatureB64) {
  const pubKey = platformPublicKey();
  if (!pubKey || !timestamp || !nonce || !signatureB64) return false;
  // 官方建议：时间戳偏差超过 300 秒的应答视为失败（防重放）
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(Math.floor(Date.now() / 1000) - ts) > 300) return false;
  try {
    return crypto
      .createVerify('RSA-SHA256')
      .update(`${timestamp}\n${nonce}\n${rawBody}\n`, 'utf8')
      .verify(pubKey, signatureB64, 'base64');
  } catch (e) {
    console.error('[payCallback] 验签异常:', e.message);
    return false;
  }
}

/** AES-256-GCM 解密回调资源（APIv3 密钥；末 16 字节为 authTag） */
function decryptResource(resource) {
  const key = process.env.WP_APIV3_KEY || '';
  if (!key || key.length !== 32) throw new Error('APIV3_KEY_INVALID');
  const ciphertext = Buffer.from(resource.ciphertext, 'base64');
  const data = ciphertext.subarray(0, ciphertext.length - 16);
  const authTag = ciphertext.subarray(ciphertext.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(key, 'utf8'), resource.nonce);
  decipher.setAuthTag(authTag);
  if (resource.associated_data) decipher.setAAD(Buffer.from(resource.associated_data, 'utf8'));
  const plain = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  return JSON.parse(plain);
}

/** 发货（幂等）：订单置 paid + members 写档位；金额校验由调用方完成 */
async function deliver(openid, outTradeNo, transactionId, totalFee) {
  const res = await db.collection('orders').where({ outTradeNo }).limit(1).get();
  const order = res.data && res.data[0];
  if (!order) {
    console.error('[payCallback] 订单不存在:', outTradeNo);
    return false;
  }
  if (order.status === 'paid') return true;
  // 金额一致性校验：回调金额与订单金额不一致时拒绝发货（防篡改），保持未发货以便人工介入
  if (Number.isFinite(totalFee) && totalFee > 0 && Number(order.totalFee) !== totalFee) {
    console.error('[payCallback] 回调金额与订单不一致:', totalFee, order.totalFee, outTradeNo);
    return false;
  }
  const now = Date.now();
  await db.collection('orders').doc(order._id).update({
    data: {
      status: 'paid',
      paidAt: now,
      transactionId: transactionId || order.transactionId || '',
      updatedAt: now
    }
  });
  const mRes = await db.collection('members').where({ openid: order.openid || openid }).limit(1).get();
  const member = mRes.data && mRes.data[0];
  const tier = order.tier;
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
  console.info('[payCallback] 发货完成 openid =', order.openid || openid, 'tier =', tier);
  return true;
}

/** 退款终态处理：回写订单状态；退款成功时档位还原（剩余已支付订单的最高档） */
async function handleRefundResult(outTradeNo, refundState, refundFee) {
  const res = await db.collection('orders').where({ outTradeNo }).limit(1).get();
  const order = res.data && res.data[0];
  if (!order) {
    console.error('[payCallback] 退款通知订单不存在:', outTradeNo);
    return false;
  }
  const now = Date.now();
  if (refundState === 'SUCCESS') {
    if (order.status === 'refunded') return true; // 幂等
    await db.collection('orders').doc(order._id).update({
      data: { status: 'refunded', refundedAt: now, refundFee: refundFee || order.refundFee || order.totalFee, updatedAt: now }
    });
    // 档位还原：剩余已支付订单中的最高档位（无 → free）
    let tier = 'free';
    const paidRes = await db
      .collection('orders')
      .where({ openid: order.openid, status: 'paid' })
      .limit(100)
      .get();
    (paidRes.data || []).forEach((o) => {
      if (RANK[o.tier] > RANK[tier]) tier = o.tier;
    });
    const mRes = await db.collection('members').where({ openid: order.openid }).limit(1).get();
    const member = mRes.data && mRes.data[0];
    if (member) {
      await db.collection('members').doc(member._id).update({ data: { tier, updatedAt: now } });
    } else {
      await db.collection('members').add({ data: { openid: order.openid, tier, createdAt: now, updatedAt: now } });
    }
    console.info('[payCallback] 退款成功，档位还原 openid =', order.openid, 'tier =', tier);
    return true;
  }
  if (refundState === 'ABNORMAL' || refundState === 'CLOSED') {
    await db.collection('orders').doc(order._id).update({
      data: { status: 'refund_failed', updatedAt: now }
    });
    console.info('[payCallback] 退款异常/关闭 outTradeNo =', outTradeNo, 'state =', refundState);
    return true;
  }
  return true; // PROCESSING 等中间态：不回写
}

const httpFail = (message) => ({
  statusCode: 500,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ code: 'FAIL', message: message || '失败' })
});
const httpOk = () => ({
  statusCode: 200,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ code: 'SUCCESS', message: '成功' })
});

exports.main = async (event = {}) => {
  try {
    // 提取原始请求体（验签必须使用与微信支付所签名完全一致的字节）
    let rawBody = '';
    if (typeof event.body === 'string') {
      rawBody = event.isBase64Encoded
        ? Buffer.from(event.body, 'base64').toString('utf8')
        : event.body;
    } else if (typeof event === 'string') {
      rawBody = event;
    } else {
      rawBody = JSON.stringify(event);
    }
    const headers = event.headers || {};
    const timestamp = getHeader(headers, 'Wechatpay-Timestamp');
    const nonce = getHeader(headers, 'Wechatpay-Nonce');
    const signature = getHeader(headers, 'Wechatpay-Signature');
    const serial = getHeader(headers, 'Wechatpay-Serial');

    console.info('[payCallback] 收到通知: serial =', serial, 'body =', rawBody.slice(0, 400));

    // 公钥 ID 一致性校验（配置了 WP_PLATFORM_SERIAL 时强制匹配）
    const expectSerial = process.env.WP_PLATFORM_SERIAL || '';
    if (expectSerial && serial && serial !== expectSerial) {
      console.error('[payCallback] 公钥 ID 不匹配:', serial, '≠', expectSerial);
      return httpFail('SERIAL_MISMATCH');
    }

    // 验签
    if (!verifySignature(rawBody, timestamp, nonce, signature)) {
      console.error('[payCallback] 验签失败');
      return httpFail('VERIFY_SIGNATURE_FAILED');
    }

    let notice = null;
    try {
      notice = JSON.parse(rawBody);
    } catch (e) {
      console.error('[payCallback] 报文非法 JSON');
      return httpFail('INVALID_JSON');
    }
    const eventType = String((notice && notice.event_type) || '').toUpperCase();
    const resource = (notice && notice.resource) || {};
    if (!resource.ciphertext) {
      console.error('[payCallback] 缺少 resource.ciphertext');
      return httpFail('MISSING_RESOURCE');
    }

    let data = null;
    try {
      data = decryptResource(resource);
    } catch (e) {
      console.error('[payCallback] 资源解密失败:', e.message);
      return httpFail('DECRYPT_ERROR');
    }
    console.info('[payCallback] 事件 =', eventType, '数据 =', JSON.stringify(data).slice(0, 400));

    if (eventType === 'TRANSACTION.SUCCESS') {
      const outTradeNo = data.out_trade_no;
      const transactionId = data.transaction_id || '';
      const totalFee = data.amount ? Number(data.amount.total) : NaN;
      if (!outTradeNo) {
        console.error('[payCallback] 缺少 out_trade_no');
        return httpFail('MISSING_OUT_TRADE_NO');
      }
      await deliver('', outTradeNo, transactionId, totalFee);
      return httpOk();
    }
    if (eventType.startsWith('REFUND.')) {
      const outTradeNo = data.out_trade_no;
      const state = String(data.refund_status || '').toUpperCase();
      const refundFee = data.amount ? Number(data.amount.refund) : NaN;
      if (!outTradeNo) {
        console.error('[payCallback] 退款通知缺少 out_trade_no');
        return httpFail('MISSING_OUT_TRADE_NO');
      }
      await handleRefundResult(outTradeNo, state, refundFee);
      return httpOk();
    }
    // 其他事件（TRANSACTION.CLOSED / REFUND.DISMISS 等）：应答成功避免无意义重试
    console.warn('[payCallback] 未处理的事件类型:', eventType);
    return httpOk();
  } catch (e) {
    console.error('[payCallback] 处理失败:', e.message);
    // 5xx 触发平台重试；推送丢失仍有 member.queryOrder 查单兜底
    return httpFail('INTERNAL_ERROR');
  }
};
