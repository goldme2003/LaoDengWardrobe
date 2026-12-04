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
