/* Travel OS · 离线修改回网同步（第一阶段）核心状态/队列/并发自动化测试
 *
 * 加载真实文件 apps/web/assets/js/offline-pack.js（不复制逻辑），vm 提供最小宿主；
 * storage 用真实语义的内存适配器（含 pending 队列），api 用可控假服务。
 * 覆盖任务验收中的前端核心项：断网编辑持久化、按序提交、合并、幂等重发、
 * 冲突三值与两动作、目标删除/权限异常分类、退避与自动重试上限、双标签单执行者、
 * 账号世代隔离、IDB 写失败不显示成功。
 *
 * 运行：node --test apps/web/tests/offline-sync.test.cjs
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(
  path.join(__dirname, '..', 'assets', 'js', 'offline-pack.js'), 'utf8');

function loadOffline() {
  const store = new Map();
  const ctx = {};
  ctx.window = ctx;
  ctx.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
  };
  ctx.setTimeout = setTimeout;
  ctx.clearTimeout = clearTimeout;
  ctx.console = console;
  ctx.isSecureContext = true;
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx, { filename: 'offline-pack.js' });
  assert.ok(ctx.TravelOSOffline, 'offline-pack.js 应导出 TravelOSOffline');
  return { API: ctx.TravelOSOffline, ls: ctx.localStorage, ctx };
}
const { API, ls } = loadOffline();

/* ============================== 数据与环境 ============================== */
function baseData() {
  return {
    trip: { id: 'T1', title: '同步行程', destination: '同步城', startDate: '2027-01-01',
      endDate: '2027-01-03', status: 'draft' },
    days: [{ id: 'd1', date: '2027-01-01', dayIndex: 1, title: '', places: [
      { id: 'p1', name: '地点一', tripDayId: 'd1', latitude: '39.9', longitude: '116.4',
        startTime: null, endTime: null, notes: '原始备注', sortOrder: 0 },
      { id: 'p2', name: '地点二', tripDayId: 'd1', latitude: null, longitude: null,
        startTime: null, endTime: null, notes: null, sortOrder: 1 }] }],
    bookings: [], vouchers: [], documents: [],
    packing: [{ id: 'l1', name: '清单', category: 'other', items: [
      { id: 'i1', name: '牙刷', quantity: 1, isPacked: false, notes: '', orderIndex: 0 },
      { id: 'i2', name: '护照', quantity: 1, isPacked: false, notes: '', orderIndex: 1 }] }],
    weather: null, attachments: [],
  };
}

/**
 * env 核心：真实 core + 内存存储 + 可控假接口。
 * server.ops 记录每次 /offline/ops 请求（断言幂等重发与顺序）。
 */
function makeEnv(over) {
  over = over || {};
  const storage = API.makeMemoryAdapter();
  const calls = { manifest: 0, snapshot: 0, ops: [], locks: [], unlocks: [] };
  const server = {
    digest: 'digest-v1',
    networkDown: false,
    status401: false,
    status404: false,
    opHandler: null,          // (body) => 响应；默认 applied
    lockMode: 'ok',           // ok | held（取锁 409）
  };
  server.data = baseData();

  let clock = 1_000_000;
  let online = true;
  const phases = [];
  const syncEvents = [];

  const httpErr = (status) => { const e = new Error('HTTP ' + status); e.kind = 'http'; e.status = status; throw e; };

  const apiGet = async (p) => {
    if (server.networkDown) { const e = new Error('网络不可用'); e.kind = 'network'; throw e; }
    if (server.status401) httpErr(401);
    if (server.status404) httpErr(404);
    if (p.indexOf('/offline/manifest') >= 0) {
      calls.manifest++;
      return { tripId: 'T1', digest: server.digest, generatedAt: 'now', dataBytes: 100,
        trip: { title: '同步行程', destination: '同步城' },
        counts: { days: 1, places: 2, packingLists: 1, packingItems: 2 },
        weatherAvailable: false, attachments: [] };
    }
    if (p.indexOf('/offline/snapshot') >= 0) {
      calls.snapshot++;
      return { format: 1, tripId: 'T1', digest: server.digest, generatedAt: 'now',
        data: server.data };
    }
    throw new Error('unexpected apiGet: ' + p);
  };

  const apiPost = async (p, body) => {
    if (server.networkDown) { const e = new Error('网络不可用'); e.kind = 'network'; throw e; }
    if (server.status401) httpErr(401);
    if (server.status404) httpErr(404);
    if (p.indexOf('/offline/ops') >= 0) {
      calls.ops.push(JSON.parse(JSON.stringify(body)));
      if (server.opHandler) return server.opHandler(body);
      return { status: 'applied', result: body.fields };
    }
    if (p.indexOf('/edit-lock') >= 0) {
      calls.locks.push(p);
      if (server.lockMode === 'held') httpErr(409);
      if (server.lockMode === 'denied') httpErr(403);
      return { locked: true, heldByMe: true };
    }
    throw new Error('unexpected apiPost: ' + p);
  };

  const apiDelete = async (p) => {
    if (server.networkDown) { const e = new Error('网络不可用'); e.kind = 'network'; throw e; }
    if (p.indexOf('/edit-lock') >= 0) { calls.unlocks.push(p); return { success: true }; }
    throw new Error('unexpected apiDelete: ' + p);
  };

  const fetchFile = async (url) => ({ size: 1, blob: { m: url } });

  /* 简化版 withLock：串行队列（模拟 Web Locks 排他，不抛 busy，便于并发用例） */
  function serialLock() {
    let tail = Promise.resolve();
    return (tripId, fn) => {
      const run = tail.then(() => fn());
      tail = run.then(() => {}, () => {});
      return run;
    };
  }
  const lockImpl = serialLock();

  const core = API.createCore({
    storage,
    ready: Promise.resolve(),
    apiGet, apiPost, apiDelete, fetchFile,
    withLock: over.withLock || lockImpl,
    now: () => clock,
    isOnline: () => online,
    emit: (s) => phases.push(s.phase),
    emitSync: (s) => syncEvents.push(s),
  });

  const env = {
    storage, calls, server, core, phases, syncEvents,
    tick: (ms) => { clock += ms; },
    now: () => clock,
    setOnline: (v) => { online = v; },
    setUser: (id) => ls.setItem('travelos.user', JSON.stringify({ id, username: id })),
    key: () => core.keyOf(core.currentUserId(), 'T1'),
    _opsCache: [],
    refreshOps: async () => { env._opsCache = await storage.listOps(env.key()); return env._opsCache; },
    byTarget: (tid) => env._opsCache.filter((o) => o.targetId === tid),
    // 供「第二个标签页」复用同一接口实现与同一把锁
    apiPostRef: { post: apiPost, del: apiDelete },
    lockRef: { fn: null },
  };
  env.lockRef.fn = lockImpl;
  return env;
}

