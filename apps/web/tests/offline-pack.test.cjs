/* Travel OS · 离线出行包核心逻辑自动化测试（Node 内置 test + assert + vm，无框架）
 *
 * 加载方式：直接执行真实文件 apps/web/assets/js/offline-pack.js（不复制逻辑），
 * 用 vm 提供 localStorage 等最小宿主；核心依赖（storage / api / fetchFile / lock /
 * now / isOnline）全部注入 —— 存储用真实语义的内存适配器，接口用可控假服务，
 * 可精确断言「下载了几次、复用了几个附件、旧包是否被破坏」。
 * 不访问网络、不依赖数据库、不真实等待。
 *
 * 运行：node --test apps/web/tests/offline-pack.test.cjs
 *
 * 覆盖（对应任务验收）：
 *   1 首次下载成功 → ready，按勾选投影，敏感附件默认不下载
 *   2 内容未变 → 只查 manifest 不重下；自动检查限频
 *   3 数据变化 → 自动更新下载、旧版本 GC、未变附件复用（不重新下载）
 *   4 附件键变化 → 重下载；云端删除所选附件 → 更新后选择收敛（不再反复更新）
 *   5 snapshot 持续 409 → 更新失败可重试、旧包保留；恢复后成功
 *   6 附件下载失败 → 旧包保留
 *   7 取消下载 → 旧包保留
 *   8 首次下载失败 → 持久 error、绝不显示可离线；成功后 ready
 *   9 网络故障 / 401 / 404 三态分离（404 清理本机包，401 不动包）
 *  10 账号隔离：缓存键按 userId 隔离，clearUser 精确清理
 *  11 首查绝不自动下载（首次必须用户点击）；多标签页锁（busy 不重复下载）
 *  12 纯函数：decideUpdate / projectData / selectionsFit / fmtBytes
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

/* ============================== 真实文件加载 ============================== */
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
  return { API: ctx.TravelOSOffline, ls: ctx.localStorage };
}
const { API, ls } = loadOffline();

/* ============================== 假服务环境 ============================== */
function voucherAtt() {
  return { id: 'voucher:v1', scope: 'voucher', name: '登机牌.png', url: '/files/aaaa.png',
    size: 10, key: 'k-v1-1', updatedAt: 100, sensitive: false };
}
function docAtt() {
  return { id: 'doc:d1', scope: 'document', name: '护照.png', url: '/files/bbbb.png',
    size: 20, key: 'k-d1-1', updatedAt: 200, sensitive: true };
}
function baseData(atts) {
  return {
    trip: { id: 'T1', title: '测试行程', destination: '目的地', startDate: '2027-01-01',
      endDate: '2027-01-03', status: 'draft', description: '描述' },
    days: [{ id: 'd1', date: '2027-01-01', dayIndex: 1, title: '', places: [
      { id: 'p1', name: '地点一', address: '地址一号', latitude: '39.909', longitude: '116.397',
        startTime: null, endTime: null, notes: '备注', sortOrder: 0 }] }],
    bookings: [{ id: 'b1', title: '航班', type: 'flight', startTime: '2027-01-01 09:00:00',
      endTime: null, orderNo: 'NO1', confirmCode: null, amount: '880', currency: 'CNY',
      cancelledAt: null, updatedAt: 100 }],
    vouchers: [{ id: 'b1', title: '航班', type: 'flight' }],
    documents: [{ id: 'd1', type: 'passport', title: '护照', expiredAt: null, notes: '' }],
    packing: [{ id: 'l1', name: '清单', category: 'other', items: [
      { id: 'i1', name: '物品', quantity: 1, isPacked: false, notes: '', orderIndex: 0 }] }],
    weather: { fetchedAt: '2027-01-01T00:00:00Z', rows: [
      { date: '2027-01-01', condition: '晴', tempHigh: 26, tempLow: 14, rainChance: 10 }] },
    attachments: atts,
  };
}

