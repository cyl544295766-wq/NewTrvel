'use strict';

/* P1 回网确认入账中心：提醒去重、联网预检、版本控制与批量入账的前端测试。 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { MemoryOfflineDB } = require('./helpers/memory-offline-db.cjs');

const DRAFTS_SRC = fs.readFileSync(path.join(__dirname, '../assets/js/offline-expense-drafts.js'), 'utf8');
const CONFIRM_SRC = fs.readFileSync(path.join(__dirname, '../assets/js/expense-confirm.js'), 'utf8');
const META = { members: [{ userId: 'A' }, { userId: 'B' }, { userId: 'C' }], currencies: ['CNY', 'USD'] };

function response(status, body, raw) {
  return { ok: status >= 200 && status < 300, status, text: async () => raw === undefined ? JSON.stringify(body) : raw };
}

function makeDraftsApi(fetchImpl, storageSeed) {
  const values = new Map(Object.entries(Object.assign({
    'travelos.user': JSON.stringify({ id: 'A' }),
    'travelos.token': 'token-A',
  }, storageSeed || {})));
  const localStorage = {
    getItem: key => values.has(key) ? values.get(key) : null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
  };
  const context = {
    console, setTimeout, clearTimeout, AbortController,
    TravelOSOfflineDB: {},
    IDBKeyRange: { bound: (lower, upper) => ({ lower, upper }) },
    localStorage,
  };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(DRAFTS_SRC, context);
  const database = new MemoryOfflineDB();
  const api = context.TravelOSExpenseDrafts.createApi({
    database,
    localStorage,
    fetch: fetchImpl || (async () => response(200, { expense: { id: 'expense-1' } })),
    now: () => '2026-12-22T00:00:00.000Z',
  });
  return { api, values, localStorage };
}

function makeConfirmApi(options) {
  const context = {
    console, setTimeout, clearTimeout, AbortController,
    fetch: options.fetch,
    localStorage: options.localStorage,
    TravelOSExpenseDrafts: options.drafts,
  };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(CONFIRM_SRC, context);
  return context.TravelOSExpenseConfirm.createApi({
    drafts: options.drafts,
    fetch: options.fetch,
    localStorage: options.localStorage,
  });
}

function fields(overrides) {
  return Object.assign({
    amount: '10.00', currency: 'CNY', category: 'food', title: '测试费用', notes: '',
    spentAt: '2026-12-22', payerUserId: 'A', splitType: 'equal', shareUserIds: ['A', 'B', 'C'], shares: [],
  }, overrides || {});
}

async function seed(api, overrides, tripId) {
  return api.createDraft('A', tripId || 'T', fields(overrides), META);
}

/* ---------- 版本控制 ---------- */

test('提交校验用户实际查看的版本：其他标签页修改后本次确认失效', async () => {
  const { api } = makeDraftsApi();
  const draft = await seed(api);
  // 模拟另一标签页编辑（版本 +1）
  await api.updateDraft('A', 'T', draft.draftId, { title: '已被他处修改' }, draft.version, META);
  await assert.rejects(
    () => api.submitDraft('A', 'T', draft.draftId, META, { expectedVersion: draft.version }),
    error => error.kind === 'version-conflict' && error.message === '草稿已发生变化，请重新确认');
});

test('删除同样校验版本：旧版本删除被拒绝，当前版本可删除', async () => {
  const { api } = makeDraftsApi();
  const draft = await seed(api);
  const edited = await api.updateDraft('A', 'T', draft.draftId, { title: 'v2' }, draft.version, META);
  await assert.rejects(
    () => api.deleteDraft('A', 'T', draft.draftId, draft.version),
    error => error.kind === 'version-conflict');
  await api.deleteDraft('A', 'T', draft.draftId, edited.version);
  const list = await api.listDrafts('A', 'T');
  assert.equal(list.length, 0);
});

test('删除拒绝冻结/结果未知草稿，与版本无关', async () => {
  let resolveFetch;
  const { api } = makeDraftsApi(() => new Promise(resolve => { resolveFetch = resolve; }));
  const draft = await seed(api);
  const pending = api.submitDraft('A', 'T', draft.draftId, META); // 挂起 → submitting
  // 等待状态落库为 submitting（冻结）
  for (let i = 0; i < 100; i++) {
    const current = await api.getDraft('A', 'T', draft.draftId);
    if (current && current.status === 'submitting') break;
    await new Promise(resolve => setImmediate(resolve));
  }
  const frozen = await api.getDraft('A', 'T', draft.draftId);
  assert.equal(frozen.status, 'submitting');
  await assert.rejects(() => api.deleteDraft('A', 'T', draft.draftId), error => error.kind === 'draft-frozen');
  resolveFetch(response(500, { message: 'server error' }));
  await pending;
});

/* ---------- 批量入账 ---------- */