async function seedPack(env) {
  env.setUser('userA');
  await env.core.ready;
  const st = await env.core.downloadPack('T1',
    { core: true, itinerary: true, packing: true, bookings: false, weather: false,
      vouchers: false, documents: false, attachIds: [] }, { mode: 'first' });
  assert.equal(st.phase, 'ready', '种子包应就绪: ' + JSON.stringify(st));
  return st;
}

/* ============================== 用例 ============================== */

test('1 断网编辑持久化：写入 pending 队列，重开（新 core 同存储）仍在', async () => {
  const env = makeEnv();
  await seedPack(env);
  env.setOnline(false);

  const r = await env.core.saveLocalEdit('T1', {
    type: 'place.update', targetId: 'p1', fields: { notes: '离线新备注' } });
  assert.equal(r.mode, 'new');

  let ops = await env.refreshOps();
  assert.equal(ops.length, 1, '队列 1 条');
  assert.equal(ops[0].status, 'pending');
  assert.equal(ops[0].base.notes, '原始备注', '基准值=服务器快照值');
  assert.equal(ops[0].fields.notes, '离线新备注');
  assert.equal(ops[0].userId, 'userA');
  assert.equal(ops[0].tripId, 'T1');
  assert.ok(ops[0].opId, '唯一 opId');
  assert.equal(ops[0].seq, 1, '本地 seq');

  // 「刷新/重开」：同一存储上新建 core（等价于页面重载）→ 队列仍在
  const core2 = API.createCore({
    storage: env.storage, ready: Promise.resolve(),
    apiGet: async () => { throw new Error('n/a'); },
    withLock: (t, fn) => Promise.resolve().then(fn),
    now: () => env.now(), isOnline: () => false, emit: () => {},
  });
  const ops2 = await core2.listPending('T1');
  assert.equal(ops2.length, 1, '重开后仍保留待同步修改');
  assert.equal(ops2[0].fields.notes, '离线新备注');

  // 展示叠加：服务器快照 + 本地修改（标记待同步，不冒充已同步）
  const rec = await env.storage.getData(env.key(),
    env.storage.getMeta(env.key()).active.storageVersion || 0);
  const view = env.core.applyPending(rec.payload, ops2);
  assert.equal(view.data.days[0].places[0].notes, '离线新备注', '叠加显示本地值');
  assert.equal(view.marks['place.update:p1:notes'], 'pending', '带待同步标记');
  assert.equal(rec.payload.days[0].places[0].notes, '原始备注', '快照本体未被篡改');
});