function makeEnv() {
  const storage = API.makeMemoryAdapter();
  const calls = { manifest: 0, snapshot: 0, files: [] };
  const server = {
    digest: 'digest-v1',
    attachments: [voucherAtt(), docAtt()],
    snapshot409: false,
    networkDown: false,
    status401: false,
    status404: false,
    fileMode: 'ok',            // ok | fail | wrongsize
    onFile: null,              // 钩子（如触发取消）
  };
  server.data = baseData(server.attachments);

  let clock = 1_000_000;
  let online = true;
  const phases = [];

  const apiGet = async (p) => {
    if (server.networkDown) { const e = new Error('网络不可用'); e.kind = 'network'; throw e; }
    if (server.status401) { const e = new Error('401'); e.kind = 'http'; e.status = 401; throw e; }
    if (server.status404) { const e = new Error('404'); e.kind = 'http'; e.status = 404; throw e; }
    if (p.indexOf('/offline/manifest') >= 0) {
      calls.manifest++;
      return { tripId: 'T1', digest: server.digest, generatedAt: 'now', dataBytes: 1234,
        trip: { title: '测试行程', destination: '目的地', startDate: '2027-01-01',
          endDate: '2027-01-03', status: 'draft' },
        counts: { days: 1, places: 1, bookings: 1, vouchers: 1, documents: 1,
          packingLists: 1, packingItems: 1, attachments: server.attachments.length },
        weatherAvailable: !!server.data.weather,
        attachments: server.attachments };
    }
    if (p.indexOf('/offline/snapshot') >= 0) {
      calls.snapshot++;
      if (server.snapshot409) { const e = new Error('409'); e.kind = 'http'; e.status = 409; throw e; }
      return { format: 1, tripId: 'T1', digest: server.digest, generatedAt: 'now',
        data: server.data };
    }
    throw new Error('unexpected api: ' + p);
  };
  const fetchFile = async (url) => {
    calls.files.push(url);
    if (server.onFile) server.onFile(url);
    if (server.fileMode === 'fail') { const e = new Error('500'); e.status = 500; throw e; }
    const att = server.attachments.find((a) => a.url === url);
    if (server.fileMode === 'wrongsize') return { size: 99999, blob: { m: url } };
    return { size: att ? att.size : 1, blob: { m: url } };
  };

  const core = API.createCore({
    storage,
    ready: Promise.resolve(),
    apiGet,
    fetchFile,
    withLock: (tripId, fn) => Promise.resolve().then(fn),
    now: () => clock,
    isOnline: () => online,
    emit: (s) => phases.push(s.phase),
  });

  return {
    storage, calls, server, core, phases,
    tick: (ms) => { clock += ms; },
    setOnline: (v) => { online = v; },
    setUser: (id) => ls.setItem('travelos.user', JSON.stringify({ id, username: id })),
    key: () => core.keyOf(core.currentUserId(), 'T1'),
  };
}

function sel(over) {
  return Object.assign({ core: true, itinerary: true, bookings: true, packing: true,
    weather: true, vouchers: true, documents: false, attachIds: ['voucher:v1'] }, over || {});
}
function activeDataVersion(env) {
  const active = env.storage.getMeta(env.key()).active;
  return active.storageVersion || active.version;
}

/* ============================== 用例 ============================== */

test('1 首次下载成功 → ready；按勾选投影；敏感附件默认不下载', async () => {
  const env = makeEnv();
  env.setUser('userA');
  await env.core.ready;

  const st = await env.core.downloadPack('T1', sel(), { mode: 'first' });
  assert.equal(st.phase, 'ready');
  assert.ok(st.lastSyncAt > 0, '记录最后同步时间');

  const meta = env.storage.getMeta(env.key());
  assert.equal(meta.active.version, 1);
  assert.equal(meta.active.sourceDigest, 'digest-v1');
  // 只下载所选（非敏感）附件：voucher 下了，敏感 doc 没下
  assert.deepEqual(env.calls.files, ['/files/aaaa.png']);
  const rec = await env.storage.getData(env.key(), activeDataVersion(env));
  assert.ok(rec.payload.days && rec.payload.bookings && rec.payload.packing,
    '勾选的数据段齐全');
  assert.equal(rec.payload.attachments.length, 1);
  assert.equal(rec.payload.attachments[0].id, 'voucher:v1');
  // documents 记录未勾选 → 不进包
  assert.equal(rec.payload.documents, undefined);
});

