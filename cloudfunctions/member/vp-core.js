/** 虚拟支付核心层（v2.7.0）——凭据、签名、微信侧 HTTP 封装与道具注册表。
 * 从 v2.1.0–v2.4.0 已验证实现迁移（git c5c48f5…d0c36f0^），与旧直连 JSAPI 通道（index.js 保留分支）完全隔离。
 *
 * 环境变量（需求方在云开发控制台配置）：
 *   VP_OFFER_ID        虚拟支付基础配置 OfferID（必填）
 *   VP_APP_KEY         现网 AppKey（env=0 对应，必填）
 *   VP_SANDBOX_APP_KEY 沙箱 AppKey（env=1 对应，仅安卓沙箱联调；iOS 不支持沙箱）
 *   VP_ENV             0 现网 / 1 沙箱（默认 0；上线固定 0）
 *   WX_APPID           小程序 AppID（默认 wx39b06c23f0c0b71e）
 *   WX_APP_SECRET      AppSecret（code2Session 与 stable_token 共用，必填）
 *   VP_PRODUCT_VIP / VP_PRODUCT_SVIP / VP_PRODUCT_SVIP_UPGRADE
 *                      道具 ID 覆盖（默认与 MP 后台实际道具一致：vip_member / svip_member / svip_upgrade，
 *                      v2.7.1 对齐需求方后台命名；v2.1.4 实证教训：代码道具 ID 与后台不符会直接拉起失败）
 *
 * 签名（官方《虚拟支付签名详解》）：
 *   paySig    = HMAC-SHA256(AppKey, uri + '&' + body)   hex；
 *               uri 为 'requestVirtualPayment'（客户端支付）或 '/xpay/xxx'（服务端 API，不带 query 参数）；
 *               AppKey 按 env 选择（env=0 现网 / env=1 沙箱）。
 *   signature = HMAC-SHA256(session_key, signData)      hex（用户态签名）；
 *               session_key 经 code2Session 实时获取（每次 wx.login 会刷新，现取现用、不缓存）。
 *
 * 扩展点：PRODUCT_REGISTRY 道具注册表——新增档位/订阅/代币礼包只需注册新行
 * （kind + tier + priceFen + upgradeOf），交易层与推送层按注册表通用化处理。 */
const crypto = require('crypto');
const https = require('https');

const VP_ENV = Number(process.env.VP_ENV || 0) === 1 ? 1 : 0;
const OFFER_ID = (process.env.VP_OFFER_ID || '').trim();
// AppKey 按环境选择：env=0 现网 / env=1 沙箱（官方要求与请求 env 匹配，否则 pay_sig 校验失败）
const APP_KEY = (VP_ENV === 1 ? process.env.VP_SANDBOX_APP_KEY : process.env.VP_APP_KEY || '').trim();
const WX_APP_SECRET = (process.env.WX_APP_SECRET || '').trim();
const WX_APPID = (process.env.WX_APPID || 'wx39b06c23f0c0b71e').trim();

/** 道具注册表（价格单位：分，必须与 MP 后台道具价格完全一致——goodsPrice 强校验，不一致报 -15013；
 * v2.6.11 起固定正式价 VIP 1990 / SVIP 2990 / 升级补差 1000，后台道具价格须同步恢复正式价。
 * v2.7.1：默认道具 ID 对齐需求方 MP 后台实际命名 vip_member / svip_member / svip_upgrade） */
const PRODUCT_REGISTRY = {
  [process.env.VP_PRODUCT_VIP || 'vip_member']: { kind: 'membership', tier: 'vip', priceFen: 1990, upgradeOf: '' },
  [process.env.VP_PRODUCT_SVIP || 'svip_member']: { kind: 'membership', tier: 'svip', priceFen: 2990, upgradeOf: '' },
  [process.env.VP_PRODUCT_SVIP_UPGRADE || 'svip_upgrade']: {
    kind: 'membership',
    tier: 'svip',
    priceFen: 1000,
    upgradeOf: 'vip'
  }
};

/** 按购买意图取道具：普通购买（upgradeOf 为空且档位匹配）/ 升级补差（upgradeOf=当前档位且目标档位匹配） */
function productForPurchase(tier, isUpgrade) {
  const keys = Object.keys(PRODUCT_REGISTRY);
  for (const id of keys) {
    const entry = PRODUCT_REGISTRY[id];
    if (entry.tier !== tier) continue;
    if (isUpgrade ? entry.upgradeOf === 'vip' : !entry.upgradeOf) {
      return { productId: id, ...entry };
    }
  }
  return null;
}