test('2 队列写入失败不显示成功，也不破坏离线包', async () => {
  const env = makeEnv();
  await seedPack(env);
  const key = env.key();
  const goodMeta = JSON.parse(JSON.stringify(env.storage.getMeta(key)));

  // 注入 IDB 写失败（模拟 QuotaExceeded / 事务中止）
  env.storage.saveOp = () => Promise.reject(
    Object.assign(new Error('写入失败'), { name: 'QuotaExceededError' }));

  await assert.rejects(() => env.core.saveLocalEdit('T1', {
    type: 'place.update', targetId: 'p1', fields: { notes: '不应成功' } }),
  (e) => e.name === 'QuotaExceededError', '写失败必须抛错（UI 不显示成功）');

  const ops = await env.storage.listOps(key);
  assert.equal(ops.length, 0, '失败不留半条记录');
  const meta = env.storage.getMeta(key);
  assert.deepEqual(meta.active.sourceDigest, goodMeta.active.sourceDigest, '离线包未被破坏');
  const rec = await env.storage.getData(key, meta.active.storageVersion || 0);
  assert.equal(rec.payload.days[0].places[0].notes, '原始备注', '快照原值保留');
});

test('3 同字段连续修改合并为一条（attempts=0 才合并）；失败行被替换', async () => {
  const env = makeEnv();
  await seedPack(env);

  await env.core.saveLocalEdit('T1', { type: 'place.update', targetId: 'p1',
    fields: { notes: '改一次' } });
  const second = await env.core.saveLocalEdit('T1', { type: 'place.update', targetId: 'p1',
    fields: { notes: '改两次' } });
  assert.equal(second.mode, 'merge', '连续修改合并');
  let ops = await env.refreshOps();
  assert.equal(ops.length, 1, '合并后仍 1 条');
  assert.equal(ops[0].fields.notes, '改两次', '目标值=最新');
  assert.equal(ops[0].base.notes, '原始备注', '基准保持最初的服务器值');
  assert.equal(ops[0].seq, 1, '合并保留原 seq（同 opId）');

  // 失败行（终态）→ 新修改替换为新 opId
  await env.storage.updateOp(env.key(), ops[0].opId, { status: 'failed', lastError: '校验失败' });
  const third = await env.core.saveLocalEdit('T1', { type: 'place.update', targetId: 'p1',
    fields: { notes: '再改' } });
  assert.equal(third.mode, 'replace');
  ops = await env.refreshOps();
  assert.equal(ops.length, 1, '替换后仍 1 条');
  assert.notEqual(ops[0].opId, third.opId === ops[0].opId ? 'x' : ops[0].opId);
  assert.equal(ops[0].fields.notes, '再改');
  assert.equal(ops[0].status, 'pending', '替换后回到待同步');
});

test('4 目标冲突阻塞其后续编辑；独立目标继续可编辑', async () => {
  const env = makeEnv();
  await seedPack(env);

  await env.core.saveLocalEdit('T1', { type: 'place.update', targetId: 'p1',
    fields: { notes: '冲突值' } });
  // 把 p1 标成未解决冲突
  const key = env.key();
  const rows = await env.storage.listOps(key);
  await env.storage.updateOp(key, rows[0].opId, { status: 'conflict',
    conflict: [{ field: 'notes', base: '原始备注', server: '云端改了', target: '冲突值' }],
    server: { notes: '云端改了' } });

  await assert.rejects(() => env.core.saveLocalEdit('T1', {
    type: 'place.update', targetId: 'p1', fields: { notes: '还想改' } }),
  (e) => e.kind === 'conflict-blocked', '冲突目标阻塞后续修改');

  // 独立目标不受影响
  const ok = await env.core.saveLocalEdit('T1', { type: 'packing_item.set',
    targetId: 'i1', fields: { isPacked: true } });
  assert.ok(ok.opId, '独立目标可继续修改');
  const ops = await env.refreshOps();
  assert.equal(ops.length, 2, '冲突行 + 新行并存');
});

test('5 按 seq 顺序提交；同 opId 重发不产生第二次效果（幂等）', async () => {
  const env = makeEnv();
  await seedPack(env);

  await env.core.saveLocalEdit('T1', { type: 'packing_item.set', targetId: 'i1',
    fields: { isPacked: true } });
  await env.core.saveLocalEdit('T1', { type: 'place.update', targetId: 'p1',
    fields: { notes: '第二条' } });

  // 模拟「已发送但响应丢失」后重发：opHandler 第一次抛网络错，之后正常
  let first = true;
  env.server.opHandler = (body) => {
    if (first) { first = false; const e = new Error('timeout'); e.kind = 'network'; throw e; }
    return { status: 'applied', result: body.fields };
  };

  const s1 = await env.core.syncPending('T1', {});
  assert.equal(s1.phase, 'retry-wait', '网络中断 → 保留队列等待重试');
  let ops = await env.refreshOps();
  assert.equal(ops.length, 2, '队列保留');
  assert.equal(ops[0].status, 'inflight', '结果未知保持 inflight（原 opId 原内容）');
  const sentOpId = ops[0].opId;
  const sentFields = JSON.stringify(ops[0].fields);

  // 手动重试 → 同 opId 同内容重发
  env.tick(60000);
  const s2 = await env.core.syncPending('T1', { manual: true });
  assert.equal(s2.phase, 'done', '重试后全部同步完成');
  ops = await env.refreshOps();
  assert.equal(ops.length, 0, '队列清空');
  assert.equal(env.calls.ops.length, 3, '共 3 次请求：1 次超时 + 重发第1条 + 第2条');
  assert.equal(env.calls.ops[0].opId, sentOpId, '重发保留原 opId');
  assert.equal(JSON.stringify(env.calls.ops[0].fields), sentFields, '重发保留原始内容');
  assert.equal(env.calls.ops[1].opId, sentOpId, '第二次仍是同一 opId（幂等键不变）');
  assert.equal(JSON.stringify(env.calls.ops[1].fields), sentFields, '重发内容逐字节一致');
  // 顺序：先 i1（seq1）后 p1（seq2）
  assert.equal(env.calls.ops[0].targetId, 'i1', '按 seq 顺序提交');
  assert.equal(env.calls.ops[2].targetId, 'p1', '后续操作仍在其后');
});

