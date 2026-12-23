'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const SRC = fs.readFileSync(path.join(__dirname, '../assets/js/offline-db.js'), 'utf8');

function loadManager(options) {
  options = options || {};
  let version = options.version || 1;
  const stores = new Map((options.stores || ['meta']).map(name => [name, new Map([['A\0trip\0record', { key: 'A\0trip\0record', preserved: true }]])]));
  const connections = [];
  let blocked = !!options.blocked;
  const indexedDB = {
    open(name, requestedVersion) {
      const request = {};
      queueMicrotask(() => {
        if (blocked) { request.onblocked?.(); return; }
        if (options.failOpen) { request.error = new Error('denied'); request.onerror?.(); return; }
        if (requestedVersion > version) {
          const oldVersion = version;
          version = requestedVersion;
          request.oldVersion = oldVersion;
          request.result = makeDb();
          request.onupgradeneeded?.();
        }
        request.result = makeDb();
        connections.push(request.result);
        request.onsuccess?.();
      });
      return request;
    },
  };
  function makeDb() {
    return {
      version,
      closed: false,
      objectStoreNames: { contains: name => stores.has(name) },
      createObjectStore(name) { stores.set(name, new Map()); },
      close() { this.closed = true; },
    };
  }
  const events = [];
  const context = {
    console, indexedDB,
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init.detail; } },
    dispatchEvent: event => events.push(event),
  };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(SRC, context);
  return { manager: context.TravelOSOfflineDB, stores, connections, events, allow() { blocked = false; } };
}

for (const oldVersion of [1, 2, 3]) {
  test(`v${oldVersion} 升级补齐全部 store 且保留原记录`, async () => {
    const env = loadManager({ version: oldVersion, stores: oldVersion === 1 ? ['meta', 'data', 'attach'] : ['meta', 'data', 'attach', 'pending'] });
    const db = await env.manager.open();
    assert.equal(env.manager.DB_VERSION, 4);
    for (const name of ['meta', 'data', 'attach', 'pending', 'expense-drafts']) assert.ok(db.objectStoreNames.contains(name));
    assert.equal(env.stores.get('meta').get('A\0trip\0record').preserved, true);
  });
}

test('缺失任意 store 时无损补齐，不删除数据库', async () => {
  const env = loadManager({ version: 3, stores: ['meta', 'expense-drafts'] });
  await env.manager.open();
  assert.ok(env.stores.has('pending'));
  assert.equal(env.stores.get('expense-drafts').get('A\0trip\0record').preserved, true);
});

test('blocked 给出明确错误，解除后可直接重试', async () => {
  const env = loadManager({ version: 2, blocked: true });
  await assert.rejects(() => env.manager.open(), error => error.kind === 'blocked' && /其他标签页/.test(error.message));
  env.allow();
  await env.manager.open();
  assert.ok(env.events.some(event => event.type === 'travelos:offline-db-blocked'));
});

test('versionchange 关闭旧连接，下次操作重新连接', async () => {
  const env = loadManager({ version: 4, stores: ['meta', 'data', 'attach', 'pending', 'expense-drafts'] });
  const first = await env.manager.open();
  first.onversionchange();
  assert.equal(first.closed, true);
  const second = await env.manager.open();
  assert.notEqual(second, first);
  assert.equal(env.connections.length, 2);
});

test('打开失败保留可重试错误，不返回半成品连接', async () => {
  const env = loadManager({ version: 4, failOpen: true });
  await assert.rejects(() => env.manager.open(), error => error.kind === 'open-failed' && /重试/.test(error.message));
});
