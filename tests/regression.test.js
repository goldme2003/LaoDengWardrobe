const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

// 测试只加载 store 纯状态逻辑，不启动小程序 UI，也不访问网络。
process.env.TARO_ENV = 'weapp';

const taroMock = {
  __esModule: true,
  default: {
    getStorageSync: () => '',
    setStorageSync: () => {},
    removeStorageSync: () => {}
  }
};

const originalResolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, parent, isMain, options) {
  if (request.startsWith('@/')) {
    request = path.join(__dirname, '..', 'src', request.slice(2));
  }
  return originalResolveFilename.call(this, request, parent, isMain, options);
};

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === '@tarojs/taro') return taroMock;
  return originalLoad.call(this, request, parent, isMain);
};

require('ts-node/register/transpile-only');

const { useWardrobeStore } = require('../src/store/useWardrobeStore.ts');
const { CLOUD_READY, CLOUD_ENV_ID } = require('../src/config/cloud.ts');

test('云环境配置已指向新环境且微信端可用', () => {
  assert.equal(CLOUD_ENV_ID, 'debugging-d7gg7kw18d23c044e');
  assert.equal(CLOUD_READY, true);
});

test('喜爱品牌：新增、再次取消、空白名称不落库', () => {
  const store = useWardrobeStore.getState();
  const brand = `回归测试品牌-${Date.now()}`;

  store.toggleFavoriteBrand(`  ${brand}  `);
  assert.equal(useWardrobeStore.getState().favoriteBrands.includes(brand), true);

  store.toggleFavoriteBrand(brand);
  assert.equal(useWardrobeStore.getState().favoriteBrands.includes(brand), false);

  const before = useWardrobeStore.getState().favoriteBrands.length;
  store.toggleFavoriteBrand('   ');
  assert.equal(useWardrobeStore.getState().favoriteBrands.length, before);
});

// ── v2.3.7：逆地理降级链路（腾讯 LBS 失败 → 华风爱科 GeoPosition 兜底） ──
// 离线模拟 https，不访问网络。按 hostname 分流返回夹具，测试内可改写。
const weatherProxyTest = (() => {
  process.env.TENCENT_MAP_KEY = 'test-map-key';
  process.env.WEATHERCN_KEY = 'test-weathercn-key';
  delete process.env.QWEATHER_KEY;

  const fixtures = {
    'apis.map.qq.com': { status: 200, body: JSON.stringify({ status: 121, message: '此key每日调用量已达到上限' }) },
    'openapi.weathercn.com': {
      status: 200,
      // GeoPosition 返回单个对象（非数组）：区县 + 上级城市
      body: JSON.stringify({
        Key: '57465',
        Type: 'City',
        LocalizedName: '洪山区',
        AdministrativeArea: { ID: 'HB', LocalizedName: '湖北省', Level: 1 },
        ParentCity: { Key: '101924', LocalizedName: '武汉', EnglishName: 'Wuhan' }
      })
    }
  };

  const httpsMock = {
    request: (opts, cb) => ({
      on: () => {},
      destroy: () => {},
      end: () => {
        const fx = fixtures[opts.hostname];
        if (!fx) throw new Error('NO_ROUTE');
        setImmediate(() =>
          cb({
            statusCode: fx.status,
            on: (evt, fn) => {
              if (evt === 'data') fn(Buffer.from(fx.body));
              if (evt === 'end') fn();
            }
          })
        );
      }
    })
  };

  Module._load = function (request, parent, isMain) {
    if (request === 'https') return httpsMock;
    if (request === '@tarojs/taro') return taroMock;
    return originalLoad.call(this, request, parent, isMain);
  };
  const main = require('../cloudfunctions/weatherProxy/index.js').main;
  Module._load = originalLoad;
  return {
    main,
    setFixture(host, status, body) {
      fixtures[host] = { status, body };
    }
  };
})();

const GEO_WUHAN = { action: 'city', lat: 30.55473, lon: 114.21772 };

test('逆地理：腾讯 LBS 配额耗尽时降级华风爱科，ParentCity 解析为城市', async () => {
  const res = await weatherProxyTest.main(GEO_WUHAN);
  assert.equal(res.code, 'OK');
  assert.equal(res.data.city, '武汉');
  assert.match(res.source, /weathercn-geo/);
});