test('6 冲突响应：三值齐全、不覆盖、可「用服务器版本」或「保留本地重提」', async () => {
  const env = makeEnv();
  await seedPack(env);
  await env.core.saveLocalEdit('T1', { type: 'place.update', targetId: 'p1',
    fields: { notes: '本地丁' } });

  env.server.opHandler = () => ({
    status: 'conflict',
    conflicts: [{ field: 'notes', base: '原始备注', server: '云端丙', target: '本地丁' }],
    server: { notes: '云端丙' },
  });

  const s = await env.core.syncPending('T1', {});
  assert.equal(s.phase, 'attention', '冲突需人工处理');
  let ops = await env.refreshOps();
  assert.equal(ops[0].status, 'conflict');
  assert.deepEqual(ops[0].conflict[0],
    { field: 'notes', base: '原始备注', server: '云端丙', target: '本地丁' }, '基准/服务器/本地三值');
  assert.equal(ops[0].server.notes, '云端丙');

  // 展示仍是本地值 + 冲突标记（不冒充已同步）
  const rec = await env.storage.getData(env.key(),
    env.storage.getMeta(env.key()).active.storageVersion || 0);
  const view = env.core.applyPending(rec.payload, ops);
  assert.equal(view.data.days[0].places[0].notes, '本地丁');
  assert.equal(view.marks['place.update:p1:notes'], 'conflict');

  // 动作 A：用服务器版本放弃 → 回填服务器值并移除操作
  await env.core.resolveConflict('T1', ops[0].opId, 'server');
  ops = await env.refreshOps();
  assert.equal(ops.length, 0, '放弃后队列清空');
  const rec2 = await env.storage.getData(env.key(),
    env.storage.getMeta(env.key()).active.storageVersion || 0);
  assert.equal(rec2.payload.days[0].places[0].notes, '云端丙', '展示回到服务器权威值');
});

test('7 冲突动作 B：保留本地 → 以服务器值为新基准重新提交', async () => {
  const env = makeEnv();
  await seedPack(env);
  await env.core.saveLocalEdit('T1', { type: 'place.update', targetId: 'p1',
    fields: { notes: '本地丁' } });

  let round = 0;
  env.server.opHandler = (body) => {
    round++;
    if (round === 1) {
      return { status: 'conflict',
        conflicts: [{ field: 'notes', base: '原始备注', server: '云端丙', target: '本地丁' }],
        server: { notes: '云端丙' } };
    }
    // 重提：服务端按新基准比较 → 相等 → 应用
    assert.equal(body.base.notes, '云端丙', '重提携带服务器值作为新基准');
    assert.equal(body.fields.notes, '本地丁', '本地目标值不变');
    return { status: 'applied', result: { notes: '本地丁' } };
  };

  await env.core.syncPending('T1', {});
  const ops = await env.refreshOps();
  assert.equal(ops[0].status, 'conflict');

  const s2 = await env.core.resolveConflict('T1', ops[0].opId, 'local');
  assert.equal(s2.phase, 'done', '保留本地重提后同步完成');
  const ops2 = await env.refreshOps();
  assert.equal(ops2.length, 0, '队列清空');
  assert.equal(env.calls.ops.length, 2, '冲突 + 重提共 2 次请求');
});