test('2 内容未变 → 只查 manifest 不重下；自动检查限频', async () => {
  const env = makeEnv();
  env.setUser('userA');
  await env.core.ready;
  await env.core.downloadPack('T1', sel(), { mode: 'first' });

  const snapBefore = env.calls.snapshot;
  const manBefore = env.calls.manifest;
  const st = await env.core.checkVersion('T1', { auto: true, force: true });
  assert.equal(st.phase, 'ready');
  assert.equal(env.calls.snapshot, snapBefore, '未变化不拉快照（不重复下载）');
  assert.equal(env.calls.manifest, manBefore + 1, '只查了 manifest');

  // 限频：同一时间窗内再触发自动检查 → 不发请求
  const m = env.calls.manifest;
  await env.core.checkVersion('T1', { auto: true });
  assert.equal(env.calls.manifest, m, '30s 窗口内自动检查被限频');
  env.tick(31000);
  await env.core.checkVersion('T1', { auto: true });
  assert.equal(env.calls.manifest, m + 1, '窗口过后恢复检查');
});

test('3 数据变化 → 自动更新下载、旧版本 GC、未变附件复用', async () => {
  const env = makeEnv();
  env.setUser('userA');
  await env.core.ready;
  await env.core.downloadPack('T1', sel(), { mode: 'first' });
  const filesAfterFirst = env.calls.files.length;
  const firstStorageVersion = activeDataVersion(env);

  // 云端修改地点（digest 变化；附件键不变）
  env.server.digest = 'digest-v2';
  env.server.data.days[0].places.push({ id: 'p2', name: '新增地点', sortOrder: 1 });
  env.tick(31000);

  const st = await env.core.checkVersion('T1', { auto: true, force: true });
  assert.equal(st.phase, 'ready', '自动更新完成后回到 ready');
  const meta = env.storage.getMeta(env.key());
  assert.equal(meta.active.version, 2, '版本递增');
  assert.equal(meta.active.sourceDigest, 'digest-v2');
  assert.equal(env.calls.files.length, filesAfterFirst, '附件未变 → 复用，不重新下载');
  assert.equal(await env.storage.getData(env.key(), firstStorageVersion), null, '旧版本数据已回收（无混合快照）');
  const rec = await env.storage.getData(env.key(), activeDataVersion(env));
  assert.equal(rec.payload.days[0].places.length, 2, '新内容已入库');
});

test('4 附件键变化 → 重下载；云端删除所选附件 → 更新后选择收敛', async () => {
  const env = makeEnv();
  env.setUser('userA');
  await env.core.ready;
  await env.core.downloadPack('T1', sel(), { mode: 'first' });

  // 附件被修改（键变化 + digest 变化）
  env.server.digest = 'digest-v2';
  env.server.attachments[0] = Object.assign(voucherAtt(), { key: 'k-v1-2', size: 11 });
  env.server.data = baseData(env.server.attachments);
  env.tick(31000);
  let st = await env.core.checkVersion('T1', { auto: true, force: true });
  assert.equal(st.phase, 'ready');
  assert.equal(env.calls.files.length, 2, '附件键变化 → 重新下载该附件');
  assert.equal(env.storage.getMeta(env.key()).active.attachKeys['voucher:v1'], 'k-v1-2');

  // 云端删除所选附件 → 一次更新后从选择中收敛（避免「永远有更新」死循环）
  env.server.digest = 'digest-v3';
  env.server.attachments = [docAtt()];
  env.server.data = baseData(env.server.attachments);
  env.tick(31000);
  st = await env.core.checkVersion('T1', { auto: true, force: true });
  assert.equal(st.phase, 'ready');
  assert.equal(Array.from(env.storage.getMeta(env.key()).active.selections.attachIds).length, 0,
    '已删除的所选附件从选择中移除');
  env.tick(31000);
  const callsBefore = env.calls.snapshot;
  st = await env.core.checkVersion('T1', { auto: true, force: true });
  assert.equal(st.phase, 'ready');
  assert.equal(env.calls.snapshot, callsBefore, '收敛后不再反复提示更新');
});

