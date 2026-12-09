/** 功能开关配置（v2.2.0）
 * 集中管理可开关的产品能力：修改后重新构建生效（npm run build:weapp）。
 * 与云函数环境变量无关——此处为前端打包期开关，控制对应功能的入口与展示。 */
export const FEATURES = {
  /**
   * v2.7.0 支付通道：'virtual' = 微信小程序虚拟支付（wx.requestVirtualPayment 道具直购 short_series_goods，
   * 全终端合规通道——安卓/鸿蒙/Windows 走微信支付收银台，iOS 自动路由 Apple 支付）。
   * 'wechatpay-direct' = 旧微信支付直连 APIv3 通道（v2.5.0–v2.6.13）——会员属虚拟商品，平台会关闭
   * 虚拟类目小程序的普通微信支付收款能力（审核被拒根因），此值仅作回滚开关保留，默认不可达。
   * 须与 member 云函数环境变量 PAY_CHANNEL 保持一致（前端为构建期、云函数为部署期，双保险分流）。
   */
  payChannel: 'virtual' as const,
  /**
   * 支付功能总开关（控制会员页开通入口与售后卡展示）。
   * 前提：虚拟支付已开通、member 云函数凭据（VP_OFFER_ID / VP_APP_KEY / WX_APP_SECRET / PAY_CHANNEL）
   * 配置完成、virtualPayNotify 已挂 MP 后台消息推送；未配置时云端返回 NOT_CONFIGURED，
   * 页面按钮降级为「暂未开放」。
   */
  paymentEnabled: true,
  /**
   * 当季推荐图开关（GLM 模型生成 + 本地示例图兜底）。
   * false = 首页当季推荐卡仅展示标题与「暂未开放」提示，隐藏图组/风格条/生图入口与额度计数。
   * 生图模型在云函数 seasonalImages 中配置（智谱 GLM-IMAGE，密钥 GLM_API_KEY）。
   */
  seasonalImagesEnabled: true
} as const;