test('8 目标删除 → blocked（不自动重建）；404 行程删除 → 清理并说明条数', async () => {
  const env = makeEnv();
  await seedPack(env);
  await env.core.saveLocalEdit('T1', { type: 'place.update', targetId: 'p1',
    fields: { notes: '还会生效吗' } });

  // 云端已删除该地点（快照刷新后目标消失）
  env.server.data.days[0].places = env.server.data.days[0].places.filter((p) => p.id !== 'p1');
  env.server.digest = 'digest-v2';
  await env.core.checkVersion('T1', { force: true, auto: true, noAutoDownload: false });
  await new Promise((r) => setTimeout(r, 30));

  // 阅读页加载新包时的预校验（mountViewer 中同样调用）
  const recNow = await env.storage.getData(env.key(),
    env.storage.getMeta(env.key()).active.storageVersion || 0);
  await env.core.reconcileOps('T1', recNow.payload);

  let ops = await env.refreshOps();
  const blocked = ops.find((o) => o.targetId === 'p1');
  assert.equal(blocked.status, 'blocked', '目标删除 → blocked');
  assert.match(blocked.lastError, /不会自动重建/);

  // blocked 不会被自动提交
  env.server.opHandler = () => ({ status: 'applied', result: {} });
  await env.core.syncPending('T1', { manual: true });
  assert.equal(env.calls.ops.length, 0, 'blocked 不发送（不重建）');

  // 行程整体 404 → 清理本机并明确未同步条数
  const env2 = makeEnv();
  await seedPack(env2);
  await env2.core.saveLocalEdit('T1', { type: 'packing_item.set', targetId: 'i1',
    fields: { isPacked: true } });
  await env2.core.saveLocalEdit('T1', { type: 'packing_item.set', targetId: 'i2',
    fields: { isPacked: true } });
  env2.server.status404 = true;
  const s = await env2.core.syncPending('T1', {});
  assert.equal(s.phase, 'gone');
  assert.match(s.message, /2 条未同步修改无法提交/, '明确说明无法提交的条数: ' + s.message);
  assert.equal(env2.storage.getMeta(env2.key()), null, '本机包已清理（沿用隐私清理）');
  assert.equal((await env2.storage.listOps(env2.key())).length, 0, '队列一并清理');
});

test('地点锁被拒时用行程清单区分撤权与单日拒绝', async () => {
  for (const revoked of [true, false]) {
    const env = makeEnv();
    await seedPack(env);
    await env.core.saveLocalEdit('T1', { type: 'place.update', targetId: 'p1', fields: { notes: 'offline' } });
    env.server.lockMode = 'denied';
    env.server.status404 = revoked;
    const status = await env.core.syncPending('T1', {});
    assert.equal(status.phase, revoked ? 'gone' : 'attention');
    assert.equal(Boolean(env.storage.getMeta(env.key())), !revoked);
    assert.equal((await env.storage.listOps(env.key())).length, revoked ? 0 : 1);
    assert.equal(env.calls.ops.length, 0);
  }
});

test('9 401 → 暂停提示重登、队列保留；同账号恢复后继续', async () => {
  const env = makeEnv();
  await seedPack(env);
  await env.core.saveLocalEdit('T1', { type: 'packing_item.set', targetId: 'i1',
    fields: { isPacked: true } });

  env.server.status401 = true;
  const s1 = await env.core.syncPending('T1', {});
  assert.equal(s1.phase, 'auth-paused');
  assert.match(s1.message, /重新登录/);
  let ops = await env.refreshOps();
  assert.equal(ops.length, 1, '队列保留（登录过期≠放弃）');
  assert.equal(ops[0].status, 'pending', '回到 pending 可恢复');

  // 自动重试在 auth-paused 下不再发请求
  const sentBefore = env.calls.ops.length;
  await env.core.syncPending('T1', {});
  assert.equal(env.calls.ops.length, sentBefore, '暂停期间不重复提交');

  // 同账号重新登录（世代不变）→ 恢复
  env.server.status401 = false;
  const s2 = await env.core.syncPending('T1', { manual: true });
  assert.equal(s2.phase, 'done', '恢复后同步完成');
  assert.equal((await env.refreshOps()).length, 0);
});

test('10 400 校验失败 → 终态展示原因、可手动重试；403 → 无权限终态', async () => {
  const env = makeEnv();
  await seedPack(env);
  await env.core.saveLocalEdit('T1', { type: 'place.update', targetId: 'p1',
    fields: { startTime: '2027-01-01T10:00' } });

  env.server.opHandler = () => { const e = new Error('开始时间格式不正确'); e.kind = 'http'; e.status = 400; throw e; };
  await env.core.syncPending('T1', {});
  let ops = await env.refreshOps();
  assert.equal(ops[0].status, 'failed');
  assert.match(ops[0].lastError, /开始时间格式不正确/, '展示失败原因');

  // 终态：不自动重试
  const sent = env.calls.ops.length;
  env.tick(120000);
  await env.core.syncPending('T1', {});
  assert.equal(env.calls.ops.length, sent, 'failed 不自动重试');

  // 手动重试（改由用户触发）→ 重置回 pending 并提交
  env.server.opHandler = () => ({ status: 'applied', result: { startTime: '2027-01-01T10:00:00.000Z' } });
  const s = await env.core.retryOp('T1', ops[0].opId);
  assert.equal(s.phase, 'done', '手动重试成功');
  assert.equal(env.calls.ops.length, sent + 1);

  // 403 → 终态、原因明确
  const env2 = makeEnv();
  await seedPack(env2);
  await env2.core.saveLocalEdit('T1', { type: 'packing_item.set', targetId: 'i1',
    fields: { isPacked: true } });
  env2.server.opHandler = () => { const e = new Error('无权限'); e.kind = 'http'; e.status = 403; throw e; };
  const s2 = await env2.core.syncPending('T1', {});
  const ops2 = await env2.refreshOps();
  assert.equal(ops2[0].status, 'failed');
  assert.match(ops2[0].lastError, /权限/);
  assert.notEqual(s2.phase, 'auth-paused', '403 不当作登录过期');
});

