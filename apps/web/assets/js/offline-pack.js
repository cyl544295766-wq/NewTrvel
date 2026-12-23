/* Travel OS · 离线出行包核心（首版：手动首次下载 → 联网检查更新 → 离线只读）
 *
 * 分层：
 *   1) createOfflineCore(deps) —— 纯逻辑核心（状态机 / 版本比对 / 分阶段下载 / 暂存-原子提交），
 *      依赖全部注入（storage / apiGet / fetchFile / withLock / now / isOnline / emit），
 *      node 测试用内存存储 + 假接口即可全链路验证（apps/web/tests/offline-pack.test.cjs）。
 *   2) 浏览器单例 TravelOSOffline —— IndexedDB 适配器、SW 注册、触发器（打开行程 / 回前台 /
 *      网络恢复探活 / 内容修改 / 立即同步）、详情页对话框、首页出发前一天提醒、离线阅读页、
 *      登出与换号清理。
 *
 * 服务端契约（digest 覆盖行程+天+地点+预订+打包+凭证+证件+天气的真实增删改，
 * 不依赖 trips.updated_at）：
 *   GET /api/trips/{id}/offline/manifest            → { tripId, digest, generatedAt, dataBytes,
 *                                                       trip{}, counts{}, weatherAvailable,
 *                                                       attachments:[{id,scope,name,url,size,key,updatedAt,sensitive}] }
 *   GET /api/trips/{id}/offline/snapshot?expected=  → { format, tripId, digest, generatedAt, data{...} }
 *   expected 与当前内容不一致 → 409：下载期间云端变化必须整轮重查，绝不提交混合快照。
 *
 * 红线：
 *   - 缓存键只含 userId/tripId/version，绝不写入密码、JWT、Cookie；日志同理；
 *   - 本模块只发 GET（离线只读，不发起任何业务写入）；
 *   - 首次下载必须「SW 预缓存 + 数据 + 所选附件」全部校验通过才置 ready（否则显示下载失败）；
 *   - 失败 / 取消 / 空间不足一律保留上一份完整包（暂存独立、切换原子）；
 *   - 云端已删除的内容在一次成功更新后自然消失（投影按当前清单重建 + 所选附件键对账）。
 */