test('逆地理：腾讯 LBS 正常时保持主链路城市并去「市」后缀', async () => {
  weatherProxyTest.setFixture(
    'apis.map.qq.com',
    200,
    JSON.stringify({ status: 0, result: { address_component: { city: '武汉市', province: '湖北省' } } })
  );
  const res = await weatherProxyTest.main(GEO_WUHAN);
  assert.equal(res.code, 'OK');
  assert.equal(res.data.city, '武汉');
  assert.equal(res.source, 'tencent-lbs');
  // 还原为配额耗尽夹具，供后续用例使用
  weatherProxyTest.setFixture(
    'apis.map.qq.com',
    200,
    JSON.stringify({ status: 121, message: '此key每日调用量已达到上限' })
  );
});

// ── v2.4.0：云同步自动触发 / 防抖上行 / 失败重试 / 全量字段核对 ──
// 内存 storage + 可编程 callFunction mock，不访问网络。
const syncTest = (() => {
  const storage = new Map();
  const calls = [];
  let handler = null;
  const taro = {
    getStorageSync: (k) => (storage.has(k) ? storage.get(k) : ''),
    setStorageSync: (k, v) => storage.set(k, v),
    removeStorageSync: (k) => storage.delete(k),
    showToast: () => {},
    showModal: (o) => o && o.success && o.success({ confirm: true }),
    showActionSheet: (o) => o && o.success && o.success({ tapIndex: 0 }),
    cloud: {
      callFunction: async (opts) => {
        calls.push(opts);
        if (!handler) throw new Error('网络波动');
        const r = handler(opts.data.action, opts.data);
        if (r === 'THROW') throw new Error('网络波动');
        return { result: r };
      }
    }
  };
  Module._load = function (request, parent, isMain) {
    if (request === '@tarojs/taro') return { __esModule: true, default: taro };
    return originalLoad.call(this, request, parent, isMain);
  };
  const sync = require('../src/services/sync.ts');
  Module._load = originalLoad;
  return {
    sync,
    calls,
    setHandler(fn) {
      handler = fn;
    },
    defaultHandler() {
      handler = (action) => {
        if (action === 'login')
          return {
            code: 'OK',
            openid: 'o_synctest',
            tier: 'svip',
            dataVersion: 0,
            hasRemote: false,
            photoBytes: 0,
            maxWardrobes: 999,
            photoQuotaMB: 2048
          };
        if (action === 'pull') return { code: 'OK', dataVersion: 0, updatedAt: 0, data: null };
        if (action === 'push') return { code: 'OK', dataVersion: 5 };
        return { code: 'OK' };
      };
    }
  };
})();

// 模块加载期捕获真实 setTimeout——用例内会临时 stub global.setTimeout（防抖/重试定时器），
// waitFor 必须始终用真实定时器轮询，否则 stub 期间永不 resolve
const REAL_SET_TIMEOUT = global.setTimeout;

const waitFor = async (cond, ms = 3000) => {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) return false;
    await new Promise((r) => REAL_SET_TIMEOUT(r, 10));
  }
  return true;
};

test('v2.4.0 快照覆盖全量同步字段清单（含明日穿搭勾选）', () => {
  const s = useWardrobeStore.getState();
  const snap = syncTest.sync.buildSnapshotData(s);
  const required = [
    'wardrobeIds',
    'wardrobes',
    'items',
    'diaryEntries',
    'tryoutItems',
    'customOptions',
    'customScenes',
    'favoriteBrands',
    'bodyProfiles',
    'counters',
    'memberUsage',
    'currentWardrobeId',
    'deletedMarks',
    'tomorrowOutfits'
  ];
  required.forEach((k) => assert.ok(k in snap, `快照缺少字段: ${k}`));
  assert.deepEqual(snap.tomorrowOutfits, s.tomorrowOutfits || {});
});