test('11 编辑锁被占用 → 保留待同步并退避；锁可用后应用', async () => {
  const env = makeEnv();
  await seedPack(env);
  await env.core.saveLocalEdit('T1', { type: 'place.update', targetId: 'p1',
    fields: { notes: '持锁再改' } });

  env.server.lockMode = 'held';
  const s1 = await env.core.syncPending('T1', {});
  let ops = await env.refreshOps();
  assert.equal(ops[0].status, 'pending', '锁占用 → 保留');
  assert.equal(ops[0].attempts, 1, '计入重试次数');
  assert.ok(ops[0].nextAt > env.now(), '进入退避窗口');
  assert.match(ops[0].lastError, /编辑|锁/, '提示稍后重试: ' + ops[0].lastError);
  assert.notEqual(s1.phase, 'done');
  assert.ok(env.calls.locks.length > 0, '地点操作会先取天级编辑锁');

  // 锁可用 + 退避到期 → 手动重试成功
  env.server.lockMode = 'ok';
  env.tick(120000);
  const s2 = await env.core.syncPending('T1', { manual: true });
  assert.equal(s2.phase, 'done');
  assert.equal((await env.refreshOps()).length, 0);
  assert.ok(env.calls.unlocks.length > 0, '本轮获取的锁用完即还');
});

test('12 退避有上限：超过自动重试上限后仅手动可重试', async () => {
  const env = makeEnv();
  await seedPack(env);
  assert.equal(env.core.SYNC_MAX_AUTO, 6, '自动重试上限为 6');
  assert.equal(env.core.syncBackoff(0), 2000, '退避 2s 起步');
  assert.equal(env.core.syncBackoff(1), 4000);
  assert.equal(env.core.syncBackoff(10), 60000, '退避封顶 60s');

  await env.core.saveLocalEdit('T1', { type: 'packing_item.set', targetId: 'i1',
    fields: { isPacked: true } });

  // 每次网络失败 → inflight + attempts+1 + 退避
  env.server.networkDown = true;
  for (let i = 0; i < 8; i++) {
    env.tick(120000);
    await env.core.syncPending('T1', { manual: true });
  }
  const ops = await env.refreshOps();
  assert.equal(ops.length, 1, '网络异常保留队列');
  assert.ok(ops[0].attempts >= 6, '达到自动重试上限: ' + ops[0].attempts);

  // 达到上限后：自动触发不再发送
  env.server.networkDown = false;
  const sent = env.calls.ops.length;
  env.tick(600000);
  const sAuto = await env.core.syncPending('T1', {});
  assert.equal(env.calls.ops.length, sent, '超过上限自动不重试');
  assert.equal(sAuto.phase, 'attention');

  // 手动仍可
  const sManual = await env.core.syncPending('T1', { manual: true });
  assert.equal(sManual.phase, 'done', '手动重试可用');
  assert.equal((await env.refreshOps()).length, 0);
});

test('13 双标签（两个 core 共享存储 + 共享串行锁）只生效一次', async () => {
  const env = makeEnv();
  await seedPack(env);
  await env.core.saveLocalEdit('T1', { type: 'packing_item.set', targetId: 'i1',
    fields: { isPacked: true } });

  // 第二个「标签页」：同一存储、同一把锁（模拟 Web Locks 跨标签互斥）
  const coreB = API.createCore({
    storage: env.storage, ready: Promise.resolve(),
    apiGet: async () => { throw new Error('n/a'); },
    apiPost: env.apiPostRef.post,
    apiDelete: env.apiPostRef.del,
    withLock: env.lockRef.fn,
    now: () => env.now(), isOnline: () => true, emit: () => {},
  });

  // 同时两标签发起同步：互斥锁保证第二个拿到锁时队列已空
  const [a, b] = await Promise.all([
    env.core.syncPending('T1', {}),
    coreB.syncPending('T1', {}),
  ]);
  assert.ok([a, b].some((s) => s.phase === 'done'), '至少一个执行者完成');
  assert.equal(env.calls.ops.length, 1, '同一修改只提交一次');
  assert.equal((await env.refreshOps()).length, 0, '队列清空');
});

test('14 换号（账号世代变化）后旧任务不落入新账号', async () => {
  const env = makeEnv();
  await seedPack(env);
  await env.core.saveLocalEdit('T1', { type: 'packing_item.set', targetId: 'i1',
    fields: { isPacked: true } });

  // 模拟登出/换号：轮换 A 的世代
  ls.setItem('travelos.offline.epoch.userA', Date.now() + '-rot');
  env.setUser('userB');

  const s = await env.core.syncPending('T1', {});
  assert.equal(s.phase, 'idle', '世代变化 → 中止且不报错');
  const opsB = await env.storage.listOps(env.core.keyOf('userB', 'T1'));
  assert.equal(opsB.length, 0, '新账号看不到旧队列');
  const opsA = await env.storage.listOps(env.core.keyOf('userA', 'T1'));
  assert.equal(opsA.length, 1, '旧账号数据未被写坏（等待其自身清理策略）');
});