(function (global) {
  'use strict';

  /* ================= 常量 ================= */
  var FORMAT = 2;                    // v2 removes embedded attachment bytes from record metadata.
  var DB_NAME = 'travelos-offline';
  var DB_VERSION = 4;                // 统一由 offline-db.js 管理；此处仅供独立降级兼容。
  var CHECK_MIN_MS = 30000;          // 自动检查频率上限（单行程）
  var CHECK_DEBOUNCE_MS = 2000;      // 事件合并防抖
  var MAX_ROUNDS = 3;                // 快照一致性重试上限
  var BC_NAME = 'travelos-offline';
  var LS = { lastCheck: 'travelos.offline.lastcheck.', nudge: 'travelos.offline.nudge.' };

  /* 离线修改同步（第一阶段）：操作类型与服务端 OfflineSyncService 对齐 */
  var OP_PLACE = 'place.update';             // 字段白名单：startTime / endTime / notes
  var OP_PACKING = 'packing_item.set';       // 字段白名单：isPacked
  var SYNC_BACKOFF_BASE = 2000;              // 有上限的指数退避：2s → 60s
  var SYNC_BACKOFF_MAX = 60000;
  var SYNC_MAX_AUTO = 6;                     // 自动重试上限（超出仅允许手动重试）
  function syncBackoff(attempts) {
    return Math.min(SYNC_BACKOFF_BASE * Math.pow(2, Math.max(0, attempts || 0)), SYNC_BACKOFF_MAX);
  }
  function newOpId() {
    return 'op-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  /* ================= 小工具 ================= */
  function fmtBytes(n) {
    if (n == null || isNaN(n)) return '—';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1024 / 1024).toFixed(2) + ' MB';
  }
  function fmtTime(ts) {
    if (!ts) return '—';
    var d = new Date(ts);
    function p(x) { return (x < 10 ? '0' : '') + x; }
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
      ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }
  function dayKey(d) {
    function p(x) { return (x < 10 ? '0' : '') + x; }
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }
  /** 把任意异常归一为分类（供状态机与 UI 文案使用）。状态码优先于 kind：
   *  apiFetch 的401/403/404 带 kind='http'，必须先按状态分类为 auth/gone。 */
  function errKind(e) {
    if (!e) return 'unknown';
    if (e.cancelled) return 'cancelled';
    if (e.name === 'QuotaExceededError') return 'quota';
    if (e.status === 401 || e.status === 403) return 'auth';
    if (e.status === 404) return 'gone';
    if (e.kind) return e.kind;                      // apiFetch: network / http
    if (e.busy) return 'busy';
    if (e.mismatchId) return 'mismatch';
    if (e.fileId) return 'file';
    return 'unknown';
  }

  /* ================= 核心工厂 ================= */
  /**
   * deps:
   *   storage    适配器（见 makeIdbAdapter / makeMemoryAdapter）；getMeta 同步（内存缓存），其余异步
   *   ready      Promise：底层存储就绪（浏览器端等 IDB 打开）
   *   apiGet(path) → Promise<json>；非 2xx 抛 {kind:'http',status}，网络错抛 {kind:'network'}
   *   fetchFile(url) → Promise<{size,blob}>；401/403 抛 {status}
   *   withLock(tripId, fn) → Promise；拿不到锁抛 {busy:true}
   *   now() / isOnline() / emit(state)（跨标签页广播，不回灌本地）
   */
  function createOfflineCore(deps) {
    var storage = deps.storage;
    var ready = deps.ready || Promise.resolve();
    var apiGet = deps.apiGet;
    var apiPost = deps.apiPost;
    var apiDelete = deps.apiDelete || function (path) {
      return Promise.reject(new Error('apiDelete 未提供'));
    };
    var fetchFile = deps.fetchFile;
    var withLock = deps.withLock;
    var now = deps.now || function () { return Date.now(); };
    var isOnline = deps.isOnline || function () { return global.navigator ? global.navigator.onLine !== false : true; };
    var emit = deps.emit || function () {};

    var states = {};        // tripId -> state（含 _t 瞬时标志）
    var subs = [];          // 本地 UI 订阅者
    var downloads = {};     // tripId -> {cancelled}
    var checkTimers = {};   // tripId -> debounce timer
    var inFlight = {};      // tripId -> Promise（检查/下载均单飞）

    function currentUserId() {
      try {
        var raw = global.localStorage && global.localStorage.getItem('travelos.user');
        var u = raw ? JSON.parse(raw) : null;
        return (u && u.id) || 'anon';
      } catch (e) { return 'anon'; }
    }
    function keyOf(userId, tripId) { return userId + '\u0000' + tripId; }
    function storedVersion(active) { return active ? (active.storageVersion || active.version) : 0; }

    function deliver(s, broadcast) {
      subs.forEach(function (fn) { try { fn(s); } catch (e) {} });
      if (broadcast !== false) { try { emit(s); } catch (e) {} }
    }
    function subscribe(fn) { subs.push(fn); return function () {
      var i = subs.indexOf(fn); if (i >= 0) subs.splice(i, 1); }; }

    function baseState(tripId) {
      return { tripId: tripId, phase: 'idle', hasUpdate: false, lastSyncAt: null,
        progress: null, message: '', messageKind: '', firstDownload: false };
    }

    /** meta（持久）+ 瞬时标志 → 展示状态。规则顺序即状态优先级。 */
    function derive(meta, t) {
      var s = baseState(t.tripId);
      var hasPack = !!(meta && meta.active);
      s.lastSyncAt = hasPack ? meta.active.lastSyncAt : null;
      if (t.phase) {                       // downloading / updating / error（下载期或刚失败）
        s.phase = t.phase;
        s.progress = t.progress || null;
        s.message = t.message || '';
        s.messageKind = t.messageKind || '';
        s.firstDownload = !!t.firstDownload;
        return s;
      }
      if (t.auth) {
        s.phase = 'auth';
        s.message = t.message || '登录已过期，请重新登录后再同步';
        s.messageKind = 'error';
        s.hasUpdate = !!(meta && meta.pendingUpdate);
        return s;
      }
      if (t.gone) {
        s.phase = 'gone';
        s.message = t.message || '行程已删除或访问权限已被撤销，本机离线包已清理';
        s.messageKind = 'error';
        return s;
      }
      // 已持久化的失败优先于「离线模式」：断网+上次更新失败 → 显示失败原因与重试入口
      if (!isOnline() && hasPack && meta.lastError) {
        s.phase = 'error';
        s.message = meta.lastError.message || '更新失败，可重试';
        s.messageKind = 'error';
        s.hasUpdate = !!meta.pendingUpdate;
        return s;
      }
      if (!isOnline()) {
        if (hasPack) { s.phase = 'offline'; s.hasUpdate = !!(meta && meta.pendingUpdate); return s; }
        s.phase = 'idle';
        s.message = '当前离线，尚未保存离线出行包';
        s.messageKind = 'warn';
        return s;
      }
      if (!hasPack) {
        if (meta && meta.lastError && meta.lastError.first) {   // 首次下载失败（持久记录）
          s.phase = 'error';
          s.firstDownload = true;
          s.message = meta.lastError.message || '下载失败，请重试（尚未保存）';
          s.messageKind = 'error';
          return s;
        }
        s.phase = 'idle';
        if (t.message) { s.message = t.message; s.messageKind = t.messageKind || ''; }
        return s;
      }
      if (meta.pendingUpdate) {
        s.phase = 'update';
        s.hasUpdate = true;
        if (t.message) { s.message = t.message; s.messageKind = t.messageKind || ''; }
        return s;
      }
      if (meta.lastError) {
        s.phase = 'error';
        s.message = meta.lastError.message || '更新失败，可重试';
        s.messageKind = 'error';
        return s;
      }
      s.phase = 'ready';
      if (t.message) {                    // 携带瞬时提示（已同步/已取消等）
        s.message = t.message;
        s.messageKind = t.messageKind || '';
      }
      return s;
    }

    /** patch==null 或 {reset:true} → 清空瞬时标志；否则合并。
        瞬时态按账号打戳，换号后读取时丢弃（不把 A 的 auth/error 显示给 B）。 */
    function setState(tripId, patch, options) {
      var uid = currentUserId();
      var prev = states[tripId];
      var t = (prev && prev._t) || {};
      if (t._uid && t._uid !== uid) t = {};
      if (!patch || patch.reset) {
        t = Object.assign({}, patch || {});
        delete t.reset;
      } else {
        t = Object.assign({}, t, patch);
      }
      t._uid = uid;
      var meta = storage.getMeta(keyOf(uid, tripId));
      var s = derive(meta, Object.assign({ tripId: tripId }, t));
      s._t = t;
      states[tripId] = s;
      deliver(s, !options || options.broadcast !== false);
      return s;
    }

    function getStatus(tripId) {
      var uid = currentUserId();
      var t = (states[tripId] && states[tripId]._t) || {};
      if (t._uid && t._uid !== uid) t = {};            // 账号已切换 → 丢弃旧账号瞬时态
      var meta = storage.getMeta(keyOf(uid, tripId));
      return derive(meta, Object.assign({ tripId: tripId }, t));
    }

    /* ---------- 版本比对（未变不重复下载；所选附件未变不重新下载） ---------- */
    function decideUpdate(manifest, active) {
      if (!active) return { update: true, reason: 'first' };
      if (manifest.digest !== active.sourceDigest) return { update: true, reason: 'data' };
      var ids = (active.selections && active.selections.attachIds) || [];
      var byId = {};
      (manifest.attachments || []).forEach(function (a) { byId[a.id] = a; });
      for (var i = 0; i < ids.length; i++) {
        var cur = byId[ids[i]];
        if (!cur) return { update: true, reason: 'attach-removed' };   // 云端已删除所选附件
        if (!active.attachKeys || active.attachKeys[ids[i]] !== cur.key) {
          return { update: true, reason: 'attach-changed' };           // 所选附件已修改
        }
      }
      return { update: false, reason: 'same' };
    }

    /** 服务端返回全集，客户端只存用户勾选的部分（结构化数据裁剪 + 附件清单裁剪） */
    function projectData(data, selections) {
      if (!data) return null;
      var s = selections || {};
      var out = { trip: data.trip };
      // 离线记账元数据始终保留（与选择无关）
      if (data.expenseMeta) out.expenseMeta = data.expenseMeta;
      if (s.itinerary !== false) out.days = data.days || [];
      function metadataOnly(rows, field) {
        return (rows || []).map(function (row) {
          var copy = Object.assign({}, row);
          delete copy[field];
          return copy;
        });
      }
      if (s.bookings) out.bookings = metadataOnly(data.bookings, 'attachmentUrl');
      if (s.packing) out.packing = data.packing || [];
      if (s.weather) out.weather = data.weather || null;
      if (s.vouchers) out.vouchers = metadataOnly(data.vouchers, 'attachmentUrl');
      if (s.documents) out.documents = metadataOnly(data.documents, 'url');
      var attIds = {};
      (s.attachIds || []).forEach(function (id) { attIds[id] = 1; });
      out.attachments = metadataOnly((data.attachments || []).filter(function (a) { return attIds[a.id]; }), 'url');
      return out;
    }

    function selectionsFit(s) {
      if (!s) return false;
      return !!(s.itinerary || s.bookings || s.packing || s.weather || s.vouchers ||
        s.documents || (s.attachIds && s.attachIds.length));
    }

    function selectedAttachIds(selections, attachments) {
      var chosen = (selections && selections.attachIds) || [];
      var have = {};
      (attachments || []).forEach(function (a) { have[a.id] = a; });
      return chosen.filter(function (id) { return have[id]; });
    }

    /* ---------- 检查云端版本 ---------- */
    function checkVersion(tripId, opts) {
      opts = opts || {};
      var userId = currentUserId();
      var key = keyOf(userId, tripId);

      if (inFlight[tripId]) return inFlight[tripId];

      var session = captureSession(userId);
      var p = ready.then(function () { return withLock(tripId, async function () {
        assertSession(session);
        await storage.refreshMeta(key);
        if (!opts.force && opts.auto) {
          var last = 0;
          try { last = Number(global.localStorage.getItem(LS.lastCheck + tripId) || 0); } catch (e) {}
          if (now() - last < CHECK_MIN_MS) return getStatus(tripId);
        }
        try { global.localStorage.setItem(LS.lastCheck + tripId, String(now())); } catch (e) {}

        if (!isOnline()) { setState(tripId, { reset: true }); return getStatus(tripId); }

        var manifest;
        try {
          manifest = await apiGet('/trips/' + tripId + '/offline/manifest');
        } catch (e) {
          var k = errKind(e);
          if (!sessionCurrent(session) && !(e.status === 401 && currentUserId() === 'anon')) return getStatus(tripId);
          if (e.status === 401) {
            setState(tripId, { reset: true, auth: true, message: '登录已过期，请重新登录后再同步' });
          } else if (e.status === 404 || e.status === 403) {
            await storage.clearTrip(key);                    // 行程已删除 / 权限被撤销
            setState(tripId, { reset: true, gone: true });
          } else {
            // 网络或服务不可达：不当作登录问题，也不动本机包
            setState(tripId, { reset: true, phase: storage.getMeta(key)?.active ? 'offline' : 'idle',
              message: '暂时无法核验云端，显示最后同步的本机副本', messageKind: 'warn' });
          }
          return getStatus(tripId);
        }
        assertSession(session);
        await storage.refreshMeta(key);
        var latest = storage.getMeta(key);
        if (!latest || !latest.active) {
          // 未保存：只记录检查时间；首次下载必须用户点击（绝不自动下载）
          setState(tripId, { reset: true });
          return getStatus(tripId);
        }
        var decision = decideUpdate(manifest, latest.active);
        if (!decision.update) {
          if (latest.pendingUpdate || latest.lastError) {
            await storage.patchMeta(key, { pendingUpdate: false, lastError: null }, latest,
              function () { assertSession(session); }, storedVersion(latest.active));
          }
          setState(tripId, { reset: true });
          return getStatus(tripId);
        }
        await storage.patchMeta(key, { pendingUpdate: true, lastError: null }, latest,
          function () { assertSession(session); }, storedVersion(latest.active));
        if (opts.auto && !opts.noAutoDownload) {
          // _fromCheck：本条 inFlight 就是当前检查本身，绕过下载的单飞守卫避免自我等待
          return downloadPack(tripId, latest.active.selections,
            { mode: 'update', _fromCheck: true, _heldLock: true });
        }
        setState(tripId, { reset: true });                  // derive 读 meta.pendingUpdate → 'update'
        return getStatus(tripId);
      }); }).catch(function (e) {
        if (e && (e.busy || e.sessionChanged)) return getStatus(tripId);
        throw e;
      });
      inFlight[tripId] = p.then(function (r) { delete inFlight[tripId]; return r; },
        function (e) { delete inFlight[tripId]; throw e; });
      return inFlight[tripId];
    }

    /** 防抖 + 限频的自动检查（内容修改 / 事件合并入口） */
    function scheduleCheck(tripId, opts) {
      if (checkTimers[tripId]) return;
      checkTimers[tripId] = setTimeout(function () {
        delete checkTimers[tripId];
        checkVersion(tripId, Object.assign({ auto: true }, opts || {})).catch(function () {});
      }, CHECK_DEBOUNCE_MS);
    }

    /* ---------- 下载：一致性循环 → 暂存 → 校验 → 原子切换 ---------- */
    function downloadPack(tripId, selections, opts) {
      opts = opts || {};
      var mode = opts.mode || 'first';
      var userId = currentUserId();
      var key = keyOf(userId, tripId);
      var session = captureSession(userId);

      if (inFlight[tripId] && !opts._fromCheck) return inFlight[tripId];
      if (!selectionsFit(selections)) {
        setState(tripId, { reset: true, phase: 'error',
          message: '请至少选择一项要保存的内容', messageKind: 'warn',
          firstDownload: !storage.getMeta(key) || !storage.getMeta(key).active });
        return Promise.resolve(getStatus(tripId));
      }

      var p = ready.then(function () {
        // 多标签页互斥：拿不到锁（另一标签页下载中）→ 不重复下载，由广播更新 UI
        var run = opts._heldLock ? runDownload() : withLock(tripId, runDownload);
        return run.catch(function (e) {
          if (e && (e.busy || e.sessionChanged)) return getStatus(tripId);
          throw e;
        });
      });

      async function runDownload() {
        assertSession(session);
        await storage.refreshMeta(key);
        assertSession(session);
        var dl = { cancelled: false, userId: userId };
        downloads[tripId] = dl;
        var prev = storage.getMeta(key);
        var prevActive = prev && prev.active;
        var version = prevActive ? prevActive.version + 1 : 1;
        var storageVersion = 'stage-' + now() + '-' + Math.random().toString(36).slice(2);
        var previousStorageVersion = prevActive ? (prevActive.storageVersion || prevActive.version) : 0;

        setState(tripId, { reset: true, phase: mode === 'first' ? 'downloading' : 'updating',
          progress: { label: '准备中…', done: 0, total: 4, pct: 5 } });

        function cancelled() {
          assertSession(session);
          if (dl.cancelled) { var e = new Error('已取消'); e.cancelled = true; throw e; }
        }
        function progress(label, pct) {
          cancelled();
          setState(tripId, { phase: mode === 'first' ? 'downloading' : 'updating',
            progress: { label: label, done: 0, total: 4, pct: pct } });
        }

        try {
          if (!isOnline()) { var ne = new Error('网络不可用'); ne.kind = 'network'; throw ne; }

          var manifest = null, snapshot = null, round = 0;
          for (;;) {
            cancelled();
            progress('检查云端版本…', 8);
            manifest = await apiGet('/trips/' + tripId + '/offline/manifest');
            cancelled();
            progress('获取数据快照…', 25);
            try {
              snapshot = await apiGet('/trips/' + tripId +
                '/offline/snapshot?expected=' + encodeURIComponent(manifest.digest));
            } catch (e) {
              if (e.status === 409 && ++round < MAX_ROUNDS) continue;   // 云端已变 → 整轮重查
              if (e.status === 409) throw changedErr();
              throw e;
            }
            if (snapshot.digest !== manifest.digest) {
              if (++round < MAX_ROUNDS) continue;
              throw changedErr();
            }

            /* 所选附件：未变的从上一个完整包复用（不走网络），新/变的下载并校验大小 */
            var attList = (snapshot.data && snapshot.data.attachments) || [];
            var wanted = selectedAttachIds(selections, attList);
            var attachRecs = [], reused = 0;
            for (var i = 0; i < wanted.length; i++) {
              cancelled();
              var att = null;
              for (var j = 0; j < attList.length; j++) if (attList[j].id === wanted[i]) { att = attList[j]; break; }
              progress('下载附件 ' + (i + 1) + '/' + wanted.length + '：' + att.name,
                30 + Math.round((i / Math.max(1, wanted.length)) * 50));
              var rec = null;
              if (prevActive && prevActive.attachKeys && prevActive.attachKeys[att.id] === att.key) {
                var old = await storage.getAttach(key, previousStorageVersion, att.id);
                if (old && old.blob) { rec = { id: att.id, key: att.key, size: old.size, blob: old.blob }; reused++; }
              }
              if (!rec) {
                var got;
                try { got = await fetchFile(att.url); }
                catch (fe) {
                  if (fe.status === 401 || fe.status === 403) { fe.kind = 'auth'; throw fe; }
                  var fe2 = new Error('附件下载失败：' + att.name); fe2.fileId = att.id; throw fe2;
                }
                if (att.size != null && typeof got.size === 'number' && got.size !== att.size) {
                  var me = new Error('附件校验失败（大小不一致）：' + att.name);
                  me.mismatchId = att.id; throw me;
                }
                rec = { id: att.id, key: att.key, size: got.size, blob: got.blob };
              }
              attachRecs.push(rec);
            }

            /* 复检：附件下载期间云端是否又变化（digest 或所选附件键） */
            cancelled();
            progress('复检云端版本…', 90);
            var manifest2 = await apiGet('/trips/' + tripId + '/offline/manifest');
            var same = manifest2.digest === snapshot.digest;
            if (same) {
              var nowByKey = {};
              (manifest2.attachments || []).forEach(function (a) { nowByKey[a.id] = a.key; });
              var snapByKey = {};
              attList.forEach(function (a) { snapByKey[a.id] = a.key; });
              var union = {};
              Object.keys(snapByKey).forEach(function (id) { union[id] = 1; });
              ((selections && selections.attachIds) || []).forEach(function (id) { union[id] = 1; });
              Object.keys(union).forEach(function (id) {
                var inSel = ((selections && selections.attachIds) || []).indexOf(id) >= 0;
                if (!inSel) return;
                if (snapByKey[id] !== nowByKey[id]) same = false;   // 新增/修改/删除都算变化
              });
            }
            if (!same) {
              if (++round < MAX_ROUNDS) continue;
              throw changedErr();
            }

            /* 投影（按勾选裁剪）→ 暂存写入 → 回读校验 → 原子切换 */
            var reconciled = Object.assign({}, selections, { attachIds: wanted }); // 云端已删的从选择中移除
            var projected = projectData(snapshot.data, reconciled);
            var attachKeys = {};
            attachRecs.forEach(function (r) { attachKeys[r.id] = r.key; });
            progress('写入本机…', 95);
            await storage.writeStaging(key, storageVersion, {
              format: FORMAT, tripId: tripId, digest: snapshot.digest, payload: projected,
            }, attachRecs);
            cancelled();
            var stored = await storage.getData(key, storageVersion);
            if (!stored || stored.digest !== snapshot.digest || !stored.payload) {
              throw new Error('本机写入校验失败（存储可能被浏览器清理），请重试');
            }
            var storedAtt = await storage.listAttaches(key, storageVersion);
            if (storedAtt.length !== attachRecs.length) {
              throw new Error('附件写入校验失败（数量不一致）：期望 ' + attachRecs.length +
                '，实得 ' + storedAtt.length + '，版本 ' + version);
            }
            var nextMeta = {
              key: key, userId: userId, tripId: tripId, format: FORMAT,
              active: {
                version: version, storageVersion: storageVersion, sourceDigest: snapshot.digest,
                dataBytes: manifest.dataBytes, lastSyncAt: now(),
                selections: reconciled, attachKeys: attachKeys,
                reusedCount: reused, attCount: attachRecs.length,
              },
              pendingUpdate: false, lastError: null,
            };
            cancelled();
            await storage.activate(key, nextMeta, previousStorageVersion, function () { cancelled(); });
            break;
          }

          delete downloads[tripId];
          setState(tripId, { reset: true,
            message: mode === 'first' ? '已保存，可离线使用' : '已同步到最新', messageKind: 'ok' });
          return getStatus(tripId);
        } catch (e) {
          delete downloads[tripId];
          var k = errKind(e);
          await storage.abortStaging(key, storageVersion); // 仅清理本任务独立暂存，绝不删除活动包

          if (e.sessionChanged || !sessionCurrent(session)) return getStatus(tripId);

          if (k === 'cancelled') {
            setState(tripId, { reset: true, message: '已取消下载', messageKind: 'warn' });
            return getStatus(tripId);
          }
          if (k === 'auth') {
            setState(tripId, { reset: true, phase: 'auth',
              message: '登录已过期或无权访问该行程，未保存任何更改', messageKind: 'error' });
            return getStatus(tripId);
          }
          if (k === 'gone') {
            // 下载期间确认行程已删除/权限被撤销 → 清理本机包（与检查路径一致）
            await storage.clearTrip(key);
            setState(tripId, { reset: true, gone: true });
            return getStatus(tripId);
          }
          var msg = e.message || '下载失败，请重试';
          if (k === 'quota') msg = '本机存储空间不足，已保留上一份完整离线包';
          else if (k === 'network') msg = '网络中断，已保留上一份完整离线包';
          else if (k === 'changed') msg = e.message;
          if (prevActive) {
            // 更新失败：持久记录（刷新后仍显示「更新失败，可重试」），旧包不动
            await storage.patchMeta(key, { lastError: { message: msg, at: now(), first: false } }, prev,
              function () { assertSession(session); }, previousStorageVersion).catch(function () {});
            if (!sessionCurrent(session)) return getStatus(tripId);
            setState(tripId, { reset: true, phase: 'error', message: msg, messageKind: 'error' });
          } else {
            // 首次下载失败：持久记录且绝不进入 ready
            await storage.patchMeta(key, { lastError: { message: msg, at: now(), first: true } },
              { key: key, userId: userId, tripId: tripId, format: FORMAT, active: null, pendingUpdate: false },
              function () { assertSession(session); }, 0).catch(function () {});
            if (!sessionCurrent(session)) return getStatus(tripId);
            setState(tripId, { reset: true, phase: 'error', firstDownload: true,
              message: msg + '（尚未保存，可重试）', messageKind: 'error' });
          }
          return getStatus(tripId);
        }
      }

      inFlight[tripId] = p.then(function (r) { delete inFlight[tripId]; return r; },
        function (e) { delete inFlight[tripId]; throw e; });
      return inFlight[tripId];
    }

    function changedErr() {
      var e = new Error('云端内容持续变化，请稍后重试');
      e.kind = 'changed';
      return e;
    }

    function cancelDownload(tripId) {
      var dl = downloads[tripId];
      if (dl) dl.cancelled = true;
    }

    function accountEpoch(userId) {
      try { return global.localStorage.getItem('travelos.offline.epoch.' + userId) || ''; } catch (_) { return ''; }
    }
    function captureSession(userId) { return { userId: userId, epoch: accountEpoch(userId) }; }
    function sessionCurrent(session) {
      return session.userId !== 'anon' && currentUserId() === session.userId && accountEpoch(session.userId) === session.epoch;
    }
    function assertSession(session) {
      if (!sessionCurrent(session)) { var e = new Error('账号已变更，已停止离线同步'); e.sessionChanged = true; throw e; }
    }
    function invalidateAccount(userId) {
      Object.keys(downloads).forEach(function (id) {
        if (downloads[id].userId === userId) downloads[id].cancelled = true;
      });
      Object.keys(checkTimers).forEach(function (id) { clearTimeout(checkTimers[id]); delete checkTimers[id]; });
      Object.keys(syncTimers || {}).forEach(function (id) { clearTimeout(syncTimers[id]); delete syncTimers[id]; });
      Object.keys(syncPhase || {}).forEach(function (id) { delete syncPhase[id]; });
      Object.keys(states).forEach(function (id) { delete states[id]; });
    }

    /** 删除本机副本（只动本机 IDB；不碰服务器旅行） */
    function deletePack(tripId) {
      var key = keyOf(currentUserId(), tripId);
      var done = function () {
        delete states[tripId];
        setState(tripId, { reset: true, message: '已删除本机离线包（服务器旅行不受影响）', messageKind: 'ok' });
      };
      return ready.then(function () { return storage.removeSnapshot(key); }).then(done);
    }

    /* ============================================================
     * 离线修改队列（回网同步第一阶段）
     *  - 修改即队列：saveLocalEdit 单事务写入 pending（写失败不显示成功、不破坏离线包）；
     *  - 展示 = 服务器快照 + 待同步叠加（applyPending），绝不把本地修改冒充已同步快照；
     *  - 同步：单执行者（复用 withLock：Web Locks / 租约，覆盖执行者退出与锁失效），
     *    按 seq 顺序提交；同目标冲突后阻断其后续操作，互不依赖的目标继续；
     *  - 幂等：已发送结果未知的操作保持原 opId 与原始内容（只改状态字段），服务端去重；
     *  - 账号世代：每个异步边界 assertSession，旧账号的迟到回调不能写入新账号状态。
     * ============================================================ */
    var syncInFlight = {};    // tripId -> Promise（同行程同步单飞）
    var syncPhase = {};       // tripId -> {phase,message,at}（本标签页内存态）
    var syncTimers = {};      // tripId -> 退避重试定时器（页面关闭即停，不承诺后台同步）
    var syncDoneTimers = {};  // tripId -> 「完成」横幅自动回落定时器
    var syncSubs = [];        // 同步状态订阅者

    function subscribeSync(fn) {
      syncSubs.push(fn);
      return function () { var i = syncSubs.indexOf(fn); if (i >= 0) syncSubs.splice(i, 1); };
    }
    function countOps(ops) {
      var c = { pending: 0, inflight: 0, conflict: 0, failed: 0, blocked: 0, total: 0 };
      (ops || []).forEach(function (o) {
        c.total++;
        if (c[o.status] != null) c[o.status]++;
      });
      return c;
    }
    function setSyncPhase(tripId, phase, message) {
      syncPhase[tripId] = phase ? { phase: phase, message: message || '', at: now() } : null;
      // 「同步完成」是瞬时态：5s 后自动回落到空闲（避免一直挂着完成横幅）
      if (phase === 'done') {
        if (syncDoneTimers[tripId]) clearTimeout(syncDoneTimers[tripId]);
        syncDoneTimers[tripId] = setTimeout(function () {
          delete syncDoneTimers[tripId];
          if (syncPhase[tripId] && syncPhase[tripId].phase === 'done') {
            syncPhase[tripId] = null;
            notifySync(tripId);
          }
        }, 5000);
      }
      notifySync(tripId);
    }
    function notifySync(tripId, opts) {
      syncStatus(tripId).then(function (s) {
        syncSubs.forEach(function (fn) { try { fn(s); } catch (e) {} });
        if ((!opts || opts.broadcast !== false) && deps.emitSync) {
          try { deps.emitSync(s); } catch (e) {}
        }
      }).catch(function () {});
    }
    /** 同步状态（异步读队列 → UI 以重读为准，跨标签也总是最新）。 */
    async function syncStatus(tripId) {
      await ready;
      var uid = currentUserId();
      var ops = await storage.listOps(keyOf(uid, tripId));
      var counts = countOps(ops);
      var mem = syncPhase[tripId];
      var phase = (mem && mem.phase) || 'idle';
      if (!mem) {                       // 页面重载后由队列推导
        if (counts.inflight) phase = 'retry-wait';
        else if (counts.conflict || counts.failed || counts.blocked) phase = 'attention';
        else if (counts.pending) phase = 'waiting';
      }
      var autoRetryable = ops.filter(function (o) {
        return (o.status === 'pending' || o.status === 'inflight') && (o.attempts || 0) < SYNC_MAX_AUTO;
      }).length;
      return {
        tripId: tripId, userId: uid, epoch: accountEpoch(uid), phase: phase,
        message: (mem && mem.message) || '',
        counts: counts, total: ops.length, autoRetryable: autoRetryable,
      };
    }
    /** 远端（其它标签页）同步状态：只更新本地展示，不回播（防广播循环）。 */
    function notifyRemoteSync(m) {
      syncPhase[m.tripId] = m.phase
        ? { phase: m.phase, message: m.message || '', at: now() } : null;
      notifySync(m.tripId, { broadcast: false });
    }
    function scheduleSyncRetry(tripId, delay) {
      if (syncTimers[tripId]) { clearTimeout(syncTimers[tripId]); delete syncTimers[tripId]; }
      syncTimers[tripId] = setTimeout(function () {
        delete syncTimers[tripId];
        syncPending(tripId, {}).catch(function () {});
      }, Math.max(1000, delay || SYNC_BACKOFF_BASE));
    }
    function networkMsg(e) {
      if (!e) return '网络异常，结果待确认';
      if (e.name === 'AbortError' || /abort/i.test(e.message || '')) return '请求超时，结果待确认，将按原内容安全重试';
      if (e.kind === 'network') return '网络中断，已保留修改，稍后自动重试';
      return (e.message || '同步失败，稍后重试').slice(0, 160);
    }
    function attentionMsg(c) {
      var parts = [];
      if (c.conflict) parts.push('冲突 ' + c.conflict);
      if (c.failed) parts.push('失败 ' + c.failed);
      if (c.blocked) parts.push('无法应用 ' + c.blocked);
      return parts.join(' · ') + '，请在「修改明细」中处理';
    }

    /**
     * 同步待同步队列（单执行者、按 seq 顺序、单操作单请求）。
     * opts.manual：用户点击「立即同步」→ 跳过退避窗口与自动重试上限。
     */
    function syncPending(tripId, opts) {
      opts = opts || {};
      if (syncInFlight[tripId]) return syncInFlight[tripId];
      var userId = currentUserId();
      var session = captureSession(userId);
      var key = keyOf(userId, tripId);

      var p = ready.then(function () { return withLock(tripId, async function () {
        assertSession(session);
        // 持锁 ⇒ 前一执行者已退出 ⇒「结果未知」的操作按原内容安全重发（服务端幂等保证单次效果）
        await storage.recoverInflight(key);
        assertSession(session);
        var ops = await storage.listOps(key);
        var counts0 = countOps(ops);
        if (!counts0.total) { setSyncPhase(tripId, null); return syncStatus(tripId); }
        if (!isOnline()) { setSyncPhase(tripId, 'offline', '离线中，联网后自动同步'); return syncStatus(tripId); }

        setSyncPhase(tripId, 'syncing', '正在同步…');
        var blocked = {};   // targetId → 已出现未解决冲突，阻断其后续操作
        var stop = null;
        var applied = 0;
        var heldDays = {};  // dayId → 本轮获取的编辑锁（结束时释放，不长期占用）

        /** 地点修改复用天级编辑锁：拿不到（他人持锁）→ 该天操作保留待同步并提示稍后重试。 */
        async function acquireDayLock(dayId) {
          if (heldDays[dayId] === true) return true;
          if (heldDays[dayId] === 'busy') return false;
          try {
            await apiPost('/trips/' + tripId + '/days/' + dayId + '/edit-lock', {});
            heldDays[dayId] = true;
            return true;
          } catch (e) {
            if (e && (e.status === 409 || e.status === 423)) { heldDays[dayId] = 'busy'; return false; }
            throw e;                       // 网络等错误按网络路径处理
          }
        }
        // A denied day lock can mean either a missing day or loss of trip access.
        async function accessLost() {
          try {
            await apiGet('/trips/' + tripId + '/offline/manifest');
          } catch (error) {
            if (error.status === 403 || error.status === 404) return true;
            throw error;
          }
          return false;
        }
        async function clearRevokedTrip() {
          assertSession(session);
          var remaining = countOps(await storage.listOps(key)).total;
          await storage.clearTrip(key);
          assertSession(session);
          var message = '行程已删除或访问权限被撤销：' + remaining + ' 条未同步修改无法提交，本机数据已清理';
          setState(tripId, { reset: true, gone: true, message: message });
          setSyncPhase(tripId, 'gone', message);
          stop = 'gone';
        }
        async function releaseHeldDays() {
          for (var d in heldDays) {
            if (heldDays[d] !== true) continue;
            try { await apiDelete('/trips/' + tripId + '/days/' + d + '/edit-lock'); } catch (e) {}
          }
        }

        for (var i = 0; i < ops.length; i++) {
          var op = ops[i];
          assertSession(session);
          if (op.status === 'failed' || op.status === 'blocked') continue;
          if (op.status === 'conflict') { blocked[op.targetId] = true; continue; }
          if (blocked[op.targetId]) continue;                       // 依赖阻断（同目标）
          var attempts = op.attempts || 0;
          if (op.status === 'pending' && !opts.manual) {
            if (attempts >= SYNC_MAX_AUTO) continue;                // 自动重试上限 → 仅手动
            if (op.nextAt && op.nextAt > now()) continue;           // 退避窗口
          }
          // 地点修改：先持天级编辑锁（复用既有锁语义；他人持锁 → 保留+稍后重试）
          if (op.type === OP_PLACE && op.tripDayId) {
            var lockOk;
            try {
              lockOk = await acquireDayLock(op.tripDayId);
            } catch (e) {
              if (e.status === 403 || e.status === 404) {
                var lost = null;
                try { lost = await accessLost(); } catch (probeError) { e = probeError; }
                if (lost === true) { await clearRevokedTrip(); break; }
                if (lost === false) {
                  assertSession(session);
                  await storage.updateOp(key, op.opId, { status: 'failed', nextAt: 0,
                    lastError: '该行程日不存在或没有编辑权限，请核对后重试' });
                  continue;
                }
              }
              if (e.status === 401) {
                setSyncPhase(tripId, 'auth-paused', '登录已过期，请重新登录后继续同步');
                stop = 'auth'; break;
              }
              if (!sessionCurrent(session)) { setSyncPhase(tripId, null); return syncStatus(tripId); }
              await storage.updateOp(key, op.opId, { status: 'inflight', attempts: attempts + 1,
                nextAt: now() + syncBackoff(attempts), lastError: networkMsg(e) });
              stop = 'network'; break;
            }
            assertSession(session);
            if (!lockOk) {
              await storage.updateOp(key, op.opId, { status: 'pending', attempts: attempts + 1,
                nextAt: now() + syncBackoff(attempts),
                lastError: '该天正被其他成员编辑，稍后自动重试' });
              continue;
            }
          }
          // 先落盘 inflight 再发送：执行者中途退出 → 下次持锁恢复，按原 opId/原内容重发
          op = await storage.updateOp(key, op.opId, {
            status: 'inflight', sentAt: now(), lastError: null, nextAt: 0,
          });
          if (!op) continue;                    // 其他标签页已处理该操作
          assertSession(session);

          var res = null;
          try {
            res = await apiPost('/trips/' + tripId + '/offline/ops', {
              opId: op.opId, type: op.type, targetId: op.targetId,
              fields: op.fields, base: op.base,
            });
          } catch (e) {
            var st = e && e.status;
            // 401 优先于 session 判定：apiFetch 收到 401 会同步清登录态（轮换世代），
            // 若先判 session 会把操作留在 inflight 而失去「暂停可恢复」语义。
            // 写入用本函数捕获的 key（旧账号），登录过期 ≠ 放弃本机修改。
            if (st === 401) {
              await storage.updateOp(key, op.opId, { status: 'pending', nextAt: 0, lastError: null });
              setSyncPhase(tripId, 'auth-paused', '登录已过期，同步已暂停（同账号重新登录后恢复）');
              stop = 'auth'; break;
            }
            if (!sessionCurrent(session)) { setSyncPhase(tripId, null); return syncStatus(tripId); }
            if (st === 404 || (st === 403 && await accessLost().catch(function () { return false; }))) {
              await clearRevokedTrip(); break;
            }
            if (st === 403) {
              await storage.updateOp(key, op.opId, { status: 'failed',
                lastError: '当前角色没有修改权限', nextAt: 0 });
              continue;
            }
            if (st === 409) {   // 服务端并发提交保护：本操作未生效 → 退避重试
              await storage.updateOp(key, op.opId, { status: 'pending', attempts: attempts + 1,
                nextAt: now() + syncBackoff(attempts), lastError: e.message || '并发提交，请重试' });
              continue;
            }
            if (st === 400) {   // 业务校验失败：终态，等待用户修改或放弃（不自动重试）
              await storage.updateOp(key, op.opId, { status: 'failed',
                lastError: e.message || '校验失败', nextAt: 0 });
              continue;
            }
            // 网络 / 超时 / 5xx：结果未知 → 保持 inflight（原 opId 原内容）+ 退避；本轮停止
            await storage.updateOp(key, op.opId, { status: 'inflight', attempts: attempts + 1,
              nextAt: now() + syncBackoff(attempts), lastError: networkMsg(e) });
            stop = 'network'; break;
          }

          assertSession(session);
          if (!res || typeof res !== 'object') {
            await storage.updateOp(key, op.opId, { status: 'inflight', attempts: attempts + 1,
              nextAt: now() + syncBackoff(attempts), lastError: '响应异常，结果待确认，将按原内容安全重试' });
            stop = 'network'; break;
          }
          if (res.status === 'applied' || res.status === 'already') {
            // 成功以服务端确认与权威结果为准：同事务回填快照并移除操作
            var authority = res.result || {};
            await storage.commitOpSuccess(key, op, function (payload) {
              applyResultToPayload(payload, op, authority);
            });
            applied++;
          } else if (res.status === 'conflict') {
            await storage.updateOp(key, op.opId, { status: 'conflict',
              conflict: res.conflicts || [], server: res.server || null, lastError: null, nextAt: 0 });
            blocked[op.targetId] = true;
          } else if (res.status === 'target_missing') {
            await storage.updateOp(key, op.opId, { status: 'blocked',
              lastError: '目标记录已删除，无法应用（不会自动重建）', nextAt: 0 });
          } else if (res.status === 'lock_held') {
            await storage.updateOp(key, op.opId, { status: 'pending', attempts: attempts + 1,
              nextAt: now() + syncBackoff(attempts), lastError: res.message || '编辑锁被占用，稍后重试' });
          } else {
            await storage.updateOp(key, op.opId, { status: 'pending', attempts: attempts + 1,
              nextAt: now() + syncBackoff(attempts), lastError: '未知响应，稍后重试' });
          }
        }

        assertSession(session);
        var finalOps = await storage.listOps(key);
        var c = countOps(finalOps);
        await releaseHeldDays();               // 本轮获取的编辑锁用完即还（不长期占用）
        assertSession(session);
        if (stop === 'auth' || stop === 'gone') return syncStatus(tripId);

        // 只要还有「可自动重试」的操作就安排下一次退避触发（含网络中断与混合状态）
        var soonest = Infinity;
        finalOps.forEach(function (o) {
          if ((o.status === 'pending' || o.status === 'inflight') && (o.attempts || 0) < SYNC_MAX_AUTO) {
            var t = o.nextAt || 0;
            if (t < soonest) soonest = t;
          }
        });

        if (c.total === 0) {
          setSyncPhase(tripId, 'done', applied > 0 ? '同步完成（' + applied + ' 项）' : '已是最新');
          // 自己的修改已改变云端内容 → 顺带刷新离线包（force 越过检查限频）
          scheduleCheck(tripId, { auto: true, force: true });
        } else if (c.conflict > 0 || c.failed > 0 || c.blocked > 0) {
          setSyncPhase(tripId, 'attention', attentionMsg(c));
          if (soonest !== Infinity) scheduleSyncRetry(tripId, soonest - now());
        } else if (stop === 'network') {
          setSyncPhase(tripId, 'retry-wait', '网络中断，已保留修改，稍后自动重试');
          if (soonest !== Infinity) scheduleSyncRetry(tripId, soonest - now());
        } else if (soonest !== Infinity) {
          var canAuto = finalOps.some(function (o) {
            return (o.status === 'pending' || o.status === 'inflight') && (o.attempts || 0) < SYNC_MAX_AUTO;
          });
          if (canAuto) {
            setSyncPhase(tripId, 'retry-wait', '部分操作等待自动重试');
            scheduleSyncRetry(tripId, soonest - now());
          } else {
            setSyncPhase(tripId, 'attention', '已达自动重试上限，请手动重试');
          }
        } else {
          setSyncPhase(tripId, 'attention', '已达自动重试上限，请手动重试');
        }
        return syncStatus(tripId);
      }); }).catch(function (e) {
        if (e && e.busy) { setSyncPhase(tripId, 'busy', '另一标签页正在同步'); return syncStatus(tripId); }
        if (e && e.sessionChanged) { setSyncPhase(tripId, null); return syncStatus(tripId); }
        throw e;
      });
      syncInFlight[tripId] = p.then(function (r) { delete syncInFlight[tripId]; return r; },
        function (e) { delete syncInFlight[tripId]; throw e; });
      return syncInFlight[tripId];
    }

    /* ---------- 本地修改的保存 / 放弃 / 冲突处理 ---------- */

    function findTarget(payload, type, targetId) {
      if (!payload) return null;
      var i, j, list;
      if (type === OP_PLACE) {
        list = payload.days || [];
        for (i = 0; i < list.length; i++) {
          var ps = list[i].places || [];
          for (j = 0; j < ps.length; j++) if (ps[j].id === targetId) return ps[j];
        }
        return null;
      }
      if (type === OP_PACKING) {
        list = payload.packing || [];
        for (i = 0; i < list.length; i++) {
          var items = list[i].items || [];
          for (j = 0; j < items.length; j++) if (items[j].id === targetId) return items[j];
        }
        return null;
      }
      return null;
    }
    function effValue(v) { return (v === undefined || v === '') ? null : v; }
    /** 字段级等值（与服务端 normalize 口径一致：时间按时间戳、notes 去空白、布尔宽松）。 */
    function valueEq(field, a, b) {
      var na = effValue(a), nb = effValue(b);
      if (field === 'isPacked') return !!na === !!nb;
      if (na === null || nb === null) return na === nb;
      if (field === 'startTime' || field === 'endTime') {
        var ta = Date.parse(na), tb = Date.parse(nb);       // ISO 形态可能差毫秒段（.000Z vs Z）
        if (!isNaN(ta) && !isNaN(tb)) return ta === tb;
        return String(na) === String(nb);
      }
      if (typeof na === 'string' && typeof nb === 'string') {
        return field === 'notes' ? na.trim() === nb.trim() : na === nb;
      }
      return na === nb;
    }

    /**
     * 保存一条本地修改（勾选 / 地点时间备注）。
     * 修改即队列：单事务写入 pending —— 写入失败会抛错（UI 不显示成功），离线包本体不受影响。
     */
    async function saveLocalEdit(tripId, edit) {
      await ready;
      var uid = currentUserId();
      var session = captureSession(uid);
      assertSession(session);
      var key = keyOf(uid, tripId);
      var meta = storage.getMeta(key);
      if (!meta || !meta.active) {
        var e1 = new Error('离线包不存在，请先保存离线出行包'); e1.kind = 'nopack'; throw e1;
      }
      if (!edit || !edit.type || !edit.targetId || !edit.fields
          || !Object.keys(edit.fields).length) {
        var e2 = new Error('缺少修改内容'); e2.kind = 'badedit'; throw e2;
      }
      var allowed = edit.type === OP_PLACE ? ['startTime', 'endTime', 'notes']
        : edit.type === OP_PACKING ? ['isPacked'] : [];
      var fields = {};
      Object.keys(edit.fields).forEach(function (f) {
        if (allowed.indexOf(f) >= 0) fields[f] = edit.fields[f];
      });
      if (!Object.keys(fields).length) {
        var e3 = new Error('该内容不支持离线修改（第一版仅支持打包勾选与地点时间/备注）');
        e3.kind = 'badedit'; throw e3;
      }

      var rec = await storage.getData(key, storedVersion(meta.active));
      var payload = rec && rec.payload;
      var target = findTarget(payload, edit.type, edit.targetId);
      if (!target) {
        var e4 = new Error('目标记录已不存在（不会自动重建）'); e4.kind = 'target-missing'; throw e4;
      }
      var base = {};
      Object.keys(fields).forEach(function (f) { base[f] = effValue(target[f]); });

      var draft = {
        userId: uid, tripId: tripId, opId: newOpId(), type: edit.type, targetId: edit.targetId,
        tripDayId: edit.type === OP_PLACE ? (target.tripDayId || null) : null,
        fields: fields, base: base, status: 'pending', attempts: 0, nextAt: 0,
        conflict: null, lastError: null, sentAt: null,
        createdAt: now(), updatedAt: now(),
      };
      var saved = await storage.saveOp(key, draft, function (rows) {
        // 合并 / 阻断决策在存储事务内执行（读-改-写原子，跨标签页安全）。
        // 只看同一目标：独立目标互不阻断；同目标冲突阻断后续修改。
        var mine = rows.filter(function (r) {
          return r.targetId === draft.targetId && r.type === draft.type;
        });
        var conflictRow = null, busyRow = null, mergeRow = null, replaceRow = null;
        mine.forEach(function (r) {
          if (r.status === 'conflict') conflictRow = r;
          else if (r.status === 'inflight' || (r.status === 'pending' && r.sentAt != null)) busyRow = r;
          else if (r.status === 'pending' && (r.attempts || 0) === 0) mergeRow = r;
          else if (r.status === 'pending' || r.status === 'failed' || r.status === 'blocked') replaceRow = r;
        });
        if (conflictRow) {
          var ec = new Error('该目标存在未解决冲突，请先在「修改明细」中处理');
          ec.kind = 'conflict-blocked'; throw ec;
        }
        if (busyRow) {
          var eb = new Error('该目标正在同步中，请稍后再修改');
          eb.kind = 'busy-target'; throw eb;
        }
        if (mergeRow) return { mode: 'merge', row: mergeRow };
        if (replaceRow) return { mode: 'replace', row: replaceRow };
        return { mode: 'new' };
      });
      setSyncPhase(tripId, null);       // 新修改 → 状态回到「待同步」
      notifySync(tripId);
      return { opId: saved.opId, mode: saved._mode || 'new' };
    }

    /** 把服务端权威值回填到载荷（仅本次涉及的字段，其余字段不动）。 */
    function applyResultToPayload(payload, op, values) {
      var t = findTarget(payload, op.type, op.targetId);
      if (!t || !values) return;
      Object.keys(op.fields).forEach(function (f) {
        if (Object.prototype.hasOwnProperty.call(values, f)) t[f] = values[f];
      });
    }

    /** 放弃一条本地修改（恢复服务器快照对应显示；确认由 UI 负责）。 */
    async function discardOp(tripId, opId) {
      await ready;
      var session = captureSession(currentUserId());
      assertSession(session);
      await storage.deleteOp(keyOf(currentUserId(), tripId), opId);
      setSyncPhase(tripId, null);
      notifySync(tripId);
    }

    /**
     * 冲突处理：'server'=使用服务器版本（放弃本地，把服务端权威值回填载荷后移除操作）；
     * 'local'=保留本地并以服务器值为新基准明确重新提交（仍走权限/锁/并发校验，无强制覆盖）。
     * 冲突响应未产生任何服务端写入 → 保留原 opId 换基准重提是安全的。
     */
    async function resolveConflict(tripId, opId, action) {
      await ready;
      var session = captureSession(currentUserId());
      assertSession(session);
      var key = keyOf(currentUserId(), tripId);
      var ops = await storage.listOps(key);
      var op = null;
      for (var i = 0; i < ops.length; i++) if (ops[i].opId === opId) op = ops[i];
      if (!op) return syncStatus(tripId);
      if (action === 'server') {
        var serverVals = op.server || {};
        (op.conflict || []).forEach(function (c) {
          if (!Object.prototype.hasOwnProperty.call(serverVals, c.field)) serverVals[c.field] = c.server;
        });
        await storage.commitOpSuccess(key, op, function (payload) {
          applyResultToPayload(payload, op, serverVals);   // 展示回到服务端权威值
        });
      } else {
        var newBase = Object.assign({}, op.base);
        if (op.server) Object.keys(op.server).forEach(function (f) { newBase[f] = op.server[f]; });
        (op.conflict || []).forEach(function (c) { newBase[c.field] = c.server; });
        var rebased = await storage.updateOp(key, opId, {
          base: newBase, status: 'pending', attempts: 0, nextAt: 0,
          conflict: null, server: null, lastError: null,
        });
        if (!rebased) return syncStatus(tripId);
      }
      setSyncPhase(tripId, null);
      notifySync(tripId);
      if (action === 'local') {
        return syncPending(tripId, { manual: true });
      }
      return syncStatus(tripId);
    }

    /** 新快照到达后的本地预校验：目标已删 → blocked；服务器值漂移出 {基准,目标} → 冲突。
     *  冲突行同样复检：云端再变 → 更新三值；云端回到基准/目标 → 解除冲突重新排队。 */
    async function reconcileOps(tripId, payload) {
      await ready;
      if (syncInFlight[tripId]) return;             // 同步进行中不并发改状态（避免覆盖 inflight）
      var session = captureSession(currentUserId());
      assertSession(session);
      var key = keyOf(currentUserId(), tripId);
      var ops = await storage.listOps(key);
      for (var i = 0; i < ops.length; i++) {
        var op = ops[i];
        if (op.status !== 'pending' && op.status !== 'conflict') continue;  // 只校验未落定的本地修改
        if (op.status === 'pending' && op.sentAt != null) continue; // Result unknown: first replay the immutable request.
        var target = findTarget(payload, op.type, op.targetId);
        if (!target) {
          await storage.updateOp(key, op.opId, { status: 'blocked',
            lastError: '目标记录已在云端删除（不会自动重建）', nextAt: 0 });
          continue;
        }
        var conflicts = [];
        Object.keys(op.fields).forEach(function (f) {
          var serverVal = effValue(target[f]);
          if (!valueEq(f, serverVal, op.base[f]) && !valueEq(f, serverVal, op.fields[f])) {
            conflicts.push({ field: f, base: op.base[f], server: serverVal, target: op.fields[f] });
          }
        });
        if (op.status === 'pending') {
          if (conflicts.length) {
            await storage.updateOp(key, op.opId, { status: 'conflict', conflict: conflicts,
              server: null, lastError: null, nextAt: 0 });
          }
        } else if (!conflicts.length) {
          // 云端已回到基准或目标 → 冲突消解，重新排队（提交时仍走完整校验）
          await storage.updateOp(key, op.opId, { status: 'pending', conflict: null,
            server: null, attempts: 0, nextAt: 0, lastError: null });
        } else {
          // 冲突期间云端再变 → 用最新服务器值刷新三值展示
          await storage.updateOp(key, op.opId, { conflict: conflicts, server: null });
        }
      }
    }

    function listPending(tripId) {
      return ready.then(function () {
        return storage.listOps(keyOf(currentUserId(), tripId));
      });
    }

    /** 手动重试：仅 failed（校验/权限类终态）可重置回 pending；conflict/blocked 需在明细中处理。 */
    async function retryOp(tripId, opId) {
      await ready;
      var session = captureSession(currentUserId());
      assertSession(session);
      var key = keyOf(currentUserId(), tripId);
      var ops = await storage.listOps(key);
      var row = null;
      for (var i = 0; i < ops.length; i++) if (ops[i].opId === opId) row = ops[i];
      if (!row || row.status !== 'failed') return syncStatus(tripId);
      var updated = await storage.updateOp(key, opId, { status: 'pending', attempts: 0, nextAt: 0 });
      if (!updated) return syncStatus(tripId);
      notifySync(tripId);
      return syncPending(tripId, { manual: true });
    }

    /** 展示叠加：服务器快照 + 待同步修改（pending/inflight/conflict/failed 显示本地值并标记）。 */
    function applyPending(payload, ops) {
      if (!payload) return { data: null, marks: {} };
      if (!ops || !ops.length) return { data: payload, marks: {} };
      var data;
      try { data = JSON.parse(JSON.stringify(payload)); } catch (e) { return { data: payload, marks: {} }; }
      var marks = {};
      ops.forEach(function (op) {
        if (op.status === 'blocked') return;         // 目标已删：不覆盖（刷新后行也会消失）
        var t = findTarget(data, op.type, op.targetId);
        if (!t) return;
        Object.keys(op.fields).forEach(function (f) {
          t[f] = op.fields[f];                        // 显示本地值（带状态标记，不冒充已同步）
          marks[op.type + ':' + op.targetId + ':' + f] = op.status;
        });
      });
      return { data: data, marks: marks };
    }

    return {
      ready: ready,
      checkVersion: checkVersion,
      scheduleCheck: scheduleCheck,
      downloadPack: downloadPack,
      cancelDownload: cancelDownload,
      invalidateAccount: invalidateAccount,
      deletePack: deletePack,
      getStatus: getStatus,
      subscribe: subscribe,
      decideUpdate: decideUpdate,
      projectData: projectData,
      selectionsFit: selectionsFit,
      selectedAttachIds: selectedAttachIds,
      currentUserId: currentUserId,
      keyOf: keyOf,
      setState: setState,
      _states: states,
      /* 离线修改回网同步（第一阶段） */
      saveLocalEdit: saveLocalEdit,
      listPending: listPending,
      discardOp: discardOp,
      resolveConflict: resolveConflict,
      retryOp: retryOp,
      syncPending: syncPending,
      syncStatus: syncStatus,
      subscribeSync: subscribeSync,
      notifyRemoteSync: notifyRemoteSync,
      reconcileOps: reconcileOps,
      applyPending: applyPending,
      findTarget: findTarget,
      OP_PLACE: OP_PLACE,
      OP_PACKING: OP_PACKING,
      syncBackoff: syncBackoff,
      SYNC_MAX_AUTO: SYNC_MAX_AUTO,
    };
  }

  /* ================= 存储适配器 ================= */
  function idbOpen() {
    if (global.TravelOSOfflineDB) return global.TravelOSOfflineDB.open();
    // 仅供未加载公共管理器的测试/降级环境；正常页面始终走统一入口。
    return new Promise(function (resolve, reject) {
      var req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = function () {
        var db = req.result;
        ['meta', 'data', 'attach', 'pending', 'expense-drafts'].forEach(function (name) {
          if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath: 'key' });
        });
      };
      req.onblocked = function () { reject(new Error('离线数据库升级被其他标签页阻塞，请关闭其他页面后重试')); };
      req.onsuccess = function () {
        req.result.onversionchange = function () { req.result.close(); };
        resolve(req.result);
      };
      req.onerror = function () { reject(req.error); };
    });
  }
  function txDone(t) {
    return new Promise(function (resolve, reject) {
      t.oncomplete = function () { resolve(); };
      t.onerror = function () { reject(t.error); };
      t.onabort = function () { reject(t.error || new Error('aborted')); };
    });
  }
  function reqP(r) {
    return new Promise(function (resolve, reject) {
      r.onsuccess = function () { resolve(r.result); };
      r.onerror = function () { reject(r.error); };
    });
  }
  function dataKey(k, v) { return k + '\u0000d\u0000' + v; }
  function attachKey(k, v, id) { return k + '\u0000a\u0000' + v + '\u0000' + id; }
  /* pending（离线修改队列）：op key = key + '\u0000' + opId；范围只覆盖本行程 */
  function opPrefix(key) { return key + '\u0000'; }
  function opRange(key) { return IDBKeyRange.bound(opPrefix(key), key + '\u0001'); }

  /**
   * IDB 适配器。meta 进程内同步缓存（打开时全量载入），data/attach 异步读写；
   * activate = 单事务「写新 meta + 删旧版本数据/附件」→ 原子切换。
   */
  function makeIdbAdapter() {
    var dbP = null;
    var metaCache = Object.create(null);
    var ready = (async function () {
      var db = await idbOpen();
      dbP = db;
      var all = await reqP(db.transaction(['meta'], 'readonly').objectStore('meta').getAll());
      var obsolete = [];
      (all || []).forEach(function (m) {
        if (m.format !== FORMAT) obsolete.push(m.key); else metaCache[m.key] = m;
      });
      if (obsolete.length) await removeRecords(db, obsolete);
      return db;
    })();
    async function removeRecords(d, keys) {
      var t = d.transaction(['meta', 'data', 'attach', 'pending'], 'readwrite');
      keys.forEach(function (key) {
        t.objectStore('meta').delete(key);
        ['data', 'attach'].forEach(function (name) {
          var prefix = key + '\u0000';
          var cursor = t.objectStore(name).openCursor(IDBKeyRange.bound(prefix, prefix + '\uffff'));
          cursor.onsuccess = function () { var row = cursor.result; if (row) { row.delete(); row.continue(); } };
        });
        var pcur = t.objectStore('pending').openCursor(opRange(key));
        pcur.onsuccess = function () { var row = pcur.result; if (row) { row.delete(); row.continue(); } };
      });
      await txDone(t);
      keys.forEach(function (key) { delete metaCache[key]; });
    }
    function db() { return ready; }
    async function delByPrefix(store, prefix) {
      var d = await db();
      var t = d.transaction([store], 'readwrite');
      var curs = t.objectStore(store).openCursor();
      await new Promise(function (resolve, reject) {
        curs.onsuccess = function () {
          var c = curs.result;
          if (!c) return resolve();
          if (String(c.key).indexOf(prefix) === 0) { c.delete(); deleteFromCache(store, c.key); }
          c.continue();
        };
        curs.onerror = function () { reject(curs.error); };
      });
      await txDone(t);
    }
    function deleteFromCache(store, key) {
      if (store === 'meta') delete metaCache[key];
    }
    return {
      kind: 'idb',
      ready: ready,
      getMeta: function (key) { return metaCache[key] || null; },
      refreshMeta: async function (key) {
        var d = await db();
        var meta = await reqP(d.transaction(['meta'], 'readonly').objectStore('meta').get(key));
        if (meta && meta.format !== FORMAT) { await removeRecords(d, [key]); return null; }
        if (meta) metaCache[key] = meta; else delete metaCache[key];
        return meta || null;
      },
      patchMeta: async function (key, patch, seed, verifySession, expectedVersion) {
        var d = await db(), failure = null, next;
        var t = d.transaction(['meta'], 'readwrite');
        var request = t.objectStore('meta').get(key);
        request.onsuccess = function () {
          try {
            if (verifySession) verifySession();
            var current = request.result;
            var active = current && current.active;
            if ((active ? (active.storageVersion || active.version) : 0) !== expectedVersion) {
              next = current; return;
            }
            next = Object.assign({}, current || seed, patch);
            t.objectStore('meta').put(next);
          } catch (e) { failure = e; t.abort(); }
        };
        await txDone(t).catch(function (e) { throw failure || e; });
        if (next) metaCache[key] = next; else delete metaCache[key];
        return next;
      },
      putMeta: function (meta) {
        metaCache[meta.key] = JSON.parse(JSON.stringify(meta));
        return ready.then(function (d) {
          var t = d.transaction(['meta'], 'readwrite');
          t.objectStore('meta').put(metaCache[meta.key]);
          return txDone(t);
        });
      },
      writeStaging: async function (key, version, dataRec, attachRecs) {
        var d = await db();
        var t = d.transaction(['data', 'attach'], 'readwrite');
        // 注意：记录自带的字段可能与 keyPath 同名（附件的内容键 key），主键必须最后写入取胜
        t.objectStore('data').put(Object.assign({}, dataRec, { key: dataKey(key, version) }));
        attachRecs.forEach(function (r) {
          t.objectStore('attach').put(Object.assign({}, r, { key: attachKey(key, version, r.id) }));
        });
        await txDone(t);                              // 单事务：全成或全不成
      },
      activate: async function (key, nextMeta, oldVersion, verifySession) {
        var d = await db();
        var t = d.transaction(['meta', 'data', 'attach'], 'readwrite');
        var failure = null;
        var current = t.objectStore('meta').get(key);
        current.onsuccess = function () {
          try {
            if (verifySession) verifySession();
            var active = current.result && current.result.active;
            var existingVersion = active ? (active.storageVersion || active.version) : 0;
            if (existingVersion !== oldVersion) {
              var changed = new Error('其他标签页已更新离线包，请重试'); changed.kind = 'changed'; throw changed;
            }
            t.objectStore('meta').put(nextMeta);
            if (oldVersion) {
              t.objectStore('data').delete(dataKey(key, oldVersion));
              var range = IDBKeyRange.bound(attachKey(key, oldVersion, ''), attachKey(key, oldVersion, '\uffff'));
              var cur = t.objectStore('attach').openCursor(range);
              cur.onsuccess = function () { var c = cur.result; if (c) { c.delete(); c.continue(); } };
            }
          } catch (e) { failure = e; t.abort(); }
        };
        await txDone(t).catch(function (e) { throw failure || e; });
        metaCache[key] = JSON.parse(JSON.stringify(nextMeta));   // 事务成功后刷新同步缓存
      },
      abortStaging: async function (key, version) {
        try {
          var d = await db();
          var t = d.transaction(['data', 'attach'], 'readwrite');
          t.objectStore('data').delete(dataKey(key, version));
          var range = IDBKeyRange.bound(attachKey(key, version, ''),
            attachKey(key, version, '\uffff'));
          var cur = t.objectStore('attach').openCursor(range);
          cur.onsuccess = function () { var c = cur.result; if (c) { c.delete(); c.continue(); } };
          await txDone(t);
        } catch (e) { /* 暂存清理失败不阻断（下次下载会覆盖同版本号） */ }
      },
      getData: async function (key, version) {
        var d = await db();
        return reqP(d.transaction(['data'], 'readonly').objectStore('data').get(dataKey(key, version)));
      },
      getAttach: async function (key, version, id) {
        var d = await db();
        return reqP(d.transaction(['attach'], 'readonly').objectStore('attach')
          .get(attachKey(key, version, id)));
      },
      listAttaches: async function (key, version) {
        var d = await db();
        var prefix = attachKey(key, version, '');
        var out = [];
        var t = d.transaction(['attach'], 'readonly');
        var curs = t.objectStore('attach').openCursor();
        await new Promise(function (resolve, reject) {
          curs.onsuccess = function () {
            var c = curs.result;
            if (!c) return resolve();
            if (String(c.key).indexOf(prefix) === 0) out.push(c.value);
            c.continue();
          };
          curs.onerror = function () { reject(curs.error); };
        });
        return out;
      },
      /* ---------- 离线修改待同步队列（pending；账号+行程隔离，seq同事务递增） ---------- */
      listOps: async function (key) {
        var d = await db();
        var out = [];
        var t = d.transaction(['pending'], 'readonly');
        var curs = t.objectStore('pending').openCursor(opRange(key));
        await new Promise(function (resolve, reject) {
          curs.onsuccess = function () {
            var c = curs.result;
            if (!c) return resolve();
            out.push(c.value);
            c.continue();
          };
          curs.onerror = function () { reject(curs.error); };
        });
        out.sort(function (a, b) { return (a.seq || 0) - (b.seq || 0); });
        return out;
      },
      saveOp: function (key, draft, decide) {
        return db().then(function (d) {
          return new Promise(function (resolve, reject) {
            var t = d.transaction(['pending'], 'readwrite');
            var store = t.objectStore('pending');
            var rows = [];
            var failure = null, saved = null;
            var curs = store.openCursor(opRange(key));
            curs.onsuccess = function () {
              var c = curs.result;
              if (c) { rows.push(c.value); c.continue(); return; }
              try {
                var mode = decide(rows) || { mode: 'new' };
                var maxSeq = 0;
                rows.forEach(function (r) { if ((r.seq || 0) > maxSeq) maxSeq = r.seq; });
                if (mode.mode === 'merge') {
                  var old = mode.row;
                  var base = Object.assign({}, old.base);
                  Object.keys(draft.fields).forEach(function (f) {
                    if (!Object.prototype.hasOwnProperty.call(base, f)) base[f] = draft.base[f];
                  });
                  var merged = Object.assign({}, old, {
                    fields: Object.assign({}, old.fields, draft.fields),
                    base: base, status: 'pending', attempts: 0, nextAt: 0,
                    conflict: null, server: null, lastError: null, updatedAt: draft.updatedAt,
                  });
                  store.put(merged);
                  saved = Object.assign({}, merged, { _mode: 'merge' });
                } else {
                  if (mode.mode === 'replace') store.delete(mode.row.key);
                  var fresh = Object.assign({}, draft,
                    { key: opPrefix(key) + draft.opId, seq: maxSeq + 1 });
                  store.put(fresh);
                  saved = Object.assign({}, fresh, { _mode: mode.mode });
                }
              } catch (e) { failure = e; t.abort(); }
            };
            t.oncomplete = function () { resolve(saved); };
            t.onerror = function () { reject(t.error); };
            t.onabort = function () { reject(failure || t.error || new Error('aborted')); };
          });
        });
      },
      updateOp: function (key, opId, patch) {
        return db().then(function (d) {
          return new Promise(function (resolve, reject) {
            var t = d.transaction(['pending'], 'readwrite');
            var store = t.objectStore('pending');
            var k = opPrefix(key) + opId;
            var updated = null;
            var req = store.get(k);
            req.onsuccess = function () {
              var row = req.result;
              if (!row) return;                       // 已被其他标签页处理 → null
              updated = Object.assign({}, row, patch, { key: k });
              store.put(updated);
            };
            t.oncomplete = function () { resolve(updated); };
            t.onerror = function () { reject(t.error); };
            t.onabort = function () { reject(t.error || new Error('aborted')); };
          });
        });
      },
      deleteOp: function (key, opId) {
        return db().then(function (d) {
          return new Promise(function (resolve, reject) {
            var t = d.transaction(['pending'], 'readwrite');
            var store = t.objectStore('pending');
            var k = opPrefix(key) + opId;
            var removed = null;
            var req = store.get(k);
            req.onsuccess = function () {
              removed = req.result || null;
              if (removed) store.delete(k);
            };
            t.oncomplete = function () { resolve(removed); };
            t.onerror = function () { reject(t.error); };
            t.onabort = function () { reject(t.error || new Error('aborted')); };
          });
        });
      },
      /** 孤儿 inflight 回收：持锁执行者发现上一执行者遗留 → 回 pending（同 opId 安全重发）。 */
      recoverInflight: function (key) {
        return db().then(function (d) {
          return new Promise(function (resolve, reject) {
            var t = d.transaction(['pending'], 'readwrite');
            var curs = t.objectStore('pending').openCursor(opRange(key));
            curs.onsuccess = function () {
              var c = curs.result;
              if (!c) return;
              if (c.value.status === 'inflight') {
                c.update(Object.assign({}, c.value, { status: 'pending' }));
              }
              c.continue();
            };
            t.oncomplete = function () { resolve(); };
            t.onerror = function () { reject(t.error); };
            t.onabort = function () { reject(t.error || new Error('aborted')); };
          });
        });
      },
      /**
       * 单事务「删除 op + 用 applyFn 补丁活动数据载荷」：成功落定与展示回填原子完成。
       * applyFn(payload, op) 同步执行（核心层负责按 type/targetId 定位）。
       */
      commitOpSuccess: function (key, op, applyFn) {
        return db().then(function (d) {
          return new Promise(function (resolve, reject) {
            var t = d.transaction(['pending', 'meta', 'data'], 'readwrite');
            var failure = null;
            var metaReq = t.objectStore('meta').get(key);
            metaReq.onsuccess = function () {
              var meta = metaReq.result;
              var active = meta && meta.active;
              var ver = active ? (active.storageVersion || active.version) : 0;
              var dataReq = t.objectStore('data').get(dataKey(key, ver));
              dataReq.onsuccess = function () {
                try {
                  var rec = dataReq.result;
                  if (rec && rec.payload && applyFn) applyFn(rec.payload, op);
                  if (rec) t.objectStore('data').put(rec);
                  t.objectStore('pending').delete(opPrefix(key) + op.opId);
                } catch (e) { failure = e; t.abort(); }
              };
              dataReq.onerror = function () { failure = dataReq.error; t.abort(); };
            };
            metaReq.onerror = function () { failure = metaReq.error; t.abort(); };
            t.oncomplete = function () { resolve(); };
            t.onerror = function () { reject(failure || t.error); };
            t.onabort = function () { reject(failure || t.error || new Error('aborted')); };
          });
        });
      },
      // 用户删除下载内容时保留离线修改与费用，包括结果未知的原始请求。
      removeSnapshot: async function (key) {
        var d = await db();
        var tx = d.transaction(['meta', 'data', 'attach'], 'readwrite');
        tx.objectStore('meta').delete(key);
        ['data', 'attach'].forEach(function (name) {
          tx.objectStore(name).delete(opRange(key));
        });
        await txDone(tx);
        delete metaCache[key];
      },
      clearTrip: async function (key, userId, tripId) {
        delete metaCache[key];
        await delByPrefix('meta', key);
        await delByPrefix('data', key + '\u0000');
        await delByPrefix('attach', key + '\u0000');
        await delByPrefix('pending', opPrefix(key));     // 行程清理同时清未同步队列
        var uid = userId || key.split('\u0000')[0];
        var tid = tripId || key.split('\u0000')[1];
        if (global.TravelOSExpenseDrafts) {
          await global.TravelOSExpenseDrafts.clearDrafts(uid, tid);
        } else if (global.TravelOSOfflineDB) {
          // trip-detail 不加载费用 UI，撤权/删除时仍必须清除同行程草稿。
          await global.TravelOSOfflineDB.clearTripDrafts(uid, tid);
        }
      },
      clearUser: async function (userId) {
        Object.keys(metaCache).forEach(function (k) {
          if (k.indexOf(userId + '\u0000') === 0) delete metaCache[k];
        });
        if (global.TravelOSOfflineDB) {
          await global.TravelOSOfflineDB.clearUser(userId);
          return;
        }
        var d = await db();
        var t = d.transaction(['meta', 'data', 'attach', 'pending', 'expense-drafts'], 'readwrite');
        ['meta', 'data', 'attach', 'pending', 'expense-drafts'].forEach(function (name) {
          var prefix = userId + '\u0000';
          var cursor = t.objectStore(name).openCursor(IDBKeyRange.bound(prefix, prefix + '\uffff'));
          cursor.onsuccess = function () { var c = cursor.result; if (c) { c.delete(); c.continue(); } };
        });
        await txDone(t);
      },
      allMetas: function () {
        return Object.keys(metaCache).map(function (k) { return metaCache[k]; });
      },
    };
  }

  /** 内存适配器（node 测试；语义与 IDB 版一致：暂存两步、切换原子、队列单事务读改写） */
  function makeMemoryAdapter() {
    var metas = {}, datas = {}, attaches = {}, pends = {};
    function prefixDelete(obj, prefix) {
      Object.keys(obj).forEach(function (k) { if (k.indexOf(prefix) === 0) delete obj[k]; });
    }
    function opKey(key, opId) { return opPrefix(key) + opId; }
    function listOpsSync(key) {
      var p = opPrefix(key);
      return Object.keys(pends).filter(function (k) { return k.indexOf(p) === 0; })
        .map(function (k) { return pends[k]; })
        .sort(function (a, b) { return (a.seq || 0) - (b.seq || 0); });
    }
    return {
      kind: 'memory',
      ready: Promise.resolve(),
      getMeta: function (key) { return metas[key] || null; },
      refreshMeta: function (key) { return Promise.resolve(metas[key] || null); },
      patchMeta: function (key, patch, seed, verifySession, expectedVersion) {
        if (verifySession) verifySession();
        var current = metas[key], active = current && current.active;
        if ((active ? (active.storageVersion || active.version) : 0) === expectedVersion) {
          metas[key] = JSON.parse(JSON.stringify(Object.assign({}, current || seed, patch)));
        }
        return Promise.resolve(metas[key]);
      },
      putMeta: function (meta) { metas[meta.key] = JSON.parse(JSON.stringify(meta)); return Promise.resolve(); },
      writeStaging: function (key, version, dataRec, attachRecs) {
        datas[dataKey(key, version)] = Object.assign({}, dataRec, { key: dataKey(key, version) });
        attachRecs.forEach(function (r) {
          attaches[attachKey(key, version, r.id)] =
            Object.assign({}, r, { key: attachKey(key, version, r.id) });
        });
        return Promise.resolve();
      },
      activate: function (key, nextMeta, oldVersion, verifySession) {
        if (verifySession) verifySession();
        var current = metas[key] && metas[key].active;
        if ((current ? (current.storageVersion || current.version) : 0) !== oldVersion) {
          var changed = new Error('其他标签页已更新离线包，请重试'); changed.kind = 'changed'; throw changed;
        }
        if (oldVersion) {
          delete datas[dataKey(key, oldVersion)];
          prefixDelete(attaches, attachKey(key, oldVersion, ''));
        }
        metas[key] = JSON.parse(JSON.stringify(nextMeta));
        return Promise.resolve();
      },
      abortStaging: function (key, version) {
        delete datas[dataKey(key, version)];
        prefixDelete(attaches, attachKey(key, version, ''));
        return Promise.resolve();
      },
      getData: function (key, version) { return Promise.resolve(datas[dataKey(key, version)] || null); },
      getAttach: function (key, version, id) {
        return Promise.resolve(attaches[attachKey(key, version, id)] || null);
      },
      listAttaches: function (key, version) {
        var prefix = attachKey(key, version, '');
        return Promise.resolve(Object.keys(attaches)
          .filter(function (k) { return k.indexOf(prefix) === 0; })
          .map(function (k) { return attaches[k]; }));
      },
      /* ---------- 离线修改待同步队列（与 IDB 版同语义；同步执行便于测试断言） ---------- */
      listOps: function (key) { return Promise.resolve(listOpsSync(key)); },
      saveOp: function (key, draft, decide) {
        try {
          var rows = listOpsSync(key);
          var mode = decide(rows) || { mode: 'new' };
          var maxSeq = 0;
          rows.forEach(function (r) { if ((r.seq || 0) > maxSeq) maxSeq = r.seq; });
          var stored, returned;
          if (mode.mode === 'merge') {
            var old = mode.row;
            var base = Object.assign({}, old.base);
            Object.keys(draft.fields).forEach(function (f) {
              if (!Object.prototype.hasOwnProperty.call(base, f)) base[f] = draft.base[f];
            });
            stored = Object.assign({}, old, {
              fields: Object.assign({}, old.fields, draft.fields),
              base: base, status: 'pending', attempts: 0, nextAt: 0,
              conflict: null, server: null, lastError: null, updatedAt: draft.updatedAt,
            });
            returned = Object.assign({}, stored, { _mode: 'merge' });
          } else {
            if (mode.mode === 'replace') delete pends[opKey(key, mode.row.opId)];
            stored = Object.assign({}, draft, { key: opKey(key, draft.opId), seq: maxSeq + 1 });
            returned = Object.assign({}, stored, { _mode: mode.mode });
          }
          pends[stored.key] = stored;
          return Promise.resolve(returned);
        } catch (e) { return Promise.reject(e); }
      },
      updateOp: function (key, opId, patch) {
        var k = opKey(key, opId);
        var row = pends[k];
        if (!row) return Promise.resolve(null);
        var updated = Object.assign({}, row, patch, { key: k });
        pends[k] = updated;
        return Promise.resolve(updated);
      },
      deleteOp: function (key, opId) {
        var k = opKey(key, opId);
        var removed = pends[k] || null;
        if (removed) delete pends[k];
        return Promise.resolve(removed);
      },
      recoverInflight: function (key) {
        listOpsSync(key).forEach(function (r) {
          if (r.status === 'inflight') {
            pends[r.key] = Object.assign({}, r, { status: 'pending' });
          }
        });
        return Promise.resolve();
      },
      commitOpSuccess: function (key, op, applyFn) {
        try {
          var meta = metas[key];
          var active = meta && meta.active;
          var ver = active ? (active.storageVersion || active.version) : 0;
          var rec = datas[dataKey(key, ver)];
          if (rec && rec.payload && applyFn) applyFn(rec.payload, op);
          delete pends[opKey(key, op.opId)];
          return Promise.resolve();
        } catch (e) { return Promise.reject(e); }
      },
      removeSnapshot: function (key) {
        delete metas[key];
        prefixDelete(datas, key + '\u0000');
        prefixDelete(attaches, key + '\u0000');
        return Promise.resolve();
      },
      clearTrip: function (key) {
        delete metas[key];
        prefixDelete(datas, key + '\u0000');
        prefixDelete(attaches, key + '\u0000');
        prefixDelete(pends, opPrefix(key));
        return Promise.resolve();
      },
      clearUser: function (userId) {
        prefixDelete(metas, userId + '\u0000');
        prefixDelete(datas, userId + '\u0000');
        prefixDelete(attaches, userId + '\u0000');
        prefixDelete(pends, userId + '\u0000');
        return Promise.resolve();
      },
      allMetas: function () { return Object.keys(metas).map(function (k) { return metas[k]; }); },
      _raw: { metas: metas, datas: datas, attaches: attaches, pends: pends },
    };
  }

  /* ============================================================
   * 浏览器单例（页面集成层）
   * ============================================================ */
  var sharedStorage = null;
  function getStorage() {
    if (!sharedStorage) sharedStorage = makeIdbAdapter();
    return sharedStorage;
  }
  var coreRef = null;
  var channel = null;
  var tabId = Math.random().toString(36).slice(2);
  var broadcastSequence = 0;
  var remoteSequences = Object.create(null);

  function browserEmit(s) {
    if (!channel) return;
    try {
      channel.postMessage({ from: tabId, sequence: ++broadcastSequence,
        userId: coreRef ? coreRef.currentUserId() : null, tripId: s.tripId, phase: s.phase, hasUpdate: s.hasUpdate,
        lastSyncAt: s.lastSyncAt, message: s.message, messageKind: s.messageKind,
        progress: s.progress, firstDownload: s.firstDownload });
    } catch (e) {}
  }

  function ensureCore() {
    if (coreRef) return coreRef;
    try { channel = new BroadcastChannel(BC_NAME); } catch (e) { channel = null; }
    if (channel) {
      channel.onmessage = async function (ev) {
        var m = ev.data;
        if (!m || m.from === tabId || !m.tripId || !coreRef) return;
        if (m.userId !== coreRef.currentUserId()) return;
        var remoteKey = m.from + ':' + m.tripId;
        var sequence = Number(m.sequence) || 0;
        if (sequence <= (remoteSequences[remoteKey] || 0)) return;
        remoteSequences[remoteKey] = sequence;
        if (m.kind === 'sync') {
          // 同步状态广播：只更新展示，不触发任何写入（防广播循环）
          coreRef.notifyRemoteSync(m);
          return;
        }
        try {
          await getStorage().refreshMeta(coreRef.keyOf(m.userId, m.tripId));
          if (remoteSequences[remoteKey] !== sequence || m.userId !== coreRef.currentUserId()) return;
          var patch = { reset: true, message: m.message, messageKind: m.messageKind };
          if (m.phase === 'downloading' || m.phase === 'updating') {
            patch.phase = m.phase; patch.progress = m.progress;
          } else if (m.phase === 'auth') patch.auth = true;
          else if (m.phase === 'gone') patch.gone = true;
          coreRef.setState(m.tripId, patch, { broadcast: false });
        } catch (_) { /* A closed/unavailable local database is reported by the local reader. */ }
      };
    }
    coreRef = createOfflineCore({
      storage: getStorage(),
      ready: getStorage().ready,
      apiGet: function (path) {
        if (typeof global.apiFetch === 'function') {
          var controller = new AbortController();
          var timer = setTimeout(function () { controller.abort(); }, 10000);
          return global.apiFetch(path, { method: 'GET', signal: controller.signal })
            .finally(function () { clearTimeout(timer); });
        }
        return Promise.reject(new Error('api.js 未加载'));
      },
      apiPost: function (path, body) {
        // 同步提交：30s 超时（超时=结果未知，按原 opId/原内容安全重试）
        if (typeof global.apiFetch === 'function') {
          var controller = new AbortController();
          var timer = setTimeout(function () { controller.abort(); }, 30000);
          return global.apiFetch(path, { method: 'POST', body: body, signal: controller.signal })
            .finally(function () { clearTimeout(timer); });
        }
        return Promise.reject(new Error('api.js 未加载'));
      },
      apiDelete: function (path) {
        if (typeof global.apiFetch === 'function') {
          var controller = new AbortController();
          var timer = setTimeout(function () { controller.abort(); }, 10000);
          return global.apiFetch(path, { method: 'DELETE', signal: controller.signal })
            .finally(function () { clearTimeout(timer); });
        }
        return Promise.reject(new Error('api.js 未加载'));
      },
      emitSync: function (s) {
        // 同步状态跨标签广播（kind:'sync'，与下载状态广播区分；不回灌本地）
        if (!channel) return;
        try {
          channel.postMessage({ kind: 'sync', from: tabId, sequence: ++broadcastSequence,
            userId: coreRef ? coreRef.currentUserId() : null,
            tripId: s.tripId, phase: s.phase, message: s.message, counts: s.counts });
        } catch (e) {}
      },
      fetchFile: async function (url) {
        var token = null;
        try { token = global.localStorage.getItem('travelos.token'); } catch (e) {}
        var res = await fetch(url, { credentials: 'same-origin',
          headers: token ? { 'Authorization': 'Bearer ' + token } : {} });
        if (!res.ok) { var e = new Error('HTTP ' + res.status); e.status = res.status; throw e; }
        var blob = await res.blob();
        return { size: blob.size, blob: blob };
      },
      withLock: async function (tripId, fn) {
        var name = 'travelos.offline.' + tripId;
        if (global.navigator && navigator.locks && navigator.locks.request) {
          var busyErr = null;
          var result;
          await navigator.locks.request(name, { ifAvailable: true }, async function (lock) {
            if (!lock) { busyErr = new Error('其他标签页正在下载'); busyErr.busy = true; return; }
            result = await fn();                      // 透传下载结果（状态对象）
          });
          if (busyErr) throw busyErr;
          return result;
        }
        // 无 Web Locks：localStorage 租约（30s，可被接管）
        var lk = 'travelos.offline.lock.' + tripId;
        var mine = tabId + ':' + Date.now();
        var cur = null;
        try { cur = global.localStorage.getItem(lk); } catch (e) {}
        if (cur) {
          var parts = cur.split(':');
          if (parts[0] !== tabId && Date.now() - Number(parts[1]) < 30000) {
            var be = new Error('其他标签页正在下载'); be.busy = true; throw be;
          }
        }
        try { global.localStorage.setItem(lk, mine); } catch (e) {}
        var leased;
        try { leased = await fn(); }
        finally {
          try { if (global.localStorage.getItem(lk) === mine) global.localStorage.removeItem(lk); } catch (e) {}
        }
        return leased;
      },
      now: function () { return Date.now(); },
      isOnline: function () { return global.navigator ? global.navigator.onLine !== false : true; },
      emit: browserEmit,
    });
    function accountChanged(event) {
      var detail = event && event.detail;
      coreRef.invalidateAccount(detail && detail.userId);
      if (ui.overlay) closeDialog();
      var root = typeof document !== 'undefined' && document.getElementById('opvRoot');
      if (root) {
        revokeViewerUrls();
        root.innerHTML = '<div class="op-banner" data-kind="error">账号状态已变化，请重新登录并联网核验后查看离线包。</div>';
      }
    }
    if (typeof global.addEventListener === 'function') {
      global.addEventListener('travelos:accountchange', accountChanged);
      global.addEventListener('storage', function (event) {
        if (event.key === 'travelos.user') {
          try {
            if (JSON.parse(event.oldValue || 'null')?.id === JSON.parse(event.newValue || 'null')?.id) return;
          } catch (_) {}
        }
        if (event.key === 'travelos.token' && event.newValue) return;
        if (event.key === 'travelos.user' || event.key === 'travelos.token'
            || (event.key || '').indexOf('travelos.offline.epoch.') === 0) accountChanged(event);
      });
    }
    return coreRef;
  }

  /* ---------- Service Worker（只在需要离线的页面注册） ---------- */
  var swPromise = null;
  function ensureServiceWorker() {
    if (!('serviceWorker' in navigator)) return Promise.resolve({ ok: false, reason: 'unsupported' });
    if (!global.isSecureContext) return Promise.resolve({ ok: false, reason: 'insecure' });
    if (!swPromise) {
      var install = navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' }).then(function (registration) {
        var worker = registration.installing || registration.waiting || registration.active;
        if (!worker) throw new Error('离线页面缓存尚未安装');
        if (worker.state === 'activated') return;
        return new Promise(function (resolve, reject) {
          function changed() {
            if (worker.state === 'activated') { worker.removeEventListener('statechange', changed); resolve(); }
            if (worker.state === 'redundant') { worker.removeEventListener('statechange', changed); reject(new Error('离线核心资源安装失败')); }
          }
          worker.addEventListener('statechange', changed); changed();
        });
      });
      var timer;
      swPromise = Promise.race([install, new Promise(function (_, reject) {
        timer = setTimeout(function () { reject(new Error('离线核心资源安装超时，请联网后重试')); }, 15000);
      })])
        .then(function () { return { ok: true }; })
        .catch(function (e) {
          swPromise = null;
          return { ok: false, reason: (e && e.message) || 'register-failed' };
        }).finally(function () { clearTimeout(timer); });
    }
    return swPromise;
  }

  /* ---------- 内容修改触发：只观察 fetch，不改变请求行为 ---------- */
  var mutationHooked = false;
  function installMutationHook() {
    if (mutationHooked || !global.fetch) return;
    mutationHooked = true;
    var orig = global.fetch;
    global.fetch = function () {
      var result = orig.apply(this, arguments);
      try {
        var init = arguments[1];
        var input = arguments[0];
        var method = ((init && init.method) || (input && input.method) || 'GET').toUpperCase();
        if (method !== 'GET') {
          var url = String((input && input.url) || input || '');
          var m = url.match(/\/api\/trips\/([^/?#]+)/);
          if (m) {
            var tripId = decodeURIComponent(m[1]);
            // 只有成功的写入才视为「本人完成了内容修改」（4xx/5xx 不触发检查）
            Promise.resolve(result).then(function (res) {
              if (res && typeof res.ok === 'boolean' && res.ok) onTripMutated(tripId);
            }, function () {});
          }
        }
      } catch (e) {}
      return result;
    };
  }
  function onTripMutated(tripId) {
    try {
      var core = ensureCore();
      var meta = getStorage().getMeta(core.keyOf(core.currentUserId(), tripId));
      if (meta && meta.active) core.scheduleCheck(tripId, { auto: true });
    } catch (e) {}
  }

  /* ---------- 账号清理 ---------- */
  function clearAccountOnLogout() {
    var uid = null;
    try {
      var raw = global.localStorage.getItem('travelos.user');
      var u = raw ? JSON.parse(raw) : null;
      uid = (u && u.id) || null;
    } catch (e) {}
    if (!uid) return Promise.resolve();
    if (typeof global.forgetOfflineAccount === 'function') return global.forgetOfflineAccount(uid);
    try { global.localStorage.setItem('travelos.offline.epoch.' + uid, Date.now() + '-' + Math.random()); } catch (_) {}
    if (coreRef) coreRef.invalidateAccount(uid);
    return getStorage().clearUser(uid).catch(function () {});
  }
  /** 账号数据由键空间天然隔离；页面启动绝不擅自删除其他账号资料。 */
  function sweepOtherAccounts() {
    // 保留旧入口避免页面改动；清理只能发生在用户确认的退出/换号流程中。
    return Promise.resolve();
  }

  /* ============================================================
   * UI 工具
   * ============================================================ */
  var PHASE_TEXT = { idle: '未保存', downloading: '正在下载', ready: '可离线使用', update: '有更新',
    updating: '正在更新', error: '更新失败', offline: '离线模式', auth: '登录已过期', gone: '已清理' };
  function phaseStateAttr(phase) {
    return ({ ready: 'ready', downloading: 'downloading', updating: 'updating', update: 'update',
      error: 'error', offline: 'offline', auth: 'auth', gone: 'error', idle: '' })[phase] || '';
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }
  function el(tag, cls, html) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (html != null) e.innerHTML = html;
    return e;
  }

  /* 范围定义（core/itinerary 固定必选；敏感附件默认不勾选） */
  var SCOPE_DEFS = [
    { id: 'core', label: '行程名称、目的地与日期', fixed: true },
    { id: 'itinerary', label: '每日行程与地点', fixed: true,
      hint: '名称、地址、坐标、时间与备注；含路线示意坐标' },
    { id: 'bookings', label: '预订（酒店 / 机票 / 火车票 / 门票）' },
    { id: 'vouchers', label: '凭证信息（预订凭证视图）' },
    { id: 'documents', label: '证件与票据记录', hint: '其附件在下方单独勾选，默认不选' },
    { id: 'packing', label: '打包清单（支持离线勾选）' },
    { id: 'weather', label: '天气快照', hint: '仅保存已获取数据，展示时标注获取时间' },
  ];
  function defaultSelections(manifest) {
    var attIds = ((manifest && manifest.attachments) || [])
      .filter(function (a) { return !a.sensitive; })     // 敏感（证件类）附件默认不勾选
      .map(function (a) { return a.id; });
    return { core: true, itinerary: true, bookings: true, packing: true, weather: true,
      vouchers: true, documents: false, attachIds: attIds };
  }

  /* ============================================================
   * 详情页对话框
   * ============================================================ */
  var ui = { overlay: null, tripId: null, ctx: null, unsub: null, manifest: null,
    selections: null, selCustomized: false, swFail: null, status: null };

  function openDialog(tripId, ctx) {
    closeDialog();
    ui.tripId = tripId; ui.ctx = ctx || {}; ui.manifest = null;
    ui.selections = null; ui.selCustomized = false; ui.status = null;

    var overlay = el('div', 'op-overlay');
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', '离线出行包');
    var box = el('div', 'op-dialog');
    box.innerHTML =
      '<div class="op-row"><h3>离线出行包</h3><span class="op-status" id="opdStatus">未保存</span></div>' +
      '<div class="op-sub">首次点击保存；之后联网打开、回到前台、网络恢复、内容修改或点「立即同步」时' +
      '自动检查云端更新。离线可勾选打包物品、修改地点时间和备注，回网后同步；离线可新增费用草稿（仅保存在本机，联网确认后才正式入账）；不支持离线结算或 AI 草稿应用。</div>' +
      '<div class="op-msg" id="opdMsg"></div>' +
      '<div class="op-scope" id="opdScope"></div>' +
      '<div class="op-total" id="opdTotal"></div>' +
      '<div class="op-progress" id="opdProgress"><div class="op-bar"><i></i></div><div class="op-label"></div></div>' +
      '<div class="op-actions" id="opdActions"></div>' +
      '<div class="op-actions" id="opdActions2"></div>';
    overlay.appendChild(box);
    document.body.appendChild(overlay);
    ui.overlay = overlay;
    requestAnimationFrame(function () { overlay.classList.add('on'); });
    overlay.addEventListener('click', function (e) { if (e.target === overlay) closeDialog(); });
    document.addEventListener('keydown', dialogEsc);

    ui.unsub = ensureCore().subscribe(function (s) {
      if (ui.overlay && s.tripId === ui.tripId) { ui.status = s; renderDialog(); }
    });

    buildScope();
    ensureCore().ready.then(function () {
      var meta = getStorage().getMeta(ensureCore().keyOf(ensureCore().currentUserId(), tripId));
      if (meta && meta.active && meta.active.selections) {
        ui.selections = JSON.parse(JSON.stringify(meta.active.selections));
        ui.selCustomized = true;
      }
      renderDialog();
    }).catch(function (error) {
      if (!ui.overlay || ui.tripId !== tripId) return;
      showDialogStorageError(error, tripId, ctx);
    });
    ensureServiceWorker().then(function (r) { if (!r.ok) { ui.swFail = r.reason; renderDialog(); } });
    refreshManifest();
  }
  function showDialogStorageError(error, tripId, ctx) {
    var statusEl = document.getElementById('opdStatus');
    var msgEl = document.getElementById('opdMsg');
    var scopeEl = document.getElementById('opdScope');
    var totalEl = document.getElementById('opdTotal');
    var actEl = document.getElementById('opdActions');
    var act2El = document.getElementById('opdActions2');
    if (statusEl) { statusEl.textContent = '离线数据库不可用'; statusEl.setAttribute('data-state', 'error'); }
    if (msgEl) {
      msgEl.textContent = (error && error.message) || '离线数据库打开失败，请重试';
      msgEl.setAttribute('data-kind', 'error');
    }
    if (scopeEl) scopeEl.innerHTML = '';
    if (totalEl) totalEl.textContent = '';
    if (act2El) act2El.innerHTML = '';
    if (!actEl) return;
    actEl.innerHTML = '';
    var retry = el('button', 'op-btn op-btn-primary', '重试打开数据库');
    retry.type = 'button';
    retry.addEventListener('click', function () {
      closeDialog();
      // 失败的 ready Promise 不可复用；保留原数据，仅重建本页连接与核心实例。
      sharedStorage = null;
      coreRef = null;
      openDialog(tripId, ctx);
    });
    actEl.appendChild(retry);
  }
  function dialogEsc(e) { if (e.key === 'Escape') closeDialog(); }
  function closeDialog() {
    if (!ui.overlay) return;
    ui.overlay.classList.remove('on');
    var o = ui.overlay; ui.overlay = null;
    setTimeout(function () { if (o.parentNode) o.parentNode.removeChild(o); }, 200);
    document.removeEventListener('keydown', dialogEsc);
    if (ui.unsub) { ui.unsub(); ui.unsub = null; }
  }
  function refreshManifest() {
    if (!ui.tripId || !isOnlineNow()) return;
    fetchManifest(ui.tripId).then(function (m) {
      if (!ui.overlay || m.tripId !== ui.tripId) return;
      ui.manifest = m;
      if (!ui.selCustomized) { ui.selections = defaultSelections(m); }
      renderScope(); renderTotal();
    }).catch(function () { /* 离线或未登录：用已存信息渲染 */ });
  }
  function isOnlineNow() { return global.navigator ? navigator.onLine !== false : true; }
  function fetchManifest(tripId) {
    if (typeof global.apiFetch !== 'function') return Promise.reject(new Error('api.js 未加载'));
    var controller = new AbortController();
    var timer = setTimeout(function () { controller.abort(); }, 10000);
    return global.apiFetch('/trips/' + tripId + '/offline/manifest', { method: 'GET', signal: controller.signal })
      .finally(function () { clearTimeout(timer); });
  }
  function selections() {
    if (!ui.selections) ui.selections = defaultSelections(ui.manifest);
    return ui.selections;
  }

  function buildScope() {
    var scopeEl = document.getElementById('opdScope');
    if (!scopeEl) return;
    scopeEl.innerHTML = '';
    SCOPE_DEFS.forEach(function (def) {
      var lab = el('label');
      lab.dataset.scope = def.id;
      var input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = def.fixed ? true : (def.id === 'documents' ? false : true);
      input.disabled = !!def.fixed;
      input.addEventListener('change', function () {
        selections()[def.id] = input.checked;
        ui.selCustomized = true;
        renderTotal();
        hintAdjust();
      });
      var span = el('span', null, esc(def.label) +
        (def.id === 'documents' ? '<span class="op-tag">附件默认不选</span>' : '') +
        (def.hint ? '<span class="op-hint">' + esc(def.hint) + '</span>' : ''));
      var size = el('span', 'op-size', '');
      size.dataset.sizeFor = def.id;
      lab.appendChild(input); lab.appendChild(span); lab.appendChild(size);
      scopeEl.appendChild(lab);
    });
    var attBox = el('div');
    attBox.id = 'opdAttachList';
    attBox.style.display = 'contents';
    scopeEl.appendChild(attBox);
  }

  function renderScope() {
    var scopeEl = document.getElementById('opdScope');
    if (!scopeEl || !ui.manifest) return;
    var s = selections();
    SCOPE_DEFS.forEach(function (def) {
      var lab = scopeEl.querySelector('[data-scope="' + def.id + '"]');
      if (!lab) return;
      var input = lab.querySelector('input');
      if (!def.fixed) input.checked = !!s[def.id];
      var sizeEl = lab.querySelector('[data-size-for="' + def.id + '"]');
      var m = ui.manifest;
      var txt = '';
      if (def.id === 'bookings') txt = m.counts ? (m.counts.bookings || 0) + ' 条' : '';
      else if (def.id === 'vouchers') txt = m.counts ? (m.counts.vouchers || 0) + ' 条' : '';
      else if (def.id === 'documents') txt = m.counts ? (m.counts.documents || 0) + ' 条' : '';
      else if (def.id === 'itinerary') txt = m.counts ? (m.counts.places || 0) + ' 个地点' : '';
      else if (def.id === 'packing') txt = m.counts ? (m.counts.packingItems || 0) + ' 项' : '';
      else if (def.id === 'weather') txt = m.weatherAvailable ? '有快照' : '无数据';
      sizeEl.textContent = txt;
    });
    renderAttachList();
  }

  function renderAttachList() {
    var box = document.getElementById('opdAttachList');
    if (!box || !ui.manifest) return;
    var s = selections();
    box.innerHTML = '';
    var atts = ui.manifest.attachments || [];
    if (!atts.length) return;
    var head = el('div', 'op-hint', '附件（按个勾选；证件类默认不选）');
    head.style.cssText = 'font-size:11.5px;color:var(--ui-muted,rgba(255,255,255,.55));margin:2px 0 4px;';
    box.appendChild(head);
    atts.forEach(function (a) {
      var lab = el('label');
      var input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = (s.attachIds || []).indexOf(a.id) >= 0;
      input.addEventListener('change', function () {
        var ids = (selections().attachIds || []).slice();
        var i = ids.indexOf(a.id);
        if (input.checked && i < 0) ids.push(a.id);
        if (!input.checked && i >= 0) ids.splice(i, 1);
        selections().attachIds = ids;
        ui.selCustomized = true;
        renderTotal();
        hintAdjust();
      });
      var span = el('span', null, esc(a.name) +
        '<span class="op-hint">' + (a.scope === 'document' ? '证件/票据' : '凭证') +
        ' · ' + fmtBytes(a.size) + (a.sensitive ? ' · 敏感' : '') + '</span>');
      lab.appendChild(input); lab.appendChild(span);
      box.appendChild(lab);
    });
  }

  function renderTotal() {
    var totalEl = document.getElementById('opdTotal');
    if (!totalEl) return;
    if (!ui.manifest) {
      totalEl.innerHTML = isOnlineNow()
        ? '正在读取可保存内容与体积…'
        : '离线中：联网后可查看精确体积；已保存内容见下方状态。';
      return;
    }
    var s = selections();
    var dataBytes = ui.manifest.dataBytes || 0;
    var attBytes = 0, attCount = 0;
    (ui.manifest.attachments || []).forEach(function (a) {
      if ((s.attachIds || []).indexOf(a.id) >= 0) { attBytes += a.size || 0; attCount++; }
    });
    totalEl.innerHTML = '将保存：<b>' + fmtBytes(dataBytes + attBytes) + '</b>' +
      '（数据 ' + fmtBytes(dataBytes) + ' + 附件 ' + fmtBytes(attBytes) + ' × ' + attCount + ' 个）' +
      ' · 数据体积为服务端实测字节数';
  }

  /** 已有离线包时调整勾选 → 提示需点「立即同步」才生效（第一版无自动应用） */
  function hintAdjust() {
    var msgEl = document.getElementById('opdMsg');
    if (!msgEl || !ui.status) return;
    var hasPack = ui.status.phase === 'ready' || ui.status.phase === 'update' ||
      ui.status.phase === 'offline' || ui.status.phase === 'error';
    if (hasPack) {
      msgEl.textContent = '调整保存内容后，点「立即同步」生效。';
      msgEl.setAttribute('data-kind', 'warn');
    }
  }

  function renderDialog() {
    if (!ui.overlay) return;
    var core = ensureCore();
    var st = ui.status || core.getStatus(ui.tripId);
    ui.status = st;

    var statusEl = document.getElementById('opdStatus');
    var msgEl = document.getElementById('opdMsg');
    var progEl = document.getElementById('opdProgress');
    var actEl = document.getElementById('opdActions');
    var act2El = document.getElementById('opdActions2');
    if (!statusEl) return;

    var swFail = ui.swFail;
    var text = PHASE_TEXT[st.phase] || '未保存';
    if (st.phase === 'ready' && st.lastSyncAt) text = '可离线使用 · ' + fmtTime(st.lastSyncAt);
    if (st.phase === 'error' && st.firstDownload) text = '下载失败（尚未保存）';
    if (swFail && (st.phase === 'idle' || st.phase === 'error')) text = '不可用';
    statusEl.textContent = text;
    statusEl.setAttribute('data-state',
      swFail && st.phase === 'idle' ? 'error' : phaseStateAttr(st.phase));

    var msg = st.message || '';
    var kind = st.messageKind || '';
    if (swFail && (st.phase === 'idle' || st.phase === 'error')) {
      msg = (swFail === 'insecure' || swFail === 'unsupported')
        ? '当前部署不支持离线保存：Service Worker 需要 HTTPS（或 localhost）。'
        : '离线能力初始化失败：' + swFail;
      kind = 'error';
    } else if (st.phase === 'offline') {
      msg = '离线模式：显示本机副本（最后同步 ' + fmtTime(st.lastSyncAt) + '），联网后自动检查更新。';
      kind = 'warn';
    } else if (st.phase === 'ready' && !msg) {
      msg = '断网后可从「打开离线页面」阅读；云端有变化时会提示更新。';
      kind = '';
    } else if (st.phase === 'update') {
      msg = '云端内容有更新（地点 / 时间 / 预订 / 打包 / 附件有变化）。';
      kind = 'warn';
    }
    msgEl.textContent = msg;
    if (msg) msgEl.setAttribute('data-kind', kind); else msgEl.removeAttribute('data-kind');

    renderScope();
    renderTotal();

    var busy = st.phase === 'downloading' || st.phase === 'updating';
    if (busy && st.progress) {
      progEl.classList.add('on');
      progEl.querySelector('.op-bar > i').style.width = (st.progress.pct || 0) + '%';
      progEl.querySelector('.op-label').textContent = st.progress.label;
    } else {
      progEl.classList.remove('on');
    }

    var hasPack = !!(st.phase !== 'idle' && st.phase !== 'gone' && st.phase !== 'error') ||
      st.phase === 'error' && !st.firstDownload;
    hasPack = st.phase === 'ready' || st.phase === 'update' || st.phase === 'offline' ||
      st.phase === 'updating' || st.phase === 'auth' ||
      (st.phase === 'error' && !st.firstDownload);

    actEl.innerHTML = ''; act2El.innerHTML = '';
    if (swFail) {
      // 无 SW 能力：不提供下载入口，避免出现“保存了却离线打不开”
    } else if (busy) {
      act2El.appendChild(mkBtn('取消下载', 'op-btn-danger', function () {
        core.cancelDownload(ui.tripId);
      }));
    } else if (st.phase === 'idle') {
      actEl.appendChild(mkBtn('保存离线出行包', 'op-btn-primary', function () { start('first'); }));
    } else if (st.phase === 'update') {
      actEl.appendChild(mkBtn('立即同步', 'op-btn-primary', function () { start('update'); }));
      actEl.appendChild(mkBtn('打开离线页面', 'op-btn-ghost', openViewer));
      actEl.appendChild(mkBtn('调整保存内容', 'op-btn-ghost', function () {
        refreshManifest();
        var sc = document.getElementById('opdScope');
        sc.scrollIntoView({ block: 'nearest' });
      }));
    } else if (st.phase === 'error') {
      actEl.appendChild(mkBtn(st.firstDownload ? '重试下载' : '重试更新', 'op-btn-primary',
        function () { start(st.firstDownload ? 'first' : 'update'); }));
      if (!st.firstDownload) actEl.appendChild(mkBtn('打开离线页面', 'op-btn-ghost', openViewer));
    } else if (st.phase === 'ready' || st.phase === 'offline') {
      actEl.appendChild(mkBtn('立即同步', 'op-btn-primary', function () { start('update'); },
        st.phase === 'offline'));
      actEl.appendChild(mkBtn('打开离线页面', 'op-btn-ghost', openViewer));
      actEl.appendChild(mkBtn('调整保存内容', 'op-btn-ghost', function () {
        refreshManifest();
        document.getElementById('opdScope').scrollIntoView({ block: 'nearest' });
      }));
    } else if (st.phase === 'auth') {
      actEl.appendChild(mkBtn('重新登录后同步', 'op-btn-primary', function () {
        location.href = '/login/';
      }));
      actEl.appendChild(mkBtn('打开离线页面', 'op-btn-ghost', openViewer));
    } else if (st.phase === 'gone') {
      actEl.appendChild(mkBtn('知道了', 'op-btn-ghost', closeDialog));
    }

    if (hasPack && !busy && st.phase !== 'gone') {
      act2El.appendChild(mkBtn('删除本机离线包', 'op-btn-danger', function () {
        if (!confirm('仅删除本机下载的行程和附件。待同步修改和费用草稿会保留，重新下载后可继续处理。确定删除？')) return;
        core.deletePack(ui.tripId).then(function () {
          ui.selections = null; ui.selCustomized = false;
          renderDialog(); refreshManifest();
        }).catch(function () { alert('删除离线包失败，请重试'); });
      }));
    }

    function mkBtn(text, cls, onClick, disabled) {
      var b = el('button', 'op-btn ' + cls, esc(text));
      b.type = 'button';
      b.disabled = !!disabled;
      b.addEventListener('click', onClick);
      return b;
    }
  }

  async function start(mode) {
    var core = ensureCore();
    var result = await ensureServiceWorker();
    if (!result.ok) { ui.swFail = result.reason; renderDialog(); return; }
    var s = selections();
    if (!core.selectionsFit(s)) {
      var msgEl = document.getElementById('opdMsg');
      if (msgEl) { msgEl.textContent = '请至少选择一项要保存的内容'; msgEl.setAttribute('data-kind', 'warn'); }
      return;
    }
    core.downloadPack(ui.tripId, s, { mode: mode }).then(function () {
      renderDialog();
    }).catch(function () {});
  }

  function openViewer() {
    global.open('/offline-pack/?trip=' + encodeURIComponent(ui.tripId), '_blank');
  }

  /* ============================================================
   * 挂载入口
   * ============================================================ */
  var mountedTripPage = null;
  function mountTripPage(tripId, ctx) {
    if (!tripId) return Promise.resolve();
    ctx = ctx || {};
    installMutationHook();
    sweepOtherAccounts();

    var btn = document.getElementById('btnOffline');
    if (btn) {
      btn.hidden = false;
      if (!btn.dataset.offlineBound) {          // loadAll 可能重复执行，只绑一次
        btn.dataset.offlineBound = '1';
        btn.addEventListener('click', function () { openDialog(tripId, ctx); });
      }
    }
    var core = ensureCore();

    if (mountedTripPage === tripId) {           // 重复挂载：只补一次检查
      return core.ready.then(function () {
        return core.checkVersion(tripId, { auto: true }).catch(function () {});
      }).catch(function (error) {
        if (btn) { btn.title = error.message || '离线数据库打开失败，点击查看并重试'; btn.dataset.opPhase = 'error'; }
        return null;
      });
    }
    mountedTripPage = tripId;

    var unsubBadge = core.subscribe(function (s) {
      if (s.tripId !== tripId || !btn) return;
      btn.classList.toggle('op-has-update', s.phase === 'update');
      btn.setAttribute('data-op-phase', s.phase);
      btn.title = '离线出行包：' + (PHASE_TEXT[s.phase] || '');
    });

    var onVisible = function () {
      if (document.visibilityState === 'visible') core.scheduleCheck(tripId, { auto: true });
    };
    var onOnline = function () { probeThenCheck(tripId); };
    document.addEventListener('visibilitychange', onVisible);
    global.addEventListener('online', onOnline);

    // 联网打开已保存行程 → 检查更新（未保存则只记录检查，首次下载仍由用户点击）
    return core.ready.then(function () {
      core.checkVersion(tripId, { auto: true }).catch(function () {});
      var meta = getStorage().getMeta(core.keyOf(core.currentUserId(), tripId));
      if (meta && meta.active && btn) {
        btn.classList.toggle('op-has-update', !!meta.pendingUpdate);
      }
    }).catch(function (error) {
      if (btn) { btn.title = error.message || '离线数据库打开失败，点击查看并重试'; btn.dataset.opPhase = 'error'; }
      return null;
    });
  }

  /** 网络恢复后必须实际探活服务接口，才做版本检查（带重试：回网瞬间常有短暂失败） */
  function probeServer() {
    return fetch('/api/health', { cache: 'no-store', credentials: 'same-origin' })
      .then(function (r) { return r.ok; }).catch(function () { return false; });
  }
  function probeServerOk(attempts) {
    var n = attempts || 3;
    var tryOnce = function (left) {
      return probeServer().then(function (okNow) {
        if (okNow) return true;
        if (left <= 0) return false;
        return new Promise(function (r) { setTimeout(r, 1000); })
          .then(function () { return tryOnce(left - 1); });
      });
    };
    return tryOnce(n - 1);
  }
  function probeThenCheck(tripId) {
    probeServerOk(3).then(function (ok) {
      if (ok) ensureCore().scheduleCheck(tripId, { auto: true });
    });
  }

  /* ---------- 首页：出发前一天提醒（每行程每天去重；首次下载仍需用户确认） ---------- */
  function nudgeForTrip(trip) {
    var core = ensureCore();
    if (!trip || !trip.id || !trip.startDate) return Promise.resolve(null);
    var start = new Date(trip.startDate);
    if (isNaN(start.getTime())) return Promise.resolve(null);
    var today = new Date(); today.setHours(0, 0, 0, 0);
    var target = new Date(start); target.setHours(0, 0, 0, 0);
    if (Math.round((target - today) / 86400000) !== 1) return Promise.resolve(null);
    var dedupKey = LS.nudge + trip.id + '.' + dayKey(new Date());
    try { if (global.localStorage.getItem(dedupKey)) return Promise.resolve(null); } catch (e) {}

    return core.checkVersion(trip.id, { auto: true, noAutoDownload: true }).then(function (st) {
      var kind = null;
      if (st.phase === 'idle' || st.firstDownload) kind = 'missing';
      else if (st.phase === 'update') kind = 'update';
      if (!kind) return null;
      try { global.localStorage.setItem(dedupKey, '1'); } catch (e) {}
      return { tripId: trip.id, kind: kind, title: trip.title || trip.destination || '行程' };
    }).catch(function () { return null; });
  }

  function mountHomeNudge(trip, hostSelector) {
    var host = typeof hostSelector === 'string' ? document.querySelector(hostSelector) : hostSelector;
    if (!host || !trip) return Promise.resolve();
    installMutationHook();
    sweepOtherAccounts();
    return nudgeForTrip(trip).then(function (n) {
      if (!n || host.querySelector('.op-nudge')) return;
      var box = el('div', 'op-nudge');
      box.setAttribute('role', 'status');
      box.innerHTML = '<span>' + (n.kind === 'update'
        ? '「' + esc(n.title) + '」明天出发，离线出行包<b>有更新</b>'
        : '「' + esc(n.title) + '」明天出发，尚未保存离线出行包') + '</span>';
      var a = el('a', null, n.kind === 'update' ? '立即同步' : '去保存');
      a.href = '/trip-detail/?id=' + encodeURIComponent(n.tripId);
      box.appendChild(a);
      var close = el('button', 'op-btn op-btn-ghost', '忽略');
      close.type = 'button';
      close.style.cssText = 'padding:4px 10px;font-size:12px;';
      close.addEventListener('click', function () {
        if (box.parentNode) box.parentNode.removeChild(box);
      });
      box.appendChild(close);
      host.appendChild(box);
    }).catch(function () {});
  }

  /* ============================================================
   * 离线阅读页
   * ============================================================ */
  var viewerUrls = [];
  function revokeViewerUrls() {
    viewerUrls.forEach(function (url) { URL.revokeObjectURL(url); });
    viewerUrls = [];
  }

  /* ---------- 离线修改 UI 辅助 ---------- */
  var FIELD_LABEL = { startTime: '开始时间', endTime: '结束时间', notes: '备注', isPacked: '打包状态' };
  var STATUS_LABEL = { pending: '待同步', inflight: '同步中', conflict: '冲突',
    failed: '失败', blocked: '无法应用' };
  /** ISO → datetime-local 输入值（本地墙钟，秒截断；只用于输入框展示）。 */
  function toLocalInput(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    function p(x) { return (x < 10 ? '0' : '') + x; }
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
      'T' + p(d.getHours()) + ':' + p(d.getMinutes());
  }
  /** datetime-local 值（本地墙钟）→ ISO-8601 UTC（服务端 DateUtil.parse 支持 Z）。 */
  function fromLocalInput(v) {
    if (!v) return null;
    var d = new Date(v);
    if (isNaN(d.getTime())) return null;
    return d.toISOString();
  }
  function fmtVal(field, v) {
    if (v === null || v === undefined || v === '') return '（空）';
    if (field === 'startTime' || field === 'endTime') return fmtTime(v);
    if (field === 'isPacked') return v ? '已打包' : '未打包';
    return String(v);
  }
  function opMarkHtml(marks, type, targetId, field) {
    var st = marks[type + ':' + targetId + ':' + field];
    if (!st) return '';
    return '<span class="op-mark" data-state="' + esc(st) + '">' +
      esc(STATUS_LABEL[st] || st) + '</span>';
  }
  function opFieldRow(type, targetId, field, label, value, marks) {
    var isTime = field === 'startTime' || field === 'endTime';
    var shown = isTime ? toLocalInput(value) : (value == null ? '' : String(value));
    var control;
    if (field === 'notes') {
      control = '<textarea data-op-field="' + field + '" rows="2" data-orig="' + esc(shown) +
        '">' + esc(shown) + '</textarea>';
    } else {
      control = '<input type="' + (isTime ? 'datetime-local' : 'text') +
        '" data-op-field="' + field + '" data-orig="' + esc(shown) + '" value="' +
        esc(shown) + '">';
    }
    return '<label class="op-frow"><span class="op-flab">' + label + '</span>' +
      control + opMarkHtml(marks, type, targetId, field) + '</label>';
  }
  function renderOpsPanelHtml(ops, data, findTarget) {
    if (!ops.length) return '<div class="op-empty">没有待同步的本地修改。</div>';
    var html = [];
    ops.forEach(function (op) {
      var t = findTarget(data, op.type, op.targetId);
      var name = t ? (t.name || op.targetId) : '（目标已删除）';
      var typeLabel = op.type === 'place.update' ? '地点' : '打包物品';
      var rows = [];
      Object.keys(op.fields).forEach(function (f) {
        var label = FIELD_LABEL[f] || f;
        if (op.status === 'conflict') {
          var c = null;
          (op.conflict || []).forEach(function (x) { if (x.field === f) c = x; });
          rows.push('<div class="op-orow"><b>' + esc(label) + '</b>' +
            '<div class="op-oval"><span>基准</span>' + esc(fmtVal(f, c ? c.base : op.base[f])) + '</div>' +
            '<div class="op-oval"><span>服务器</span>' + esc(fmtVal(f, c ? c.server : null)) + '</div>' +
            '<div class="op-oval"><span>本地</span>' + esc(fmtVal(f, c ? c.target : op.fields[f])) + '</div>' +
            '</div>');
        } else {
          rows.push('<div class="op-orow"><b>' + esc(label) + '</b> ' +
            esc(fmtVal(f, op.base[f])) + ' → ' + esc(fmtVal(f, op.fields[f])) + '</div>');
        }
      });
      var st = op.status;
      var actions = [];
      if (st === 'conflict') {
        actions.push('<button type="button" class="op-btn" data-op-act="resolve-server" data-opid="' +
          esc(op.opId) + '">用服务器版本放弃</button>');
        actions.push('<button type="button" class="op-btn op-btn-primary" data-op-act="resolve-local" data-opid="' +
          esc(op.opId) + '">保留本地重新提交</button>');
      } else if (st === 'failed') {
        actions.push('<button type="button" class="op-btn op-btn-primary" data-op-act="retry" data-opid="' +
          esc(op.opId) + '">重试</button>');
        actions.push('<button type="button" class="op-btn op-btn-danger" data-op-act="discard" data-opid="' +
          esc(op.opId) + '">放弃</button>');
      } else if (st === 'blocked') {
        actions.push('<button type="button" class="op-btn op-btn-danger" data-op-act="discard" data-opid="' +
          esc(op.opId) + '">放弃</button>');
      } else if (st === 'pending') {
        actions.push('<button type="button" class="op-btn op-btn-danger" data-op-act="discard" data-opid="' +
          esc(op.opId) + '">放弃</button>');
      }
      html.push('<div class="op-oprow" data-state="' + esc(st) + '">' +
        '<div class="op-ophead"><span class="op-badge">' + esc(typeLabel) + '</span>' +
        '<b>' + esc(name) + '</b>' +
        '<span class="op-mark" data-state="' + esc(st) + '">' + esc(STATUS_LABEL[st] || st) + '</span>' +
        '<span class="op-opseq">#' + esc(String(op.seq)) + '</span></div>' +
        rows.join('') +
        (op.lastError ? '<div class="op-operr">' + esc(op.lastError) + '</div>' : '') +
        (actions.length ? '<div class="op-opact">' + actions.join('') + '</div>' : '') +
        '</div>');
    });
    return html.join('');
  }
  function renderSyncBarHtml(sync, online) {
    var c = sync.counts || { pending: 0, inflight: 0, conflict: 0, failed: 0, blocked: 0 };
    var total = sync.total || 0;
    var phase = sync.phase || 'idle';
    var text = '';
    if (phase === 'syncing') text = '正在同步…';
    else if (phase === 'done') text = sync.message || '同步完成';
    else if (phase === 'attention') text = sync.message || '有修改需要处理';
    else if (phase === 'retry-wait') text = sync.message || '部分操作等待自动重试';
    else if (phase === 'auth-paused') text = sync.message || '登录已过期，同步已暂停';
    else if (phase === 'gone') text = sync.message || '行程已删除或访问权限被撤销';
    else if (phase === 'busy') text = sync.message || '另一标签页正在同步';
    else if (phase === 'offline') text = sync.message || '离线中，联网后自动同步';
    else if (total > 0) text = '已保存在本机，待同步 ' + total + ' 条';
    if (!text && !total) return '';
    var detail = [];
    if (c.pending) detail.push('待同步 ' + c.pending);
    if (c.inflight) detail.push('同步中 ' + c.inflight);
    if (c.conflict) detail.push('冲突 ' + c.conflict);
    if (c.failed) detail.push('失败 ' + c.failed);
    if (c.blocked) detail.push('无法应用 ' + c.blocked);
    var btns = [];
    if (online && phase !== 'syncing' && phase !== 'gone' && phase !== 'auth-paused'
        && (total > 0 || phase === 'retry-wait' || phase === 'attention')) {
      btns.push('<button type="button" class="op-btn op-btn-primary" data-op-act="sync-now">立即同步</button>');
    }
    if (phase === 'auth-paused') {
      btns.push('<a class="op-btn" href="/login/">重新登录</a>');
    }
    if (total > 0) {
      btns.push('<button type="button" class="op-btn" data-op-act="ops-toggle">修改明细</button>');
    }
    return '<span class="op-sync-text">' + esc(text) +
      (detail.length ? '（' + esc(detail.join(' · ')) + '）' : '') + '</span>' +
      '<span class="op-sync-act">' + btns.join('') + '</span>';
  }
  function mountViewer() {
    var params = new URLSearchParams(location.search);
    var tripId = params.get('trip') || params.get('id');   // 兼容 /trip-detail/ 断网回落入口
    var root = document.getElementById('opvRoot');
    if (!root) return Promise.resolve();
    if (!tripId) {
      root.innerHTML = '<div class="op-banner" data-kind="error">缺少行程参数。</div>';
      return Promise.resolve();
    }
    var core = ensureCore();
    var userId = core.currentUserId();
    var user = null;
    try { user = JSON.parse(global.localStorage.getItem('travelos.user') || 'null'); } catch (e) {}
    if (!user || !user.id) {
      root.innerHTML = '<div class="op-banner" data-kind="error">尚未登录：离线包按账号隔离，' +
        '请先登录后再保存或查看。' +
        (isOnlineNow() ? ' <a href="/login/">前往登录</a>' : '（当前离线，联网后可登录）') + '</div>';
      return Promise.resolve();
    }

    sweepOtherAccounts();
    ensureServiceWorker().then(function (r) {
      if (!r.ok) {
        var foot = document.querySelector('.op-foot');
        if (foot) foot.insertAdjacentHTML('afterbegin',
          '<b style="color:var(--ui-danger,#D2543A)">注意：本机未启用离线缓存（' +
          esc(r.reason === 'insecure' ? '需要 HTTPS' : r.reason) +
          '），当前可读但断网后可能无法再次打开。</b><br>');
      }
    });

    if (isOnlineNow()) root.innerHTML = '<div class="op-banner">正在核验云端版本与访问权限…</div>';
    return core.ready.then(async function () {
      var key = core.keyOf(userId, tripId);
      if (isOnlineNow()) {
        try {
          // Always authenticate an online opening, even if another tab holds the download lock.
          await fetchManifest(tripId);
          await core.checkVersion(tripId, { force: true, auto: true });
        } catch (e) {
          if (e.status === 403 || e.status === 404) {
            await getStorage().clearTrip(key);
            core.setState(tripId, { reset: true, gone: true });
          } else if (e.status === 401) {
            core.setState(tripId, { reset: true, auth: true });
          } else {
            core.setState(tripId, { reset: true, phase: 'offline',
              message: '暂时无法核验云端，显示最后同步的本机副本', messageKind: 'warn' });
          }
        }
      }
      var status = core.getStatus(tripId);
      if (core.currentUserId() !== userId || status.phase === 'auth' || status.phase === 'gone') {
        root.innerHTML = '<div class="op-banner" data-kind="error">'
          + (status.phase === 'gone' ? '行程已删除或访问权限已撤销，本机包已清理。' : '登录状态已失效，请重新登录后联网核验。') + '</div>';
        revokeViewerUrls();
        return;
      }
      var meta = await getStorage().refreshMeta(key);
      if (!meta || !meta.active || meta.format !== FORMAT) {
        root.innerHTML = '<div class="op-banner" data-kind="error">本机没有这份离线出行包' +
          '（可能被浏览器清理，或尚未保存）。' +
          (isOnlineNow() ? ' <a href="/trip-detail/?id=' + encodeURIComponent(tripId) + '">打开行程详情去保存</a>' : '') +
          '</div>';
        return;
      }
      return getStorage().getData(key, meta.active.storageVersion || meta.active.version).then(async function (rec) {
        if (core.currentUserId() !== userId) return;
        if (!rec || !rec.payload) {
          root.innerHTML = '<div class="op-banner" data-kind="error">离线数据不完整，' +
            '请联网后重新保存。</div>';
          return;
        }
        // 新快照到达后的本地预校验（目标已删→blocked；服务器值漂移→预标冲突），失败不阻断阅读
        try { await core.reconcileOps(tripId, rec.payload); } catch (e) {}
        if (core.currentUserId() !== userId) return;
        var view = await buildViewerView(tripId, rec);
        if (core.currentUserId() !== userId) return;
        renderViewer(root, tripId, meta, rec, view);
        wireViewerActions(tripId, meta, rec, view);
        // 打开阅读页 → 若有未同步修改则立即尝试同步（联网时）
        if (isOnlineNow() && view.ops.length) {
          core.syncPending(tripId, {}).catch(function () {});
        }
      });
    }).catch(function (e) {
      root.innerHTML = '<div class="op-banner" data-kind="error">读取本机离线数据失败：' +
        esc((e && e.message) || e) + '</div>' +
        '<button type="button" class="op-btn op-btn-primary" id="opvRetryStorage">重试打开离线数据库</button>';
      var retry = document.getElementById('opvRetryStorage');
      if (retry) retry.onclick = function () {
        if (global.TravelOSOfflineDB) global.TravelOSOfflineDB.close();
        sharedStorage = null;
        coreRef = null;
        mountViewer();
      };
    });
  }

  /** 读队列 → 叠加到服务器快照 → 取同步状态（供渲染与刷新复用）。 */
  async function buildViewerView(tripId, rec) {
    var core = ensureCore();
    var ops = [];
    try { ops = await core.listPending(tripId); } catch (e) {}
    var view = core.applyPending(rec.payload, ops);
    var sync = { counts: {}, total: ops.length, phase: 'idle', message: '' };
    try { sync = await core.syncStatus(tripId); } catch (e) {}
    return { data: view.data, marks: view.marks, ops: ops, sync: sync };
  }

  function renderViewer(root, tripId, meta, rec, view) {
    revokeViewerUrls();
    view = view || {};
    var marks = view.marks || {};
    var ops = view.ops || [];
    var sync = view.sync || { counts: {}, total: 0, phase: 'idle' };
    var data = view.data || rec.payload || {};
    var trip = data.trip || {};
    var active = meta.active;
    var online = isOnlineNow();
    var html = [];

    html.push('<div class="op-vhead"><div><h1>' + esc(trip.title || '未命名旅程') + '</h1>' +
      '<div class="op-dest">' + esc(trip.destination || '未填目的地') +
      (trip.startDate ? ' · ' + esc(String(trip.startDate).slice(0, 10)) +
        (trip.endDate ? ' – ' + esc(String(trip.endDate).slice(0, 10)) : '') : '') +
      (trip.status ? ' · ' + esc(trip.status) : '') +
      '</div></div><span class="op-status" data-state="' + (online ? 'ready' : 'offline') + '">' +
      (online ? '可离线使用' : '离线模式') + '</span></div>');

    html.push('<div class="op-banner" data-kind="' + (online ? '' : 'offline') + '" id="opvBanner">' +
      '<span>' + (online ? '' : '离线中 · ') + '最后同步 ' + esc(fmtTime(active.lastSyncAt)) +
      ' · 内容摘要 ' + esc(String(active.sourceDigest || '').slice(0, 12)) + '… · ' +
      esc(fmtBytes(active.dataBytes)) + '</span><span id="opvAction"></span></div>');

    /* 同步状态条（待同步数量 / 状态 / 手动同步入口） */
    var syncHtml = renderSyncBarHtml(sync, online);
    html.push('<div class="op-syncbar" id="opvSyncBar" data-phase="' + esc(sync.phase || 'idle') + '"' +
      (syncHtml ? '' : ' hidden') + '>' + syncHtml + '</div>');
    /* 修改明细面板（默认收起；冲突/失败时由 UI 打开） */
    html.push('<div class="op-opspanel" id="opvOpsPanel" hidden>' +
      '<div class="op-opshd">修改明细<span class="op-chip">' + ops.length + ' 条</span>' +
      '<button type="button" class="op-btn op-btn-ghost" data-op-act="ops-close">收起</button></div>' +
      '<div class="op-opsbody" id="opvOpsBody">' +
      renderOpsPanelHtml(ops, data, ensureCore().findTarget) + '</div></div>');

    /* 离线费用草稿（记一笔入口 + 草稿列表） */
    html.push('<section class="op-sec" id="opvExpenseDrafts"><h2>费用草稿 ' +
      '<span class="op-chip" id="opvDraftCount"></span>' +
      '<button type="button" class="op-btn op-btn-primary" id="opvAddDraft" ' +
      'style="float:right;padding:4px 12px;font-size:13px">+ 记一笔</button></h2>' +
      '<div id="opvDraftList"><div class="op-empty">暂无草稿。点击「记一笔」添加离线费用草稿。</div></div></section>');

    if (data.days && data.days.length) {
      html.push('<section class="op-sec"><h2>每日行程与地点 <span class="op-chip">可编辑时间与备注</span></h2>');
      var allCoords = [];
      data.days.forEach(function (d, di) {
        html.push('<div class="op-day"><h3>D' + (d.dayIndex != null ? d.dayIndex : (di + 1)) +
          (d.date ? ' · ' + esc(String(d.date).slice(0, 10)) : '') +
          (d.title ? ' · ' + esc(d.title) : '') + '</h3>');
        var places = d.places || [];
        if (!places.length) html.push('<div class="op-empty">当天没有地点。</div>');
        places.forEach(function (p, pi) {
          html.push('<div class="op-place" data-op-target="' + esc(p.id) + '">' +
            '<span class="op-no">' + (pi + 1) + '</span><div class="op-pbody">' +
            '<div class="op-pname">' + esc(p.name || '未命名地点') +
            (p.type ? ' <span class="op-badge mute">' + esc(p.type) + '</span>' : '') + '</div>' +
            (p.address ? '<div class="op-pmeta">' + esc(p.address) + '</div>' : '') +
            '<div class="op-edit">' +
            opFieldRow('place.update', p.id, 'startTime', '开始', p.startTime, marks) +
            opFieldRow('place.update', p.id, 'endTime', '结束', p.endTime, marks) +
            opFieldRow('place.update', p.id, 'notes', '备注', p.notes, marks) +
            '</div>' +
            (p.latitude != null && p.longitude != null
              ? '<div class="op-coord">' + esc(String(p.latitude)) + ', ' + esc(String(p.longitude)) + '</div>'
              : '') + '</div></div>');
          if (p.latitude != null && p.longitude != null) {
            allCoords.push({ lat: Number(p.latitude), lng: Number(p.longitude), name: p.name || '' });
          }
        });
        html.push('</div>');
      });
      if (allCoords.length >= 2) html.push(routeSketch(allCoords));
      else html.push('<div class="op-empty">坐标不足，未绘制路线示意。</div>');
      html.push('</section>');
    }

    if (data.bookings) {
      html.push('<section class="op-sec"><h2>预订 <span class="op-chip">' +
        data.bookings.length + ' 条</span></h2>');
      if (!data.bookings.length) html.push('<div class="op-empty">没有预订记录。</div>');
      data.bookings.forEach(function (b) {
        var when = [];
        if (b.startTime) when.push(fmtTime(b.startTime) +
          (b.startTimezone ? '（' + esc(b.startTimezone) + '）' : ''));
        if (b.endTime) when.push('→ ' + fmtTime(b.endTime));
        html.push('<div class="op-card"><div class="op-ct">' + esc(b.title || b.type || '预订') +
          (b.type ? '<span class="op-badge">' + esc(b.type) + '</span>' : '') +
          (b.cancelledAt ? '<span class="op-badge warn">已取消</span>' : '') + '</div>' +
          '<div class="op-cm">' + (when.length ? when.join(' ') : '时间未填') +
          (b.orderNo ? ' · 单号 ' + esc(b.orderNo) : '') +
          (b.confirmCode ? ' · 确认码 ' + esc(b.confirmCode) : '') +
          (b.amount != null ? ' · ' + esc(b.currency || 'CNY') + ' ' + esc(b.amount) : '') +
          '</div></div>');
      });
      html.push('</section>');
    }

    if (data.vouchers && data.vouchers.length) {
      html.push('<section class="op-sec"><h2>凭证信息 <span class="op-chip">' +
        data.vouchers.length + ' 条</span></h2>');
      data.vouchers.forEach(function (v) {
        html.push('<div class="op-card"><div class="op-ct">' + esc(v.title || '凭证') +
          (v.type ? '<span class="op-badge">' + esc(v.type) + '</span>' : '') + '</div>' +
          '<div class="op-cm">' + (v.startTime ? esc(fmtTime(v.startTime)) : '') +
          (v.orderNo ? ' · 单号 ' + esc(v.orderNo) : '') +
          (v.confirmCode ? ' · 确认码 ' + esc(v.confirmCode) : '') + '</div></div>');
      });
      html.push('</section>');
    }

    if (data.documents && data.documents.length) {
      html.push('<section class="op-sec"><h2>证件与票据 <span class="op-chip">' +
        data.documents.length + ' 条</span></h2>');
      data.documents.forEach(function (doc) {
        html.push('<div class="op-card"><div class="op-ct">' + esc(doc.title || doc.type || '证件') +
          (doc.type ? '<span class="op-badge mute">' + esc(doc.type) + '</span>' : '') + '</div>' +
          '<div class="op-cm">' + (doc.expiredAt ? '有效期至 ' + esc(String(doc.expiredAt).slice(0, 10)) : '') +
          (doc.notes ? ' · ' + esc(doc.notes) : '') + '</div></div>');
      });
      html.push('</section>');
    }

    if (data.packing) {
      html.push('<section class="op-sec"><h2>打包清单 <span class="op-chip">可勾选</span></h2>');
      if (!data.packing.length) html.push('<div class="op-empty">没有打包清单。</div>');
      data.packing.forEach(function (list) {
        var items = list.items || [];
        var done = items.filter(function (i) { return i.isPacked; }).length;
        html.push('<div class="op-pack-group"><h4>' + esc(list.name || '清单') +
          (list.category ? ' · ' + esc(list.category) : '') +
          ' <span class="op-badge mute">' + done + '/' + items.length + '</span></h4>');
        items.forEach(function (i) {
          html.push('<button type="button" class="op-pack-item' + (i.isPacked ? ' done' : '') +
            '" data-op-pack="' + esc(i.id) + '" aria-pressed="' + (i.isPacked ? 'true' : 'false') + '">' +
            '<span class="op-box">' + (i.isPacked ? '✓' : '') + '</span>' +
            '<span class="op-nm">' + esc(i.name) + (i.quantity > 1 ? ' ×' + i.quantity : '') + '</span>' +
            (i.notes ? '<span class="op-pmeta">（' + esc(i.notes) + '）</span>' : '') +
            opMarkHtml(marks, 'packing_item.set', i.id, 'isPacked') + '</button>');
        });
        html.push('</div>');
      });
      html.push('</section>');
    }

    if (data.weather && data.weather.rows && data.weather.rows.length) {
      html.push('<section class="op-sec"><h2>天气快照 ' +
        '<span class="op-chip">离线快照 · 非实时预报</span></h2>');
      html.push('<div class="op-cm" style="margin-bottom:8px;">获取于 ' +
        esc(fmtTime(data.weather.fetchedAt)) + '；这是保存时的副本，' +
        '<b>不代表当前实况或实时预报</b>。</div>');
      html.push('<div class="op-weather-grid">');
      data.weather.rows.forEach(function (w) {
        html.push('<div class="op-wday"><div class="op-wd">' +
          esc(String(w.date || '').slice(5, 10)) + '</div>' +
          '<div class="op-wt">' + esc(w.tempLow != null ? w.tempLow + '° / ' + w.tempHigh + '°' : '—') + '</div>' +
          '<div class="op-wc">' + esc(w.condition || '') +
          (w.rainChance != null ? '<br>降雨 ' + esc(w.rainChance) + '%' : '') + '</div></div>');
      });
      html.push('</div></section>');
    }

    var atts = data.attachments || [];
    html.push('<section class="op-sec"><h2>附件 <span class="op-chip">' + atts.length + ' 个</span></h2>');
    html.push('<div id="opvAttach">' + (atts.length ? '' : '<div class="op-empty">本次未保存附件。</div>') + '</div>');
    html.push('</section>');

    html.push('<div class="op-foot">这份离线包<b>支持在本机修改</b>：勾选/取消打包物品、修改已有地点的开始/结束时间与备注——' +
      '修改会先<b>保存在本机并标记「待同步」</b>，联网后按顺序自动提交（也可点「立即同步」）。' +
      '<b>不支持</b>新增或删除地点、调整顺序与坐标、离线结算、应用 AI 草稿（离线可新增费用草稿，联网确认后入账）；' +
      '预订、凭证、证件、天气与路线示意均为只读快照，路线<b>不是实时导航</b>。' +
      '服务器撤权或行程删除需联网后才能感知；完全离线期间显示最后一次同步的数据与本机待同步修改。</div>');

    root.innerHTML = html.join('');
    if (atts.length) renderAttachments(document.getElementById('opvAttach'), atts, tripId);
  }

  function routeSketch(coords) {
    var lats = coords.map(function (c) { return c.lat; });
    var lngs = coords.map(function (c) { return c.lng; });
    var minLat = Math.min.apply(null, lats), maxLat = Math.max.apply(null, lats);
    var minLng = Math.min.apply(null, lngs), maxLng = Math.max.apply(null, lngs);
    var spanLat = (maxLat - minLat) || 1, spanLng = (maxLng - minLng) || 1;
    var W = 720, H = 200, PAD = 30;
    var pts = coords.map(function (c) {
      var x = PAD + ((c.lng - minLng) / spanLng) * (W - PAD * 2);
      var y = H - PAD - ((c.lat - minLat) / spanLat) * (H - PAD * 2);
      return { x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10, name: c.name };
    });
    var poly = pts.map(function (p) { return p.x + ',' + p.y; }).join(' ');
    var dots = pts.map(function (p) {
      return '<circle cx="' + p.x + '" cy="' + p.y + '" r="5"/>' +
        '<text x="' + p.x + '" y="' + Math.max(12, p.y - 10) + '" text-anchor="middle" ' +
        'font-size="11" fill="currentColor" opacity=".8">' + esc((p.name || '').slice(0, 8)) + '</text>';
    }).join('');
    return '<div class="op-sketch"><svg viewBox="0 0 ' + W + ' ' + H + '" role="img" ' +
      'aria-label="地点顺序连线示意"><polyline points="' + poly + '" fill="none" ' +
      'stroke="currentColor" stroke-width="2" stroke-dasharray="6 5" opacity=".65"/>' +
      dots + '</svg><div class="op-sketch-note">按保存的经纬度连线的<b>顺序示意</b>，' +
      '<b>不是实时导航或道路路线</b>；完整地图需联网打开地图页。</div></div>';
  }

  function renderAttachments(host, atts, tripId) {
    if (!host) return;
    var core = ensureCore();
    var userId = core.currentUserId();
    var key = core.keyOf(userId, tripId);
    var st = getStorage();
    var meta = st.getMeta(key);
    if (!meta || !meta.active) return;
    var version = meta.active.storageVersion || meta.active.version;
    st.getData(key, version).then(function (rec) {
      if (!rec) return null;
      return Promise.all(atts.map(function (a) {
        return st.getAttach(key, version, a.id);
      })).then(function (recs) { return { rec: rec, recs: recs }; });
    }).then(function (result) {
      if (!result) return;
      if (core.currentUserId() !== userId || !host.isConnected) return;
      var html = [];
      atts.forEach(function (a, i) {
        var r = result.recs[i];
        html.push('<div class="op-card op-att"><img class="op-thumb" alt="" hidden>' +
          '<div class="op-anm"><div class="n">' + esc(a.name) + '</div>' +
          '<div class="s">' + (a.scope === 'document' ? '证件/票据' : '凭证') + ' · ' +
          fmtBytes(r ? r.size : a.size) + (a.sensitive ? ' · 敏感' : '') + '</div></div>' +
          (r && r.blob ? '' : '<span class="op-pmeta">未找到</span>') + '</div>');
      });
      host.innerHTML = html.join('');
      var cards = host.querySelectorAll('.op-att');
      atts.forEach(function (a, i) {
        var r = result.recs[i];
        if (!r || !r.blob || !cards[i]) return;
        var url;
        try { url = URL.createObjectURL(r.blob); } catch (e) { return; }
        viewerUrls.push(url);
        var isImg = /\.(png|jpe?g|gif|webp|bmp)$/i.test(a.name) ||
          /^image\//.test(r.blob.type || '');
        if (isImg) {
          var img = cards[i].querySelector('.op-thumb');
          if (img) { img.src = url; img.hidden = false; img.alt = a.name; }
        } else {
          var link = document.createElement('a');
          link.href = url; link.target = '_blank'; link.rel = 'noopener';
          link.textContent = '打开';
          cards[i].appendChild(link);
        }
      });
    }).catch(function () {
      host.innerHTML = '<div class="op-empty">附件读取失败，请联网后重新保存。</div>';
    });
  }

  function wireViewerActions(tripId, meta, rec, initialView) {
    var root = document.getElementById('opvRoot');
    var host = document.getElementById('opvAction');
    if (!root || !host) return;
    var core = ensureCore();
    // 同页重复挂载：只重绘，不重复注册监听与订阅
    if (root._opvWired && root._opvTrip === tripId && root._opvRerender) {
      root._opvRerender();
      return;
    }
    var boundUserId = core.currentUserId();
    var renderedVersion = meta.active.storageVersion || meta.active.version;
    var reloading = false;
    var curView = initialView;   // Include persisted edits immediately after opening/reloading.
    var opsOpen = false;         // 修改明细展开态（跨重绘保留）

    function refresh() {
      var st = core.getStatus(tripId);
      if (core.currentUserId() !== boundUserId || st.phase === 'auth' || st.phase === 'gone') {
        revokeViewerUrls();
        // gone 优先展示同步阶段给出的具体说明（含「N 条未同步修改无法提交」）
        var goneText = st.phase === 'gone'
          ? (st.message || '行程已删除或访问权限已撤销，本机包已清理。')
          : '账号或访问权限已失效，请重新登录并联网核验。';
        root.innerHTML = '<div class="op-banner" data-kind="error">' + goneText + '</div>';
        var form = document.getElementById('dfSave');
        if (form) form.closest('[data-opv-draft-form]').remove();
        global.dispatchEvent(new CustomEvent('travelos:offline-access-lost'));
        return;
      }
      var current = getStorage().getMeta(core.keyOf(boundUserId, tripId));
      var currentVersion = current && current.active && (current.active.storageVersion || current.active.version);
      if (currentVersion && currentVersion !== renderedVersion && !reloading) {
        reloading = true; location.reload(); return;
      }
      var actionHost = document.getElementById('opvAction');
      if (!actionHost) return;
      actionHost.innerHTML = '';
      if (st.phase === 'downloading' || st.phase === 'updating') {
        var span = document.createElement('span');
        span.textContent = (st.progress && st.progress.label) || '同步中…';
        actionHost.appendChild(span);
        var cancel = document.createElement('button');
        cancel.className = 'op-btn op-btn-danger'; cancel.type = 'button';
        cancel.textContent = '取消';
        cancel.style.cssText = 'padding:4px 10px;font-size:12px;';
        cancel.onclick = function () { core.cancelDownload(tripId); };
        actionHost.appendChild(cancel);
        return;
      }
      if (st.phase === 'update' || st.phase === 'error' || st.phase === 'ready') {
        var b = document.createElement('button');
        b.className = 'op-btn op-btn-primary'; b.type = 'button';
        b.textContent = st.phase === 'update' ? '立即同步'
          : (st.phase === 'error' ? '重试同步' : '立即同步');
        b.onclick = function () {
          b.disabled = true; b.textContent = '同步中…';
          core.downloadPack(tripId, meta.active.selections, { mode: 'update' })
            .then(function () { location.reload(); })
            .catch(function () { b.disabled = false; b.textContent = '立即同步'; });
        };
        actionHost.appendChild(b);
        if (st.phase === 'ready') {
          var s5 = document.createElement('span');
          s5.textContent = ' 已是最新（' + fmtTime(st.lastSyncAt) + '）';
          actionHost.appendChild(s5);
        }
      } else if (st.phase === 'auth') {
        var a = document.createElement('a');
        a.href = '/login/';
        a.textContent = '登录已过期，重新登录后同步';
        actionHost.appendChild(a);
      } else if (st.phase === 'gone') {
        var s2 = document.createElement('span');
        s2.textContent = '行程已删除或权限被撤销，本机副本已清理';
        actionHost.appendChild(s2);
      } else if (st.phase === 'offline') {
        var s3 = document.createElement('span');
        s3.textContent = st.message || '离线中，联网后可检查更新';
        actionHost.appendChild(s3);
        if (isOnlineNow()) {
          var retry = document.createElement('button');
          retry.type = 'button'; retry.className = 'op-btn op-btn-primary'; retry.textContent = '重新核验';
          retry.onclick = function () { core.checkVersion(tripId, { force: true, auto: true }).catch(function () {}); };
          actionHost.appendChild(retry);
        }
      }
    }

    /* ---------- 同步状态条 / 修改明细（局部刷新，不重建表单，避免打断输入） ---------- */
    function renderSyncBar(sync) {
      var bar = document.getElementById('opvSyncBar');
      if (!bar) return;
      bar.setAttribute('data-phase', sync.phase || 'idle');
      var html = renderSyncBarHtml(sync, isOnlineNow());
      bar.innerHTML = html;
      bar.hidden = !html;
    }
    function renderOpsPanel(ops) {
      if (curView) curView.ops = ops;
      var panel = document.getElementById('opvOpsPanel');
      var body = document.getElementById('opvOpsBody');
      if (!panel || !body) return;
      var data = curView ? curView.data : (rec && rec.payload) || {};
      body.innerHTML = renderOpsPanelHtml(ops, data, core.findTarget);
      var chip = panel.querySelector('.op-chip');
      if (chip) chip.textContent = ops.length + ' 条';
      panel.hidden = !opsOpen;
    }
    function showEditMsg(text, kind) {
      var bar = document.getElementById('opvSyncBar');
      if (!bar || !text) return;
      var msg = document.getElementById('opvEditMsg');
      if (!msg) {
        msg = document.createElement('div');
        msg.id = 'opvEditMsg';
        msg.className = 'op-banner';
        bar.parentNode.insertBefore(msg, bar.nextSibling);
      }
      msg.setAttribute('data-kind', kind || 'warn');
      msg.textContent = text;
      if (kind === 'ok') {
        setTimeout(function () {
          if (msg.parentNode && msg.textContent === text) msg.parentNode.removeChild(msg);
        }, 4000);
      }
    }

    var lastTotal = -1;
    function onSyncStatus(sync) {
      if (sync.tripId !== tripId) return;
      if (core.currentUserId() !== boundUserId) return;
      renderSyncBar(sync);
      // 队列长度变化 → 某些操作已落定（载荷已回填权威值）→ 重绘以更新显示与标记
      var total = sync.total || 0;
      if (lastTotal >= 0 && total !== lastTotal) {
        lastTotal = total;
        rerender().then(function () { if (opsOpen) renderOpsPanel(curView ? curView.ops : []); });
        return;
      }
      lastTotal = total;
      core.listPending(tripId).then(function (ops) {
        if (core.currentUserId() !== boundUserId) return;
        renderOpsPanel(ops);
      }).catch(function () {});
    }

    /* ---------- 重绘（换叠加视图；表单已提交 change，失焦无副作用） ---------- */
    function rerender() {
      var key = core.keyOf(boundUserId, tripId);
      return core.ready.then(function () {
        return getStorage().refreshMeta(key);
      }).then(function (m) {
        if (!m || !m.active || core.currentUserId() !== boundUserId) return null;
        var version = m.active.storageVersion || m.active.version;
        if (version !== renderedVersion) {         // 换包 → 走既有重载路径
          if (!reloading) { reloading = true; location.reload(); }
          return null;
        }
        return getStorage().getData(key, version).then(function (r) { return { m: m, r: r }; });
      }).then(async function (pair) {
        if (!pair || !pair.r || !pair.r.payload || core.currentUserId() !== boundUserId) return null;
        var view = await buildViewerView(tripId, pair.r);
        if (core.currentUserId() !== boundUserId) return null;
        curView = view;
        renderViewer(root, tripId, pair.m, pair.r, view);
        if (refreshDraftSection) refreshDraftSection();
        renderSyncBar(view.sync);
        renderOpsPanel(view.ops);
        return view;
      }).catch(function () { return null; });
    }

    /* ---------- 本地修改提交 ---------- */
    function saveEdit(targetId, fields) {
      return core.saveLocalEdit(tripId, { type: 'place.update', targetId: targetId, fields: fields })
        .then(function () {
          showEditMsg('已保存在本机，待同步', 'ok');
          return rerender();
        })
        .catch(function (e) {
          var msg = (e && e.message) || '保存失败';
          if (e && e.kind === 'conflict-blocked') { opsOpen = true; }
          showEditMsg(msg, 'error');
          if (e && (e.kind === 'conflict-blocked' || e.kind === 'busy-target')) {
            core.listPending(tripId).then(function (ops) { renderOpsPanel(ops); }).catch(function () {});
          } else {
            rerender();                       // 校验失败 → 还原输入框显示
          }
        });
    }
    function togglePack(targetId) {
      var data = curView ? curView.data : (rec && rec.payload) || {};
      var t = core.findTarget(data, 'packing_item.set', targetId);
      if (!t) { showEditMsg('目标记录已不存在（不会自动重建）', 'error'); return; }
      var next = !t.isPacked;
      core.saveLocalEdit(tripId, { type: 'packing_item.set', targetId: targetId,
        fields: { isPacked: next } })
        .then(function () {
          showEditMsg('已保存在本机，待同步', 'ok');
          return rerender();
        })
        .catch(function (e) {
          var msg = (e && e.message) || '保存失败';
          if (e && e.kind === 'conflict-blocked') opsOpen = true;
          showEditMsg(msg, 'error');
          rerender();
        });
    }

    /* ---------- 事件委托（root 存活于 innerHTML 重建，只注册一次） ---------- */
    root._opvTrip = tripId;
    if (!root._opvWired) {
      root._opvWired = true;
      root.addEventListener('change', function (e) {
        var el = e.target;
        if (!el || !el.dataset || !el.dataset.opField) return;
        var place = el.closest ? el.closest('[data-op-target]') : null;
        if (!place) return;
        var targetId = place.getAttribute('data-op-target');
        var field = el.dataset.opField;
        var val = el.value;
        if (val === (el.dataset.orig || '')) return;            // 无变化不入队
        var newValue;
        if (field === 'startTime' || field === 'endTime') newValue = fromLocalInput(val);
        else newValue = val === '' ? null : val;
        var fields = {}; fields[field] = newValue;
        saveEdit(targetId, fields);
      });
      root.addEventListener('click', function (e) {
        if (!e.target || !e.target.closest) return;
        var pack = e.target.closest('[data-op-pack]');
        if (pack) { togglePack(pack.getAttribute('data-op-pack')); return; }
        var act = e.target.closest('[data-op-act]');
        if (!act) return;
        var kind = act.getAttribute('data-op-act');
        var opId = act.getAttribute('data-opid');
        if (kind === 'sync-now') {
          act.disabled = true;
          core.syncPending(tripId, { manual: true }).catch(function () {})
            .then(function () { act.disabled = false; });
          return;
        }
        if (kind === 'ops-toggle') { opsOpen = !opsOpen; renderOpsPanel(curView ? curView.ops : []); return; }
        if (kind === 'ops-close') { opsOpen = false; renderOpsPanel(curView ? curView.ops : []); return; }
        if (kind === 'discard') {
          if (!window.confirm('放弃这条本地修改？显示将恢复为服务器快照（本机修改不可恢复）。')) return;
          core.discardOp(tripId, opId).then(function () {
            showEditMsg('已放弃该修改', 'ok');
            return rerender();
          }).catch(function (err) { showEditMsg((err && err.message) || '操作失败', 'error'); });
          return;
        }
        if (kind === 'retry') {
          core.retryOp(tripId, opId).catch(function () {}).then(function () { return rerender(); });
          return;
        }
        if (kind === 'resolve-server' || kind === 'resolve-local') {
          if (kind === 'resolve-server' &&
              !window.confirm('使用服务器版本并放弃这条本地修改？')) return;
          act.disabled = true;
          core.resolveConflict(tripId, opId, kind === 'resolve-server' ? 'server' : 'local')
            .catch(function () {}).then(function () { return rerender(); });
          return;
        }
      });
    }

    core.subscribe(function (s) { if (s.tripId === tripId) refresh(); });
    var unsubSync = core.subscribeSync(onSyncStatus);
    refresh();
    core.syncStatus(tripId).then(onSyncStatus).catch(function () {});

    /* ---------- 同步触发：回前台 / 网络恢复（探活成功） / 手动 ---------- */
    function maybeSync() {
      core.listPending(tripId).then(function (ops) {
        if (ops && ops.length) core.syncPending(tripId, {}).catch(function () {});
      }).catch(function () {});
    }
    var onOnline = function () {
      probeServerOk(3).then(function (ok) {
        if (!ok) return;
        core.checkVersion(tripId, { auto: true, force: true }).catch(function () {});
        maybeSync();
      });
    };
    global.addEventListener('online', onOnline);
    var onVisible = function () {
      if (document.visibilityState !== 'visible') return;
      core.scheduleCheck(tripId, { auto: true });
      maybeSync();
    };
    document.addEventListener('visibilitychange', onVisible);
    installMutationHook();

    // 卸载时解除（同页二次挂载）
    if (root._opvUnsub) { try { root._opvUnsub(); } catch (e) {} }
    root._opvUnsub = function () {
      unsubSync();
      global.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisible);
    };
    root._opvRerender = rerender;

    /* ---------- 离线费用草稿（记一笔 / 列表 / 提交） ---------- */
    var draftsApi = global.TravelOSExpenseDrafts;
    // renderViewer replaces the entire root after edits and sync.
    var refreshDraftSection = function () {
      var errHost = document.getElementById('opvDraftList');
      var errBtn = document.getElementById('opvAddDraft');
      if (errHost) errHost.innerHTML = '<div class="op-empty" style="color:var(--ui-danger,#D2543A)">离线记账模块加载失败，请刷新页面重试。</div>';
      if (errBtn) { errBtn.disabled = true; errBtn.textContent = '模块未加载'; }
    };
    if (!draftsApi) refreshDraftSection();
    if (draftsApi) {
      var userId = core.currentUserId();

      var viewerEpoch = global.localStorage.getItem('travelos.offline.epoch.' + userId) || '';
      function viewerCurrent() {
        return core.currentUserId() === userId &&
          (global.localStorage.getItem('travelos.offline.epoch.' + userId) || '') === viewerEpoch;
      }
      global.addEventListener('travelos:drafts-changed', renderDrafts);
      var cleanupViewer = root._opvUnsub;
      root._opvUnsub = function () {
        global.removeEventListener('travelos:drafts-changed', renderDrafts);
        cleanupViewer();
      };
      function draftChanged() {
        global.dispatchEvent(new CustomEvent('travelos:drafts-changed'));
        try { global.localStorage.setItem('travelos.drafts.updated', String(Date.now())); } catch (_) {}
      }
      function renderDrafts() {
        if (!viewerCurrent()) return;
        var host = document.getElementById('opvDraftList');
        var chip = document.getElementById('opvDraftCount');
        if (!host) return;
        draftsApi.listDrafts(userId, tripId).then(function (list) {
          if (!viewerCurrent() || !host.isConnected) return;
          if (chip) {
            var pending = list.filter(function (d) { return d.status !== 'submitted'; }).length;
            chip.textContent = pending > 0 ? pending + ' 条待处理' : list.length + ' 条';
          }
          if (!list.length) {
            host.innerHTML = '<div class="op-empty">暂无草稿。点击「记一笔」添加离线费用草稿。</div>';
            return;
          }
          host.innerHTML = list.map(function (d) {
            var statusText = { local: '仅保存在本机，尚未入账', submitting: '正在提交…',
              submitted: '已入账', failed: '提交失败，可修正后重新确认',
              'result-unknown': '提交结果待确认（已冻结）', 'auth-required': '登录已过期（原提交已冻结）' }[d.status] || d.status;
            var statusColor = { local: 'var(--ui-muted,#888)', submitting: 'var(--ui-primary,#3B82F6)',
              submitted: 'var(--ui-success,#22C55E)', failed: 'var(--ui-danger,#D2543A)',
              'result-unknown': 'var(--ui-warning,#F59E0B)', 'auth-required': 'var(--ui-warning,#F59E0B)' }[d.status] || '';
            return '<div class="op-place" data-version="' + d.version + '" data-draft-id="' + esc(d.draftId) + '" style="margin-bottom:8px">' +
              '<div class="op-pbody">' +
              '<div class="op-pname">' + esc(d.title || d.category) +
              ' <b>' + esc(d.amount) + ' ' + esc(d.currency) + '</b></div>' +
              '<div style="font-size:12px;color:' + statusColor + '">' + esc(statusText) + '</div>' +
              (d.validation && d.validation.errors ?
                '<div style="font-size:11px;color:var(--ui-danger,#D2543A)">' +
                esc(d.validation.errors.join('；')) + '</div>' : '') +
              '<div style="margin-top:4px;display:flex;gap:6px;flex-wrap:wrap">' +
              (d.status === 'local' || d.status === 'failed' ?
                '<button type="button" class="op-btn op-btn-ghost" data-draft-act="edit" data-id="' + esc(d.draftId) + '" style="font-size:12px;padding:2px 8px">编辑</button>' +
                '<button type="button" class="op-btn op-btn-ghost" data-draft-act="delete" data-id="' + esc(d.draftId) + '" style="font-size:12px;padding:2px 8px">删除</button>' : '') +
              (d.status === 'local' || d.status === 'failed' ?
                '<button type="button" class="op-btn op-btn-primary" data-draft-act="submit" data-id="' + esc(d.draftId) + '" style="font-size:12px;padding:2px 8px">确认入账</button>' : '') +
              (d.status === 'result-unknown' || d.status === 'auth-required' ?
                '<button type="button" class="op-btn op-btn-primary" data-draft-act="check" data-id="' + esc(d.draftId) + '" style="font-size:12px;padding:2px 8px">查询结果</button>' +
                '<button type="button" class="op-btn op-btn-ghost" data-draft-act="submit" data-id="' + esc(d.draftId) + '" style="font-size:12px;padding:2px 8px">按原提交重试</button>' : '') +
              (d.status === 'submitted' && d.expenseId ?
                '<a class="op-btn op-btn-ghost" href="/expenses/?trip=' + encodeURIComponent(tripId) + '" style="font-size:12px;padding:2px 8px;text-decoration:none">查看费用</a>' : '') +
              '</div></div></div>';
          }).join('');
        }).catch(function (e) {
          host.innerHTML = '<div class="op-empty">草稿加载失败：' + esc(e.message) + '</div>';
        });
      }

      function showDraftForm(existing) {
        if (!viewerCurrent()) return;
        // 获取离线快照中的 expenseMeta（成员/币种）
        var expMeta = (curView && curView.data && curView.data.expenseMeta) || {};
        var members = expMeta.members || [];
        var currencies = (expMeta.currencies || ['CNY']).slice();
        if (existing && currencies.indexOf(existing.currency) < 0) currencies.push(existing.currency);
        if (!members.length) {
          alert('离线包缺少成员信息，请联网更新离线包后再记账。');
          return;
        }
        var overlay = document.createElement('div');
        overlay.setAttribute('data-opv-draft-form', '');
        overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:100;display:flex;align-items:center;justify-content:center;padding:16px';
        var isEdit = !!existing;
        var curSplit = existing ? existing.splitType : 'equal';
        var memberOpts = members.map(function (m) {
          return '<option value="' + esc(m.userId) + '">' + esc(m.displayName || m.userId) + '</option>';
        }).join('');
        var curSel = function (uid) { return uid === (existing ? existing.payerUserId : userId) ? ' selected' : ''; };
        overlay.innerHTML = '<div style="background:var(--ui-bg,#fff);border-radius:12px;padding:20px;max-width:440px;width:100%;max-height:85vh;overflow-y:auto">' +
          '<h3 style="margin:0 0 12px">' + (isEdit ? '编辑草稿' : '记一笔（离线草稿）') + '</h3>' +
          '<label style="display:block;margin-bottom:8px;font-size:13px">金额 *' +
          '<input id="dfAmount" type="number" step="0.01" min="0.01" value="' + esc(existing ? existing.amount : '') + '" style="width:100%;padding:6px;border:1px solid var(--ui-border,#ddd);border-radius:6px;margin-top:2px"></label>' +
          '<label style="display:block;margin-bottom:8px;font-size:13px">币种' +
          '<select id="dfCurrency" style="width:100%;padding:6px;border:1px solid var(--ui-border,#ddd);border-radius:6px;margin-top:2px">' +
          currencies.map(function (c) {
            return '<option value="' + esc(c) + '"' + ((existing ? existing.currency : 'CNY') === c ? ' selected' : '') + '>' + esc(c) + '</option>';
          }).join('') + '</select></label>' +
          '<label style="display:block;margin-bottom:8px;font-size:13px">分类' +
          '<select id="dfCategory" style="width:100%;padding:6px;border:1px solid var(--ui-border,#ddd);border-radius:6px;margin-top:2px">' +
          ['food:餐饮', 'transport:交通', 'hotel:住宿', 'ticket:门票', 'shopping:购物', 'activity:活动', 'other:其他']
            .map(function (s) {
              var parts = s.split(':');
              return '<option value="' + parts[0] + '"' + (existing && existing.category === parts[0] ? ' selected' : '') + '>' + parts[1] + '</option>';
            }).join('') + '</select></label>' +
          '<label style="display:block;margin-bottom:8px;font-size:13px">付款人' +
          '<select id="dfPayer" style="width:100%;padding:6px;border:1px solid var(--ui-border,#ddd);border-radius:6px;margin-top:2px">' +
          members.map(function (m) {
            return '<option value="' + esc(m.userId) + '"' + curSel(m.userId) + '>' + esc(m.displayName || m.userId) + '</option>';
          }).join('') + '</select></label>' +
          '<label style="display:block;margin-bottom:8px;font-size:13px">标题' +
          '<input id="dfTitle" value="' + esc(existing ? existing.title : '') + '" style="width:100%;padding:6px;border:1px solid var(--ui-border,#ddd);border-radius:6px;margin-top:2px"></label>' +
          '<label style="display:block;margin-bottom:8px;font-size:13px">消费时间' +
          '<input id="dfSpentAt" type="date" value="' + esc(existing && existing.spentAt ? String(existing.spentAt).slice(0, 10) : '') + '" style="width:100%;padding:6px;border:1px solid var(--ui-border,#ddd);border-radius:6px;margin-top:2px"></label>' +
          '<label style="display:block;margin-bottom:8px;font-size:13px">备注' +
          '<textarea id="dfNotes" rows="2" style="width:100%;padding:6px;border:1px solid var(--ui-border,#ddd);border-radius:6px;margin-top:2px">' + esc(existing ? existing.notes : '') + '</textarea></label>' +
          '<label style="display:block;margin-bottom:4px;font-size:13px">分摊方式</label>' +
          '<div style="display:flex;gap:6px;margin-bottom:8px">' +
          ['equal:均摊', 'ratio:按比例', 'amount:按金额'].map(function (s) {
            var parts = s.split(':');
            return '<label style="font-size:12px"><input type="radio" name="dfSplit" value="' + parts[0] + '"' +
              (curSplit === parts[0] ? ' checked' : '') + '> ' + parts[1] + '</label>';
          }).join('') + '</div>' +
          '<div id="dfSharesArea"></div>' +
          '<div id="dfPreview" style="font-size:12px;margin-top:8px;color:var(--ui-muted,#888)"></div>' +
          '<div style="display:flex;gap:8px;justify-content:flex-end;margin-top:16px">' +
          '<button type="button" id="dfCancel" class="op-btn op-btn-ghost">取消</button>' +
          '<button type="button" id="dfSave" class="op-btn op-btn-primary">保存在本机</button>' +
          '</div>' +
          '<div id="dfMsg" style="font-size:12px;margin-top:8px;min-height:16px"></div></div>';
        document.body.appendChild(overlay);

        function renderSharesArea() {
          var area = overlay.querySelector('#dfSharesArea');
          var splitType = overlay.querySelector('input[name="dfSplit"]:checked').value;
          if (splitType === 'equal') {
            area.innerHTML = '<div style="font-size:12px;margin-bottom:8px">参与分摊成员：</div>' +
              '<div style="display:flex;flex-wrap:wrap;gap:8px">' +
              members.map(function (m) {
                var checked = existing && (existing.shareUserIds || []).indexOf(m.userId) >= 0;
                return '<label style="font-size:12px"><input type="checkbox" class="dfShareChk" value="' + esc(m.userId) + '"' + (checked ? ' checked' : '') + '> ' + esc(m.displayName || m.userId) + '</label>';
              }).join('') + '</div>';
          } else {
            var rows = (existing && existing.shares && existing.shares.length) ? existing.shares : members.map(function (m) {
              return { userId: m.userId, ratio: '1', shareAmount: '' };
            });
            area.innerHTML = '<table style="width:100%;font-size:12px"><tr><th>成员</th><th>' +
              (splitType === 'ratio' ? '比例' : '金额') + '</th></tr>' +
              rows.map(function (r, i) {
                var name = (members.filter(function (m) { return m.userId === r.userId; })[0] || {}).displayName || r.userId;
                return '<tr><td>' + esc(name) + '</td><td><input type="number" step="' +
                  (splitType === 'ratio' ? '0.1' : '0.01') + '" min="0" class="dfShareVal" data-uid="' + esc(r.userId) + '" value="' +
                  esc(splitType === 'ratio' ? (r.ratio || '') : (r.shareAmount || '')) + '" style="width:80px;padding:2px;border:1px solid var(--ui-border,#ddd);border-radius:4px"></td></tr>';
              }).join('') + '</table>';
          }
          updatePreview();
        }

        function updatePreview() {
          var amt = overlay.querySelector('#dfAmount').value.trim();
          var splitType = overlay.querySelector('input[name="dfSplit"]:checked').value;
          var draft = { amount: amt, splitType: splitType, payerUserId: overlay.querySelector('#dfPayer').value, memberIds: members.map(function (m) { return m.userId; }) };
          if (splitType === 'equal') {
            draft.shareUserIds = Array.prototype.slice.call(overlay.querySelectorAll('.dfShareChk:checked')).map(function (c) { return c.value; });
          } else {
            draft.shares = Array.prototype.slice.call(overlay.querySelectorAll('.dfShareVal')).map(function (inp) {
              var obj = { userId: inp.getAttribute('data-uid') };
              obj[splitType === 'ratio' ? 'ratio' : 'shareAmount'] = inp.value;
              return obj;
            });
          }
          try {
            var preview = draftsApi.previewShares(draft);
            var pv = overlay.querySelector('#dfPreview');
            if (preview.length) {
              pv.innerHTML = '分摊预览：' + preview.map(function (s) {
                var name = (members.filter(function (m) { return m.userId === s.userId; })[0] || {}).displayName || s.userId;
                return esc(name) + ' ' + s.shareAmount + ' ' + esc(overlay.querySelector('#dfCurrency').value);
              }).join('、');
            } else {
              pv.textContent = '';
            }
          } catch (e) {}
        }

        renderSharesArea();
        overlay.addEventListener('change', function (e) {
          if (e.target.name === 'dfSplit') renderSharesArea();
          else if (e.target.classList.contains('dfShareChk') || e.target.classList.contains('dfShareVal') || e.target.id === 'dfAmount' || e.target.id === 'dfCurrency' || e.target.id === 'dfPayer') updatePreview();
        });

        overlay.querySelector('#dfCancel').onclick = function () { overlay.remove(); };
        overlay.querySelector('#dfSave').onclick = function () {
          var msg = overlay.querySelector('#dfMsg');
          var splitType = overlay.querySelector('input[name="dfSplit"]:checked').value;
          var fields = {
            amount: overlay.querySelector('#dfAmount').value.trim(),
            currency: overlay.querySelector('#dfCurrency').value,
            category: overlay.querySelector('#dfCategory').value,
            payerUserId: overlay.querySelector('#dfPayer').value,
            title: overlay.querySelector('#dfTitle').value.trim(),
            notes: overlay.querySelector('#dfNotes').value.trim(),
            spentAt: overlay.querySelector('#dfSpentAt').value,
            splitType: splitType
          };
          if (splitType === 'equal') {
            fields.shareUserIds = Array.prototype.slice.call(overlay.querySelectorAll('.dfShareChk:checked')).map(function (c) { return c.value; });
          } else {
            fields.shares = Array.prototype.slice.call(overlay.querySelectorAll('.dfShareVal')).map(function (inp) {
              var obj = { userId: inp.getAttribute('data-uid') };
              obj[splitType === 'ratio' ? 'ratio' : 'shareAmount'] = inp.value;
              return obj;
            });
          }
          var saveButton = overlay.querySelector('#dfSave');
          if (saveButton.disabled) return;
          saveButton.disabled = true;
          Promise.resolve().then(function () {
            return existing
              ? draftsApi.updateDraft(userId, tripId, existing.draftId, fields, existing.version, expMeta, viewerEpoch)
              : draftsApi.createDraft(userId, tripId, fields, expMeta, viewerEpoch);
          }).then(function () {
            msg.style.color = 'var(--ui-success,#22C55E)';
            msg.textContent = '已保存在本机';
            setTimeout(function () { overlay.remove(); draftChanged(); }, 600);
          }).catch(function (err) {
            saveButton.disabled = false;
            msg.style.color = 'var(--ui-danger,#D2543A)';
            if (err.message === 'version-conflict') {
              msg.textContent = '此草稿已被其他标签页修改，请刷新后重试';
            } else if (err.message === 'draft-frozen') {
              msg.textContent = '草稿正在提交中，无法编辑';
            } else {
              msg.textContent = '保存失败：' + err.message;
            }
          });
        };
      }

      // 绑定按钮
      function bindDraftSection() {
        var addBtn = document.getElementById('opvAddDraft');
        if (addBtn) addBtn.onclick = function () { showDraftForm(null); };

        // 事件委托（编辑/删除/提交/查询）
        document.getElementById('opvDraftList').onclick = function (e) {
          if (!viewerCurrent()) return;
          var btn = e.target.closest('[data-draft-act]');
          if (!btn) return;
          var act = btn.getAttribute('data-draft-act');
          var draftId = btn.getAttribute('data-id');
          var version = Number(btn.closest('[data-version]').dataset.version);
          if (act === 'edit') {
            draftsApi.getDraft(userId, tripId, draftId).then(function (d) {
              if (d) showDraftForm(d);
            });
          } else if (act === 'delete') {
            if (confirm('确定删除这条草稿？')) {
              draftsApi.deleteDraft(userId, tripId, draftId, version, viewerEpoch).then(draftChanged).catch(function (err) {
                alert(err.message); renderDrafts();
              });
            }
          } else if (act === 'submit') {
            if (!isOnlineNow()) {
              alert('当前离线，无法提交。请联网后在「费用草稿」中确认入账。');
              return;
            }
            if (global.TravelOSExpenseConfirm) global.TravelOSExpenseConfirm.open(tripId);
            else alert('确认中心未加载，请刷新后重试。');
          } else if (act === 'check') {
            if (global.TravelOSExpenseConfirm) global.TravelOSExpenseConfirm.open(tripId);
          }
        };

      }
      refreshDraftSection = function () {
        bindDraftSection();
        renderDrafts();
      };
      bindDraftSection();
      draftsApi.recoverSubmitting(userId, tripId).then(renderDrafts).catch(function (e) {
        var host = document.getElementById('opvDraftList');
        if (host) host.innerHTML = '<div class="op-empty">草稿数据库打开失败：' + esc(e.message) + '</div><button type="button" class="op-btn" id="opvRetryDrafts">重试</button>';
        var retry = document.getElementById('opvRetryDrafts');
        if (retry) retry.onclick = function () { if (global.TravelOSOfflineDB) global.TravelOSOfflineDB.close(); renderDrafts(); };
      });
    }
  }

  /* ============================================================
   * 导出
   * ============================================================ */
  global.TravelOSOffline = {
    /* 测试钩子 */
    createCore: createOfflineCore,
    makeMemoryAdapter: makeMemoryAdapter,
    makeIdbAdapter: makeIdbAdapter,
    fmtBytes: fmtBytes,
    fmtTime: fmtTime,
    dayKey: dayKey,
    SCOPE_DEFS: SCOPE_DEFS,
    defaultSelections: defaultSelections,
    /* 页面入口 */
    mountTripPage: mountTripPage,
    mountHomeNudge: mountHomeNudge,
    mountViewer: mountViewer,
    /* 账号与能力 */
    clearAccountOnLogout: clearAccountOnLogout,
    sweepOtherAccounts: sweepOtherAccounts,
    ensureServiceWorker: ensureServiceWorker,
    probeServer: probeServer,
    /* 单例透传（页面/测试可直接驱动） */
    ready: function () { return ensureCore().ready; },
    checkVersion: function (t, o) { return ensureCore().checkVersion(t, o); },
    downloadPack: function (t, s, o) { return ensureCore().downloadPack(t, s, o); },
    getStatus: function (t) { return ensureCore().getStatus(t); },
    cancelDownload: function (t) { return ensureCore().cancelDownload(t); },
    deletePack: function (t) { return ensureCore().deletePack(t); },
    subscribe: function (fn) { return ensureCore().subscribe(fn); },
    nudgeForTrip: nudgeForTrip,
    _storage: getStorage,
    _core: ensureCore,
  };
})(typeof window !== 'undefined' ? window : this);
