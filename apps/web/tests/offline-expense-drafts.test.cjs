'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { MemoryOfflineDB } = require('./helpers/memory-offline-db.cjs');
const SRC = fs.readFileSync(path.join(__dirname, '../assets/js/offline-expense-drafts.js'), 'utf8');
const META = { members: [{ userId: 'A' }, { userId: 'B' }, { userId: 'C' }], currencies: ['CNY', 'USD'] };

function response(status, body, raw) {
  return { ok: status >= 200 && status < 300, status, text: async () => raw === undefined ? JSON.stringify(body) : raw };
}

function makeEnv(fetchImpl) {
  const values = new Map([
    ['travelos.user', JSON.stringify({ id: 'A' })],
    ['travelos.token', 'token-A'],
  ]);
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
  vm.runInContext(SRC, context);
  const database = new MemoryOfflineDB();
  const api = context.TravelOSExpenseDrafts.createApi({
    database,
    localStorage,
    fetch: fetchImpl || (async () => response(200, { expense: { id: 'expense-1' } })),
    now: () => '2026-12-22T00:00:00.000Z',
  });
  return { api, database, values, localStorage };
}

function fields(overrides) {
  return Object.assign({
    amount: '10.00', currency: 'CNY', category: 'food', title: '测试费用', notes: '',
    spentAt: '2026-12-22', payerUserId: 'A', splitType: 'equal', shareUserIds: ['A', 'B', 'C'], shares: [],
  }, overrides || {});
}

async function seed(api, overrides) {
  return api.createDraft('A', 'T', fields(overrides), META);
}

test('精确均摊：10 元 3 人合计 10 元，尾差与正式规则一致', () => {
  const { api } = makeEnv();
  const shares = api.previewShares(fields(), META);
  assert.deepEqual(JSON.parse(JSON.stringify(shares)), [
    { userId: 'A', shareAmount: '3.33' },
    { userId: 'B', shareAmount: '3.33' },
    { userId: 'C', shareAmount: '3.34' },
  ]);
  assert.equal(shares.reduce((sum, share) => sum + Number(share.shareAmount), 0), 10);
});

test('金额与成员规则：合计不符、零/负比例、重复/移除成员、超精度和非法数字均拒绝', async () => {
  const { api } = makeEnv();
  const invalid = [
    fields({ splitType: 'amount', shares: [{ userId: 'A', shareAmount: '3.00' }] }),
    fields({ splitType: 'ratio', shares: [{ userId: 'A', ratio: '0' }, { userId: 'B', ratio: '0' }] }),
    fields({ splitType: 'ratio', shares: [{ userId: 'A', ratio: '-1' }, { userId: 'B', ratio: '2' }] }),
    fields({ shareUserIds: ['A', 'A'] }),
    fields({ shareUserIds: ['A', 'removed'] }),
    fields({ amount: '1.001' }),
    fields({ amount: 'NaN' }),
    fields({ amount: 'Infinity' }),
    fields({ amount: '1e2' }),
    fields({ payerUserId: 'removed' }),
  ];
  for (const candidate of invalid) assert.ok(api.validateDraft(candidate, META), JSON.stringify(candidate));
  await assert.rejects(() => seed(api, { amount: '1.001' }), error => error.kind === 'validation');
});

test('比例和金额尾差使用精确计算；金额模式允许 0.01 并由付款人承担', () => {
  const { api } = makeEnv();
  const ratio = api.previewShares(fields({ splitType: 'ratio', shares: [
    { userId: 'A', ratio: '0.1' }, { userId: 'B', ratio: '0.2' }, { userId: 'C', ratio: '0.7' },
  ] }), META);
  assert.equal(ratio.reduce((sum, share) => sum + Number(share.shareAmount), 0), 10);
  const amount = api.previewShares(fields({ splitType: 'amount', shares: [
    { userId: 'A', shareAmount: '3.33' }, { userId: 'B', shareAmount: '3.33' }, { userId: 'C', shareAmount: '3.33' },
  ] }), META);
  assert.equal(amount.find(share => share.userId === 'A').shareAmount, '3.34');
});

test('保存、编辑和模式切换均校验并清理旧字段', async () => {
  const { api } = makeEnv();
  const draft = await seed(api);
  const updated = await api.updateDraft('A', 'T', draft.draftId, {
    splitType: 'ratio', shares: [{ userId: 'A', ratio: '1' }, { userId: 'B', ratio: '1' }],
  }, draft.version, META);
  assert.equal(updated.shareUserIds.length, 0);
  assert.equal(updated.operationId === draft.operationId, false);
  const equal = await api.updateDraft('A', 'T', draft.draftId, {
    splitType: 'equal', shareUserIds: ['A', 'B'],
  }, updated.version, META);
  assert.equal(equal.shares.length, 0);
  assert.equal(equal.payerUserId, 'A');
  assert.equal(equal.currency, 'CNY');
});