test('15 同步状态可订阅；远端广播只更新展示不回播', async () => {
  const env = makeEnv();
  await seedPack(env);
  const seen = [];
  const unsub = env.core.subscribeSync((s) => seen.push(s.phase));

  await env.core.saveLocalEdit('T1', { type: 'packing_item.set', targetId: 'i1',
    fields: { isPacked: true } });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(seen.length > 0, '保存后有状态通知');

  const before = env.syncEvents.length;
  env.core.notifyRemoteSync({ tripId: 'T1', phase: 'syncing', message: '远端在同步' });
  await new Promise((r) => setTimeout(r, 10));
  const st = await env.core.syncStatus('T1');
  assert.equal(env.syncEvents.length, before, '远端状态不回播（防广播循环）');
  assert.ok(st, '状态可读');
  unsub();
});

test('16 reconcile：快照更新不丢本地修改；服务器值漂移 → 预标冲突', async () => {
  const env = makeEnv();
  await seedPack(env);

  // p1 有 pending 修改（notes）
  await env.core.saveLocalEdit('T1', { type: 'place.update', targetId: 'p1',
    fields: { notes: '本地改' } });
  // p2 有 pending 修改（notes），但云端把 p2.notes 改成了别的值
  await env.core.saveLocalEdit('T1', { type: 'place.update', targetId: 'p2',
    fields: { notes: '本地p2' } });
  env.server.data.days[0].places.find((p) => p.id === 'p2').notes = '云端已改p2';

  const rec = await env.storage.getData(env.key(),
    env.storage.getMeta(env.key()).active.storageVersion || 0);
  await env.core.reconcileOps('T1', rec.payload);

  const ops = await env.refreshOps();
  const op1 = ops.find((o) => o.targetId === 'p1');
  const op2 = ops.find((o) => o.targetId === 'p2');
  assert.equal(op1.status, 'pending', '未漂移的修改不误报');
  assert.equal(op2.status, 'conflict', '服务器值漂移出 {基准,目标} → 预标冲突');
  assert.equal(op2.conflict[0].server, '云端已改p2');

  // 叠加：本地值仍显示（带冲突标记），不被快照覆盖
  const view = env.core.applyPending(rec.payload, ops);
  assert.equal(view.data.days[0].places[1].notes, '本地p2');
  assert.equal(view.marks['place.update:p2:notes'], 'conflict');
  // 另一地点的本地修改同样保留
  assert.equal(view.data.days[0].places[0].notes, '本地改');
});

test('17 冲突期间云端再变可再检：三值刷新；云端回到目标 → 解除冲突重新排队', async () => {
  const env = makeEnv();
  await seedPack(env);
  await env.core.saveLocalEdit('T1', { type: 'place.update', targetId: 'p1',
    fields: { notes: '本地丁' } });

  // 第一轮：云端改成「云端丙」→ 冲突
  env.server.opHandler = () => ({ status: 'conflict',
    conflicts: [{ field: 'notes', base: '原始备注', server: '云端丙', target: '本地丁' }],
    server: { notes: '云端丙' } });
  await env.core.syncPending('T1', {});
  let ops = await env.refreshOps();
  assert.equal(ops[0].status, 'conflict');

  // 冲突未解决期间云端又改成「云端戊」→ 复检刷新 server 值
  env.server.data.days[0].places[0].notes = '云端戊';
  let rec = await env.storage.getData(env.key(),
    env.storage.getMeta(env.key()).active.storageVersion || 0);
  await env.core.reconcileOps('T1', rec.payload);
  ops = await env.refreshOps();
  assert.equal(ops[0].status, 'conflict', '仍是冲突');
  assert.equal(ops[0].conflict[0].server, '云端戊', '三值中的服务器值已刷新为最新云端值');
  assert.equal(ops[0].conflict[0].target, '本地丁', '本地目标值不变');
  assert.equal(ops[0].conflict[0].base, '原始备注', '基准不变');

  // 云端再变成本地目标值 → 冲突消解，重新排队并可提交
  env.server.data.days[0].places[0].notes = '本地丁';
  rec = await env.storage.getData(env.key(),
    env.storage.getMeta(env.key()).active.storageVersion || 0);
  await env.core.reconcileOps('T1', rec.payload);
  ops = await env.refreshOps();
  assert.equal(ops[0].status, 'pending', '服务器已等于本地目标 → 解除冲突重新排队');
  assert.equal(ops[0].conflict, null);

  env.server.opHandler = (body) => ({ status: 'applied', result: body.fields });
  const s = await env.core.syncPending('T1', { manual: true });
  assert.equal(s.phase, 'done');
  assert.equal((await env.refreshOps()).length, 0);
});