/** 道具 ID → 档位（推送层交叉校验用；未知道具返回 ''，不参与校验） */
function tierByProductId(productId) {
  const entry = PRODUCT_REGISTRY[String(productId || '')];
  return entry ? entry.tier : '';
}

const isConfigured = () => !!(OFFER_ID && APP_KEY && WX_APP_SECRET && WX_APPID);

/** 配置摘要（ping 诊断用，只暴露布尔值，不出密钥） */
function configSummary() {
  return {
    channel: 'virtual-pay',
    mode: 'short_series_goods',
    env: VP_ENV,
    hasOfferId: !!OFFER_ID,
    hasAppKey: !!APP_KEY,
    hasAppSecret: !!WX_APP_SECRET,
    products: Object.keys(PRODUCT_REGISTRY)
  };
}

function hmacSha256(key, msg) {
  return crypto.createHmac('sha256', key).update(msg, 'utf8').digest('hex');
}

/** HTTPS GET/POST 轻量封装（api.weixin.qq.com：code2Session / stable_token / /xpay/* 共用） */
function httpJson(urlPath, { method = 'GET', body = '', timeout = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: 'api.weixin.qq.com',
        path: urlPath,
        method,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': method === 'POST' ? Buffer.byteLength(body) : 0
        },
        timeout
      },
      (res) => {
        let buf = '';
        res.on('data', (c) => (buf += c));
        res.on('error', (e) => reject(new Error('WX_HTTP_ERROR: ' + e.message)));
        res.on('end', () => {
          try {
            resolve(JSON.parse(buf));
          } catch (e) {
            reject(new Error('WX_BAD_JSON: ' + buf.slice(0, 200)));
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('WX_HTTP_TIMEOUT'));
    });
    req.on('error', (e) => reject(e));
    if (method === 'POST') req.write(body);
    req.end();
  });
}

/** wx.login 的 jsCode → session_key（官方 code2Session；session_key 每次 wx.login 刷新，实时换取不缓存） */
async function code2Session(jsCode) {
  const path =
    `/sns/jscode2session?appid=${encodeURIComponent(WX_APPID)}` +
    `&secret=${encodeURIComponent(WX_APP_SECRET)}&js_code=${encodeURIComponent(jsCode)}` +
    '&grant_type=authorization_code';
  const res = await httpJson(path);
  if (!res || !res.session_key) {
    throw new Error('CODE2SESSION_FAILED: ' + JSON.stringify(res).slice(0, 160));
  }
  return res;
}

/** 接口调用凭证（官方 /cgi-bin/stable_token；同一 grant_type 有效期内重复调用返回同一 token。
 * 实例级内存缓存约 2 小时，减少高频调用量；WX_APP_SECRET 与 code2Session 共用） */
let _tokenCache = { token: '', expiresAt: 0 };
async function getAccessToken() {
  if (_tokenCache.token && Date.now() < _tokenCache.expiresAt) return _tokenCache.token;
  const body = JSON.stringify({
    grant_type: 'client_credential',
    appid: WX_APPID,
    secret: WX_APP_SECRET
  });
  const res = await httpJson('/cgi-bin/stable_token', { method: 'POST', body });
  if (!res || !res.access_token) {
    throw new Error('STABLE_TOKEN_FAILED: ' + JSON.stringify(res).slice(0, 160));
  }
  _tokenCache = { token: res.access_token, expiresAt: Date.now() + 7000 * 1000 };
  return res.access_token;
}

/** /xpay/* 服务端 API 通用封装（扩展点：query_order / refund_order / notify_provide_goods /
 * query_user_balance / download_bill 等全部接口均可直接调用）。
 * pay_sig 签名串 = apiPath（不带 query）+ '&' + 原始请求体；请求体字符串须与签名体完全一致。 */
async function xpayRequest(apiPath, bodyObj) {
  const accessToken = await getAccessToken();
  const body = JSON.stringify(bodyObj);
  const paySig = hmacSha256(APP_KEY, apiPath + '&' + body);
  const res = await httpJson(
    `${apiPath}?access_token=${encodeURIComponent(accessToken)}&pay_sig=${encodeURIComponent(paySig)}`,
    { method: 'POST', body }
  );
  console.info('[vp-core]', apiPath, '应答:', JSON.stringify(res).slice(0, 500));
  return res;
}

module.exports = {
  VP_ENV,
  OFFER_ID,
  APP_KEY,
  WX_APPID,
  PRODUCT_REGISTRY,
  productForPurchase,
  tierByProductId,
  isConfigured,
  configSummary,
  hmacSha256,
  httpJson,
  code2Session,
  getAccessToken,
  xpayRequest
};
