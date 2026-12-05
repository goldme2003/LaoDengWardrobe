import React, { useEffect, useRef, useState } from 'react';
import { View, Text, Textarea } from '@tarojs/components';
import Taro from '@tarojs/taro';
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
import styles from './index.module.scss';

/** v2.1.5：支付中订单暂存 key——支付完成后档位未即时生效时，重进本页自动查单补发货（自愈） */
const LAST_PAY_ORDER_KEY = 'ldw_last_pay_order';

/** v2.2.0：开发者联系电话（售后说明区展示，点击复制） */
const DEV_CONTACT_PHONE = '17612733117';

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
 * 展示明确中文指引弹窗，替代裸 errMsg。 */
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

  // v2.5.0：直连模式 JSAPI 下单 → wx.requestPayment 拉起 → 持续轮询+查单交替确认档位生效
  // （回调推送为主、查单补发兜底，30 秒窗口内自动生效，无需手动刷新）
  const handlePay = async (tier: 'vip' | 'svip') => {
    if (payingTier) return;
    if (!CLOUD_READY) {
      Taro.showToast({ title: '请在微信端开通会员', icon: 'none' });
      return;
    }
    // 开关关闭 = 商户号/凭据尚未配置完成，不发起支付
    if (!FEATURES.paymentEnabled) {
      Taro.showModal({
        title: '会员开通暂未开放',
        content:
          '微信支付开通配置中（商户号签约、回调地址与凭据配置完成后即开放），敬请期待。',
        showCancel: false,
        confirmText: '知道了'
      });
      return;
    }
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
    // 支付成功：30 秒窗口内轮询+查单交替确认档位生效（回调推送为主、查单补发兜底）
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

  const fmtDate = (ts?: number): string => {
    if (!ts) return '-';
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };

  /** 加载本人订单（服务端 listOrders 会顺带向平台复核「退款中」订单的最新状态并回写） */
  const loadRefundOrders = async () => {
    if (!CLOUD_READY || !FEATURES.paymentEnabled) return;
    setRefundLoading(true);
    try {
      const result = await callMember('listOrders');
      const orders = (result && (result.orders as RefundOrderItem[])) || [];
      if (result && result.code === 'OK') {
        setRefundOrders(orders);
      }
    } catch (e) {
      console.warn('[member] 售后订单加载失败:', e);
    }
    setRefundLoading(false);
  };

  // 会员用户进页加载订单与退款状态（进度实时展示在售后卡）
  useEffect(() => {
    if (memberTier !== 'free') void loadRefundOrders();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [memberTier]);

  /** 可退款订单：最近一笔已支付/退款失败的订单（更早订单请电话联系开发者处理） */
  const refundableOrder = refundOrders.find((o) => o.status === 'paid' || o.status === 'refund_failed');

  const copyPhone = () => {
    Taro.setClipboardData({ data: DEV_CONTACT_PHONE }).catch(() => undefined);
  };

  /** 提交退款申请：原因必填校验 → 确认弹窗 → 云端发起退款（受理后档位还原、金额原路退回） */
  const handleRefundSubmit = async () => {
    const reason = refundReason.trim();
    if (!reason) {
      // 必填校验：为空时无法提交
      setRefundErr('请填写退款原因（必填）');
      return;
    }
    if (!refundableOrder || refundSubmitting) return;
    setRefundErr('');
    const confirm = await Taro.showModal({
      title: '确认申请退款',
      content:
        `将对「${TIERS[refundableOrder.tier].label}${refundableOrder.upgrade ? '（升级）' : ''}」订单发起全额退款（${fenToYuan(refundableOrder.totalFee)}）。` +
        `退款成功后会员等级将还原至购买前的状态，退款金额原路退回（预计 1–3 个工作日到账）。确认继续？`,
      confirmText: '申请退款',
      cancelText: '再想想'
    });
    if (!confirm.confirm) return;
    setRefundSubmitting(true);
    Taro.showLoading({ title: '正在提交退款申请…', mask: true });
    try {
      const result = await callMember('refundOrder', {
        orderId: refundableOrder.orderId,
        reason
      });
      Taro.hideLoading();
      if (result && result.code === 'OK') {
        if (result.restoredTier) setMemberTier(result.restoredTier as MemberTier);
        setRefundReason('');
        Taro.showModal({
          title: result.refundState === 'refunded' ? '退款完成' : '退款申请已提交',
          content:
            `退款金额 ${fenToYuan(Number(result.refundFee) || refundableOrder.totalFee)} 将原路退回（预计 1–3 个工作日到账）。` +
            (result.restoredTier
              ? `会员等级已还原至「${TIERS[result.restoredTier as MemberTier].label}」。`
              : '') +
            '可在下方售后卡跟踪退款进度。',
          showCancel: false,
          confirmText: '知道了'
        });
        void loadRefundOrders();
      } else {
        Taro.showModal({
          title: '退款申请未成功',
          content: `${(result && result.message) || '处理失败，请稍后重试'}。如持续失败请联系开发者：${DEV_CONTACT_PHONE}`,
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

      {/* 售后与退款：订单列表 + 退款申请（原因必填，受理后档位自动还原） */}
      <View className={styles.refundCard}>
        <View className={styles.refundHead}>
          <Text className={styles.refundTitle}>售后与退款</Text>
          <Text className={styles.refundPhone} onClick={copyPhone}>
            开发者电话 {DEV_CONTACT_PHONE}（点击复制）
          </Text>
        </View>
        <Text className={styles.refundTip}>
          支付问题或退款请先电话联系开发者确认；退款成功后会员等级自动还原至购买前状态，退款金额原路退回（预计 1–3 个工作日到账）。
        </Text>
        {CLOUD_READY && FEATURES.paymentEnabled && memberTier !== 'free' && (
          <View className={styles.refundBody}>
            {refundLoading ? (
              <Text className={styles.refundLoading}>订单加载中…</Text>
            ) : refundOrders.length === 0 ? (
              <Text className={styles.refundLoading}>暂无订单记录</Text>
            ) : (
              refundOrders.map((o) => (
                <View key={o.orderId} className={styles.refundRow}>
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
              ))
            )}
            {refundableOrder && (
              <View className={styles.refundForm}>
                <Text className={styles.refundLabel}>
                  退款订单：{TIERS[refundableOrder.tier].label}
                  {refundableOrder.upgrade ? '（升级）' : ''} · {fenToYuan(refundableOrder.totalFee)}
                  （更早订单请电话联系开发者）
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
              </View>
            )}
          </View>
        )}
      </View>

      <Text className={styles.footTip}>会员权益说明：会员一次开通、永久有效；权益额度以会员中心展示为准，异常订单请联系开发者处理。</Text>
    </View>
  );
};

export default MemberPage;