test('18 校验边界：不支持的字段/类型与缺失目标一律拒绝（不入队）', async () => {
  const env = makeEnv();
  await seedPack(env);

  await assert.rejects(() => env.core.saveLocalEdit('T1', {
    type: 'place.update', targetId: 'p1', fields: { name: '改名' } }),
  (e) => e.kind === 'badedit', '白名单外字段拒绝');

  await assert.rejects(() => env.core.saveLocalEdit('T1', {
    type: 'expense.add', targetId: 'p1', fields: { amount: 1 } }),
  (e) => e.kind === 'badedit', '不支持的操作类型拒绝');

  await assert.rejects(() => env.core.saveLocalEdit('T1', {
    type: 'place.update', targetId: 'nope', fields: { notes: 'x' } }),
  (e) => e.kind === 'target-missing', '目标不存在拒绝（不自动重建）');

  await assert.rejects(() => env.core.saveLocalEdit('T1', {
    type: 'place.update', targetId: 'p1', fields: {} }),
  (e) => e.kind === 'badedit', '空修改拒绝');

  assert.equal((await env.refreshOps()).length, 0, '全部未入队');
});

test('19 放弃（discard）恢复服务器快照显示；同步完成后权威值回填', async () => {
  const env = makeEnv();
  await seedPack(env);

  // 放弃
  await env.core.saveLocalEdit('T1', { type: 'place.update', targetId: 'p1',
    fields: { notes: '先别同步' } });
  let ops = await env.refreshOps();
  await env.core.discardOp('T1', ops[0].opId);
  ops = await env.refreshOps();
  assert.equal(ops.length, 0, '放弃后队列清空');
  const rec = await env.storage.getData(env.key(),
    env.storage.getMeta(env.key()).active.storageVersion || 0);
  const view = env.core.applyPending(rec.payload, ops);
  assert.equal(view.data.days[0].places[0].notes, '原始备注', '恢复服务器快照显示');

  // 成功 → 服务端权威值回填载荷
  await env.core.saveLocalEdit('T1', { type: 'place.update', targetId: 'p1',
    fields: { notes: '本地值' } });
  env.server.opHandler = () => ({ status: 'applied',
    result: { notes: '本地值', startTime: '2027-01-01T10:00:00.000Z' } });
  await env.core.syncPending('T1', {});
  const rec2 = await env.storage.getData(env.key(),
    env.storage.getMeta(env.key()).active.storageVersion || 0);
  assert.equal(rec2.payload.days[0].places[0].notes, '本地值', '权威结果回填');
  assert.equal((await env.refreshOps()).length, 0, '成功后移除操作');
});

test('恢复结果未知操作后，仍禁止修改其请求内容', async () => {
  const env = makeEnv();
  await seedPack(env);
  await env.core.saveLocalEdit('T1', { type: 'packing_item.set', targetId: 'i1', fields: { isPacked: true } });
  const [row] = await env.refreshOps();
  await env.storage.updateOp(env.key(), row.opId, { status: 'inflight', sentAt: env.now() });
  await env.storage.recoverInflight(env.key());
  await env.core.reconcileOps('T1', { days: [], packing: [] });
  assert.equal((await env.refreshOps())[0].status, 'pending', '结果未知时应先确认原请求，不能按新快照重定基');
  await assert.rejects(() => env.core.saveLocalEdit('T1', {
    type: 'packing_item.set', targetId: 'i1', fields: { isPacked: false }
  }), e => e.kind === 'busy-target');
  const [kept] = await env.refreshOps();
  assert.equal(kept.opId, row.opId);
  assert.equal(kept.fields.isPacked, true);
});

test('20 同步前后顺序与「已发送结果未知」的恢复（孤儿 inflight 回收）', async () => {
  const env = makeEnv();
  await seedPack(env);
  await env.core.saveLocalEdit('T1', { type: 'packing_item.set', targetId: 'i1',
    fields: { isPacked: true } });
  await env.core.saveLocalEdit('T1', { type: 'packing_item.set', targetId: 'i2',
    fields: { isPacked: true } });

  // 模拟上一执行者崩溃：第一条停在 inflight（已落盘、未收到响应）
  const rows = await env.refreshOps();
  await env.storage.updateOp(env.key(), rows[0].opId, { status: 'inflight', sentAt: env.now() });

  env.server.opHandler = (body) => ({ status: 'applied', result: body.fields });
  const s = await env.core.syncPending('T1', {});
  assert.equal(s.phase, 'done');
  assert.equal(env.calls.ops.length, 2, '两条都提交');
  assert.equal(env.calls.ops[0].opId, rows[0].opId, '孤儿 inflight 按原 opId 安全重发');
  assert.equal((await env.refreshOps()).length, 0);
  // 成功后载荷被回填（勾选生效）
  const rec = await env.storage.getData(env.key(),
    env.storage.getMeta(env.key()).active.storageVersion || 0);
  assert.equal(rec.payload.packing[0].items[0].isPacked, true);
});