test('v2.4.0 登录成功且云同步开关开启时自动触发全量同步（pull + push）', async () => {
  const store = useWardrobeStore.getState();
  const { useSyncStore, loginAndSync } = syncTest.sync;
  store.setMemberTier('svip');
  store.setCloudSyncEnabled(true);
  store.patchSyncMeta({ openid: '', lastSyncedVersion: 0, dirty: true });
  syncTest.calls.length = 0;
  syncTest.defaultHandler();
  await loginAndSync();
  const actions = syncTest.calls.map((c) => c.data.action);
  assert.ok(actions.includes('login'));
  assert.ok(actions.includes('pull'), '登录成功后应自动下行');
  assert.ok(actions.includes('push'), '登录成功后应自动上行全量快照');
  assert.equal(useSyncStore.getState().status, 'ready');
});

test('v2.4.0 登录后开关关闭时不发起数据同步', async () => {
  const store = useWardrobeStore.getState();
  store.setCloudSyncEnabled(false);
  store.patchSyncMeta({ openid: '', dirty: true });
  syncTest.calls.length = 0;
  syncTest.defaultHandler();
  await syncTest.sync.loginAndSync();
  const actions = syncTest.calls.map((c) => c.data.action);
  assert.ok(actions.includes('login'), '登录本身不受开关限制');
  assert.ok(!actions.includes('pull'), '开关关闭时不应下行');
  assert.ok(!actions.includes('push'), '开关关闭时不应上行');
});

test('v2.4.0 本地数据变更打脏后防抖自动上行（无需手动触发）', async () => {
  const store = useWardrobeStore.getState();
  const { useSyncStore, onAppShow } = syncTest.sync;
  store.setMemberTier('svip');
  store.setCloudSyncEnabled(true);
  store.patchSyncMeta({ openid: 'o_synctest', lastSyncedVersion: 5, dirty: false });
  syncTest.defaultHandler();
  onAppShow(); // 注册脏标记监听（幂等）；该调用自身会带一轮同步
  await waitFor(() => syncTest.calls.some((c) => c.data.action === 'pull'));
  syncTest.calls.length = 0;

  const captured = [];
  const realSetTimeout = global.setTimeout;
  global.setTimeout = (fn) => {
    captured.push(fn);
    return captured.length;
  };
  try {
    store.applySyncMerge({ customScenes: ['防抖测试场景'] }); // 打脏 → watcher 触发防抖上行
    assert.equal(useSyncStore.getState().status, 'pending', '防抖期内状态应为 pending');
    assert.ok(
      !syncTest.calls.some((c) => c.data.action === 'push'),
      '防抖期内不应立即上行'
    );
    captured.forEach((fn) => fn()); // 立即触发防抖到期
    const pushed = await waitFor(() => syncTest.calls.some((c) => c.data.action === 'push'));
    assert.ok(pushed, '防抖到期后应自动上行');
    assert.equal(useSyncStore.getState().status, 'ready');
  } finally {
    global.setTimeout = realSetTimeout;
  }
});

test('v2.4.0 同步失败后指数退避自动重试，成功后恢复 ready', async () => {
  const store = useWardrobeStore.getState();
  const { useSyncStore, syncOnce } = syncTest.sync;
  store.setMemberTier('svip');
  store.setCloudSyncEnabled(true);
  store.patchSyncMeta({ openid: 'o_synctest', lastSyncedVersion: 5, dirty: true });

  const capturedTimers = [];
  const realSetTimeout = global.setTimeout;
  global.setTimeout = (fn, ms) => {
    capturedTimers.push({ fn, ms });
    return capturedTimers.length;
  };
  let pushAttempts = 0;
  syncTest.setHandler((action) => {
    if (action === 'pull') return { code: 'OK', dataVersion: 5, updatedAt: 0, data: null };
    if (action === 'push') {
      pushAttempts++;
      return pushAttempts === 1 ? 'THROW' : { code: 'OK', dataVersion: 6 };
    }
    return { code: 'OK' };
  });
  try {
    const ok = await syncOnce(); // 自动路径（manual 缺省）
    assert.equal(ok, false, '首次上行失败');
    assert.equal(useSyncStore.getState().status, 'error');
    assert.equal(pushAttempts, 1);
    assert.ok(capturedTimers.length > 0, '失败后应安排自动重试');
    assert.equal(capturedTimers[0].ms, 2000, '首次重试延迟 2s（指数退避起点）');
    capturedTimers[0].fn();
    const retried = await waitFor(() => pushAttempts >= 2);
    assert.ok(retried, '应自动重试并再次上行');
    assert.equal(useSyncStore.getState().status, 'ready', '重试成功后恢复 ready');
  } finally {
    global.setTimeout = realSetTimeout;
  }
});