test('5 snapshot 持续 409 → 更新失败可重试、旧包保留；恢复后成功', async () => {
  const env = makeEnv();
  env.setUser('userA');
  await env.core.ready;
  await env.core.downloadPack('T1', sel(), { mode: 'first' });

  env.server.digest = 'digest-v2';          // 触发更新
  env.server.snapshot409 = true;            // 但快照始终 409（云端持续变化）
  env.tick(31000);
  const st = await env.core.checkVersion('T1', { auto: true, force: true });
  assert.equal(st.phase, 'error', '更新失败');
  assert.ok(/持续变化|稍后重试/.test(st.message), st.message);
  const meta = env.storage.getMeta(env.key());
  assert.equal(meta.active.sourceDigest, 'digest-v1', '旧包 digest 未被污染');
  assert.equal(meta.lastError.first, false, '更新失败标记为可重试（非首下）');
  const oldRec = await env.storage.getData(env.key(), activeDataVersion(env));
  assert.ok(oldRec && oldRec.payload.days, '旧包数据完整保留');

  // 恢复后重试 → 成功
  env.server.snapshot409 = false;
  const st2 = await env.core.downloadPack('T1', meta.active.selections, { mode: 'update' });
  assert.equal(st2.phase, 'ready');
  assert.equal(env.storage.getMeta(env.key()).active.sourceDigest, 'digest-v2');
});

test('6 附件下载失败 → 更新失败，旧包保留', async () => {
  const env = makeEnv();
  env.setUser('userA');
  await env.core.ready;
  await env.core.downloadPack('T1', sel(), { mode: 'first' });

  // 附件被修改（键变化 → 必须重新下载，失败注入才生效）+ digest 变化
  env.server.digest = 'digest-v2';
  env.server.attachments[0] = Object.assign(voucherAtt(), { key: 'k-v1-2' });
  env.server.data = baseData(env.server.attachments);
  env.server.fileMode = 'fail';
  env.tick(31000);
  const st = await env.core.checkVersion('T1', { auto: true, force: true });
  assert.equal(st.phase, 'error');
  assert.ok(/附件下载失败/.test(st.message), st.message);
  const meta = env.storage.getMeta(env.key());
  assert.equal(meta.active.sourceDigest, 'digest-v1', '失败不标记已同步');
  const rec = await env.storage.getData(env.key(), activeDataVersion(env));
  assert.ok(rec.payload.days, '旧包内容仍在');
  assert.equal(Object.keys(env.storage._raw.datas).length, 1, '失败只保留上一份完整数据');
});

test('7 取消下载 → 旧包保留、状态回到可离线', async () => {
  const env = makeEnv();
  env.setUser('userA');
  await env.core.ready;
  await env.core.downloadPack('T1', sel(), { mode: 'first' });

  // 附件键变化 → 强制重新下载；下载中取消
  env.server.digest = 'digest-v2';
  env.server.attachments[0] = Object.assign(voucherAtt(), { key: 'k-v1-2' });
  env.server.data = baseData(env.server.attachments);
  env.server.onFile = () => env.core.cancelDownload('T1');   // 附件下载中按下取消
  env.tick(31000);
  const st = await env.core.checkVersion('T1', { auto: true, force: true });
  assert.equal(st.phase, 'update', '取消后回到「有更新」（内容确实变了，旧包可继续用）');
  assert.equal(st.message, '已取消下载');
  const meta = env.storage.getMeta(env.key());
  assert.equal(meta.active.sourceDigest, 'digest-v1', '旧包未被取消破坏');
  assert.equal(Object.keys(env.storage._raw.datas).length, 1, '暂存被丢弃，旧包保留');
});

test('8 首次下载失败 → 持久 error 且绝不 ready；成功后 ready', async () => {
  const env = makeEnv();
  env.setUser('userA');
  await env.core.ready;

  env.server.fileMode = 'fail';
  const st1 = await env.core.downloadPack('T1', sel(), { mode: 'first' });
  assert.equal(st1.phase, 'error');
  assert.equal(st1.firstDownload, true);
  // 持久化：换一个「读取路径」（新 getStatus）仍为 error，且无 active
  const meta = env.storage.getMeta(env.key());
  assert.equal(meta.active, null, '首下失败不产生 active（不得显示可离线）');
  assert.equal(meta.lastError.first, true);
  assert.equal(env.core.getStatus('T1').phase, 'error');
  assert.notEqual(env.core.getStatus('T1').phase, 'ready');

  // 恢复后重试成功
  env.server.fileMode = 'ok';
  const st2 = await env.core.downloadPack('T1', sel(), { mode: 'first' });
  assert.equal(st2.phase, 'ready');
  assert.equal(env.storage.getMeta(env.key()).lastError, null);
});

