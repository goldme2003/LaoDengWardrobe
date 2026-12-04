/** 功能开关配置（v2.2.0）
 * 集中管理可开关的产品能力：修改后重新构建生效（npm run build:weapp）。
 * 与云函数环境变量无关——此处为前端打包期开关，控制对应功能的入口与展示。 */
export const FEATURES = {
  /**
   * 支付功能总开关——v2.5.0 恢复为微信支付「服务商模式」（特约商户）：
   * member.createOrder（APIv3 JSAPI 下单）→ wx.requestPayment 拉起 → 回调发货/查单兜底 → 售后退款。
   * 前提：服务商/特约商户签约完成、云函数凭据（WP_SP_MCHID / WP_SUB_MCHID / WP_MCH_SERIAL_NO /
   * WP_MCH_PRIVATE_KEY / WP_APIV3_KEY / WP_NOTIFY_URL / WP_SP_APPID）配置完成、payCallback 已挂 HTTP 访问服务；
   * 未配置时云端返回 NOT_CONFIGURED，页面按钮降级为「暂未开放」。
   */
  paymentEnabled: true,
  /**
   * 当季推荐图开关（GLM 模型生成 + 本地示例图兜底）。
   * false = 首页当季推荐卡仅展示标题与「暂未开放」提示，隐藏图组/风格条/生图入口与额度计数。
   * 生图模型在云函数 seasonalImages 中配置（智谱 GLM-IMAGE，密钥 GLM_API_KEY）。
   */
  seasonalImagesEnabled: true
} as const;