test('批量入账：部分成功部分失败互不影响，汇总成功/失败/待确认', async () => {
  const calls = [];
  const { api } = makeDraftsApi(async (url, options) => {
    calls.push(JSON.parse(options.body));
    const amount = JSON.parse(options.body).amount;
    if (amount === '20.00') return response(400, { message: '金额校验失败' });
    if (amount === '30.00') throw new Error('network down');
    return response(200, { expense: { id: 'expense-' + amount } });
  });
  const d1 = await seed(api, { amount: '10.00' });
  const d2 = await seed(api, { amount: '20.00' });
  const d3 = await seed(api, { amount: '30.00' });
  const out = await api.submitAll('A', 'T', [d1.draftId, d2.draftId, d3.draftId], null, META);
  assert.equal(out.summary.submitted, 1);
  assert.equal(out.summary.failed, 1);
  assert.equal(out.summary.unknown, 1);
  assert.equal(calls.length, 3, '一条失败不影响其他费用提交');
  const list = await api.listDrafts('A', 'T');
  assert.equal(list.find(d => d.draftId === d1.draftId).status, 'submitted');
  assert.equal(list.find(d => d.draftId === d2.draftId).status, 'failed');
  assert.equal(list.find(d => d.draftId === d3.draftId).status, 'result-unknown');
});

test('批量入账遇到 401 暂停后续提交，不再发出请求', async () => {
  const calls = [];
  const { api } = makeDraftsApi(async (url, options) => {
    calls.push(JSON.parse(options.body).operationId);
    return response(401, { message: '登录已过期' });
  });
  const d1 = await seed(api);
  const d2 = await seed(api);
  const d3 = await seed(api);
  const out = await api.submitAll('A', 'T', [d1.draftId, d2.draftId, d3.draftId], null, META);
  assert.equal(calls.length, 1, '401 后必须暂停后续提交');
  assert.equal(out.summary.halted, 'auth-required');
  assert.equal(out.summary.paused, 2);
  const list = await api.listDrafts('A', 'T');
  assert.equal(list.find(d => d.draftId === d1.draftId).status, 'auth-required');
  assert.equal(list.find(d => d.draftId === d2.draftId).status, 'local');
});

test('批量入账中切换账号立即停止旧批次，后续费用不再提交', async () => {
  const calls = [];
  const env = makeDraftsApi(async (url, options) => {
    calls.push(JSON.parse(options.body).operationId);
    // 第一次请求发出后模拟账号切换（会话版本失效）
    env.values.set('travelos.user', JSON.stringify({ id: 'B' }));
    return response(200, { expense: { id: 'expense-x' } });
  });
  const d1 = await seed(env.api);
  const d2 = await seed(env.api);
  const d3 = await seed(env.api);
  const out = await env.api.submitAll('A', 'T', [d1.draftId, d2.draftId, d3.draftId], null, META);
  assert.equal(calls.length, 1, '会话失效后不得用旧凭证继续提交');
  assert.equal(out.summary.halted, 'session-changed');
  assert.equal(out.summary.stopped >= 2, true);
});

test('批量入账逐条使用独立 operationId 且与查看版本绑定', async () => {
  const calls = [];
  const { api } = makeDraftsApi(async (url, options) => {
    calls.push(JSON.parse(options.body).operationId);
    return response(200, { expense: { id: 'expense-1' } });
  });
  const d1 = await seed(api);
  const d2 = await seed(api);
  const out = await api.submitAll('A', 'T', [d1.draftId, d2.draftId], null, META,
    { expectedVersions: { [d1.draftId]: d1.version, [d2.draftId]: d2.version } });
  assert.equal(out.summary.submitted, 2);
  assert.notEqual(calls[0], calls[1], '每条草稿必须使用独立 operationId');
});

/* ---------- 回网提醒 ---------- */

test('回网提醒：恢复转换时提示一次，抖动不重复，稍后处理后同批不再弹', async () => {
  let serverUp = true;
  const env = makeDraftsApi();
  await seed(env.api);
  const confirm = makeConfirmApi({
    drafts: env.api,
    localStorage: env.localStorage,
    fetch: async () => response(serverUp ? 200 : 503, {}),
  });
  const reminder = confirm.createReminder();

  // 首次上线（lastUp 初始为 null → 视为恢复）
  let r = await reminder.check();
  assert.equal(r.show, true);
  assert.equal(r.count, 1);
  // 网络保持可用：重复触发不再弹
  r = await reminder.check();
  assert.equal(r.show, false);
  // 抖动：下线再上线，同一批草稿（签名未变）稍后处理后不重复弹
  serverUp = false;
  await reminder.check();
  serverUp = true;
  const list = (await reminder.pendingCount()).list;
  reminder.dismiss(list);
  r = await reminder.check();
  assert.equal(r.show, false, '同一批待确认费用不得重复弹窗');
  assert.equal(r.count, 1, '稍后处理后仍保留待处理数量');
});

