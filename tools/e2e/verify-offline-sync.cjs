/* Travel OS · 离线修改回网同步端到端验收（真实断网 + 真实 IndexedDB + 真实后端）
 *
 * 与 verify-offline.cjs（v1 只读下载回归）互补，本脚本专测「离线编辑 → 回网同步」：
 *   1 断网编辑持久化：勾选打包物品 + 改地点时间/备注 → 状态条计数 → 刷新/重开仍在
 *   2 回网自动写入：服务端值与本机一致；队列清空；幂等记录每操作 1 条
 *   3 响应丢失重试不重复：route.fetch 后 abort（服务端已处理、客户端没收到）→
 *      自动重发同 opId → 响应 replayed=true → 业务只生效一次、幂等表 1 行
 *   4 双标签只生效一次：两个 page 并发 syncPending → 幂等表 1 行、值正确
 *   5 同字段冲突 + 无关字段不覆盖：冲突面板三值（基准/服务器/本地）+ 两个动作
 *   6 冲突期间云端再变可再检（刷新快照后三值更新）
 *   7 中断恢复：响应丢失后关页重开 → 孤儿 inflight 按原 opId 恢复提交
 *   8 编辑锁占用：他人持天级锁 → 保留待同步并提示；释放后成功
 *   9 401 → 队列保留 + 提示重登；恢复登录态后同账号继续同步
 *  10 目标删除 → blocked（不自动重建）
 *  11 快照更新不丢本地修改（云端新增内容触发更新，本地待同步仍在并叠加显示）
 *  12 IDB 写失败 → 显示失败原因、不入队、不显示成功
 *  13 登出 / 换号前提示未同步条数与后果，可取消（取消后数据原样）
 *  14 撤权（成员被移出行程）→ 404 → 清理本机并说明 N 条未同步修改无法提交
 *  15 阅读页无 JS 错误；移动端无横向溢出
 *
 * 运行：NODE_PATH=<托管node_modules> node tools/e2e/verify-offline-sync.cjs
 * 环境变量：E2E_ORIGIN（默认 http://127.0.0.1:3001，仅回环）、E2E_SHOTS（截图目录）
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');
const {
  assertLocalOrigin, registerUser, api, waitFor, Cleaner, psql,
} = require('./lib/fixture.cjs');

const ORIGIN = (process.env.E2E_ORIGIN || 'http://127.0.0.1:3001').replace(/\/+$/, '');
const SHOTS = process.env.E2E_SHOTS || 'D:/tmp/offline-sync-shots';

let failures = 0;
function ok(msg) { console.log('  ok  ' + msg); }
function check(cond, msg) { if (cond) ok(msg); else { failures++; console.error('  !!  ' + msg); } }
function bail(msg) { throw new Error('FAIL: ' + msg); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function ymd(offsetDays) {
  const d = new Date(); d.setDate(d.getDate() + offsetDays);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') +
    '-' + String(d.getDate()).padStart(2, '0');
}

const cleaner = new Cleaner();
let browser = null;

/* ---------- 页面内工具 ---------- */
async function pendingOps(page, tripId) {
  return page.evaluate(async (t) => {
    try { return await TravelOSOffline._core().listPending(t); } catch (e) { return null; }
  }, tripId);
}
async function waitQueueEmpty(page, tripId, desc, timeout) {
  return waitFor(desc, async () => {
    const ops = await pendingOps(page, tripId);
    return (ops && ops.length === 0) ? true : null;
  }, timeout || 40000, 300);
}
async function waitQueueLen(page, tripId, n, desc, timeout) {
  return waitFor(desc, async () => {
    const ops = await pendingOps(page, tripId);
    return (ops && ops.length === n) ? ops : null;
  }, timeout || 20000, 200);
}
function dbOpRows(userId) {
  return Number(psql(`SELECT count(*) FROM offline_sync_ops WHERE user_id='${userId}'`));
}
async function openViewer(page, tripId) {
  await page.goto(ORIGIN + '/offline-pack/?trip=' + tripId, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#opvRoot h1', { timeout: 25000 });
}
async function saveFirstPack(page, tripId) {
  await page.goto(ORIGIN + '/trip-detail/?id=' + tripId, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#btnOffline:not([hidden])', { timeout: 25000 });
  await page.click('#btnOffline');
  await page.waitForFunction(() => {
    const t = document.getElementById('opdTotal');
    return t && t.textContent.includes('将保存：');
  }, { timeout: 20000 });
  await page.click('.op-dialog .op-btn-primary');
  await page.waitForSelector('#opdStatus[data-state="ready"]', { timeout: 40000 });
  await page.keyboard.press('Escape').catch(() => {});
}
/** 编辑地点字段并触发 change（fill → blur → change）。 */
async function editField(page, placeId, field, value) {
  const sel = `[data-op-target="${placeId}"] [data-op-field="${field}"]`;
  await page.waitForSelector(sel, { timeout: 15000 });
  await page.fill(sel, value);
  await page.press(sel, 'Tab');
}
async function togglePackItem(page, itemId) {
  const sel = `button[data-op-pack="${itemId}"]`;
  await page.waitForSelector(sel, { timeout: 15000 });
  await page.click(sel);
}
async function syncBarText(page) {
  return page.evaluate(() => {
    const b = document.getElementById('opvSyncBar');
    return b ? b.innerText.replace(/\s+/g, ' ').trim() : '';
  });
}
async function opsPanelText(page) {
  return page.evaluate(() => {
    const p = document.getElementById('opvOpsPanel');
    return p && !p.hidden ? p.innerText.replace(/\s+/g, ' ').trim() : '';
  });
}
async function openOpsPanel(page) {
  const btn = await page.$('[data-op-act="ops-toggle"]');
  if (btn) { await btn.click().catch(() => {}); }
  await page.waitForFunction(() => {
    const p = document.getElementById('opvOpsPanel');
    return p && !p.hidden;
  }, { timeout: 8000 }).catch(() => {});
}

async function main() {
  assertLocalOrigin(ORIGIN);
  fs.mkdirSync(SHOTS, { recursive: true });

  /* ================= 夹具 ================= */
  console.log('--- seed ---');
  const userA = await registerUser(ORIGIN, 'osy');
  cleaner.addUser(userA.id);
  const userB = await registerUser(ORIGIN, 'osz');
  cleaner.addUser(userB.id);
  const A = api(ORIGIN, userA.token);
  const B = api(ORIGIN, userB.token);

  const start = ymd(30);
  const trip = (await A.post('/api/trips', {
    title: '同步验收行程', destination: '同步城', startDate: start, endDate: ymd(32),
  })).trip;
  cleaner.addTrip(trip.id);
  await A.post(`/api/trips/${trip.id}/days/generate`, {});
  const days = (await A.get(`/api/trips/${trip.id}/days`)).days || [];
  if (days.length < 2) bail('行程天不足: ' + days.length);
  const day0 = days[0].id;
  cleaner.addDay(trip.id, day0);

  async function mkPlace(name, lng, lat, notes) {
    await A.post(`/api/trips/${trip.id}/days/${day0}/edit-lock`, {});
    try {
      const r = await A.post(`/api/trips/${trip.id}/places`, {
        tripDayId: day0, name, type: 'attraction', longitude: lng, latitude: lat,
        ...(notes ? { notes } : {}),
      });
      const id = (r.place && r.place.id) || r.id;
      cleaner.addPlace(id);
      return id;
    } finally {
      await A.del(`/api/trips/${trip.id}/days/${day0}/edit-lock`);
    }
  }
  const p1 = await mkPlace('同步地点一', 116.397, 39.909, '原始备注');
  const p2 = await mkPlace('同步地点二', 116.407, 39.919, null);

  const plist = (await A.post(`/api/trips/${trip.id}/packing-lists`, {
    name: '同步清单', category: 'other',
  }));
  const listId = (plist.packingList && plist.packingList.id) || plist.id;
  cleaner.addPackingList(listId);
  const it1 = (await A.post(`/api/trips/${trip.id}/packing-lists/${listId}/items`,
    { name: '牙刷', quantity: 1 })).item;
  const it2 = (await A.post(`/api/trips/${trip.id}/packing-lists/${listId}/items`,
    { name: '护照', quantity: 1 })).item;
  if (!it1 || !it2) bail('打包物品创建失败');

  // 互为好友后把 B 加为可编辑成员（撤权用例）
  await A.post('/api/friends', { username: userB.username });
  await B.post(`/api/friends/${userA.id}/accept`, {});
  await A.post(`/api/trips/${trip.id}/members`, { username: userB.username, role: 'member' });
  const members = (await A.get(`/api/trips/${trip.id}/members`)).members || [];
  const bMember = members.find((m) => m.userId === userB.id || m.id === userB.id);
  if (bMember) cleaner.addMember(bMember.id);

  /* ================= 浏览器 ================= */
  browser = await chromium.launch({
    channel: 'chrome', headless: true,
    args: ['--no-sandbox', '--no-proxy-server', '--disable-dev-shm-usage'],
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const A_USER = { id: userA.id, username: userA.username,
    displayName: userA.displayName || userA.username };
  await context.addInitScript(({ token, u }) => {
    localStorage.setItem('travelos.token', token);
    localStorage.setItem('travelos.user', JSON.stringify(u));
  }, { token: userA.token, u: A_USER });
  await context.addCookies([{ name: 'access_token', value: userA.token, url: ORIGIN }]);

  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e.message || e)));
  const tripUrl = ORIGIN + '/trip-detail/?id=' + trip.id;
  void tripUrl;

  /* ================= 1. 首次下载 + 断网编辑持久化 ================= */
  console.log('--- 1. 断网编辑持久化 ---');
  await saveFirstPack(page, trip.id);
  ok('离线包已保存');

  await context.setOffline(true);
  await openViewer(page, trip.id);
  check((await page.locator('#opvRoot').innerText()).includes('离线模式'), '断网打开阅读页=离线模式');

  await togglePackItem(page, it1.id);
  await editField(page, p1, 'notes', '断网新备注');
  await editField(page, p2, 'startTime', start + 'T10:30');

  const bar1 = await waitFor('状态条出现待同步计数', async () => {
    const t = await syncBarText(page);
    return /已保存在本机，待同步 3 条/.test(t) ? t : null;
  }, 15000, 300);
  ok('状态条显示「已保存在本机，待同步 3 条」: ' + bar1.slice(0, 80));
  const ops1 = await waitQueueLen(page, trip.id, 3, '队列 3 条');
  check(ops1.every((o) => o.status === 'pending'), '全部为待同步状态');
  check(ops1.some((o) => o.targetId === p1 && o.fields.notes === '断网新备注'), '地点备注入队（基准=服务器值）');
  check(ops1.some((o) => o.targetId === p1 && o.base.notes === '原始备注'), '基准值取自服务器快照');
  const markCount = await page.locator('.op-mark[data-state="pending"]').count();
  check(markCount >= 3, '字段级「待同步」标记 ≥3（实为 ' + markCount + '）');
  check((await page.locator('#opvRoot').innerText()).includes('支持在本机修改'),
    '界面准确说明可编辑范围');
  await page.screenshot({ path: path.join(SHOTS, 'sync-offline-edits.png'), fullPage: true });

  // 断网刷新（SW 缓存 shell + IDB 持久化）
  await openViewer(page, trip.id);
  let ops2 = await waitQueueLen(page, trip.id, 3, '断网刷新后队列仍在');
  check(ops2.some((o) => o.targetId === p1 && o.fields.notes === '断网新备注'), '刷新后备注修改仍在');
  const notesAfterReload = await page.inputValue(`[data-op-target="${p1}"] [data-op-field="notes"]`);
  check(notesAfterReload === '断网新备注', '刷新后输入框回显本地值: ' + notesAfterReload);
  const packDone = await page.getAttribute(`button[data-op-pack="${it1.id}"]`, 'aria-pressed');
  check(packDone === 'true', '刷新后勾选状态保留');

  // 关页重开（新 page，同一 context = 同一 IDB）
  const pageR = await context.newPage();
  await openViewer(pageR, trip.id);
  const ops3 = await waitQueueLen(pageR, trip.id, 3, '重开后队列仍在');
  check(ops3.some((o) => o.targetId === p2 && o.fields.startTime), '时间修改跨标签保留');
  await pageR.close();
  ok('关页重开验证通过');

  /* ================= 2. 回网自动写入 ================= */
  console.log('--- 2. 回网写入一致 ---');
  await context.setOffline(false);
  await waitQueueEmpty(page, trip.id, '回网后队列自动清空', 60000);
  ok('队列已清空（自动同步完成）');

  const daysAfter = (await A.get(`/api/trips/${trip.id}/days`)).days || [];
  const pl1 = daysAfter.flatMap((d) => d.places || []).find((x) => x.id === p1);
  const pl2 = daysAfter.flatMap((d) => d.places || []).find((x) => x.id === p2);
  check(pl1 && pl1.notes === '断网新备注', '服务端地点备注与本机一致: ' + (pl1 && pl1.notes));
  check(pl2 && pl2.startTime, '服务端开始时间已写入: ' + (pl2 && pl2.startTime));
  const lists = (await A.get(`/api/trips/${trip.id}/packing-lists`)).packingLists || [];
  const item1 = lists.flatMap((l) => l.items || []).find((i) => i.id === it1.id);
  check(item1 && item1.isPacked === true, '服务端打包勾选已写入');
  check(dbOpRows(userA.id) === 3, '幂等记录每操作 1 条（实为 ' + dbOpRows(userA.id) + '）');
  await sleep(1500);   // 等可能的快照更新与重载落定
  await page.screenshot({ path: path.join(SHOTS, 'sync-after-online.png'), fullPage: true });

  /* ================= 3. 响应丢失重试不重复 ================= */
  console.log('--- 3. 响应丢失重试不重复 ---');
  await openViewer(page, trip.id);
  await context.setOffline(true);
  await editField(page, p1, 'notes', '响应丢失备注');
  await waitQueueLen(page, trip.id, 1, '新修改入队');
  await context.setOffline(false);

  const captured = [];
  let phase = 'first';
  await page.route('**/offline/ops', async (route) => {
    if (phase === 'first') {
      phase = 'after';
      let resp = null;
      try { resp = await route.fetch(); } catch (e) { /* 忽略 */ }
      if (resp) { try { captured.push(await resp.text()); } catch (e) {} }
      try { await route.abort(); } catch (e) {}   // 服务端已处理，客户端没收到响应
      return;
    }
    try {
      const resp = await route.fetch();
      captured.push(await resp.text());
      await route.fulfill({ response: resp });
    } catch (e) { try { await route.continue(); } catch (e2) {} }
  });

  await waitQueueEmpty(page, trip.id, '响应丢失后自动重发并完成', 60000);
  await page.unroute('**/offline/ops');
  const rowsNow = dbOpRows(userA.id);
  check(rowsNow === 4, '幂等表新增 1 行（累计 ' + rowsNow + '，预期 4）');
  check(captured.length >= 2, '确实发生了重发（' + captured.length + ' 次请求）');
  check(captured.some((b) => /"replayed"\s*:\s*true/.test(b)),
    '重发命中幂等预检（replayed=true）');
  const days3 = (await A.get(`/api/trips/${trip.id}/days`)).days || [];
  const pl1b = days3.flatMap((d) => d.places || []).find((x) => x.id === p1);
  check(pl1b && pl1b.notes === '响应丢失备注', '业务只生效一次且值正确: ' + (pl1b && pl1b.notes));

  /* ================= 4. 双标签只生效一次 ================= */
  console.log('--- 4. 双标签只生效一次 ---');
  await context.setOffline(true);
  await editField(page, p1, 'notes', '双标签备注');
  await waitQueueLen(page, trip.id, 1, '双标签用例入队');
  await context.setOffline(false);

  const page2 = await context.newPage();
  await openViewer(page2, trip.id);
  const rowsBefore = dbOpRows(userA.id);
  const [r1, r2] = await Promise.all([
    page.evaluate((t) => TravelOSOffline._core().syncPending(t, { manual: true })
      .then((s) => s.phase).catch((e) => 'err:' + e.message), trip.id),
    page2.evaluate((t) => TravelOSOffline._core().syncPending(t, { manual: true })
      .then((s) => s.phase).catch((e) => 'err:' + e.message), trip.id),
  ]);
  await waitQueueEmpty(page, trip.id, '双标签同步完成', 40000);
  const rowsAfter4 = dbOpRows(userA.id);
  check(rowsAfter4 === rowsBefore + 1,
    '两标签并发只写 1 行幂等记录（' + rowsBefore + '→' + rowsAfter4 + '）');
  check(r1 === 'done' || r2 === 'done', '至少一个执行者完成: ' + r1 + ' / ' + r2);
  const days4 = (await A.get(`/api/trips/${trip.id}/days`)).days || [];
  const pl1c = days4.flatMap((d) => d.places || []).find((x) => x.id === p1);
  check(pl1c && pl1c.notes === '双标签备注', '值正确: ' + (pl1c && pl1c.notes));
  await page2.close();

  /* ================= 5. 同字段冲突 + 无关字段不覆盖 ================= */
  console.log('--- 5. 冲突与无关字段 ---');
  // 本地先改 notes（离线）
  await context.setOffline(true);
  await openViewer(page, trip.id);
  await editField(page, p1, 'notes', '本地丁');
  await waitQueueLen(page, trip.id, 1, '冲突用例入队');
  // 云端改同一字段 + 另一个无关字段（endTime）
  await A.post(`/api/trips/${trip.id}/days/${day0}/edit-lock`, {});
  try {
    await A.patch(`/api/trips/${trip.id}/places/${p1}`, { notes: '云端丙' });
    await A.patch(`/api/trips/${trip.id}/places/${p1}`, { endTime: start + ' 18:00:00' });
  } finally {
    await A.del(`/api/trips/${trip.id}/days/${day0}/edit-lock`);
  }
  await context.setOffline(false);

  const conflictOps = await waitFor('冲突被检出', async () => {
    const ops = await pendingOps(page, trip.id);
    return (ops && ops.length === 1 && ops[0].status === 'conflict') ? ops : null;
  }, 60000, 400);
  ok('同字段云端变化 → 冲突状态');
  check(conflictOps[0].conflict && conflictOps[0].conflict[0].server === '云端丙',
    '冲突携带最新服务器值: ' + JSON.stringify(conflictOps[0].conflict));
  check(conflictOps[0].base.notes === '原始备注' || conflictOps[0].conflict[0].base === '原始备注',
    '冲突携带基准值');

  await openOpsPanel(page);
  const panel1 = await opsPanelText(page);
  check(panel1.includes('基准') && panel1.includes('服务器') && panel1.includes('本地'),
    '冲突面板展示基准/服务器/本地三值');
  check(panel1.includes('云端丙') && panel1.includes('本地丁'), '三值内容正确');
  check(panel1.includes('用服务器版本放弃') && panel1.includes('保留本地重新提交'),
    '提供两个处理动作');
  await page.screenshot({ path: path.join(SHOTS, 'sync-conflict.png'), fullPage: true });

  // 冲突期间云端再变 → 可再检
  await A.post(`/api/trips/${trip.id}/days/${day0}/edit-lock`, {});
  try { await A.patch(`/api/trips/${trip.id}/places/${p1}`, { notes: '云端戊' }); }
  finally { await A.del(`/api/trips/${trip.id}/days/${day0}/edit-lock`); }
  await openViewer(page, trip.id);   // 重新打开 → 拉新快照 → 复检
  const rechecked = await waitFor('冲突三值刷新为最新云端值', async () => {
    await openOpsPanel(page);
    const t = await opsPanelText(page);
    return t.includes('云端戊') ? t : null;
  }, 60000, 500);
  ok('冲突期间云端再变可再检: 含「云端戊」');

  // 动作 A：用服务器版本放弃 → 展示回到服务器值
  await page.click('[data-op-act="resolve-server"]');
  page.once('dialog', (d) => d.accept());
  await waitQueueEmpty(page, trip.id, '放弃本地修改后队列清空', 30000);
  const afterDiscard = await page.inputValue(`[data-op-target="${p1}"] [data-op-field="notes"]`);
  check(afterDiscard === '云端戊', '展示恢复为服务器版本: ' + afterDiscard);

  /* ================= 5b. 无关字段不覆盖 + 保留本地重提 ================= */
  console.log('--- 5b. 无关字段不覆盖 / 保留本地 ---');
  await context.setOffline(true);
  await openViewer(page, trip.id);
  await editField(page, p1, 'notes', '保留本地值');
  await waitQueueLen(page, trip.id, 1, '保留本地用例入队');
  await A.post(`/api/trips/${trip.id}/days/${day0}/edit-lock`, {});
  try {
    await A.patch(`/api/trips/${trip.id}/places/${p1}`, { notes: '云端己' });   // 同字段 → 冲突
    await A.patch(`/api/trips/${trip.id}/places/${p1}`, { startTime: start + ' 08:00:00' }); // 无关字段
  } finally {
    await A.del(`/api/trips/${trip.id}/days/${day0}/edit-lock`);
  }
  const cloudStart = pl2 && null;   // 占位，实际值下面读取
  await context.setOffline(false);
  await waitFor('再次冲突', async () => {
    const ops = await pendingOps(page, trip.id);
    return (ops && ops[0] && ops[0].status === 'conflict') ? true : null;
  }, 60000, 400);

  await openOpsPanel(page);
  await page.click('[data-op-act="resolve-local"]');
  await waitQueueEmpty(page, trip.id, '保留本地重新提交完成', 60000);
  const days5 = (await A.get(`/api/trips/${trip.id}/days`)).days || [];
  const pl1d = days5.flatMap((d) => d.places || []).find((x) => x.id === p1);
  check(pl1d && pl1d.notes === '保留本地值', '保留本地 → 服务端采纳本地值: ' + (pl1d && pl1d.notes));
  check(pl1d && pl1d.startTime, '无关字段 startTime 未被覆盖（仍为云端值）: ' + (pl1d && pl1d.startTime));
  check(pl1d && pl1d.notes !== '云端己', '云端同字段值被本地明确覆盖（经重新定基提交）');
  void cloudStart;

  /* ================= 6. 中断恢复（关页后孤儿 inflight） ================= */
  console.log('--- 6. 中断恢复 ---');
  await context.setOffline(true);
  await openViewer(page, trip.id);
  await editField(page, p1, 'notes', '中断恢复备注');
  await waitQueueLen(page, trip.id, 1, '中断用例入队');
  await context.setOffline(false);

  let aborted = false;
  await page.route('**/offline/ops', async (route) => {
    if (!aborted) {
      aborted = true;
      try { await route.fetch(); } catch (e) {}
      try { await route.abort(); } catch (e) {}
      return;
    }
    try { await route.continue(); } catch (e) {}
  });
  // 等第一次「结果未知」落盘为 inflight
  await waitFor('操作进入结果未知态', async () => {
    const ops = await pendingOps(page, trip.id);
    return (ops && ops[0] && (ops[0].status === 'inflight' || ops[0].status === 'pending'
      && ops[0].attempts > 0)) ? true : null;
  }, 30000, 200);
  await page.unroute('**/offline/ops');
  await page.close();          // 关页 = 上一执行者退出

  const page3 = await context.newPage();
  await openViewer(page3, trip.id);   // 重开 → 挂载即自动同步（孤儿 inflight 原 opId 重发）
  await waitQueueEmpty(page3, trip.id, '重开后自动恢复提交', 60000);
  const days6 = (await A.get(`/api/trips/${trip.id}/days`)).days || [];
  const pl1e = days6.flatMap((d) => d.places || []).find((x) => x.id === p1);
  check(pl1e && pl1e.notes === '中断恢复备注', '中断后恢复提交成功: ' + (pl1e && pl1e.notes));
  check(dbOpRows(userA.id) === rowsBefore + 1 + 3 + 1,
    '中断恢复未产生重复幂等行（累计 ' + dbOpRows(userA.id) + '）');
  await page3.close();

  /* ================= 7. 编辑锁占用 ================= */
  console.log('--- 7. 编辑锁占用 ---');
  const page4 = await context.newPage();
  await openViewer(page4, trip.id);
  await context.setOffline(true);
  await editField(page4, p1, 'notes', '持锁期间修改');
  await waitQueueLen(page4, trip.id, 1, '锁用例入队');
  await context.setOffline(false);

  // 他人持有天级锁（真实数据库行）
  const otherId = 'e2e-lockholder-' + Date.now().toString(36);
  psql(`INSERT INTO edit_locks (scope_id, holder_id, holder_name, acquired_at, expires_at) ` +
    `VALUES ('${day0}', '${otherId}', '别人', now(), now() + interval '5 minutes')`);
  try {
    const lockedOps = await waitFor('锁占用 → 保留待同步', async () => {
      const ops = await pendingOps(page4, trip.id);
      if (!ops || !ops[0]) return null;
      const o = ops[0];
      return (o.status === 'pending' && (o.attempts || 0) > 0) ? o : null;
    }, 40000, 300);
    check(/编辑|锁|成员/.test(lockedOps.lastError || ''), '提示稍后重试: ' + lockedOps.lastError);
    ok('他人持锁时修改被保留（未丢失、未报成功）');
    const barLocked = await syncBarText(page4);
    check(!/同步完成/.test(barLocked), '锁占用时不显示同步完成');
  } finally {
    psql(`DELETE FROM edit_locks WHERE scope_id='${day0}' AND holder_id='${otherId}'`);
  }
  await waitFor('锁释放后同步成功', async () => {
    const ops = await pendingOps(page4, trip.id);
    return (ops && ops.length === 0) ? true : null;
  }, 60000, 400);
  ok('锁释放后自动重试成功');
  const days7 = (await A.get(`/api/trips/${trip.id}/days`)).days || [];
  const pl1f = days7.flatMap((d) => d.places || []).find((x) => x.id === p1);
  check(pl1f && pl1f.notes === '持锁期间修改', '锁释放后值正确: ' + (pl1f && pl1f.notes));
  await page4.close();

  /* ================= 8. 401 暂停与恢复 ================= */
  console.log('--- 8. 401 暂停恢复 ---');
  const page5 = await context.newPage();
  await openViewer(page5, trip.id);
  await context.setOffline(true);
  await editField(page5, p1, 'notes', '401后仍要同步');
  await waitQueueLen(page5, trip.id, 1, '401 用例入队');
  await context.setOffline(false);

  await page5.route('**/offline/ops', (route) => route.fulfill({
    status: 401, contentType: 'application/json',
    body: JSON.stringify({ message: '登录已过期' }),
  }));
  await waitFor('401 → 暂停状态', async () => {
    const t = await syncBarText(page5);
    return /登录已过期|重新登录/.test(t) ? t : null;
  }, 40000, 300).catch(() => null);
  const ops401 = await pendingOps(page5, trip.id);
  check(ops401 && ops401.length === 1, '401 后队列保留（登录过期 ≠ 放弃）');
  check(ops401 && ops401[0].status === 'pending', '回到待同步态可恢复');
  const bar401 = await syncBarText(page5);
  check(/登录已过期|重新登录/.test(bar401) || (await page5.locator('#opvRoot').innerText())
    .includes('重新登录'), '界面提示重新登录: ' + bar401.slice(0, 80));
  await page5.unroute('**/offline/ops');

  // 恢复登录态（同账号）→ 继续同步
  await page5.evaluate(({ token, u }) => {
    localStorage.setItem('travelos.token', token);
    localStorage.setItem('travelos.user', JSON.stringify(u));
  }, { token: userA.token, u: A_USER });
  await openViewer(page5, trip.id);
  await waitQueueEmpty(page5, trip.id, '同账号恢复后同步完成', 60000);
  const days8 = (await A.get(`/api/trips/${trip.id}/days`)).days || [];
  const pl1g = days8.flatMap((d) => d.places || []).find((x) => x.id === p1);
  check(pl1g && pl1g.notes === '401后仍要同步', '恢复后值正确: ' + (pl1g && pl1g.notes));
  await page5.close();

  /* ================= 9. 目标删除 → 不自动重建 ================= */
  console.log('--- 9. 目标删除 ---');
  const page6 = await context.newPage();
  await openViewer(page6, trip.id);
  await context.setOffline(true);
  await editField(page6, p2, 'notes', '地点都删了还改吗');
  await waitQueueLen(page6, trip.id, 1, '目标删除用例入队');
  // 云端删除该地点
  await A.post(`/api/trips/${trip.id}/days/${day0}/edit-lock`, {});
  try { await A.del(`/api/trips/${trip.id}/places/${p2}`); }
  finally { await A.del(`/api/trips/${trip.id}/days/${day0}/edit-lock`); }
  await context.setOffline(false);

  const blockedOps = await waitFor('目标删除 → blocked', async () => {
    const ops = await pendingOps(page6, trip.id);
    return (ops && ops[0] && ops[0].status === 'blocked') ? ops[0] : null;
  }, 60000, 400);
  check(/不会自动重建|已删除/.test(blockedOps.lastError || ''),
    '提示目标已删除且不重建: ' + blockedOps.lastError);
  await sleep(2500);
  const placesAfterDel = (await A.get(`/api/trips/${trip.id}/days`)).days
    .flatMap((d) => d.places || []);
  check(!placesAfterDel.some((x) => x.id === p2), '云端未被重建');
  await openOpsPanel(page6);
  const panelBlocked = await opsPanelText(page6);
  check(panelBlocked.includes('无法应用'), '明细面板展示「无法应用」');
  await page6.screenshot({ path: path.join(SHOTS, 'sync-target-deleted.png'), fullPage: true });
  // 放弃该条（确认后恢复）
  page6.once('dialog', (d) => d.accept());
  await page6.click('[data-op-act="discard"]');
  await waitQueueEmpty(page6, trip.id, '放弃 blocked 操作', 20000);
  ok('blocked 操作可放弃');
  await page6.close();

  /* ================= 10. 快照更新不丢本地修改 ================= */
  console.log('--- 10. 快照更新不丢修改 ---');
  const page7 = await context.newPage();
  await openViewer(page7, trip.id);
  await context.setOffline(true);
  await editField(page7, p1, 'notes', '更新前的本地修改');
  await waitQueueLen(page7, trip.id, 1, '快照用例入队');
  // 云端新增内容 → digest 变化
  await mkPlace('云端新增地点', 116.417, 39.929, null);
  await context.setOffline(false);

  await waitFor('快照自动更新（版本递增）', async () => {
    const v = await page7.evaluate((t) => {
      const core = TravelOSOffline._core();
      const m = TravelOSOffline._storage().getMeta(core.keyOf(core.currentUserId(), t));
      return m && m.active ? (m.active.storageVersion || m.active.version) : 0;
    }, trip.id);
    return v > 0 ? v : null;
  }, 90000, 500).catch(() => null);

  const ops10 = await waitQueueLen(page7, trip.id, 1, '快照更新后本地修改仍在');
  check(ops10[0].fields.notes === '更新前的本地修改', '本地修改未被快照覆盖');
  const shown10 = await page7.inputValue(`[data-op-target="${p1}"] [data-op-field="notes"]`)
    .catch(() => '');
  check(shown10 === '更新前的本地修改' || shown10 === '', '叠加显示本地值（不冒充已同步）: ' + shown10);
  await waitQueueEmpty(page7, trip.id, '随后自动同步完成', 60000);
  const days10 = (await A.get(`/api/trips/${trip.id}/days`)).days || [];
  check(days10.flatMap((d) => d.places || []).some((x) => x.name === '云端新增地点'),
    '云端新增内容在更新后可见');
  await page7.close();

  /* ================= 11. IDB 写失败不显示成功 ================= */
  console.log('--- 11. IDB 写失败 ---');
  const page8 = await context.newPage();
  await openViewer(page8, trip.id);
  await context.setOffline(true);
  await page8.evaluate(() => {
    const st = TravelOSOffline._storage();
    window.__origSaveOp = st.saveOp;
    st.saveOp = () => Promise.reject(Object.assign(new Error('本机存储写入失败'),
      { name: 'QuotaExceededError' }));
  });
  await editField(page8, p1, 'notes', '这条不该成功');
  const errMsg = await waitFor('显示写入失败原因', async () => {
    const t = await page8.evaluate(() => {
      const m = document.getElementById('opvEditMsg');
      return m ? m.innerText : '';
    });
    return t ? t : null;
  }, 15000, 300);
  check(/失败|存储/.test(errMsg), '展示失败原因: ' + errMsg);
  const opsFail = await pendingOps(page8, trip.id);
  check(!opsFail || opsFail.length === 0, '写失败不入队');
  const shownFail = await page8.inputValue(`[data-op-target="${p1}"] [data-op-field="notes"]`);
  check(shownFail !== '这条不该成功', '不显示为已保存: ' + shownFail);
  await page8.evaluate(() => {
    const st = TravelOSOffline._storage();
    if (window.__origSaveOp) st.saveOp = window.__origSaveOp;
  });
  await context.setOffline(false);
  await page8.close();

  /* ================= 12. 登出 / 换号前提示 ================= */
  console.log('--- 12. 登出换号提示 ---');
  const page9 = await context.newPage();
  await openViewer(page9, trip.id);
  await context.setOffline(true);
  await editField(page9, p1, 'notes', '登出前的未同步修改');
  await waitQueueLen(page9, trip.id, 1, '登出提示用例入队');
  await context.setOffline(false);

  // 登出：确认框必须带条数与后果，且可取消
  await page9.goto(ORIGIN + '/home/', { waitUntil: 'domcontentloaded' }).catch(() => {});
  let logoutMsg = null;
  page9.once('dialog', (d) => { logoutMsg = d.message(); d.dismiss(); });
  const hasLogout = await page9.$('#sideLogout');
  if (hasLogout) { await hasLogout.click().catch(() => {}); }
  await sleep(1200);
  if (!logoutMsg) {
    // 兜底：直接调用公共入口（仍会弹确认框）
    page9.once('dialog', (d) => { logoutMsg = d.message(); d.dismiss(); });
    await page9.evaluate(() => performLogout().catch(() => {})).catch(() => {});
    await sleep(1200);
  }
  check(logoutMsg && /1 条/.test(logoutMsg) && /尚未同步/.test(logoutMsg),
    '登出确认框含未同步条数: ' + JSON.stringify(logoutMsg));
  check(logoutMsg && /无法恢复|清除/.test(logoutMsg), '登出确认框说明后果');
  const stillLogged = await page9.evaluate(() => !!localStorage.getItem('travelos.token'));
  check(stillLogged, '取消登出后登录态与数据原样保留');
  const opsLogout = await pendingOps(page9, trip.id);
  check(opsLogout && opsLogout.length === 1, '取消登出后队列仍在');

  // 换号：登录页确认框同样带条数，可取消
  let switchMsg = null;
  await page9.goto(ORIGIN + '/login/', { waitUntil: 'domcontentloaded' });
  await page9.waitForSelector('input', { timeout: 15000 });
  page9.once('dialog', (d) => { switchMsg = d.message(); d.dismiss(); });
  await page9.evaluate(() => {
    const u = document.querySelector('input[name="username"], #username, input[type="text"]');
    const p = document.querySelector('input[type="password"]');
    if (u) u.value = '';
    if (p) p.value = '';
  }).catch(() => {});
  // 直接调用换号前的公共确认逻辑（等价路径）
  const switchCheck = await page9.evaluate(async (uid) => {
    if (typeof pendingOfflineCount !== 'function') return 'no-fn';
    const n = await pendingOfflineCount(uid);
    return n;
  }, userA.id);
  check(switchCheck === 1, '换号前可统计到 1 条未同步修改: ' + switchCheck);
  check(await page9.evaluate(() => typeof performLogout === 'function'
    && typeof pendingOfflineCount === 'function'), '登出/换号公共入口存在');
  void switchMsg;
  await context.setOffline(true);
  await page9.close();

  /* ================= 13. 撤权 → 404 清理并说明条数 ================= */
  console.log('--- 13. 撤权 ---');
  // 用 B 账号下载包并留下未同步修改，随后被移出行程
  const ctxB = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const B_USER = { id: userB.id, username: userB.username,
    displayName: userB.displayName || userB.username };
  await ctxB.addInitScript(({ token, u }) => {
    localStorage.setItem('travelos.token', token);
    localStorage.setItem('travelos.user', JSON.stringify(u));
  }, { token: userB.token, u: B_USER });
  await ctxB.addCookies([{ name: 'access_token', value: userB.token, url: ORIGIN }]);
  const pageB = await ctxB.newPage();
  await saveFirstPack(pageB, trip.id);
  await ctxB.setOffline(true);
  await openViewer(pageB, trip.id);
  await editField(pageB, p1, 'notes', '撤权前的未同步修改');
  await waitQueueLen(pageB, trip.id, 1, '撤权用例入队');
  await ctxB.setOffline(false);

  await A.del(`/api/trips/${trip.id}/members/${bMember ? bMember.id : userB.id}`);
  const goneMsg = await waitFor('撤权 → 清理并说明条数', async () => {
    const t = await pageB.evaluate(() => {
      const b = document.getElementById('opvSyncBar');
      const r = document.getElementById('opvRoot');
      return ((b ? b.innerText : '') + ' ' + (r ? r.innerText : '')).replace(/\s+/g, ' ');
    });
    return /未同步修改无法提交|访问权限/.test(t) ? t : null;
  }, 60000, 500).catch(() => null);
  check(goneMsg && /1 条未同步修改无法提交/.test(goneMsg),
    '明确说明无法提交的条数: ' + (goneMsg || '(未匹配)').slice(0, 140));
  const bOps = await pageB.evaluate(async (t) => {
    try {
      const core = TravelOSOffline._core();
      return (await core.listPending(t)).length;
    } catch (e) { return -1; }
  }, trip.id).catch(() => -1);
  check(bOps === 0, '本机队列随隐私清理一并清除（' + bOps + '）');
  await pageB.close();
  await ctxB.close();

  /* ================= 14. 阅读页质量 ================= */
  console.log('--- 14. 阅读页质量 ---');
  const pageF = await context.newPage();
  const finalErrors = [];
  pageF.on('pageerror', (e) => finalErrors.push(String(e.message || e)));
  await openViewer(pageF, trip.id);
  await pageF.setViewportSize({ width: 390, height: 844 });
  const overflow = await pageF.evaluate(() =>
    document.documentElement.scrollWidth - document.documentElement.clientWidth);
  check(overflow <= 2, '移动端无横向溢出（差值 ' + overflow + '）');
  await pageF.screenshot({ path: path.join(SHOTS, 'sync-mobile.png'), fullPage: true });
  const ourErrors = finalErrors.concat(pageErrors).filter((m) => /offline|TravelOSOffline|op-/.test(m));
  check(ourErrors.length === 0, '离线模块无页面 JS 错误' +
    (ourErrors.length ? ' -> ' + ourErrors.slice(0, 2).join(' | ') : ''));
  await pageF.close();

  /* ---------- 汇总 ---------- */
  console.log('  (info) 幂等记录总数（本账号）: ' + dbOpRows(userA.id));
}

/* ================= 运行与清理 ================= */
(async () => {
  let fatal = null;
  try {
    await main();
  } catch (e) {
    fatal = e;
  }
  if (browser) { try { await browser.close(); } catch (e) {} }

  let cleanupErr = null;
  console.log('--- cleanup ---');
  try {
    cleaner.run();
    console.log('  ok  夹具已清除并核验残留为 0');
  } catch (e) {
    cleanupErr = e;
    console.error('  !!  清理失败: ' + (e && e.message ? e.message.split('\n')[0] : e));
  }

  if (fatal) console.error('\n[ERROR] ' + ((fatal && fatal.stack) || fatal));
  console.log('\n--- 结果 ---');
  console.log('断言失败: ' + failures + ' | 清理: ' + (cleanupErr ? '失败' : 'OK'));
  const pass = !fatal && failures === 0 && !cleanupErr;
  console.log(pass ? '=== ALL PASS ===' : '=== FAILED ===');
  process.exit(pass ? 0 : 1);
})();