test('v2.4.0 删除云端数据后登录不自动重建云端（保留 v2.2.6 防护）', async () => {
  const store = useWardrobeStore.getState();
  const { deleteCloudData, loginAndSync } = syncTest.sync;
  store.setMemberTier('svip');
  store.patchSyncMeta({ openid: 'o_synctest', dirty: false });
  syncTest.defaultHandler();
  const ok = await deleteCloudData();
  assert.equal(ok, true);
  assert.equal(useWardrobeStore.getState().syncMeta.dirty, false, '删除后必须保持 clean');
  store.patchSyncMeta({ openid: '', dirty: false });
  syncTest.calls.length = 0;
  await loginAndSync();
  assert.ok(
    !syncTest.calls.some((c) => c.data.action === 'push'),
    '登录后不应把已删除数据自动重建回云端'
  );
});

test('v2.4.0 明日穿搭勾选随快照双向合并（按衣橱取并集）', () => {
  const local = useWardrobeStore.getState();
  const wid = local.wardrobes[0].id;
  const remote = {
    wardrobeIds: [wid],
    wardrobes: local.wardrobes,
    items: [],
    diaryEntries: [],
    tryoutItems: [],
    customOptions: [],
    customScenes: [],
    favoriteBrands: [],
    bodyProfiles: {},
    counters: {},
    memberUsage: local.memberUsage,
    currentWardrobeId: wid,
    deletedMarks: {},
    tomorrowOutfits: { [wid]: ['r1', 'r2'] }
  };
  const { patch } = syncTest.sync.mergeSnapshot(local, remote);
  const expected = Array.from(new Set([...(local.tomorrowOutfits[wid] || []), 'r1', 'r2']));
  assert.deepEqual(patch.tomorrowOutfits[wid], expected);
});

// ── v2.4.0：userSync 登录宽限判断修复（未注销用户不得重置 dataVersion，否则每次登录后必冲突） ──
const userSyncTest = (() => {
  const state = {
    userDoc: null, // users 集合 _id=openid 文档（null = 不存在）
    membersDoc: null, // members 集合查询结果
    snapshotDoc: null, // wardrobe_snapshots 文档
    setUserCalls: [], // users doc().set 调用记录
    snapSetCalls: []
  };
  const docOps = (coll) => ({
    get: async () => {
      if (coll === 'users') {
        if (!state.userDoc) throw new Error('document not exists');
        return { data: state.userDoc };
      }
      if (coll === 'wardrobe_snapshots') {
        if (!state.snapshotDoc) throw new Error('document not exists');
        return { data: state.snapshotDoc };
      }
      return { data: [] };
    },
    set: async ({ data }) => {
      if (coll === 'users') state.setUserCalls.push(data);
      if (coll === 'wardrobe_snapshots') state.snapSetCalls.push(data);
      return { _id: 'x' };
    },
    update: async ({ data }) => {
      if (coll === 'users') Object.assign(state.userDoc || {}, data);
      return { stats: { updated: 1 } };
    },
    remove: async () => ({ stats: { removed: 1 } })
  });
  const wxServerSdkMock = {
    __esModule: true,
    default: undefined,
    DYNAMIC_CURRENT_ENV: Symbol('env'),
    init: () => {},
    getWXContext: () => ({ OPENID: 'o_usertest' }),
    database: () => ({
      command: {},
      collection: (coll) => ({
        doc: () => docOps(coll),
        where: () => ({
          limit: () => ({
            get: async () => ({ data: state.membersDoc ? [state.membersDoc] : [] })
          }),
          get: async () => ({ data: state.membersDoc ? [state.membersDoc] : [] }),
          remove: async () => ({ stats: { removed: 0 } })
        }),
        add: async () => ({ _id: 'n1' })
      })
    })
  };
  Module._load = function (request, parent, isMain) {
    if (request === 'wx-server-sdk') return wxServerSdkMock;
    return originalLoad.call(this, request, parent, isMain);
  };
  const main = require('../cloudfunctions/userSync/index.js').main;
  Module._load = originalLoad;
  return {
    main,
    state,
    reset() {
      state.userDoc = null;
      state.membersDoc = null;
      state.snapshotDoc = null;
      state.setUserCalls = [];
      state.snapSetCalls = [];
    }
  };
})();

