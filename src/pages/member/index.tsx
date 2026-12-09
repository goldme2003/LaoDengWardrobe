import React, { useEffect, useRef, useState } from 'react';
import { View, Text, Textarea } from '@tarojs/components';
import Taro, { useDidShow } from '@tarojs/taro';
import { useWardrobeStore } from '@/store/useWardrobeStore';
import {
  TIERS,
  TIER_ORDER,
  tierOf,
  BENEFIT_ROWS,
  MemberTier
} from '@/services/entitlement';
import { CLOUD_READY } from '@/config/cloud';
import { FEATURES } from '@/config/features';
import { callMember, requestPayment, PayParams } from '@/services/member';
import {
  requestVirtualPayment,
  checkIosWechatVersion,
  describeVpPayError,
  VirtualPayData
} from '@/services/pay';
import styles from './index.module.scss';

/** v2.1.5：支付中订单暂存 key——支付完成后档位未即时生效时，重进本页自动查单补发货（自愈） */
const LAST_PAY_ORDER_KEY = 'ldw_last_pay_order';

/** v2.2.0：开发者联系电话（售后说明区展示，点击复制） */
const DEV_CONTACT_PHONE = '17612733117';

/** v2.6.5：自助退款窗口期 24 小时（支付成功起算，超期无自助入口须联系客服人工处理；服务端同口径拦截） */
const REFUND_WINDOW_MS = 24 * 60 * 60 * 1000;

/** v2.6.2：账单口径 = 已支付及售后中的订单（排除未支付/已关闭订单，paidAt 为空无退款意义） */
const BILL_STATUSES: RefundOrderItem['status'][] = ['paid', 'refunding', 'refunded', 'refund_failed'];
/** v2.6.1 修复记录：售后一级/二级两分支根节点为同类型无 key 的 View 时，React 原地 diff
 * 触发 Taro 模板引擎 `Cannot read properties of undefined (reading '_num')` 崩溃——
 * commit 中断后该页后续所有 setState 失效，二级页永久卡在「账单加载中」。
 * 两分支根节点加 key 强制整树卸载重挂（见 JSX 内注释）。 */

/** v2.2.0：售后卡订单条目（listOrders 返回；status 为服务端复核后的退款状态） */
interface RefundOrderItem {
  orderId: string;
  tier: MemberTier;
  upgrade?: boolean;
  totalFee: number;
  status: 'paid' | 'refunding' | 'refunded' | 'refund_failed';
  paidAt: number;
  refundFee?: number;
  refundReason?: string;
  refundAcceptedAt?: number;
  refundedAt?: number;
}

/** 会员中心页（v1.9.0，F-19）：三档权益对比 + 一次性买断价格 + 开通入口。
 * v2.5.0：支付通道替换为「微信支付服务商模式 APIv3」——「立即开通」走 member.createOrder
 * （JSAPI 下单）→ wx.requestPayment（RSA 签名参数由服务端生成）拉起 → 轮询 getMember 确认档位生效；
 * 档位以云端 members（支付回调 payCallback 写入）为唯一权威，本地仅作展示缓存；
 * v2.2.1 的测试模式（本地切换档位）已移除，恢复真实支付链路。
 * v2.5.1：requestPayment 报 `banned`（平台限制支付能力，已确认根因为小程序未发布正式版）时
 * 展示明确中文指引弹窗，替代裸 errMsg。
 * v2.6.0：售后与退款重构——账单收入口下的二级视图（不再一级平铺）；按单选择发起退款；
 * 退款原因必填并明示「填写原因 + 提交申请」流程；自助退款窗口期 24 小时（超期无自助入口须联系
 * 客服人工处理，服务端同口径拦截 REFUND_WINDOW_EXPIRED）。
 * v2.6.1：修复二级账单页永久卡「账单加载中」——同类型无 key 根节点原地 diff 触发 Taro 模板
 * 崩溃（reading '_num'），分支根节点加 key 强制卸载重挂。
 * v2.6.3：售后入口对 free 档开放（退款还原后仍可查账单）；页面显示自动静默刷新 + 「退款处理中」
 * 订单存在时每 10 秒轮询，退款状态自动更新为最新（不再停留旧状态）。
 * v2.6.4：退款操作弱化+两级确认——「申请退款」改为与状态角标同级的小按钮；点击先弹
 * 「是否需要退款？」对话框，确认后才展开原因表单；表单可「取消退款申请」（订单仍生效），
 * 提交时保留二次确认弹窗。
 * v2.7.0：支付通道切换为微信小程序虚拟支付（wx.requestVirtualPayment 道具直购，全终端合规——
 * 审核 iOS/安卓虚拟商品须接入虚拟支付；旧直连 JSAPI 通道代码保留为回滚开关），支付成功确认尾段
 * 与售后/自愈逻辑双通道共用；下单入参增加 Taro.login 的 jsCode（服务端用户态签名）。 */
