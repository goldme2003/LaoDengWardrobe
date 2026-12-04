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