test('v2.4.0 userSync login：未注销用户保留 dataVersion（不再每次登录重置档案）', async () => {
  const t = userSyncTest;
  t.reset();
  t.state.userDoc = {
    _id: 'o_usertest',
    tier: 'svip',
    dataVersion: 18,
    photoBytes: 1024,
    activeDeviceId: 'd_old',
    createdAt: 1,
    updatedAt: 2
  };
  t.state.membersDoc = { openid: 'o_usertest', tier: 'svip' };
  t.state.snapshotDoc = { dataVersion: 18, updatedAt: 3, data: { wardrobes: [{ id: 'w1' }] } };
  const res = await t.main({ action: 'login', deviceId: 'd_new' });
  assert.equal(res.code, 'OK');
  assert.equal(res.tier, 'svip');
  assert.equal(res.dataVersion, 18, 'login 返回云端快照版本');
  const written = t.state.setUserCalls[0];
  assert.ok(written, 'login 应写入用户档案');
  assert.equal(written.dataVersion, 18, '未注销用户 dataVersion 不得被重置');
  assert.equal(written.photoBytes, 1024, 'photoBytes 不得被重置');
  assert.equal(written.activeDeviceId, 'd_new', '活跃设备应更新');
  assert.equal(written.deletedAt ?? null, null);
});

test('v2.4.0 userSync login：宽限期内注销登录自动恢复（清除 deletedAt，保留 dataVersion）', async () => {
  const t = userSyncTest;
  t.reset();
  const fiveDaysAgo = Date.now() - 5 * 24 * 3600 * 1000;
  t.state.userDoc = {
    _id: 'o_usertest',
    tier: 'free',
    dataVersion: 7,
    photoBytes: 512,
    deletedAt: fiveDaysAgo,
    createdAt: 1
  };
  const res = await t.main({ action: 'login', deviceId: 'd_new' });
  assert.equal(res.code, 'OK');
  assert.equal(res.hasRemote, false, '宽限期内不回放旧快照口径维持现状');
  const written = t.state.setUserCalls[0];
  assert.equal(written.dataVersion, 7, '宽限期内 dataVersion 保留');
  assert.equal(written.deletedAt, null, '清除注销标记');
});

test('v2.4.0 userSync login：注销超 30 天视为新用户重置', async () => {
  const t = userSyncTest;
  t.reset();
  t.state.userDoc = {
    _id: 'o_usertest',
    tier: 'svip',
    dataVersion: 42,
    photoBytes: 4096,
    deletedAt: Date.now() - 31 * 24 * 3600 * 1000,
    createdAt: 1
  };
  const res = await t.main({ action: 'login', deviceId: 'd_new' });
  assert.equal(res.code, 'OK');
  assert.equal(res.hasRemote, false);
  const written = t.state.setUserCalls[0];
  assert.equal(written.dataVersion, 0, '重置后从 0 起步');
  assert.equal(written.deletedAt, null);
});

test('逆地理：两个数据源都失败时透传可定位的 detail', async () => {
  weatherProxyTest.setFixture('openapi.weathercn.com', 500, 'upstream boom');
  const res = await weatherProxyTest.main(GEO_WUHAN);
  assert.equal(res.code, 'WEATHER_UNAVAILABLE');
  assert.match(res.detail, /MAP_API_121/);
  assert.match(res.detail, /weathercn:OPENAPI\.WEATHERCN\.COM_HTTP_500/);
  // 还原夹具
  weatherProxyTest.setFixture(
    'openapi.weathercn.com',
    200,
    JSON.stringify({
      Key: '57465',
      Type: 'City',
      LocalizedName: '洪山区',
      AdministrativeArea: { ID: 'HB', LocalizedName: '湖北省', Level: 1 },
      ParentCity: { Key: '101924', LocalizedName: '武汉', EnglishName: 'Wuhan' }
    })
  );
});
