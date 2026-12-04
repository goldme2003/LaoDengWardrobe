import Taro from '@tarojs/taro';
import { CLOUD_READY, MEMBER_FN_NAME } from '@/config/cloud';
import { MemberTier } from '@/services/entitlement';

/** v1.9.0（F-19）：会员云函数调用封装
 * getMember：查询云端会员档位（未登录/无记录返回 free）；
 * createOrder：服务商模式 JSAPI 下单（返回 wx.requestPayment 拉起参数）；
 * queryOrder：兜底查单（发货推送丢失时补发货）；listOrders：售后订单列表；
 * refundOrder：申请退款（原因必填，受理后档位自动还原）。
 * v2.5.0：支付通道由「虚拟支付（个人主体专用）」替换为「微信支付服务商模式 APIv3」，
 * createOrder 返回 payData 透传 wx.requestPayment（signType RSA，商户私钥签名）。 */

export interface CloudMemberResult {
  code: string;
  tier?: MemberTier;
  message?: string;
}

/** wx.requestPayment 拉起支付参数（member.createOrder 返回，官方「小程序调起支付」） */
export interface PayParams {
  timeStamp: string;
  nonceStr: string;
  package: string;
  signType: 'RSA';
  paySign: string;
}

export type MemberAction = 'getMember' | 'createOrder' | 'queryOrder' | 'listOrders' | 'refundOrder';

export const callMember = async (
  action: MemberAction,
  extra: Record<string, unknown> = {}
): Promise<CloudMemberResult & Record<string, unknown> | null> => {
  if (!CLOUD_READY) return null;
  try {
    const res = await Taro.cloud.callFunction({
      name: MEMBER_FN_NAME,
      data: { action, ...extra }
    });
    return (res.result || {}) as CloudMemberResult & Record<string, unknown>;
  } catch (e) {
    console.warn(`[Member] 云函数 ${action} 调用失败：`, (e as Error).message);
    return null;
  }
};

/** 调起微信支付（服务商模式 JSAPI；RSA 签名参数由服务端生成） */
export const requestPayment = (payData: PayParams): Promise<void> =>
  new Promise((resolve, reject) => {
    Taro.requestPayment({
      provider: 'wxpay',
      timeStamp: payData.timeStamp,
      nonceStr: payData.nonceStr,
      package: payData.package,
      signType: payData.signType,
      paySign: payData.paySign,
      success: () => resolve(),
      fail: (err) => reject(new Error(err?.errMsg || 'requestPayment:fail'))
    } as Taro.requestPayment.Option);
  });