test('9 网络故障 / 401 / 404 三态分离', async () => {
  const env = makeEnv();
  env.setUser('userA');
  await env.core.ready;
  await env.core.downloadPack('T1', sel(), { mode: 'first' });

  // 网络故障：不当作登录问题，也不动包
  env.server.networkDown = true;
  env.setOnline(true);
  let st = await env.core.checkVersion('T1', { force: true });
  assert.equal(st.phase, 'offline', '网络故障显示本地副本，不冒称云端已是最新');
  assert.ok(env.storage.getMeta(env.key()), '包保留');
  env.server.networkDown = false;

  // 401：登录过期，包保留但明确 auth 态（不伪装成普通离线）
  env.server.status401 = true;
  st = await env.core.checkVersion('T1', { force: true });
  assert.equal(st.phase, 'auth');
  assert.ok(env.storage.getMeta(env.key()), '401 不清理包（可能只是 token 过期）');
  env.server.status401 = false;

  // 404：行程已删除/权限撤销 → 清理本机包
  env.server.status404 = true;
  st = await env.core.checkVersion('T1', { force: true });
  assert.equal(st.phase, 'gone');
  assert.equal(env.storage.getMeta(env.key()), null, '404 清理本机包');
  env.server.status404 = false;
});

test('10 账号隔离：缓存键按 userId 隔离，clearUser 精确清理', async () => {
  const env = makeEnv();
  await env.core.ready;
  env.setUser('userA');
  await env.core.downloadPack('T1', sel(), { mode: 'first' });
  const keyA = env.core.keyOf('userA', 'T1');
  assert.ok(env.storage.getMeta(keyA), 'A 有包');

  // 切到 B：读不到 A 的包（隔离），B 自己是未保存
  env.setUser('userB');
  assert.equal(env.storage.getMeta(env.core.keyOf('userB', 'T1')), null, 'B 无包');
  assert.equal(env.core.getStatus('T1').phase, 'idle', 'B 视角为未保存');

  // 登出清理 A：只删 A 的数据
  env.storage.clearUser('userA');
  assert.equal(env.storage.getMeta(keyA), null, 'A 的包被清理');
  assert.equal(env.storage.allMetas().length, 0, '无残留');
});

test('11 首查绝不自动下载；多标签页锁不重复下载', async () => {
  const env = makeEnv();
  env.setUser('userA');
  await env.core.ready;

  // 未保存时的自动检查：只查 manifest，不进入下载
  await env.core.checkVersion('T1', { auto: true, force: true });
  assert.equal(env.calls.snapshot, 0, '首查不拉快照（首次下载必须用户点击）');
  assert.equal(env.storage.getMeta(env.key()), null, '没有产生包');
  assert.equal(env.core.getStatus('T1').phase, 'idle');

  // 锁被占用（另一标签页下载中）→ 不发任何请求、不改状态
  const busyCore = API.createCore({
    storage: env.storage, ready: Promise.resolve(),
    apiGet: env.calls && (async () => { throw new Error('不应被调用'); }),
    fetchFile: async () => { throw new Error('不应被调用'); },
    withLock: async () => { const e = new Error('busy'); e.busy = true; throw e; },
    now: () => 2_000_000, isOnline: () => true, emit: () => {},
  });
  const before = env.calls.manifest;
  const st = await busyCore.downloadPack('T1', sel(), { mode: 'first' });
  assert.equal(st.phase, 'idle', '拿不到锁不改变状态（由另一标签页广播）');
  assert.equal(env.calls.manifest, before, '未发出请求');
});