test('回网提醒：新草稿出现（签名变化）后恢复联网会再次提示', async () => {
  let serverUp = true;
  const env = makeDraftsApi();
  const confirm = makeConfirmApi({
    drafts: env.api,
    localStorage: env.localStorage,
    fetch: async () => response(serverUp ? 200 : 503, {}),
  });
  const reminder = confirm.createReminder();
  await reminder.check();
  await seed(env.api);
  serverUp = false;
  await reminder.check();
  serverUp = true;
  const r = await reminder.check();
  assert.equal(r.show, true);
  assert.equal(r.count, 1);
});

/* ---------- 联网预检 ---------- */

test('预检：付款人/分摊成员被移除时给出具体异常并禁止提交', async () => {
  const env = makeDraftsApi();
  const confirm = makeConfirmApi({ drafts: env.api, localStorage: env.localStorage, fetch: async () => response(200, {}) });
  const ctx = {
    ok: true, role: 'member',
    members: [{ userId: 'A', displayName: '小A' }, { userId: 'B', displayName: '小B' }],
  };
  const payerRemoved = confirm.draftIssues(fields({ payerUserId: 'Z' }), ctx);
  assert.ok(payerRemoved.some(msg => msg.includes('付款人') && msg.includes('Z')));
  const shareRemoved = confirm.draftIssues(fields({ shareUserIds: ['A', 'B', 'Z'] }), ctx);
  assert.ok(shareRemoved.some(msg => msg.includes('分摊成员') && msg.includes('Z')));
  const viewer = confirm.draftIssues(fields(), { ok: true, role: 'viewer', members: ctx.members });
  assert.ok(viewer.some(msg => msg.includes('没有记账权限')));
  const gone = confirm.draftIssues(fields(), { ok: false, gone: true, members: [] });
  assert.ok(gone.some(msg => msg.includes('访问权限')));
  const valid = confirm.draftIssues(fields({ shareUserIds: ['A', 'B'] }), ctx);
  assert.equal(valid.length, 0);
});

test('预检：金额与分摊不一致时列出校验错误', async () => {
  const env = makeDraftsApi();
  const confirm = makeConfirmApi({ drafts: env.api, localStorage: env.localStorage, fetch: async () => response(200, {}) });
  const ctx = { ok: true, role: 'owner', members: META.members };
  const issues = confirm.draftIssues(fields({
    splitType: 'amount', shareUserIds: [],
    shares: [{ userId: 'A', shareAmount: '3.00' }],
  }), ctx);
  assert.ok(issues.length > 0);
});

/* ---------- 汇总展示 ---------- */

test('不同币种分别汇总，不跨币种相加', async () => {
  const env = makeDraftsApi();
  const confirm = makeConfirmApi({ drafts: env.api, localStorage: env.localStorage, fetch: async () => response(200, {}) });
  const totals = JSON.parse(JSON.stringify(confirm.totalsByCurrency(env.api, [
    fields({ amount: '10.00', currency: 'CNY' }),
    fields({ amount: '5.50', currency: 'CNY' }),
    fields({ amount: '30.00', currency: 'USD' }),
  ])));
  assert.deepEqual(totals, [
    { currency: 'CNY', amount: '15.50' },
    { currency: 'USD', amount: '30.00' },
  ]);
});

test('批次结果文案：成功入账 3 笔，提交失败 1 笔，结果待确认 1 笔', async () => {
  const env = makeDraftsApi();
  const confirm = makeConfirmApi({ drafts: env.api, localStorage: env.localStorage, fetch: async () => response(200, {}) });
  const text = confirm.summaryText({ submitted: 3, failed: 1, unknown: 1, paused: 0, stopped: 0 });
  assert.equal(text, '成功入账 3 笔，提交失败 1 笔，结果待确认 1 笔');
});


test('登录过期的首条保持冻结待核实，剩余记录暂停，不按明确拒绝处理', async () => {
  const { api } = makeDraftsApi(async () => response(401, {}));
  const a = await seed(api), b = await seed(api);
  const { summary } = await api.submitAll('A', 'T', [a.draftId, b.draftId], null, META);
  assert.equal(summary.unknown, 1);
  assert.equal(summary.paused, 1);
  assert.equal(summary.failed, 0);
});

test('未填消费日期时沿用正式记账默认日期，非法币种禁止提交', async () => {
  const { api } = makeDraftsApi();
  const draft = await seed(api, { spentAt: '' });
  assert.equal(api.buildPayload(draft).spentAt, null);
  await assert.rejects(seed(api, { currency: '123' }), { kind: 'validation' });
});

test('成员查询失败不清理草稿，登录失效及不可访问分别提示', async () => {
  const env = makeDraftsApi();
  for (const code of [401, 404, 500]) {
    const center = makeConfirmApi({ drafts: env.api, localStorage: env.localStorage,
      fetch: async url => url.endsWith('/members') ? response(code, {message:'错误'}) :
        response(200, {trip:{currentUserRole:'owner'}}) });
    const result = await center.precheckTrip('T');
    assert.equal(result.ok, false);
    assert.equal(result.gone, code === 404);
    if (code === 401) assert.match(result.error, /登录/);
  }
});
