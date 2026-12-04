/* Travel OS · 离线出行包端到端验收（真实断网，非模拟文案）
 *
 * 覆盖（任务验收清单）：
 *   1 在线首次下载成功 → 断网后重新打开可读七类选定资料
 *   2 刷新 / 关闭后重开仍可离线阅读（SW 缓存 + /trip-detail/ 断网回落）
 *   3 云端修改（页面外新增 + 页面内写入触发 fetch 钩子）→ 检测并更新
 *   4 云端删除 → 更新后消失
 *   5 范围调整（取消勾选预订）→ 同步后内容消失
 *   6 下载中断（断网同步）→ 保留旧包、可重试恢复
 *   7 快速重复触发单飞（版本只 +1）；多标签页共享同一份包
 *   8 401 显示登录过期且不删包；换号读不到他人包并清理；真实登出清理本机包
 *   9 离线阅读期间零 /api/ 请求（不发起业务读写）
 *  10 手机视口 + 明暗主题 + 无横向溢出；离线模块零 JS 错误
 *
 * 运行：NODE_PATH=<托管node_modules> node tools/e2e/verify-offline.cjs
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
const SHOTS = process.env.E2E_SHOTS || 'D:/tmp/offline-shots';
const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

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
let bookingDisk = '';          // 预订附件磁盘名（清理阶段用；模块级避免作用域丢失）

/** 等自动检查限频窗口过去（读本机真实 lastcheck，不改内部状态） */
async function sleepUntilRateClear(page, tripId) {
  const last = await page.evaluate((t) =>
    Number(localStorage.getItem('travelos.offline.lastcheck.' + t) || 0), tripId);
  const wait = 31000 - (Date.now() - last);
  if (wait > 0) {
    console.log('  (info) 等待自动检查限频窗口 ' + Math.ceil(wait / 1000) + 's');
    await sleep(wait + 300);
  }
}
async function getDigest(page, tripId) {
  return page.evaluate((t) => {
    const core = TravelOSOffline._core();
    const m = TravelOSOffline._storage().getMeta(core.keyOf(core.currentUserId(), t));
    return m && m.active ? m.active.sourceDigest : '';
  }, tripId);
}
async function getPhase(page, tripId) {
  return page.evaluate((t) => TravelOSOffline._core().getStatus(t).phase, tripId);
}
async function getVersion(page, tripId) {
  return page.evaluate((t) => {
    const core = TravelOSOffline._core();
    const m = TravelOSOffline._storage().getMeta(core.keyOf(core.currentUserId(), t));
    return m && m.active ? m.active.version : 0;
  }, tripId);
}
/** 等离线包版本递增（同步完成的确定信号；旧文本/旧状态不会误满足） */
async function waitNewVersion(page, tripId, before, desc, timeout) {
  return waitFor(desc, async () => {
    const v = await getVersion(page, tripId);
    return v > before ? v : null;
  }, timeout || 45000, 400);
}

