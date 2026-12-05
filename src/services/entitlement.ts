/** F-19 会员权益逻辑（v2.3.0）
 * 三档会员的参数配置已抽至 src/config/membership.ts（唯一定义处：门控、会员中心页、额度计数均从那里取值；
 * 调整会员策略 / 新增权益项请改配置文件）。本文件保留权益的用量计数与额度判定逻辑，
 * 并从配置文件转发类型与档位定义（历史导入路径不变）。 */
import { MemberTier } from '@/config/membership';

// 配置转发（保持既有导入路径兼容）：类型走 export type，值走普通导出
export type { MemberTier, WeatherLevel, TierConfig } from '@/config/membership';
export { TIERS, TIER_ORDER, tierOf, weatherLevelLabel, BENEFIT_ROWS } from '@/config/membership';
import { tierOf } from '@/config/membership';

export const CONFLICT_RETENTION_DAYS = 30;

/** 会员权益计数（按天/按月窗口滚动重置） */
export interface MemberUsage {
  /** 当前天（YYYY-MM-DD），与当日不符则日额度重置 */
  day: string;
  /** 当季图组今日已生成张数（v1.14.0：点击风格生成 1 张记 1 次，恢复展示已生成图组不重复计数） */
  seasonalViewed: number;
  /** 当前月（YYYY-MM），与当月不符则月额度重置 */
  month: string;
  /** 本月出差推荐已用次数 */
  tripUsed: number;
  /** 本月批量导入已用次数 */
  batchImportUsed: number;
  /** 本月时尚穿搭推荐已用次数 */
  fashionUsed: number;
  /** v1.19.0：今日明日穿搭推荐已生成套数（key = 衣橱id，与 dailyOutfits 缓存口径一致；
   * 随用量计数上云，跨端取 max 合并，防止换设备后重复生成超出档位套数） */
  dailyOutfitUsed?: Record<string, number>;
}

const pad2 = (n: number) => String(n).padStart(2, '0');

export const todayKey = (d = new Date()): string =>
  `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;

export const monthKey = (d = new Date()): string =>
  `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;

export const initialUsage = (): MemberUsage => ({
  day: todayKey(),
  seasonalViewed: 0,
  month: monthKey(),
  tripUsed: 0,
  batchImportUsed: 0,
  fashionUsed: 0,
  dailyOutfitUsed: {}
});

/** 窗口滚动：day/month 与当前不符时重置对应计数（读取/写入前调用） */
export const rolledUsage = (usage: MemberUsage | undefined): MemberUsage => {
  const base = usage || initialUsage();
  const day = todayKey();
  const month = monthKey();
  const next: MemberUsage = { ...base };
  if (base.day !== day) {
    next.day = day;
    next.seasonalViewed = 0;
    next.dailyOutfitUsed = {}; // v1.19.0：每日推荐套数随日窗口重置
  }
  if (base.month !== month) {
    next.month = month;
    next.tripUsed = 0;
    next.batchImportUsed = 0;
    next.fashionUsed = 0;
  }
  return next;
};

/** 出差推荐额度状态：limit = 次数上限，unlimited = 无限次，blocked = 无权益 */
export const tripQuota = (
  tier: MemberTier
): { kind: 'blocked' | 'counted' | 'unlimited'; limit: number } => {
  const v = tierOf(tier).tripPerMonth;
  if (v === null) return { kind: 'unlimited', limit: Infinity };
  if (v <= 0) return { kind: 'blocked', limit: 0 };
  return { kind: 'counted', limit: v };
};

/** 批量添加（批量导入）额度状态——blocked = 无权益（普通版），counted = 按月限次，unlimited = 无限次（SVIP） */
export const batchImportQuota = (
  tier: MemberTier
): { kind: 'blocked' | 'counted' | 'unlimited'; limit: number } => {
  const v = tierOf(tier).batchImportPerMonth;
  if (v === null) return { kind: 'unlimited', limit: Infinity };
  if (v <= 0) return { kind: 'blocked', limit: 0 };
  return { kind: 'counted', limit: v };
};

/** 衣物属性自动识别为 VIP 及以上专属能力，普通版不自动识别 */
export const canAutoRecognize = (tier: MemberTier): boolean => tier === 'vip' || tier === 'svip';

/** 明日穿搭推荐单套缓存条目（当天有效，次日清空重新生成） */
export interface DailyOutfitEntry {
  id: string;
  scene: string;
  sceneLabel: string;
  /** 推荐理由（含档位差异化建议文案，生成时固化，当天内不再变化） */
  reason: string;
  itemIds: string[];
  source: 'hunyuan' | 'fallback';
  /**
   * v2.6.6：是否已加入「今日备选套装」——仅用户点击「一键采纳到明日穿搭」后为 true，
   * 长按移出备选后为 false；生成/缓存本身不进入备选区（历史缓存无此字段视为 false）
   */
  adopted?: boolean;
}

/** 明日推荐当天缓存（key = 衣橱id），day 与当日不符视为过期（空列表） */
export interface DailyOutfitCache {
  day: string;
  list: DailyOutfitEntry[];
}

/** 读取某衣橱今日有效的明日推荐缓存（day 过期返回空数组） */
export const dailyOutfitsOf = (
  cache: Record<string, DailyOutfitCache> | undefined,
  wardrobeId: string
): DailyOutfitEntry[] => {
  const entry = cache && cache[wardrobeId];
  if (!entry || entry.day !== todayKey()) return [];
  return entry.list || [];
};
