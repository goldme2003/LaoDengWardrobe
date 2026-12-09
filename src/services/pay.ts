/** 虚拟支付前端封装（v2.7.0；从 v2.1.0–v2.4.0 已验证实现迁移，与旧直连通道 requestPayment 并存隔离）
 * 调起：wx.requestVirtualPayment（Taro 未内置类型，运行时取全局接口；基础库 ≥ 2.19.2）。
 * 签名参数由 member.createOrder（PAY_CHANNEL=virtual 时 vp-actions.vpCreateOrder）生成：
 *   paySig = HMAC-SHA256(AppKey, 'requestVirtualPayment&' + signData)
 *   signature = HMAC-SHA256(session_key, signData)
 * iOS 端要求微信 ≥ 8.0.68、iOS 15+（官方）；平台自动路由收银台：安卓/鸿蒙/Windows → 微信支付，
 * iOS → Apple 支付。 */
import Taro from '@tarojs/taro';

/** 虚拟支付下单返回的拉起支付参数（member.createOrder payData，透传 wx.requestVirtualPayment） */
export interface VirtualPayData {
  signData: string;
  /** 'short_series_goods'：道具直购 */
  mode: string;
  paySig: string;
  signature: string;
}

/** 调起虚拟支付（携带官方错误码 errCode 供上层映射文案；-2 = 用户取消） */
export const requestVirtualPayment = (payData: VirtualPayData): Promise<void> =>
  new Promise((resolve, reject) => {
    const g = globalThis as { wx?: { requestVirtualPayment?: (o: unknown) => void } };
    const fn = g.wx?.requestVirtualPayment;
    if (!fn) {
      const err = new Error('当前微信版本过低，不支持虚拟支付，请更新微信后重试');
      (err as { errCode?: number }).errCode = -10001;
      reject(err);
      return;
    }
    fn({
      ...payData,
      success: () => resolve(),
      fail: (err: { errMsg?: string; errCode?: number }) => {
        const e = new Error(err?.errMsg || 'requestVirtualPayment:fail');
        (e as { errCode?: number }).errCode = err?.errCode;
        reject(e);
      }
    });
  });

/** iOS 端虚拟支付要求微信 ≥ 8.0.68（官方要求），不满足时弹窗提示更新（其他平台直接放行） */
export const checkIosWechatVersion = (): boolean => {
  try {
    const sys = Taro.getSystemInfoSync();
    if (sys.platform !== 'ios') return true;
    const cur = String(sys.version || '')
      .split('.')
      .map((n) => Number(n));
    const base = [8, 0, 68];
    for (let i = 0; i < 3; i++) {
      if ((cur[i] || 0) > base[i]) return true;
      if ((cur[i] || 0) < base[i]) break;
    }
    Taro.showModal({
      title: '提示',
      content: 'iOS 端支付需将微信更新至 8.0.68 及以上版本',
      showCancel: false
    });
    return false;
  } catch (e) {
    return true;
  }
};

/** 平台错误码 → 用户可读文案（官方 wx.requestVirtualPayment 错误码表；未收录返回空串走原始 errMsg） */
export const describeVpPayError = (errCode?: number): string => {
  const table: Record<number, string> = {
    [-1]: '支付失败，请稍后重试',
    [-4]: '支付被风控拦截，请联系开发者',
    [-10001]: '当前微信版本过低，请更新微信后重试',
    [-15001]: '支付参数错误，请联系开发者',
    [-15002]: '订单号冲突，请重试',
    [-15004]: '币种错误，请联系开发者',
    [-15005]: '支付签名校验失败，请核对虚拟支付凭据配置（WX_APP_SECRET）',
    [-15006]: '支付签名（paySig）校验失败，请核对 AppKey 配置与环境（现网/沙箱）是否匹配',
    [-15007]: '登录态过期，请重试',
    [-15008]: '虚拟支付商户进件未完成，请稍后再试',
    [-15009]: '代币未发布，请联系开发者',
    [-15010]: '道具未发布，请在虚拟支付后台发布道具后重试',
    [-15011]: '现网环境不支持沙箱参数（env 须为 0），请联系开发者',
    [-15012]: '下单失败，请重试（将自动换新订单号）',
    [-15013]: '道具价格与后台配置不一致，请联系开发者核对（代码价格须与 MP 后台道具价格完全一致）',
    [-15014]: '道具发布未生效（约 10 分钟），请稍后重试',
    [-15016]: '支付数据格式错误，请联系开发者',
    [-15017]: '商家收款功能受限，请联系开发者',
    [-15018]: '道具审核未通过，请联系开发者',
    [-15019]: '商户受限制，请联系开发者',
    [-15020]: '操作过快，请稍候再试',
    [-15021]: '交易限频，请稍后再试'
  };
  const code = Number(errCode);
  if (!Number.isFinite(code)) return '';
  return table[code] || '';
};