test('12 纯函数：decideUpdate / projectData / selectionsFit / fmtBytes', () => {
  // decideUpdate（跨 realm 对象 → 只比较字段值）
  const active = { sourceDigest: 'd1', attachKeys: { 'voucher:v1': 'k1' },
    selections: { attachIds: ['voucher:v1'] } };
  const mkCore = () => API.createCore({ storage: API.makeMemoryAdapter(),
    apiGet: async () => {}, fetchFile: async () => {}, withLock: (t, f) => f(), emit: () => {} });
  const r1 = mkCore().decideUpdate(
    { digest: 'd1', attachments: [{ id: 'voucher:v1', key: 'k1' }] }, active);
  assert.deepEqual({ update: r1.update, reason: r1.reason },
    { update: false, reason: 'same' }, '同摘要同键 → 不更新');
  const r2 = mkCore().decideUpdate(
    { digest: 'd2', attachments: [{ id: 'voucher:v1', key: 'k1' }] }, active);
  assert.equal(r2.reason, 'data', '数据摘要变化 → 更新');
  const r3 = mkCore().decideUpdate(
    { digest: 'd1', attachments: [{ id: 'voucher:v1', key: 'k9' }] }, active);
  assert.equal(r3.reason, 'attach-changed', '附件键变化 → 更新');
  const r4 = mkCore().decideUpdate({ digest: 'd1', attachments: [] }, active);
  assert.equal(r4.reason, 'attach-removed', '所选附件被删 → 更新');
  const r5 = mkCore().decideUpdate({ digest: 'd1', attachments: [] }, null);
  assert.equal(r5.reason, 'first');

  // projectData：按勾选裁剪
  const full = baseData([voucherAtt(), docAtt()]);
  const p = mkCore().projectData(full, sel({ bookings: false, attachIds: ['voucher:v1'] }));
  assert.equal(p.bookings, undefined, '未勾选 bookings 不入包');
  assert.ok(p.days && p.packing && p.weather, '勾选段保留');
  assert.equal(p.attachments.length, 1, '只存所选附件');
  assert.equal(p.attachments[0].id, 'voucher:v1');

  // selectionsFit / fmtBytes
  const c2 = mkCore();
  assert.equal(c2.selectionsFit(sel({ itinerary: false, bookings: false, packing: false,
    weather: false, vouchers: false, documents: false, attachIds: [] })), false, '全空不合法');
  assert.equal(c2.selectionsFit(sel()), true);
  assert.equal(API.fmtBytes(512), '512 B');
  assert.equal(API.fmtBytes(2048), '2.0 KB');
  assert.equal(API.fmtBytes(3 * 1024 * 1024), '3.00 MB');
});

test('13 旧版内嵌文件不随记录保存，所选附件只保留引用元信息', () => {
  const inline = 'data:application/pdf;base64,c2Vuc2l0aXZl';
  const data = baseData([{ id: 'doc:d1', url: inline, name: '证件.pdf' }]);
  data.bookings[0].attachmentUrl = inline;
  data.vouchers[0].attachmentUrl = inline;
  data.documents[0].url = inline;
  const result = API.createCore({ storage: API.makeMemoryAdapter() }).projectData(data,
    sel({ documents: true, attachIds: [] }));
  assert.ok(!JSON.stringify(result).includes(inline));
  assert.equal(result.bookings[0].title, data.bookings[0].title);
  assert.equal(data.documents[0].url, inline, '投影不修改服务端原始数据');
  const selected = API.createCore({ storage: API.makeMemoryAdapter() }).projectData(data,
    sel({ documents: true, attachIds: ['doc:d1'] }));
  assert.equal(selected.attachments.length, 1);
  assert.ok(!JSON.stringify(selected).includes(inline), '文件字节只存附件 Blob，不重复嵌入记录');
});

test('14 持锁后刷新元信息，两个已打开的客户端不会重复使用活动存储版本', async () => {
  const env = makeEnv(); env.setUser('cross-tab');
  let localMeta = null;
  const view = Object.assign({}, env.storage, {
    getMeta: () => localMeta,
    refreshMeta: async key => { localMeta = await env.storage.refreshMeta(key); return localMeta; },
    activate: async (...args) => { await env.storage.activate(...args); localMeta = env.storage.getMeta(args[0]); },
  });
  const remote = API.createCore({storage:view, withLock:(_,fn)=>fn(), isOnline:()=>true,
    apiGet:async p=>p.includes('/manifest')?{digest:'digest-v1',dataBytes:100,attachments:env.server.attachments}:
      {digest:'digest-v1',data:env.server.data}, fetchFile:async()=>{throw Error('不应下载附件');} });
  await env.core.downloadPack('T1', sel());
  assert.equal(localMeta,null,'另一客户端的同步缓存仍旧为空');
  const result = await remote.downloadPack('T1',sel({attachIds:[]}));
  assert.equal(result.phase,'ready');
  const meta=env.storage.getMeta(env.key());
  assert.equal(meta.active.version,2);
  assert.ok(await env.storage.getData(env.key(),meta.active.storageVersion));
  assert.equal(Object.keys(env.storage._raw.datas).length,1);
});