test('发请求前原子冻结完整载荷，成功必须含费用 ID，记录不保存凭证', async () => {
  let resolveFetch;
  const requests = [];
  const env = makeEnv((url, options) => {
    requests.push({ url, options });
    return new Promise(resolve => { resolveFetch = resolve; });
  });
  const draft = await seed(env.api);
  const submitting = env.api.submitDraft('A', 'T', draft.draftId, META);
  while (!resolveFetch) await new Promise(setImmediate);
  const frozen = await env.api.getDraft('A', 'T', draft.draftId);
  assert.equal(frozen.status, 'submitting');
  assert.equal(frozen.frozenPayload.draftId, undefined);
  assert.equal(frozen.frozenPayload.operationId, frozen.operationId);
  assert.equal(frozen.frozenPayload.amount, '10.00');
  assert.equal(frozen.userId, 'A');
  assert.equal(frozen.tripId, 'T');
  assert.ok(frozen.submittedAt);
  assert.equal(JSON.stringify(frozen).includes('token-A'), false);
  await assert.rejects(() => env.api.updateDraft('A', 'T', draft.draftId, { amount: '20' }, draft.version, META), /冻结|修改/);
  resolveFetch(response(200, { expense: { id: 'expense-ok' } }));
  const result = await submitting;
  assert.equal(result.status, 'submitted');
  assert.equal((await env.api.getDraft('A', 'T', draft.draftId)).expenseId, 'expense-ok');
  assert.equal(requests[0].options.headers.Authorization, 'Bearer token-A');
});

test('HTTP 成功缺少费用 ID、5xx 和响应解析失败均进入未知且保持冻结', async () => {
  for (const res of [response(200, {}), response(500, { message: 'error' }), response(200, null, '<html>')]) {
    const env = makeEnv(async () => res);
    const draft = await seed(env.api);
    const result = await env.api.submitDraft('A', 'T', draft.draftId, META);
    assert.equal(result.status, 'result-unknown');
    const stored = await env.api.getDraft('A', 'T', draft.draftId);
    assert.equal(stored.status, 'result-unknown');
    assert.ok(stored.frozenPayload);
    await assert.rejects(() => env.api.deleteDraft('A', 'T', draft.draftId), error => error.kind === 'draft-frozen');
  }
});

test('401 进入 auth-required 而不是 local；原账号重新登录后用原键原载荷恢复', async () => {
  const bodies = [];
  let call = 0;
  const env = makeEnv(async (url, options) => {
    bodies.push({ url, options });
    return ++call === 1 ? response(401, {}) : response(200, { expense: { id: 'expense-auth' } });
  });
  const draft = await seed(env.api);
  assert.equal((await env.api.submitDraft('A', 'T', draft.draftId, META)).status, 'auth-required');
  const paused = await env.api.getDraft('A', 'T', draft.draftId);
  const originalPayload = JSON.stringify(paused.frozenPayload);
  env.values.set('travelos.token', 'token-A-renewed');
  assert.equal((await env.api.submitDraft('A', 'T', draft.draftId, META)).status, 'submitted');
  assert.equal(JSON.parse(bodies[1].options.body).operationId, paused.operationId);
  assert.equal(bodies[1].options.body, originalPayload);
  assert.equal(bodies[1].options.headers.Authorization, 'Bearer token-A-renewed');
});

test('查询 none、401、500 和解析失败均不恢复可编辑；安全重试保持字节一致', async () => {
  for (const query of [response(200, { status: 'none' }), response(401, {}), response(500, {}), response(200, null, 'bad-json')]) {
    let postBody;
    const env = makeEnv(async url => {
      if (url.includes('draft-status')) return query;
      return { ok: true, status: 200, text: async () => { throw new Error('response lost'); } };
    });
    const draft = await seed(env.api);
    await env.api.submitDraft('A', 'T', draft.draftId, META);
    const unknown = await env.api.getDraft('A', 'T', draft.draftId);
    postBody = JSON.stringify(unknown.frozenPayload);
    const result = await env.api.checkSubmitStatus('A', 'T', draft.draftId);
    assert.ok(['retry-needed', 'auth-required'].includes(result.status));
    const after = await env.api.getDraft('A', 'T', draft.draftId);
    assert.ok(['result-unknown', 'auth-required'].includes(after.status));
    assert.equal(JSON.stringify(after.frozenPayload), postBody);
    assert.equal(after.operationId, unknown.operationId);
  }
});

test('400 明确业务拒绝才可修正；重新确认生成新 operationId', async () => {
  let calls = 0;
  const env = makeEnv(async () => ++calls === 1 ? response(400, { message: '金额不合法' }) : response(200, { expense: { id: 'fixed' } }));
  const draft = await seed(env.api);
  assert.equal((await env.api.submitDraft('A', 'T', draft.draftId, META)).status, 'failed');
  const failed = await env.api.getDraft('A', 'T', draft.draftId);
  const edited = await env.api.updateDraft('A', 'T', draft.draftId, { amount: '20.00' }, failed.version, META);
  assert.notEqual(edited.operationId, draft.operationId);
  await env.api.submitDraft('A', 'T', draft.draftId, META);
  assert.equal((await env.api.getDraft('A', 'T', draft.draftId)).status, 'submitted');
});