const MemberPage: React.FC = () => {
  const memberTier = useWardrobeStore((s) => s.memberTier);
  const setMemberTier = useWardrobeStore((s) => s.setMemberTier);
  const currentWardrobe = useWardrobeStore((s) => s.wardrobes).find(
    (w) => w.id === useWardrobeStore((s) => s.currentWardrobeId)
  );

  const current = tierOf(memberTier);
  const themeStyle = {
    background: 'var(--bg-page, #f7f4ef)'
  } as React.CSSProperties;

  // 支付进行中的档位（按钮 loading 态，防重复提交）
  const [payingTier, setPayingTier] = useState<MemberTier | ''>('');
  /** v2.1.5：进页自愈防重入 */
  const reconcilingRef = useRef(false);

  /** 金额展示：分 → 元 */
  const fenToYuan = (fen: number): string => `¥${(Number(fen || 0) / 100).toFixed(2)}`;

  /** 档位门槛：v2.1.8 引入——已开通 VIP 后购买 SVIP 时，必须等到 svip 生效才算成功，
   * 不能把已有的 vip 误判为本次开通成功 */
  const TIER_RANK: Record<MemberTier, number> = { free: 0, vip: 1, svip: 2 };

  /** v2.5.0 修复：支付成功后确认档位自动生效——30 秒内每 3 秒查一次云端档位，
   * 每隔一轮触发一次服务端查单（回调推送延迟/丢失时由查单补发货，发货后下一轮即可读到新档位）。
   * 此前仅「5×1.5s 轮询 + 单次兜底查单」：回调失败且单次查单恰逢支付状态同步延迟时，
   * 会落入超时弹窗、须重进页面靠自愈补单（表现为付款后不自动刷新成 VIP）。 */
  const confirmTierActivation = async (minRank: number, orderId: string): Promise<MemberTier | ''> => {
    for (let i = 0; i < 10; i++) {
      if (i > 0) await new Promise((resolve) => setTimeout(resolve, 3000));
      try {
        const res = await callMember('getMember');
        if (res && res.code === 'OK' && res.tier && TIER_RANK[res.tier] >= minRank) {
          return res.tier;
        }
      } catch (e) {
        // 网络波动：继续重试
      }
      if (i % 2 === 1 && orderId) {
        await reconcileOrder(orderId);
      }
    }
    return '';
  };

  // 兜底查单：发货推送丢失时主动触发服务端查单补发货（官方「支付回调丢失」兜底方案）；
  // v2.1.5：返回服务端结果供超时提示与日志定位
  const reconcileOrder = async (orderId: string): Promise<Record<string, unknown> | null> => {
    try {
      const result = await callMember('queryOrder', orderId ? { orderId } : {});
      console.info('[member] queryOrder 兜底结果:', JSON.stringify(result || {}).slice(0, 400));
      return result as Record<string, unknown> | null;
    } catch (e) {
      // 查单失败不阻塞，用户可稍后重进
      return null;
    }
  };

  /** v2.1.5：进页自愈——支付后档位未即时生效（推送丢失/延迟）时，重进本页自动查单补发货
   * v2.1.8：不再限于 free 档（VIP 用户购买 SVIP 未生效时同样自愈）；暂存单号被误清时由服务端
   * 自动定位最近一笔未完成订单；仅在查单确认已支付后再按订单档位门槛轮询生效 */
  useEffect(() => {
    if (!CLOUD_READY || !FEATURES.paymentEnabled) return;
    if (payingTier) return;
    let stored = '';
    try {
      stored = String(Taro.getStorageSync(LAST_PAY_ORDER_KEY) || '');
    } catch (e) {
      stored = '';
    }
    if (reconcilingRef.current) return;
    reconcilingRef.current = true;
    (async () => {
      Taro.showLoading({ title: '检测未完成订单…', mask: true });
      const diag = await reconcileOrder(stored);
      if (diag && diag.code === 'OK') {
        const orderTier = String(diag.tier || '') as MemberTier;
        // 查单确认已支付且补发货完成后，按订单档位门槛确认生效（首查即时返回，不会长时间等待）
        const tier = await confirmTierActivation(TIER_RANK[orderTier] || 1, stored);
        if (tier) {
          try {
            Taro.removeStorageSync(LAST_PAY_ORDER_KEY);
          } catch (e) {
            // 清理失败不影响
          }
          setMemberTier(tier);
          Taro.showToast({ title: '检测到已支付，会员已开通', icon: 'success', duration: 2000 });
        }
      }
      Taro.hideLoading();
      reconcilingRef.current = false;
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // v2.7.0：支付通道分发——'virtual' = 虚拟支付合规通道（默认，全终端含 iOS Apple 支付）；
  // 'wechatpay-direct' = 旧直连通道（代码保留、默认不可达，仅作回滚开关）。
  const handlePay = async (tier: 'vip' | 'svip') => {
    if (payingTier) return;
    if (!CLOUD_READY) {
      Taro.showToast({ title: '请在微信端开通会员', icon: 'none' });
      return;
    }
    // 开关关闭 = 云端支付凭据尚未配置完成，不发起支付
    if (!FEATURES.paymentEnabled) {
      Taro.showModal({
        title: '会员开通暂未开放',
        content:
          '支付能力开通配置中（虚拟支付开通、道具发布与云函数凭据配置完成后即开放），敬请期待。',
        showCancel: false,
        confirmText: '知道了'
      });
      return;
    }
    if (FEATURES.payChannel === 'virtual') {
      await handlePayVirtual(tier);
    } else {
      await handlePayDirect(tier);
    }
  };

  // v2.7.0：虚拟支付链路（v2.1.0–v2.4.0 已验证实现恢复）——Taro.login 换 jsCode → 服务端签名下单
  // → wx.requestVirtualPayment 拉起（道具直购 short_series_goods，平台自动路由安卓微信支付/iOS Apple 支付）
  // → 与直连通道相同的 30 秒轮询 + 查单兜底确认档位生效
  const handlePayVirtual = async (tier: 'vip' | 'svip') => {
    if (!checkIosWechatVersion()) return;
    setPayingTier(tier);
    Taro.showLoading({ title: '正在发起支付…', mask: true });
    let payData: VirtualPayData | null = null;
    let orderId = '';
    let failMsg = '下单失败，请稍后重试';
    try {
      const { code } = await Taro.login();
      const res = await callMember('createOrder', { tier, jsCode: code });
      if (res && res.code === 'OK' && res.payData) {
        const pd = res.payData as unknown as VirtualPayData;
        // v2.7.2 通道握手：响应须带虚拟支付通道标记且四参数齐全。缺失 = member 云函数仍为
        // 旧直连实现（未部署 v2.7.x 或 PAY_CHANNEL≠virtual）——此时把 JSAPI 参数传给
        // requestVirtualPayment 会报晦涩的 parameter error（signData/paySig/signature/mode Undefined）
        const shapeOk =
          typeof pd?.signData === 'string' &&
          typeof pd?.paySig === 'string' &&
          typeof pd?.signature === 'string' &&
          typeof pd?.mode === 'string';
        if (res.channel !== 'virtual-pay' || !shapeOk) {
          console.error('[member] createOrder 响应非虚拟支付通道:', JSON.stringify(res).slice(0, 200));
          failMsg =
            '云端支付通道未切换：member 云函数仍为旧版实现。请在云开发控制台部署最新 member 云函数（含 vp-core/vp-actions），配置环境变量 PAY_CHANNEL=virtual 后重新部署，再重试';
        } else {
          payData = pd;
          orderId = String(res.orderId || '');
          // v2.1.5：暂存订单号——若支付后档位未即时生效，重进本页自动查单补发货
          try {
            Taro.setStorageSync(LAST_PAY_ORDER_KEY, orderId);
          } catch (e) {
            // 存储失败不影响支付
          }
        }
      } else if (res && res.code === 'ALREADY_MEMBER') {
        failMsg = res.message || '已开通该档位';
      } else if (res && res.code === 'NOT_CONFIGURED') {
        failMsg = '虚拟支付开通配置中，请稍后再试';
      } else if (res && res.code === 'SIGN_ERROR') {
        failMsg = '支付初始化失败，请重试';
      } else {
        failMsg = (res && res.message) || '下单失败，请稍后重试';
      }
    } catch (e) {
      failMsg = '网络异常，请稍后重试';
    }
    Taro.hideLoading();
    if (!payData) {
      setPayingTier('');
      Taro.showToast({ title: failMsg, icon: 'none', duration: 2500 });
      return;
    }
    try {
      await requestVirtualPayment(payData);
    } catch (e) {
      // 用户取消或支付失败：官方错误码映射为中文指引（-2 = 用户取消走轻提示）
      setPayingTier('');
      const err = e as { errMsg?: string; errCode?: number };
      const raw = String(err?.errMsg || (e as Error)?.message || '');
      console.error('[member] requestVirtualPayment fail:', raw, 'errCode =', err?.errCode);
      if (err?.errCode === -2 || /cancel|取消/i.test(raw)) {
        Taro.showToast({ title: '支付未完成', icon: 'none' });
        return;
      }
      Taro.showModal({
        title: '支付未完成',
        content: describeVpPayError(err?.errCode) || raw.slice(0, 300),
        showCancel: false,
        confirmText: '知道了'
      });
      return;
    }
    await finishPayActivation(tier, orderId);
  };

  // 支付成功后的公共确认尾段：30 秒窗口内轮询+查单交替确认档位生效（回调推送为主、查单补发兜底）
  const finishPayActivation = async (tier: 'vip' | 'svip', orderId: string) => {
    Taro.showLoading({ title: '开通确认中…', mask: true });
    const newTier = await confirmTierActivation(tier === 'svip' ? 2 : 1, orderId);
    Taro.hideLoading();
    setPayingTier('');
    if (newTier) {
      try {
        Taro.removeStorageSync(LAST_PAY_ORDER_KEY);
      } catch (e) {
        // 清理失败不影响
      }
      setMemberTier(newTier);
      Taro.showToast({ title: `${TIERS[newTier].label} 开通成功`, icon: 'success', duration: 2000 });
    } else {
      // 30 秒窗口仍未生效（回调与查单均未完成）：提示稍后重进页面（自愈机制兜底）
      Taro.showModal({
        title: '支付完成，开通确认中',
        content: '档位生效确认超时，已记录订单（重进本页将自动补单）；通常数秒内即可生效，请稍后重进本页查看。',
        showCancel: false,
        confirmText: '知道了'
      });
    }
  };

  // v2.5.0 旧直连通道（wechatpay-direct）：APIv3 JSAPI 下单 → wx.requestPayment 拉起 → 轮询确认。
  // v2.7.0 起默认不可达（虚拟商品合规要求普通微信支付不得售卖会员），代码完整保留作回滚开关。
  const handlePayDirect = async (tier: 'vip' | 'svip') => {
    setPayingTier(tier);
    Taro.showLoading({ title: '正在发起支付…', mask: true });
    let payData: PayParams | null = null;
    let orderId = '';
    let failMsg = '下单失败，请稍后重试';
    try {
      const res = await callMember('createOrder', { tier });
      if (res && res.code === 'OK' && res.payData) {
        payData = res.payData as unknown as PayParams;
        orderId = String(res.orderId || '');
        // v2.1.5：暂存订单号——若支付后档位未即时生效，重进本页自动查单补发货
        try {
          Taro.setStorageSync(LAST_PAY_ORDER_KEY, orderId);
        } catch (e) {
          // 存储失败不影响支付
        }
      } else if (res && res.code === 'ALREADY_MEMBER') {
        failMsg = res.message || '已开通该档位';
      } else if (res && res.code === 'NOT_CONFIGURED') {
        failMsg = '支付能力开通配置中，请稍后再试';
      } else {
        failMsg = (res && res.message) || '下单失败，请稍后重试';
      }
    } catch (e) {
      failMsg = '网络异常，请稍后重试';
    }
    Taro.hideLoading();
    if (!payData) {
      setPayingTier('');
      Taro.showToast({ title: failMsg, icon: 'none', duration: 2500 });
      return;
    }
    try {
      await requestPayment(payData);
    } catch (e) {
      // 用户取消或支付失败
      setPayingTier('');
      const raw = String((e as { errMsg?: string })?.errMsg || (e as Error)?.message || '');
      console.error('[member] requestPayment fail:', raw);
      if (raw && !/cancel|取消/i.test(raw)) {
        // v2.5.1：banned = 微信平台级限制支付能力（与订单/参数无关），给出明确中文指引而非裸 errMsg。
        // 已确认根因：小程序（wx39b06c23f0c0b71e）仅体验版未发布正式版，平台检测到真实收款后限制支付能力。
        if (/banned/i.test(raw)) {
          Taro.showModal({
            title: '支付能力暂不可用',
            content:
              `微信平台已限制本小程序的支付能力（requestPayment:fail banned），与订单及操作无关。\n` +
              `最常见原因：小程序尚未发布正式版本（体验版不允许真实收款），正式版提审发布后即自动恢复，无需改代码。\n` +
              `若已发布正式版仍受限，请到微信支付商户平台（pay.weixin.qq.com）查看违规/风控通知并申诉，或联系开发者 ${DEV_CONTACT_PHONE}。`,
            showCancel: false,
            confirmText: '知道了'
          });
        } else {
          Taro.showModal({
            title: '支付未完成',
            content: raw.slice(0, 300),
            showCancel: false,
            confirmText: '知道了'
          });
        }
      } else {
        Taro.showToast({ title: '支付未完成', icon: 'none' });
      }
      return;
    }
    // 支付成功：与虚拟支付通道共用确认尾段（30 秒轮询 + 查单交替确认档位生效）
    await finishPayActivation(tier, orderId);
  };

  // ---------- 售后与退款 ----------
  const REFUND_STATUS_TEXT: Record<RefundOrderItem['status'], string> = {
    paid: '生效中',
    refunding: '退款处理中',
    refunded: '已退款',
    refund_failed: '退款失败'
  };

  const [refundOrders, setRefundOrders] = useState<RefundOrderItem[]>([]);
  const [refundLoading, setRefundLoading] = useState(false);
  const [refundReason, setRefundReason] = useState('');
  const [refundErr, setRefundErr] = useState('');
  const [refundSubmitting, setRefundSubmitting] = useState(false);
  /** v2.6.0：售后二级视图开关——'entry' 一级入口卡 / 'bills' 二级账单与退款申请页 */
  const [refundView, setRefundView] = useState<'entry' | 'bills'>('entry');
  /** v2.6.0：当前选中申请退款的订单（按单退款，替代原「仅最近一笔可退」） */
  const [selectedOrderId, setSelectedOrderId] = useState('');

  const fmtDate = (ts?: number): string => {
    if (!ts) return '-';
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };

  /** v2.6.5：订单是否仍在 24 小时自助退款窗口期内（paidAt 缺失视为不可自助退款） */
  const withinRefundWindow = (o: RefundOrderItem): boolean => {
    const paidAt = Number(o.paidAt) || 0;
    return paidAt > 0 && Date.now() - paidAt < REFUND_WINDOW_MS;
  };

  /** v2.6.5：窗口期剩余小时数（向上取整，至少 1 小时；窗口期 24 小时口径） */
  const daysLeftOfWindow = (o: RefundOrderItem): number => {
    const paidAt = Number(o.paidAt) || 0;
    return Math.max(1, Math.ceil((paidAt + REFUND_WINDOW_MS - Date.now()) / (60 * 60 * 1000)));
  };

  /** 加载本人订单（服务端 listOrders 会顺带向平台复核「退款中」订单的最新状态并回写）
   * v2.6.3：silent 静默刷新（不闪「账单加载中」，供自动轮询/页面回显使用）；
   * 门槛放开到 free 档——退款还原成普通用户后仍可查看账单与退款进度 */
  const loadRefundOrders = async (silent = false) => {
    if (!CLOUD_READY || !FEATURES.paymentEnabled) return;
    if (!silent) setRefundLoading(true);
    try {
      const result = await callMember('listOrders');
      const orders = (result && (result.orders as RefundOrderItem[])) || [];
      if (result && result.code === 'OK') {
        // v2.6.2：同口径过滤（兜底旧版云函数仍返回未支付订单的情况）
        setRefundOrders(orders.filter((o) => BILL_STATUSES.includes(o.status)));
      }
    } catch (e) {
      console.warn('[member] 售后订单加载失败:', e);
    }
    if (!silent) setRefundLoading(false);
  };

  // v2.6.3：每次页面显示时静默刷新订单与退款状态（含退款还原成 free 档的用户）
  useDidShow(() => {
    void loadRefundOrders(true);
  });

  // v2.6.3：账单视图存在「退款处理中」订单时每 10 秒自动刷新——服务端每次 listOrders 都会向
  // 微信平台复核退款进度并回写，轮询期间状态变更为已退款/退款失败后自动停止（不闪 loading）
  const hasRefundingOrder = refundOrders.some((o) => o.status === 'refunding');
  useEffect(() => {
    if (refundView !== 'bills' || !hasRefundingOrder) return;
    const timer = setInterval(() => {
      void loadRefundOrders(true);
    }, 10000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refundView, hasRefundingOrder]);

  /** v2.6.5：当前选中申请退款的订单（须已支付/退款失败且在 24 小时窗口期内） */
  const selectedOrder = refundOrders.find((o) => o.orderId === selectedOrderId) || null;
  /** 一级入口汇总：仍在窗口期内、可自助退款的账单数 */
  const refundableCount = refundOrders.filter(
    (o) => (o.status === 'paid' || o.status === 'refund_failed') && withinRefundWindow(o)
  ).length;

  /** 选中某笔账单发起退款（重置原因输入，避免串单残留） */
  const selectRefundOrder = (o: RefundOrderItem) => {
    setSelectedOrderId(o.orderId);
    setRefundReason('');
    setRefundErr('');
  };

  /** v2.6.4：退款申请一级确认——点击行内「申请退款」先弹对话框「是否需要退款？」，
   * 确认后才展开原因表单；取消（暂不退款）则终止流程，订单仍正常生效 */
  const handleAskRefund = async (o: RefundOrderItem) => {
    if (!withinRefundWindow(o)) {
      Taro.showModal({
        title: '已超自助退款期',
        content: `该订单已超过支付后 24 小时自助退款窗口期，无法在此直接退款，请电话联系客服 ${DEV_CONTACT_PHONE} 说明原因后由客服处理。`,
        showCancel: false,
        confirmText: '知道了'
      });
      return;
    }
    const confirm = await Taro.showModal({
      title: '是否需要退款？',
      content:
        `将对「${TIERS[o.tier].label}${o.upgrade ? '（升级）' : ''}」订单（${fenToYuan(o.totalFee)}）申请退款。\n\n` +
        `退款须填写退款原因并提交申请，受理后会员等级自动还原至购买前状态、金额原路退回（预计 1–3 个工作日到账）；未提交前订单仍正常生效。`,
      confirmText: '申请退款',
      cancelText: '暂不退款'
    });
    if (!confirm.confirm) return;
    selectRefundOrder(o);
  };

  /** v2.6.4：取消退款申请——清除表单与选中态，订单仍正常生效 */
  const cancelRefundForm = () => {
    setSelectedOrderId('');
    setRefundReason('');
    setRefundErr('');
  };

  const copyPhone = () => {
    Taro.setClipboardData({ data: DEV_CONTACT_PHONE }).catch(() => undefined);
  };

  /** 提交退款申请：窗口期校验 → 原因必填校验 → 确认弹窗 → 云端发起退款（受理后档位还原、金额原路退回） */
  const handleRefundSubmit = async () => {
    if (!selectedOrder) return;
    // v2.6.0：窗口期前端拦截（服务端同口径兜底）
    if (!withinRefundWindow(selectedOrder)) {
      Taro.showModal({
        title: '已超自助退款期',
        content: `该订单已超过支付后 24 小时自助退款窗口期，无法在此直接退款，请电话联系客服 ${DEV_CONTACT_PHONE} 说明原因后由客服处理。`,
        showCancel: false,
        confirmText: '知道了'
      });
      return;
    }
    const reason = refundReason.trim();
    if (!reason) {
      // 必填校验：为空时无法提交
      setRefundErr('请填写退款原因（必填）');
      return;
    }
    if (refundSubmitting) return;
    setRefundErr('');
    const confirm = await Taro.showModal({
      title: '确认申请退款',
      content:
        `将对「${TIERS[selectedOrder.tier].label}${selectedOrder.upgrade ? '（升级）' : ''}」订单发起全额退款（${fenToYuan(selectedOrder.totalFee)}）。` +
        `退款申请受理后会员等级将还原至购买前的状态，退款金额原路退回（预计 1–3 个工作日到账）。确认继续？`,
      confirmText: '申请退款',
      cancelText: '再想想'
    });
    if (!confirm.confirm) return;
    setRefundSubmitting(true);
    Taro.showLoading({ title: '正在提交退款申请…', mask: true });
    try {
      const result = await callMember('refundOrder', {
        orderId: selectedOrder.orderId,
        reason
      });
      Taro.hideLoading();
      if (result && result.code === 'OK') {
        if (result.restoredTier) setMemberTier(result.restoredTier as MemberTier);
        setRefundReason('');
        setSelectedOrderId('');
        Taro.showModal({
          title: result.refundState === 'refunded' ? '退款完成' : '退款申请已提交',
          content:
            `退款金额 ${fenToYuan(Number(result.refundFee) || selectedOrder.totalFee)} 将原路退回（预计 1–3 个工作日到账）。` +
            (result.restoredTier
              ? `会员等级已还原至「${TIERS[result.restoredTier as MemberTier].label}」。`
              : '') +
            '可在账单列表跟踪退款进度。',
          showCancel: false,
          confirmText: '知道了'
        });
        void loadRefundOrders(true);
      } else {
        const expired = result && result.code === 'REFUND_WINDOW_EXPIRED';
        Taro.showModal({
          title: expired ? '已超自助退款期' : '退款申请未成功',
          content:
            `${(result && result.message) || '处理失败，请稍后重试'}${expired ? '' : `。如持续失败请联系开发者：${DEV_CONTACT_PHONE}`}`,
          showCancel: false,
          confirmText: '知道了'
        });
      }
    } catch (e) {
      Taro.hideLoading();
      Taro.showModal({
        title: '退款申请未成功',
        content: `网络异常，请稍后重试；如持续失败请联系开发者：${DEV_CONTACT_PHONE}`,
        showCancel: false,
        confirmText: '知道了'
      });
    }
    setRefundSubmitting(false);
  };

  return (
    <View className={styles.page} style={themeStyle}>
      {/* 当前身份卡 */}
      <View className={styles.hero}>
        <Text className={styles.heroBadge}>{current.label}</Text>
        <Text className={styles.heroTitle}>
          {memberTier === 'free' ? '升级会员，解锁更多衣橱与推荐' : '感谢支持，权益已生效'}
        </Text>
        <Text className={styles.heroSub}>
          {memberTier === 'free'
            ? 'VIP / SVIP 一次开通，永久有效'
            : `当前衣橱：${currentWardrobe?.name || '-'} · 已享 ${current.label} 全部权益`}
        </Text>
      </View>

      {/* 价格卡（免费档不展示购买按钮）
          v1.10.0：已开通 SVIP 后 VIP / SVIP 开通按钮均不可用；当前档位卡片高亮标记「当前等级」；
          SVIP 卡升级为黑金尊享外观；v2.5.0：恢复 VIP 升级 SVIP 补差价展示 */}
      <View className={styles.priceRow}>
        {TIER_ORDER.filter((t) => t !== 'free').map((t) => {
          const cfg = TIERS[t];
          const active = memberTier === t;
          // v1.10.0：SVIP 为最高档——开通后所有付费档按钮均不可用（VIP 档显示「已含于 SVIP」）
          const locked = memberTier === 'svip';
          const payClosed = !FEATURES.paymentEnabled;
          const disabled = active || locked || payingTier !== '' || payClosed;
          // v2.2.0：VIP 升级 SVIP 仅需补差价（升级价，权益直接覆盖、无需重复全额购买）
          const upgradePrice =
            t === 'svip' && memberTier === 'vip' && cfg.price != null && TIERS.vip.price != null
              ? Number(cfg.price) - Number(TIERS.vip.price)
              : null;
          const btnText =
            payClosed && !active
              ? '暂未开放'
              : payingTier === t
                ? '支付中…'
                : active
                  ? '当前等级'
                  : locked
                    ? '已含于 SVIP'
                    : upgradePrice != null
                      ? '升级 SVIP'
                      : '立即开通';
          return (
            <View
              key={t}
              className={[
                styles.priceCard,
                t === 'svip' ? styles.priceCardSvip : '',
                active ? (t === 'svip' ? styles.priceCardSvipActive : styles.priceCardActive) : ''
              ].join(' ')}
            >
              <View className={styles.priceHead}>
                <Text className={`${styles.priceName} ${t === 'svip' ? styles.priceNameSvip : ''}`}>
                  {t === 'svip' ? '👑 ' : ''}
                  {cfg.label}
                </Text>
                {t === 'svip' && <Text className={`${styles.priceTag} ${styles.priceTagSvip}`}>全权益</Text>}
              </View>
              <View className={styles.priceLine}>
                <Text className={`${styles.priceNum} ${t === 'svip' ? styles.priceNumSvip : ''}`}>
                  ¥{upgradePrice != null ? upgradePrice : cfg.price}
                </Text>
                <Text className={styles.priceUnit}>/ 永久有效</Text>
                {upgradePrice != null && <Text className={styles.priceOrigin}>¥{cfg.price}</Text>}
              </View>
              {upgradePrice != null && (
                <Text className={styles.upgradeTag}>VIP 升级价 · 仅补差价，权益直接覆盖</Text>
              )}
              <View
                className={[
                  styles.buyBtn,
                  t === 'svip' ? styles.buyBtnSvip : '',
                  active ? (t === 'svip' ? styles.buyBtnSvipOwned : styles.buyBtnOwned) : '',
                  locked && !active ? styles.buyBtnDisabled : ''
                ].join(' ')}
                onClick={disabled ? undefined : () => handlePay(t)}
              >
                <Text className={styles.buyBtnText}>{btnText}</Text>
              </View>
              {active && <Text className={styles.mineTag}>当前等级</Text>}
            </View>
          );
        })}
      </View>
      <Text className={styles.payTip}>
        {FEATURES.paymentEnabled
          ? `微信支付 · 一次开通、永久有效；${memberTier === 'vip' && TIERS.svip.price != null && TIERS.vip.price != null ? `VIP 升级 SVIP 仅需补差价 ¥${Number(TIERS.svip.price) - Number(TIERS.vip.price)}（权益直接覆盖，无需重复购买）；` : ''}支付完成后档位自动生效，更换设备登录同一微信即可恢复权益。`
          : '会员开通暂未开放：微信支付开通配置中（商户号签约与凭据配置完成后即开放）。'}
      </Text>

      {/* 三档权益矩阵 */}
      <View className={styles.table}>
        <View className={styles.tr}>
          <Text className={styles.tdLabel}>权益</Text>
          <Text className={styles.td}>普通版</Text>
          <Text className={styles.td}>VIP</Text>
          {/* v1.16.0：SVIP 列固定金色、VIP 列固定黑色（不再随当前档位高亮） */}
          <Text className={`${styles.td} ${styles.tdSvip}`}>SVIP</Text>
        </View>
        {BENEFIT_ROWS.map((row) => (
          <View key={row.label} className={styles.tr}>
            <Text className={styles.tdLabel}>{row.label}</Text>
            <Text className={styles.td}>{row.values.free}</Text>
            <Text className={styles.td}>{row.values.vip}</Text>
            <Text className={`${styles.td} ${styles.tdSvip}`}>{row.values.svip}</Text>
          </View>
        ))}
      </View>

      {/* 售后与退款（v2.6.0）：一级入口卡 → 二级账单页（按单退款，24 小时窗口期，原因必填）。
          v2.6.0 修复：两分支根节点为同类型无 key 的 View 时，React 原地 diff 触发 Taro 模板引擎
          「Cannot read properties of undefined (reading '_num')」崩溃（commit 中断后所有后续
          setState 失效，页面永久卡在加载中）——加 key 强制整树卸载重挂，规避原地修补。 */}
      <View className={styles.refundCard}>
        {refundView === 'entry' ? (
          <View key="refundPaneEntry" className={styles.refundPane}>
            <View className={styles.refundHead}>
              <Text className={styles.refundTitle}>售后与退款</Text>
              <Text className={styles.refundPhone} onClick={copyPhone}>
                开发者电话 {DEV_CONTACT_PHONE}（点击复制）
              </Text>
            </View>
            <Text className={styles.refundTip}>
              支付问题或退款请先电话联系开发者确认；支付成功后 24 小时内可全额自助退款，超过 24 小时自助退款入口关闭（不可再次自助退款），需电话联系客服说明原因后由客服处理；退款成功后会员等级自动还原至购买前状态，退款金额原路退回（预计 1–3 个工作日到账）。
            </Text>
            {/* v2.6.3：入口对所有用户开放（退款还原成 free 档后仍可查看账单与退款进度） */}
            {CLOUD_READY && FEATURES.paymentEnabled && (
              <View
                className={styles.refundEnterBtn}
                onClick={() => {
                  setRefundView('bills');
                  void loadRefundOrders();
                }}
              >
                <Text className={styles.refundEnterBtnText}>
                  {refundableCount > 0
                    ? `查看账单与申请退款（${refundableCount} 笔可自助退款）`
                    : '查看账单与申请退款'}
                </Text>
                <Text className={styles.refundEnterArrow}>›</Text>
              </View>
            )}
          </View>
        ) : (
          <View key="refundPaneBills" className={styles.refundPane}>
            <View className={styles.refundHead}>
              <View
                className={styles.refundBackBtn}
                onClick={() => {
                  setRefundView('entry');
                  setSelectedOrderId('');
                  setRefundErr('');
                }}
              >
                <Text className={styles.refundBackText}>‹ 返回</Text>
              </View>
              <Text className={styles.refundTitle}>账单与退款申请</Text>
              <Text className={styles.refundPhone} onClick={copyPhone}>
                联系客服
              </Text>
            </View>
            <Text className={styles.refundTip}>
              自助退款窗口期为支付成功后 24 小时内（全额退款）；申请退款须填写退款原因并提交申请，受理后金额原路退回（预计 1–3 个工作日到账），会员等级自动还原。超过 24 小时后自助退款入口关闭、不可再次自助退款，需电话联系客服 {DEV_CONTACT_PHONE} 说明原因后由客服处理。
            </Text>
            <View className={styles.refundBody}>
              {refundLoading ? (
                <Text className={styles.refundLoading}>账单加载中…</Text>
              ) : refundOrders.length === 0 ? (
                <Text className={styles.refundLoading}>暂无账单记录</Text>
              ) : (
                refundOrders.map((o) => {
                  const refundable = o.status === 'paid' || o.status === 'refund_failed';
                  const inWindow = refundable && withinRefundWindow(o);
                  const selected = selectedOrder?.orderId === o.orderId;
                  return (
                    <View key={o.orderId} className={styles.refundItem}>
                      <View className={styles.refundRow}>
                        <Text className={styles.refundRowMain}>
                          {TIERS[o.tier].label}
                          {o.upgrade ? '（升级）' : ''} · {fenToYuan(o.totalFee)} · {fmtDate(o.paidAt)}
                        </Text>
                        <Text
                          className={[
                            styles.refundTag,
                            o.status === 'refund_failed' ? styles.refundTagErr : '',
                            o.status === 'refunded' || o.status === 'refunding' ? styles.refundTagOk : ''
                          ].join(' ')}
                        >
                          {REFUND_STATUS_TEXT[o.status]}
                        </Text>
                      </View>
                      {refundable &&
                        (inWindow ? (
                          selected ? (
                            <Text className={styles.refundSelectedTip}>
                              已选中本单（窗口期剩余 {daysLeftOfWindow(o)} 小时），请在下方填写退款原因并提交申请
                            </Text>
                          ) : (
                            // v2.6.4：小号弱化按钮（与状态角标同级视觉），点击先弹「是否需要退款？」确认
                            <View
                              className={styles.refundRowAction}
                              onClick={() => handleAskRefund(o)}
                            >
                              <Text className={styles.refundRowActionText}>申请退款</Text>
                            </View>
                          )
                        ) : (
                          <Text className={styles.refundExpiredTip}>
                            已超 24 小时自助退款期，请联系客服 {DEV_CONTACT_PHONE} 说明原因后由客服处理
                          </Text>
                        ))}
                    </View>
                  );
                })
              )}
              {selectedOrder && (
                <View className={styles.refundForm}>
                  <Text className={styles.refundLabel}>
                    退款订单：{TIERS[selectedOrder.tier].label}
                    {selectedOrder.upgrade ? '（升级）' : ''} · {fenToYuan(selectedOrder.totalFee)} ·{' '}
                    {fmtDate(selectedOrder.paidAt)}（窗口期剩余 {daysLeftOfWindow(selectedOrder)} 小时）
                  </Text>
                  <Text className={styles.refundReasonTip}>
                    提示：申请退款须填写退款原因并提交申请，受理后自动原路退回。
                  </Text>
                  <Textarea
                    className={styles.refundTextarea}
                    value={refundReason}
                    maxlength={200}
                    placeholder='请填写退款原因（必填），如：误操作购买、与预期不符…'
                    onInput={(e) => {
                      setRefundReason(e.detail.value);
                      if (refundErr) setRefundErr('');
                    }}
                  />
                  {!!refundErr && <Text className={styles.refundErr}>{refundErr}</Text>}
                  <View
                    className={[
                      styles.refundSubmit,
                      !refundReason.trim() || refundSubmitting ? styles.refundSubmitDisabled : ''
                    ].join(' ')}
                    onClick={refundSubmitting ? undefined : handleRefundSubmit}
                  >
                    <Text className={styles.refundSubmitText}>提交退款申请</Text>
                  </View>
                  {/* v2.6.4：可中途取消退款申请——取消后订单仍正常生效 */}
                  {!refundSubmitting && (
                    <View className={styles.refundFormCancel} onClick={cancelRefundForm}>
                      <Text className={styles.refundFormCancelText}>取消退款申请（订单仍生效）</Text>
                    </View>
                  )}
                </View>
              )}
            </View>
          </View>
        )}
      </View>

      <Text className={styles.footTip}>会员权益说明：会员一次开通、永久有效；权益额度以会员中心展示为准，异常订单请联系开发者处理。</Text>
    </View>
  );
};

export default MemberPage;
