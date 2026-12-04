/** 会员配置文件（v2.3.0）
 * 三档会员（普通 free / VIP / SVIP）的全部可调参数集中于此：门控、会员中心页、额度计数均从这里取值。
 * 后续调整会员策略只需改本文件并重新构建（npm run build:weapp）；需要新增权益项时，
 * 在 TierConfig 中加字段（默认值写入 TIERS 三档）并在 BENEFIT_ROWS 中加一行展示即可，无需改页面。
 *
 * ⚠ 上线部署前必改：TEST_QUOTA_BONUS 需置回 0（测试期为每个档位的生图/推荐额度临时 +10）。 */

export type MemberTier = 'free' | 'vip' | 'svip';

/** 天气穿搭推荐档位：精简（本地规则引擎单套）/ 中间（AI 生成）/ 综合（按全衣橱综合推荐） */
export type WeatherLevel = 'basic' | 'plus' | 'full';

export interface TierConfig {
  id: MemberTier;
  label: string;
  /** 一次性买断价（元）；null = 免费 */
  price: number | null;
  /** 衣橱数量上限（v1.19.1：VIP 3 个 / SVIP 8 个） */
  wardrobes: number;
  /** 服装批量导入/批量添加（次/月），0 = 无，null = 无限次（v1.19.1：SVIP 无限次；单次批量任务 = 1 次） */
  batchImportPerMonth: number | null;
  /** 当季推荐图组（张/天）：普通 0（不生图，展示本地示例）/ VIP 1 / SVIP 2（v1.14.0 起为每日可生成张数） */
  seasonalPerDay: number;
  /** 天气穿搭推荐档位 */
  weatherLevel: WeatherLevel;
  /** 出差推荐（次/月），0 = 无，null = 无限次（v1.19.1：VIP 2 次/月） */
  tripPerMonth: number | null;
  /** 时尚穿搭推荐（次/月），0 = 无，null = 无限次（v1.19.1：VIP 2 次/月、SVIP 5 次/月） */
  fashionPerMonth: number | null;
  /** 云同步：local = 本地存储，cloud = 云端 */
  cloudSync: 'local' | 'cloud';
  /** 照片云容量（MB，仅衣物/日记照片）；0 = 无云同步 */
  photoQuotaMB: number;
  /** 可同步衣橱数；null = 不限（SVIP 全部），0 = 无云同步（v1.19.1：VIP 3 个） */
  maxSyncWardrobes: number | null;
  /** 明日穿搭推荐每日可生成套数（生成后当天缓存，次日重新生成；v1.19.1：普通版 0 套） */
  dailyOutfits: number;
}

/** 三档权益基线（生产值）。测试期请勿直接改这里的数字，用下方 TEST_QUOTA_BONUS 统一加成。 */
export const TIERS: Record<MemberTier, TierConfig> = {
  free: {
    id: 'free',
    label: '普通版',
    price: null,
    wardrobes: 1,
    batchImportPerMonth: 0,
    seasonalPerDay: 0,
    weatherLevel: 'basic',
    tripPerMonth: 0,
    fashionPerMonth: 0,
    cloudSync: 'local',
    photoQuotaMB: 0,
    maxSyncWardrobes: 0,
    dailyOutfits: 0
  },
  vip: {
    id: 'vip',
    label: 'VIP',
    price: 19.9,
    wardrobes: 3,
    batchImportPerMonth: 5,
    seasonalPerDay: 1,
    weatherLevel: 'plus',
    tripPerMonth: 2,
    fashionPerMonth: 2,
    cloudSync: 'cloud',
    photoQuotaMB: 500,
    maxSyncWardrobes: 3,
    dailyOutfits: 2
  },
  svip: {
    id: 'svip',
    label: 'SVIP',
    price: 29.9,
    wardrobes: 8,
    batchImportPerMonth: null, // SVIP 批量导入无限次
    seasonalPerDay: 2,
    weatherLevel: 'full',
    tripPerMonth: null, // SVIP 出差推荐无限次
    fashionPerMonth: 5,
    cloudSync: 'cloud',
    photoQuotaMB: 2048,
    maxSyncWardrobes: null,
    dailyOutfits: 5
  }
};

export const TIER_ORDER: MemberTier[] = ['free', 'vip', 'svip'];

/** ⚠ 测试期额度加成（v2.3.0）：为方便测试，三个档位的生图（seasonalPerDay）与推荐（dailyOutfits）
 * 每日额度统一 +10（如 VIP 1→11 张/天、2→12 套/天）。
 * ⚠ 上线部署前必须置回 0，恢复各档位生产额度。 */