test('重开恢复 submitting；已入账终态不被迟到响应覆盖', async () => {
  let resolveFetch;
  const env = makeEnv(() => new Promise(resolve => { resolveFetch = resolve; }));
  const draft = await seed(env.api);
  const pending = env.api.submitDraft('A', 'T', draft.draftId, META);
  while (!resolveFetch) await new Promise(setImmediate);
  await env.api.recoverSubmitting('A', 'T');
  assert.equal((await env.api.getDraft('A', 'T', draft.draftId)).status, 'result-unknown');
  // 模拟另一标签页已查询并提交终态，旧响应再返回也不能改写 expenseId。
  const current = await env.api.getDraft('A', 'T', draft.draftId);
  current.status = 'submitted'; current.expenseId = 'winner';
  env.database.stores['expense-drafts'].set(current.key, current);
  resolveFetch(response(200, { expense: { id: 'late-loser' } }));
  await pending;
  const final = await env.api.getDraft('A', 'T', draft.draftId);
  assert.equal(final.status, 'submitted');
  assert.equal(final.expenseId, 'winner');
});

test('行程清理只删除本账号本行程草稿，保留其他账号和行程', async () => {
  const env = makeEnv();
  const target = await seed(env.api);
  const otherTrip = await env.api.createDraft('A', 'OTHER', fields(), META);
  env.values.set('travelos.user', JSON.stringify({ id: 'B' }));
  const otherUser = await env.api.createDraft('B', 'T', fields({ payerUserId: 'A' }), META);
  env.values.set('travelos.user', JSON.stringify({ id: 'A' }));
  await env.api.clearDrafts('A', 'T');
  assert.equal(await env.api.getDraft('A', 'T', target.draftId), null);
  assert.ok(await env.api.getDraft('A', 'OTHER', otherTrip.draftId));
  assert.ok(await env.api.getDraft('B', 'T', otherUser.draftId));
});

test('旧账号请求只使用捕获的旧凭证，退出后禁止回写', async () => {
  let resolveFetch;
  const env = makeEnv(() => new Promise(resolve => { resolveFetch = resolve; }));
  const draft = await seed(env.api);
  const pending = env.api.submitDraft('A', 'T', draft.draftId, META);
  while (!resolveFetch) await new Promise(setImmediate);
  env.values.set('travelos.offline.epoch.A', 'logged-out');
  env.values.set('travelos.user', JSON.stringify({ id: 'B' }));
  env.values.set('travelos.token', 'token-B');
  resolveFetch(response(200, { expense: { id: 'must-not-write' } }));
  await assert.rejects(() => pending, error => error.kind === 'session-changed');
  assert.equal((await env.api.getDraft('A', 'T', draft.draftId)).status, 'submitting');
});

test('结果未知后重试被拒仍保留原请求，原请求可继续查账', async () => {
  for (const status of [400, 403]) {
    const bodies = [];
    const { api } = makeEnv(async (_, options) => {
      if (!options.body) return response(200, { status: 'succeeded', result: { expense: { id: 'original' } } });
      bodies.push(options.body);
      return response(bodies.length === 1 ? 500 : status, {});
    });
    const { draftId } = await seed(api);
    for (let n = 0; n < 2; n++) {
      assert.equal((await api.submitDraft('A', 'T', draftId, META)).status, 'result-unknown');
    }
    assert.equal(bodies[0], bodies[1]);
    const frozen = await api.getDraft('A', 'T', draftId);
    assert.equal(JSON.stringify(frozen.frozenPayload), bodies[0]);
    assert.equal(frozen.operationId, JSON.parse(bodies[0]).operationId);
    await assert.rejects(api.deleteDraft('A', 'T', draftId), { kind: 'draft-frozen' });
    await api.checkSubmitStatus('A', 'T', draftId);
    assert.equal((await api.getDraft('A', 'T', draftId)).expenseId, 'original');
  }
});

test('换号及原账号重新登录均不能用旧表单增删改', async () => {
  const { api, values } = makeEnv();
  const d = await seed(api);
  for (const id of ['B', 'A']) {
    values.set('travelos.user', JSON.stringify({ id }));
    values.set('travelos.offline.epoch.A', 'new');
    const epoch = id === 'A' ? '' : undefined;
    await assert.rejects(api.createDraft('A', 'T', fields(), META, epoch), { kind: 'session-changed' });
    await assert.rejects(api.updateDraft('A', 'T', d.draftId, { amount: '20' }, d.version, META, epoch), { kind: 'session-changed' });
    await assert.rejects(api.deleteDraft('A', 'T', d.draftId, d.version, epoch), { kind: 'session-changed' });
    assert.deepEqual((await api.listDrafts('A', 'T')).map(x => x.amount).join(), '10.00');
  }
});

test('比例分摊正好半分时与后端一致', () => {
  const amounts = makeEnv().api.previewShares(fields({amount:'0.50', splitType:'ratio',
    shares:[{userId:'A',ratio:'0.29'},{userId:'B',ratio:'0.71'}]}), META);
  assert.equal(amounts.map(s => s.shareAmount).join(), '0.15,0.35');
});