async function main() {
  assertLocalOrigin(ORIGIN);
  fs.mkdirSync(SHOTS, { recursive: true });

  /* ================= 夹具（正常权限 + edit-lock 流程，全部登记进 Cleaner） ================= */
  console.log('--- seed ---');
  const user = await registerUser(ORIGIN, 'off');
  cleaner.addUser(user.id);
  const A = api(ORIGIN, user.token);

  const start = ymd(20);
  const trip = (await A.post('/api/trips', {
    title: '离线验收行程', destination: '离线城',
    startDate: start, endDate: ymd(22),
  })).trip;
  cleaner.addTrip(trip.id);
  await A.post(`/api/trips/${trip.id}/days/generate`, {});
  const days = (await A.get(`/api/trips/${trip.id}/days`)).days || [];
  if (days.length < 3) bail('行程天生成不足: ' + days.length);
  const day0 = days[0].id;
  cleaner.addDay(trip.id, day0);

  async function mkPlace(name, lng, lat) {
    await A.post(`/api/trips/${trip.id}/days/${day0}/edit-lock`, {});
    try {
      const r = await A.post(`/api/trips/${trip.id}/places`, {
        tripDayId: day0, name, type: 'attraction', longitude: lng, latitude: lat,
      });
      const id = (r.place && r.place.id) || r.id;
      cleaner.addPlace(id);
      return id;
    } finally {
      await A.del(`/api/trips/${trip.id}/days/${day0}/edit-lock`);
    }
  }
  const p1 = await mkPlace('离线地点一', 116.397, 39.909);
  await mkPlace('离线地点二', 116.407, 39.919);

  const bk = await A.post(`/api/trips/${trip.id}/bookings`, {
    type: 'flight', title: '离线航班', startTime: start + ' 09:00:00',
    endTime: start + ' 11:00:00', orderNo: 'OFF-1', attachmentUrl: TINY_PNG,
  });
  const bookingId = (bk.booking && bk.booking.id) || bk.id;
  cleaner.addBooking(bookingId);
  const bkList = await A.get(`/api/trips/${trip.id}/bookings`);
  const bkRow = (bkList.bookings || []).find((b) => b.id === bookingId) || {};
  bookingDisk = bkRow.attachmentUrl || '';   // Cleaner 不管预订附件磁盘 → 本脚本自清

  const plist = await A.post(`/api/trips/${trip.id}/packing-lists`,
    { name: '离线清单', category: 'other' });
  const listId = (plist.packingList && plist.packingList.id) || plist.id;
  cleaner.addPackingList(listId);
  await A.post(`/api/trips/${trip.id}/packing-lists/${listId}/items`,
    { name: '离线物品', quantity: 1 });

  const doc = await A.post(`/api/trips/${trip.id}/documents`,
    { type: 'passport', title: '离线护照', url: TINY_PNG });
  const docRow = doc.document || doc;
  cleaner.addDocument(docRow.id, docRow.url);

  // 天气快照（trip_weather 持久化行；只读展示，标注获取时间）
  psql(`INSERT INTO trip_weather (id, trip_id, trip_day_id, date, destination, condition,`
    + ` temp_high, temp_low, rain_chance, icon_code, fetched_at) VALUES `
    + `('offw-${Date.now()}', '${trip.id}', '${day0}', '${ymd(2)} 00:00:00', '离线城', '晴',`
    + ` 26.5, 14.2, 10, '100', NOW() - INTERVAL '1 hour')`);
  console.log('  tripId =', trip.id);

  /* ================= 浏览器 ================= */
  browser = await chromium.launch({
    channel: 'chrome', headless: true,
    args: ['--no-sandbox', '--no-proxy-server', '--disable-dev-shm-usage'],
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const A_USER = { id: user.id, username: user.username,
    displayName: user.displayName || user.username };
  await context.addInitScript(({ token, u }) => {
    localStorage.setItem('travelos.token', token);
    localStorage.setItem('travelos.user', JSON.stringify(u));
  }, { token: user.token, u: A_USER });
  await context.addCookies([{ name: 'access_token', value: user.token, url: ORIGIN }]);
  const restoreA = () => page.evaluate(({ token, u }) => {
    localStorage.setItem('travelos.token', token);
    localStorage.setItem('travelos.user', JSON.stringify(u));
  }, { token: user.token, u: A_USER });

  const page = await context.newPage();
  const apiReqs = [];
  page.on('request', (r) => {
    try {
      const u = new URL(r.url());
      if (u.pathname.startsWith('/api/')) apiReqs.push(r.method() + ' ' + u.pathname);
    } catch (e) {}
  });
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e.message || e)));

  const tripUrl = ORIGIN + '/trip-detail/?id=' + trip.id;
  const viewerUrl = ORIGIN + '/offline-pack/?trip=' + trip.id;

  async function openViewer(p) {
    await p.goto(viewerUrl, { waitUntil: 'domcontentloaded' });
    await p.waitForSelector('#opvRoot h1', { timeout: 20000 });
  }
  async function viewerSections(p) {
    return (await p.locator('.op-sec h2').allTextContents())
      .map((s) => s.replace(/\s+/g, ' ').trim());
  }
  async function openTripDetail(p) {
    await p.goto(tripUrl, { waitUntil: 'domcontentloaded' });
    await p.waitForSelector('#btnOffline:not([hidden])', { timeout: 20000 });
  }
  async function saveFirstPack(p) {
    await p.click('#btnOffline');
    await p.waitForFunction(() => {
      const t = document.getElementById('opdTotal');
      return t && t.textContent.includes('将保存：');
    }, { timeout: 15000 });
    await p.click('.op-dialog .op-btn-primary');   // 保存离线出行包（首次）
    await p.waitForSelector('#opdStatus[data-state="ready"]', { timeout: 30000 });
  }

  /* ---------- 1. 首次下载（范围/体积/敏感默认/进度/状态） ---------- */
  console.log('--- 1. 首次下载 ---');
  await openTripDetail(page);
  ok('行程详情出现「离线出行包」入口');
  await page.click('#btnOffline');
  await page.waitForSelector('.op-overlay.on', { timeout: 10000 });
  check((await page.locator('#opdStatus').textContent()).includes('未保存'), '初始状态=未保存');

  await page.waitForFunction(() => {
    const t = document.getElementById('opdTotal');
    return t && t.textContent.includes('将保存：');
  }, { timeout: 15000 });
  const totalText = await page.locator('#opdTotal').textContent();
  check(/将保存：\s*[\d.]+\s*(B|KB|MB)/.test(totalText) && !/数据\s*0 B/.test(totalText),
    '下载前展示内容范围与体积: ' + totalText.replace(/\s+/g, ' ').slice(0, 90));
  check(totalText.includes('附件'), '体积包含附件分项');
  await page.waitForFunction(() =>
    document.querySelectorAll('#opdAttachList label').length >= 2, { timeout: 10000 });
  check(await page.locator('#opdAttachList label:has-text("离线航班.png") input').isChecked(),
    '凭证附件默认勾选');
  check(!(await page.locator('#opdAttachList label:has-text("离线护照.png") input').isChecked()),
    '敏感证件附件默认不勾选');
  check(!(await page.locator('#opdScope label[data-scope="documents"] input').isChecked()),
    '证件记录范围默认不勾选');
  const scopeCount = await page.locator('#opdScope > label').count();
  check(scopeCount >= 6, '范围勾选项 ≥6（实为 ' + scopeCount + '）');
  check((await page.locator('#opdScope label[data-scope="weather"] .op-size').textContent())
    .includes('有快照'), '天气快照可用（有数据）');

  // 订阅状态流：确定性断言「出现下载中 + 进度推送」（避免轮询错过瞬时进度）
  await page.evaluate(() => {
    window.__opStates = [];
    TravelOSOffline.subscribe((s) => window.__opStates.push(
      { p: s.phase, pct: s.progress ? s.progress.pct : null }));
  });
  await page.click('.op-dialog .op-btn-primary');   // 保存离线出行包
  // 等就绪或失败（失败时带出状态与错误信息，便于定位）
  await page.waitForFunction(() => {
    const s = document.getElementById('opdStatus');
    const st = s && s.getAttribute('data-state');
    return st === 'ready' || st === 'error' || st === 'auth';
  }, { timeout: 30000 }).catch(() => {});
  const firstState = await page.getAttribute('#opdStatus', 'data-state');
  if (firstState !== 'ready') {
    const msg = await page.locator('#opdMsg').textContent().catch(() => '');
    const states = await page.evaluate(() => JSON.stringify(window.__opStates || []));
    bail('首次下载未就绪: state=' + firstState + ' msg=' + msg + ' states=' + states);
  }
  const opStates = await page.evaluate(() => window.__opStates || []);
  check(opStates.some((s) => s.p === 'downloading'), '下载过程进入 downloading 状态');
  check(opStates.some((s) => s.pct != null), '下载过程推送进度百分比');
  check((await page.locator('#opdStatus').textContent()).includes('可离线使用'), '状态=可离线使用');
  check(await page.locator('button:has-text("打开离线页面")').isVisible(), '提供打开离线页面入口');
  check(await page.locator('button:has-text("删除本机离线包")').isVisible(), '提供删除本机包入口');
  await page.screenshot({ path: path.join(SHOTS, 'dialog-ready.png') });
  await page.keyboard.press('Escape');
  await page.waitForSelector('.op-overlay', { state: 'detached', timeout: 5000 }).catch(() => {});

  /* ---------- 2. 单飞（快速重复触发） + 多标签页共享 ---------- */
  console.log('--- 2. 单飞与多标签页 ---');
  const single = await page.evaluate(async (tripId) => {
    const core = TravelOSOffline._core();
    const key = core.keyOf(core.currentUserId(), tripId);
    const before = TravelOSOffline._storage().getMeta(key).active.version;
    const sel = TravelOSOffline._storage().getMeta(key).active.selections;
    const [a, b] = await Promise.all([
      core.downloadPack(tripId, sel, { mode: 'update' }),
      core.downloadPack(tripId, sel, { mode: 'update' }),
    ]);
    const after = TravelOSOffline._storage().getMeta(key).active.version;
    return { a: a.phase, b: b.phase, before, after };
  }, trip.id);
  check(single.after === single.before + 1,
    '快速重复触发只产生一个新版本（' + single.before + '→' + single.after + '）');
  check(single.a === 'ready' && single.b === 'ready', '并发调用都收敛到 ready');

  const page2 = await context.newPage();
  await openTripDetail(page2);
  await page2.click('#btnOffline');
  await page2.waitForSelector('.op-overlay.on', { timeout: 10000 });
  await page2.waitForSelector('#opdStatus[data-state="ready"]', { timeout: 15000 });
  check(true, '第二标签页直接显示可离线使用（共享本机包，无需重新下载）');
  await page2.close();

  /* ---------- 3. 在线预热 → 真实断网重开 ---------- */
  console.log('--- 3. 断网阅读 ---');
  await openViewer(page);
  const secs = await viewerSections(page);
  console.log('  区块: ' + secs.join(' | '));
  check(secs.some((s) => s.includes('每日行程与地点')), '区块：每日行程与地点');
  check(secs.some((s) => s.includes('预订')), '区块：预订');
  check(secs.some((s) => s.includes('凭证信息')), '区块：凭证信息');
  check(secs.some((s) => s.includes('打包清单')), '区块：打包清单');
  check(secs.some((s) => s.includes('天气快照')), '区块：天气快照');
  check(secs.some((s) => s.includes('附件')), '区块：附件');
  check((await page.locator('#opvRoot h1').textContent()).includes('离线验收行程'),
    '区块：行程基本信息（标题）');
  check((await page.locator('.op-dest').textContent()).includes('离线城'), '目的地与日期展示');
  check(await page.locator('.op-place:has-text("离线地点一") .op-coord').isVisible(), '地点坐标展示');
  check(await page.locator('.op-sketch').isVisible(), '路线示意绘制');
  check((await page.locator('.op-sketch-note').textContent()).includes('不是实时导航'),
    '明确区分路线示意与实时导航');
  check((await page.locator('.op-chip:has-text("非实时预报")').count()) >= 1
    && (await page.locator('#opvRoot').textContent()).includes('获取于'),
    '天气标注获取时间 + 离线快照（非实时预报）');
  check((await page.locator('.op-att').count()) === 1, '附件仅含已勾选的凭证（1 个）');
  check((await page.locator('#opvRoot').textContent()).includes('离线航班.png'), '凭证附件在列');
  check(!((await page.locator('#opvRoot').textContent()).includes('离线护照.png')),
    '未勾选的敏感证件附件不在包内');

  const sw = await page.evaluate(async () => {
    const reg = await navigator.serviceWorker.ready;
    const c = await caches.open('travelos-offline-shell-v1');
    const hit = await c.match('/offline-pack/index.html');
    return { active: !!reg.active, cached: !!hit };
  });
  check(sw.active && sw.cached, 'Service Worker 激活且阅读页已预缓存');

  await context.setOffline(true);
  apiReqs.length = 0;

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#opvRoot h1', { timeout: 20000 });
  check((await page.locator('#opvRoot h1').textContent()).includes('离线验收行程'),
    '断网刷新仍可阅读');
  const page3 = await context.newPage();
  await page3.goto(viewerUrl, { waitUntil: 'domcontentloaded' });
  await page3.waitForSelector('#opvRoot .op-place', { timeout: 20000 });
  check((await page3.locator('#opvRoot h1').textContent()).includes('离线验收行程'),
    '断网新开页面仍可阅读');
  await page3.close();
  await page.goto(tripUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#opvRoot h1', { timeout: 20000 });
  check((await page.locator('#opvRoot h1').textContent()).includes('离线验收行程'),
    '断网打开行程详情 URL → 回落到离线阅读页');
  check(apiReqs.length === 0,
    '离线阅读期间零 /api/ 请求（实发 ' + apiReqs.length + '）');
  await page.screenshot({ path: path.join(SHOTS, 'viewer-offline.png'), fullPage: true });

  /* ---------- 4. 云端修改 → 检测并更新 ---------- */
  console.log('--- 4. 云端修改自动更新 ---');
  // 4a 云端新增地点（页面外）→ 回网后由 online 事件触发
  const digestBefore = await getDigest(page, trip.id);
  const p3 = await mkPlace('离线地点三', 117.53, 43.63);
  await sleepUntilRateClear(page, trip.id);
  await context.setOffline(false);
  await waitFor('回网后检测到云端变化并完成更新', async () => {
    const d = await getDigest(page, trip.id);
    return d && d !== digestBefore ? d : null;
  }, 45000, 500).then(() => ok('回网后自动检查并完成更新（online 触发路径）'))
    .catch(async () => {
      const diag = await page.evaluate((t) => {
        const core = TravelOSOffline._core();
        const s = core.getStatus(t);
        const last = Number(localStorage.getItem('travelos.offline.lastcheck.' + t) || 0);
        return { phase: s.phase, onLine: navigator.onLine,
          lastCheckAgeSec: last ? Math.round((Date.now() - last) / 1000) : -1,
          msg: s.message };
      }, trip.id).catch(() => ({}));
      check(false, '回网后未在时限内完成自动更新: ' + JSON.stringify(diag));
    });
  await openViewer(page);
  check((await page.locator('#opvRoot').textContent()).includes('离线地点三'),
    '更新后新地点已入库可见');

  // 4b 页面内写入触发（本人完成修改 → 自动检查，无需点击）
  await openTripDetail(page);
  await sleepUntilRateClear(page, trip.id);
  const beforeDigest2 = await getDigest(page, trip.id);
  const patch = await page.evaluate(async ({ tripId, dayId, placeId }) => {
    const H = { 'Content-Type': 'application/json',
      Authorization: 'Bearer ' + localStorage.getItem('travelos.token') };
    const lock = await fetch(`/api/trips/${tripId}/days/${dayId}/edit-lock`,
      { method: 'POST', headers: H, body: '{}' });
    const r = await fetch(`/api/trips/${tripId}/places/${placeId}`,
      { method: 'PATCH', headers: H, body: JSON.stringify({ name: '离线地点改名' }) });
    await fetch(`/api/trips/${tripId}/days/${dayId}/edit-lock`,
      { method: 'DELETE', headers: H });
    return { lock: lock.status, patch: r.status };
  }, { tripId: trip.id, dayId: day0, placeId: p1 });
  check(patch.lock === 200 && patch.patch === 200,
    '页面内完成真实写入（取锁→改名→还锁: ' + patch.lock + '/' + patch.patch + '）');
  await waitFor('页面写入触发自动检查并完成更新', async () => {
    const d = await getDigest(page, trip.id);
    return d && d !== beforeDigest2 ? d : null;
  }, 45000, 500).then(() => ok('内容修改触发自动检查并完成更新（fetch 钩子路径）'))
    .catch(() => check(false, '页面内写入未触发自动更新'));
  await openViewer(page);
  check((await page.locator('#opvRoot').textContent()).includes('离线地点改名'),
    '改名后的内容已更新到离线包');

  /* ---------- 5. 云端删除 → 更新后消失 ---------- */
  console.log('--- 5. 云端删除 ---');
  await A.post(`/api/trips/${trip.id}/days/${day0}/edit-lock`, {});
  await A.del(`/api/trips/${trip.id}/places/${p3}`);
  await A.del(`/api/trips/${trip.id}/days/${day0}/edit-lock`);
  await openViewer(page);
  const vBefore5 = await getVersion(page, trip.id);
  await page.click('#opvAction button');            // 立即同步（force，不有限频）
  await waitNewVersion(page, trip.id, vBefore5, '删除后同步完成')
    .then(() => ok('立即同步完成（版本 ' + vBefore5 + '→+）'))
    .catch(() => check(false, '删除后同步未完成'));
  await openViewer(page);
  check(!((await page.locator('#opvRoot').textContent()).includes('离线地点三')),
    '云端已删除的地点在更新后消失');

  /* ---------- 6. 范围调整（取消勾选预订）→ 同步后内容消失 ---------- */
  console.log('--- 6. 调整保存内容 ---');
  await openTripDetail(page);
  await page.click('#btnOffline');
  await page.waitForSelector('#opdStatus[data-state="ready"]', { timeout: 15000 });
  await page.locator('#opdScope label[data-scope="bookings"] input').uncheck();
  check((await page.locator('#opdMsg').textContent()).includes('立即同步'),
    '调整勾选后提示需同步生效');
  const vBefore6 = await getVersion(page, trip.id);
  await page.click('.op-dialog .op-btn-primary');   // 立即同步（应用新范围）
  await waitNewVersion(page, trip.id, vBefore6, '范围调整同步完成', 30000)
    .then(() => ok('范围调整已同步（版本递增）'))
    .catch(() => check(false, '范围调整同步未完成'));
  await openViewer(page);
  const secs6 = await viewerSections(page);
  check(!secs6.some((s) => s.includes('预订')), '取消勾选后预订段消失');
  check(secs6.some((s) => s.includes('打包清单')), '其余勾选内容保留');
  /* ---------- 7. 下载中断 → 保留旧包，可恢复 ---------- */
  console.log('--- 7. 下载中断 ---');
  await context.setOffline(true);
  const errState = await page.evaluate(async (tripId) => {
    const core = TravelOSOffline._core();
    const key = core.keyOf(core.currentUserId(), tripId);
    const sel = TravelOSOffline._storage().getMeta(key).active.selections;
    await core.downloadPack(tripId, sel, { mode: 'update' }).catch(() => {});
    const s = core.getStatus(tripId);
    return { phase: s.phase, msg: s.message,
      digest: TravelOSOffline._storage().getMeta(key).active.sourceDigest };
  }, trip.id);
  check(errState.phase === 'error' && /网络中断/.test(errState.msg),
    '断网同步 → 更新失败且提示网络中断: ' + errState.phase + '/' + errState.msg);
  check(!!errState.digest, '失败后仍保留上一份完整包（digest 存在）');
  await openViewer(page);
  check((await page.locator('#opvRoot h1').textContent()).includes('离线验收行程'),
    '失败后旧包完好可读（未损坏）');
  await page.waitForSelector('#opvAction button', { timeout: 20000 });  // 错误态的重试按钮
  await context.setOffline(false);
  const vBefore7 = await getVersion(page, trip.id);
  await page.click('#opvAction button');             // 重试同步
  await waitNewVersion(page, trip.id, vBefore7, '重试恢复')
    .then(() => ok('重试后恢复（版本递增）')).catch(() => check(false, '重试未恢复'));

  /* ---------- 8. 401 登录过期 ≠ 离线可用（页内 evaluate：避免导航时 init 脚本自动恢复凭据干扰） ---------- */
  console.log('--- 8. 登录过期 ---');
  await openViewer(page);
  const r401 = await page.evaluate(async (tripId) => {
    const core = TravelOSOffline._core();
    const uid = core.currentUserId();               // 请求发出前的真实账号（401 后会被清登录态）
    const key = core.keyOf(uid, tripId);
    const sel = TravelOSOffline._storage().getMeta(key).active.selections;
    localStorage.setItem('travelos.token', 'garbage-token');
    const st = await core.downloadPack(tripId, sel, { mode: 'update' })
      .catch((e) => ({ phase: 'rejected', msg: String(e && e.message) }));
    const m = TravelOSOffline._storage().getMeta(key);   // 用显式 uid 读，不依赖被清掉的当前用户
    const authWiped = !localStorage.getItem('travelos.user');
    // 登录态丢失后重新挂载阅读页 → 必须切换为登录提示，不再继续展示资料
    await TravelOSOffline.mountViewer();
    const banner = document.getElementById('opvRoot').textContent.slice(0, 160);
    return { phase: st.phase, msg: st.message || '', packKept: !!(m && m.active),
      authWiped, banner };
  }, trip.id);
  check(r401.phase === 'auth' && /登录/.test(r401.msg),
    '401 → 登录过期态（不伪装成离线可用）: ' + r401.phase + '/' + r401.msg);
  check(r401.packKept, '401 不删除本机包（token 过期 ≠ 撤权）');
  check(/尚未登录|登录已过期/.test(r401.banner) && !r401.banner.includes('每日行程与地点'),
    '登录态丢失后阅读页切为登录提示、不再展示资料');
  await restoreA();

  /* ---------- 9. 换号隔离与清理 + 真实登出 ---------- */
  console.log('--- 9. 账号隔离与登出 ---');
  const other = await registerUser(ORIGIN, 'ofb');
  cleaner.addUser(other.id);

  // 9a 键隔离：B 视角读不到 A 的包
  const isolated = await page.evaluate(({ tripId, otherUser }) => {
    localStorage.setItem('travelos.user', JSON.stringify(otherUser));
    return TravelOSOffline._core().getStatus(tripId).phase;
  }, { tripId: trip.id, otherUser: { id: other.id, username: other.username } });
  check(isolated === 'idle', '切换账号后读不到他人离线包（视角=未保存，实为 ' + isolated + '）');
  await restoreA();
  const stillHas = await getPhase(page, trip.id);
  check(stillHas !== 'idle', '恢复原账号后包仍在（视角=' + stillHas + '）');

  // 9b 换号清扫（mount 入口调用的 sweepOtherAccounts）
  await page.evaluate(async ({ otherUser }) => {
    localStorage.setItem('travelos.user', JSON.stringify(otherUser));
    await TravelOSOffline.sweepOtherAccounts();
  }, { otherUser: { id: other.id, username: other.username } });
  await restoreA();
  const afterSweep = await page.evaluate((tripId) => {
    const m = TravelOSOffline._storage().getMeta(
      TravelOSOffline._core().keyOf(TravelOSOffline._core().currentUserId(), tripId));
    return m && m.active ? 'has' : 'gone';
  }, trip.id);
  check(afterSweep === 'gone', '切换账号后清理了前一账号的离线资料（五.3）');

  // 9c 重新保存 → 真实登出路径清理
  await openTripDetail(page);
  await saveFirstPack(page);
  await page.keyboard.press('Escape').catch(() => {});
  page.once('dialog', (d) => d.accept());           // 登出确认框
  await page.click('#sideLogout');
  await page.waitForURL(/\/login\//, { timeout: 15000 });
  ok('真实登出完成（跳转登录页）');
  const afterLogout = await page.evaluate(({ tripId, uid }) => {
    const m = TravelOSOffline._storage().getMeta(
      TravelOSOffline._core().keyOf(uid, tripId));
    return m && m.active ? 'has' : 'gone';
  }, { tripId: trip.id, uid: user.id });
  check(afterLogout === 'gone', '登出清理了本机离线资料（五.3）: ' + afterLogout);

  /* ---------- 10. 移动端 + 明暗主题 ---------- */
  console.log('--- 10. 布局与主题 ---');
  await restoreA();
  await page.setViewportSize({ width: 390, height: 844 });
  await openTripDetail(page);
  await page.click('#btnOffline');
  await page.waitForFunction(() => {
    const t = document.getElementById('opdTotal');
    return t && t.textContent.includes('将保存：');
  }, { timeout: 15000 });
  const dialogOverflow = await page.evaluate(() =>
    document.documentElement.scrollWidth - document.documentElement.clientWidth);
  check(dialogOverflow <= 2, '对话框移动端无横向溢出（差值 ' + dialogOverflow + '）');
  await page.screenshot({ path: path.join(SHOTS, 'dialog-mobile.png') });
  await page.click('.op-dialog .op-btn-primary');   // 重新保存（登出已清空）
  await page.waitForSelector('#opdStatus[data-state="ready"]', { timeout: 30000 });
  await page.keyboard.press('Escape').catch(() => {});

  await page.evaluate(() => localStorage.setItem('travelos.theme', 'light'));
  await openViewer(page);
  check((await page.evaluate(() => document.documentElement.dataset.theme)) === 'light',
    '浅色主题生效');
  const overflowLight = await page.evaluate(() =>
    document.documentElement.scrollWidth - document.documentElement.clientWidth);
  check(overflowLight <= 2, '阅读页移动端无横向溢出（差值 ' + overflowLight + '）');
  await page.screenshot({ path: path.join(SHOTS, 'viewer-mobile-light.png'), fullPage: true });
  await page.evaluate(() => localStorage.setItem('travelos.theme', 'dark'));
  await openViewer(page);
  check((await page.evaluate(() => document.documentElement.dataset.theme)) === 'dark',
    '深色主题生效');
  await page.screenshot({ path: path.join(SHOTS, 'viewer-mobile-dark.png'), fullPage: true });

  /* ---------- 汇总 ---------- */
  const ourErrors = pageErrors.filter((m) => /offline|TravelOSOffline|op-/.test(m));
  check(ourErrors.length === 0, '离线模块无页面 JS 错误' +
    (ourErrors.length ? ' -> ' + ourErrors.slice(0, 2).join(' | ') : ''));
  const otherErrors = pageErrors.filter((m) => !/offline|TravelOSOffline|op-/.test(m));
  if (otherErrors.length) {
    console.log('  (info) 其它页面错误（非本模块，记录不计失败）: ' + otherErrors.slice(0, 2).join(' | '));
  }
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
    // 预订附件磁盘文件（Cleaner 不覆盖 → 按名单精确删，形态守卫）
    try {
      if (bookingDisk && /^\/files\/[a-f0-9]{32}\.[a-z0-9]+$/i.test(bookingDisk)) {
        const rel = bookingDisk.replace(/^\/files\//, '');
        for (const dir of [path.resolve(process.cwd(), 'data/files'),
          path.resolve(process.cwd(), 'apps/server/data/files')]) {
          const fp = path.join(dir, rel);
          if (fs.existsSync(fp)) { fs.unlinkSync(fp); break; }
        }
      }
    } catch (e) {
      console.error('  (warn) 预订附件磁盘清理异常: ' + e.message);
    }
    cleaner.run();          // 失败/残留非 0 会抛错 → 记为清理失败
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