export const TEST_QUOTA_BONUS = 10;

/** 取档位配置（所有门控与展示统一入口）：在基线上叠加测试期加成（仅数值字段，null/0 权益不动）。 */
export const tierOf = (tier: MemberTier | undefined | ''): TierConfig => {
  const cfg = TIERS[tier || 'free'] || TIERS.free;
  if (!TEST_QUOTA_BONUS) return cfg;
  return {
    ...cfg,
    seasonalPerDay: cfg.seasonalPerDay + TEST_QUOTA_BONUS,
    dailyOutfits: cfg.dailyOutfits + TEST_QUOTA_BONUS
  };
};

/** 推荐档位文案：普通版 = 精简推荐；VIP = AI 详细推荐；SVIP = 综合衣橱深度推荐 */
export const weatherLevelLabel: Record<WeatherLevel, string> = {
  basic: '精简推荐',
  plus: 'AI 详细推荐',
  full: '综合衣橱深度推荐'
};

/** 权益数值格式化 */
const timesPerMonth = (v: number | null): string =>
  v === null ? '无限次' : v <= 0 ? '无' : `${v} 次/月`;
const photosPerDay = (v: number): string =>
  v <= 0 ? '无（本地示例）' : `${v} 张/天`;
const outfitsPerDay = (v: number): string => `${v} 套/天`;
const photoQuotaText = (mb: number): string =>
  mb <= 0 ? '—' : mb >= 1024 ? `${mb / 1024}GB` : `${mb}MB`;

/** 会员中心页权益矩阵（由 tierOf 生效值生成——含测试加成，改配置即改页面，页面不再硬编码数值）。
 * 与 PRD 10.6 三档矩阵一致。 */
const EFF: Record<MemberTier, TierConfig> = {
  free: tierOf('free'),
  vip: tierOf('vip'),
  svip: tierOf('svip')
};

export const BENEFIT_ROWS: { label: string; values: Record<MemberTier, string> }[] = [
  { label: '衣橱数量', values: {
    free: `${EFF.free.wardrobes} 个`,
    vip: `${EFF.vip.wardrobes} 个`,
    svip: `${EFF.svip.wardrobes} 个`
  } },
  { label: '出差推荐', values: {
    free: timesPerMonth(EFF.free.tripPerMonth),
    vip: timesPerMonth(EFF.vip.tripPerMonth),
    svip: timesPerMonth(EFF.svip.tripPerMonth)
  } },
  { label: '服装批量导入 / 分类', values: {
    free: timesPerMonth(EFF.free.batchImportPerMonth),
    vip: timesPerMonth(EFF.vip.batchImportPerMonth),
    svip: timesPerMonth(EFF.svip.batchImportPerMonth)
  } },
  { label: '衣物属性自动识别', values: {
    free: '无',
    vip: '✓',
    svip: '✓'
  } },
  { label: '当季推荐图组', values: {
    free: photosPerDay(EFF.free.seasonalPerDay),
    vip: photosPerDay(EFF.vip.seasonalPerDay),
    svip: photosPerDay(EFF.svip.seasonalPerDay)
  } },
  { label: '天气穿搭推荐', values: {
    free: weatherLevelLabel[EFF.free.weatherLevel],
    vip: weatherLevelLabel[EFF.vip.weatherLevel],
    svip: weatherLevelLabel[EFF.svip.weatherLevel]
  } },
  { label: '明日推荐次数', values: {
    free: outfitsPerDay(EFF.free.dailyOutfits),
    vip: outfitsPerDay(EFF.vip.dailyOutfits),
    svip: outfitsPerDay(EFF.svip.dailyOutfits)
  } },
  { label: '时尚穿搭推荐', values: {
    free: timesPerMonth(EFF.free.fashionPerMonth),
    vip: timesPerMonth(EFF.vip.fashionPerMonth),
    svip: timesPerMonth(EFF.svip.fashionPerMonth)
  } },
  { label: '云同步', values: {
    free: '本地存储',
    vip: EFF.vip.maxSyncWardrobes ? `云端 · ${EFF.vip.maxSyncWardrobes} 个衣橱` : '云端 · 全部衣橱',
    svip: '云端 · 全部衣橱'
  } },
  { label: '照片云容量', values: {
    free: photoQuotaText(EFF.free.photoQuotaMB),
    vip: photoQuotaText(EFF.vip.photoQuotaMB),
    svip: photoQuotaText(EFF.svip.photoQuotaMB)
  } }
];