test('15 下载期间换号或同账号重新登录，不会在清理后恢复旧任务的数据', async () => {
  for (const timing of ['staging','activation']) {
    const env=makeEnv();env.setUser('session-old');
    const method=timing==='staging'?'writeStaging':'activate';
    const original=env.storage[method];
    env.storage[method]=async(...args)=>{
      if(timing==='staging')await original(...args);
      ls.setItem('travelos.offline.epoch.session-old','new-login-'+timing);
      await env.storage.clearUser('session-old');
      env.setUser(timing==='staging'?'session-new':'session-old');
      if(timing==='activation')return original(...args);
    };
    await env.core.downloadPack('T1',sel());
    assert.equal(env.storage.allMetas().length,0,timing);
    assert.equal(Object.keys(env.storage._raw.datas).length,0,timing);
    assert.equal(Object.keys(env.storage._raw.attaches).length,0,timing);
  }
});

test('16 另一任务赢得版本提交后，落败任务的失败记录不能覆盖获胜元数据', async () => {
  const env=makeEnv();env.setUser('winner');
  await env.core.downloadPack('T1',sel());
  const saved=JSON.parse(JSON.stringify(env.storage.getMeta(env.key())));
  const activate=env.storage.activate;
  env.storage.activate=async(...args)=>{
    const winner=JSON.parse(JSON.stringify(saved));
    winner.active.version=9;winner.active.storageVersion='winner-stage';winner.active.sourceDigest='winner-digest';
    await env.storage.writeStaging(env.key(),'winner-stage',{payload:{trip:{title:'获胜版本'}},digest:'winner-digest'},[]);
    await env.storage.putMeta(winner);
    return activate(...args);
  };
  await env.core.downloadPack('T1',sel());
  assert.equal(env.storage.getMeta(env.key()).active.sourceDigest,'winner-digest');
  assert.equal((await env.storage.getData(env.key(),'winner-stage')).payload.trip.title,'获胜版本');
});

test('17 存储配额不足时保留完整活动包', async () => {
  const env=makeEnv();env.setUser('quota');await env.core.downloadPack('T1',sel());
  const old=activeDataVersion(env);
  env.storage.writeStaging=async()=>{const error=Error('quota');error.name='QuotaExceededError';throw error;};
  const result=await env.core.downloadPack('T1',sel());
  assert.equal(result.phase,'error');assert.match(result.message,/空间不足/);
  assert.ok(await env.storage.getData(env.key(),old));
});

test('18 跨标签接收实际消息后不再广播，队列有界清空', async () => {
  const messages=[],channels=[];
  class Channel {
    constructor(){channels.push(this);}
    postMessage(data){for(const target of channels)if(target!==this)messages.push(()=>target.onmessage({data}));}
  }
  function tab(){
    const store=new Map([['travelos.user',JSON.stringify({id:'broadcast-user'})]]);
    const context={console,setTimeout,clearTimeout,BroadcastChannel:Channel,navigator:{onLine:true},
      localStorage:{getItem:k=>store.get(k)||null,setItem:(k,v)=>store.set(k,String(v))}};
    context.window=context;vm.createContext(context);
    // Only substitute storage: the browser bridge, receive handler and broadcast path are production code.
    vm.runInContext(SRC.replace('sharedStorage = makeIdbAdapter()','sharedStorage = makeMemoryAdapter()'),context);
    return context.TravelOSOffline._core();
  }
  const first=tab(),second=tab();await Promise.all([first.ready,second.ready]);
  first.setState('T1',{phase:'downloading'});
  let count=0;while(messages.length&&count++<30)await messages.shift()();
  assert.equal(messages.length,0,'接收后的 UI 更新不能再次向所有标签回播');
  assert.equal(count,1);
  assert.equal(second.getStatus('T1').phase,'downloading');
});
