/* Travel OS · 回网确认入账中心
 * 职责：
 * 1. 回网提醒：online/页面可见时实际探测 /api/health（不依赖 navigator.onLine），
 *    有待确认费用时提示「网络已恢复，你有 N 笔离线费用待确认。」，
 *    提供「稍后处理 / 查看并入账」；网络抖动不重复弹窗，稍后处理后保留常驻入口与数量。
 * 2. 确认入账中心：抽屉式界面，联网预检（行程存在/角色权限/成员有效性/金额分摊一致），
 *    记录用户查看的草稿版本，批量幂等入账，部分成功部分失败，401 暂停，账号切换立即停止。
 * 绝不自动提交未经用户确认的本机草稿。
 */
(function (global) {
  'use strict';

  var EDITABLE_ROLES = ['owner', 'admin', 'member'];
  var SUBMITTABLE = ['local', 'failed'];
  var UNKNOWN = ['submitting', 'result-unknown', 'auth-required'];
  var CATEGORY_LABELS = {
    transport: '油费/交通', hotel: '住宿', food: '餐饮', ticket: '门票', parking: '停车',
    shopping: '购物', maintenance: '维修', activity: '活动', other: '其他'
  };
  var SPLIT_LABELS = { equal: '均摊', ratio: '按比例', amount: '按金额' };
  var STATUS_LABELS = {
    local: '本机草稿', submitting: '提交中', submitted: '已入账',
    failed: '提交失败', 'result-unknown': '结果待确认', 'auth-required': '需重新登录'
  };
  var STATUS_COLORS = {
    local: 'var(--ui-muted,#9bb0b5)', submitting: 'var(--brand-soft,#5BC5C0)',
    submitted: 'var(--ui-success,#3f9d6e)', failed: 'var(--ui-danger,#D2543A)',
    'result-unknown': 'var(--ui-warning,#d98a2b)', 'auth-required': 'var(--ui-warning,#d98a2b)'
  };

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }
  function has(list, value) { return list.indexOf(value) >= 0; }
  function fmtDay(spentAt) {
    if (!spentAt) return '未填写日期';
    var text = String(spentAt);
    return text.length >= 10 ? text.slice(0, 10) : text;
  }
  function memberName(members, userId) {
    for (var i = 0; i < members.length; i++) {
      if (String(members[i].userId) === String(userId)) return members[i].displayName || members[i].username || userId;
    }
    return null;
  }

  function createApi(options) {
    options = options || {};
    var drafts = options.drafts || global.TravelOSExpenseDrafts;
    var fetchImpl = options.fetch || function () { return global.fetch.apply(global, arguments); };
    var storage = options.localStorage || global.localStorage;
    var doc = options.document || global.document;
    if (!drafts) throw new Error('离线费用草稿模块未加载');

    function currentUser() {
      try { return JSON.parse(storage.getItem('travelos.user') || 'null'); } catch (_) { return null; }
    }
    function token() {
      try { return storage.getItem('travelos.token') || ''; } catch (_) { return ''; }
    }

    function request(method, path) {
      return fetchImpl(path, {
        method: method, cache: 'no-store',
        credentials: 'same-origin',
        headers: { 'Accept': 'application/json', 'Authorization': 'Bearer ' + token() }
      }).then(function (res) {
        return res.text().then(function (text) {
          var body = null;
          try { body = text ? JSON.parse(text) : null; } catch (_) { body = null; }
          return { status: res.status, ok: res.ok, body: body };
        });
      });
    }

    /** 实际探测服务端可用性（不依赖 navigator.onLine）。 */
    function probeServer() {
      var controller = typeof global.AbortController === 'function' ? new global.AbortController() : null;
      var timer = controller ? setTimeout(function () { controller.abort(); }, 5000) : null;
      return fetchImpl('/api/health', {
        cache: 'no-store', credentials: 'same-origin',
        signal: controller && controller.signal
      }).then(function (res) { return res.ok; })
        .catch(function () { return false; })
        .finally(function () { if (timer) clearTimeout(timer); });
    }

    function listPending(userId) {
      return drafts.listDrafts(userId, null).then(function (list) {
        return list.filter(function (d) { return d.status !== 'submitted'; });
      });
    }

    /** 提醒去重签名：同一批待处理费用在同一联网周期内只弹一次。 */
    function signatureOf(list) {
      var max = '';
      var counts = {};
      list.forEach(function (d) {
        counts[d.status] = (counts[d.status] || 0) + 1;
        if ((d.updatedAt || '') > max) max = d.updatedAt;
      });
      return JSON.stringify(counts) + '@' + max;
    }

    /* ================= 回网提醒 ================= */

    function createReminder(deps) {
      deps = deps || {};
      var state = { lastUp: null, dismissedSig: null, banner: null };
      var listeners = [];

      function pendingCount() {
        var user = currentUser();
        if (!user || !user.id) return Promise.resolve({ count: 0, list: [] });
        return listPending(user.id).then(function (list) {
          return { count: list.length, list: list };
        }).catch(function () { return { count: 0, list: [] }; });
      }

      /** 网络恢复转换时调用；返回是否应展示提醒。 */
      function check() {
        return probeServer().then(function (up) {
          var recovered = up && state.lastUp !== true;
          state.lastUp = up;
          if (!recovered) return { show: false, count: 0 };
          return pendingCount().then(function (pending) {
            if (pending.count <= 0) return { show: false, count: 0 };
            if (state.dismissedSig === signatureOf(pending.list)) {
              return { show: false, count: pending.count };
            }
            state.dismissedSig = null;
            return { show: true, count: pending.count };
          });
        });
      }

      function dismiss(list) {
        state.dismissedSig = list ? signatureOf(list) : state.dismissedSig;
      }

      function reset() { state.lastUp = null; }

      return { check: check, dismiss: dismiss, reset: reset, pendingCount: pendingCount,
        _state: state };
    }

    /* ================= 联网预检 ================= */

    /**
     * 拉取行程最新信息：行程存在性、当前账号角色、成员列表。
     * 404 → 行程删除或访问权限被撤销（调用方执行隐私清理）。
     */
    function precheckTrip(tripId) {
      var ctx = { tripId: tripId, ok: false, gone: false, role: null, members: [], error: null };
      return request('GET', '/api/trips/' + encodeURIComponent(tripId)).then(function (tripRes) {
        if (tripRes.status === 404 && tripRes.body) { ctx.gone = true; return ctx; }
        if (tripRes.status === 401) { ctx.authRequired = true; ctx.error = '登录已过期，请重新登录'; return ctx; }
        if (!tripRes.ok || !tripRes.body || !tripRes.body.trip) {
          ctx.error = '行程信息获取失败（HTTP ' + tripRes.status + '）';
          return ctx;
        }
        ctx.role = tripRes.body.trip.currentUserRole || null;
        ctx.tripTitle = tripRes.body.trip.title || '';
        return request('GET', '/api/trips/' + encodeURIComponent(tripId) + '/members').then(function (memRes) {
          if (memRes.ok && memRes.body && Array.isArray(memRes.body.members)) {
            ctx.members = memRes.body.members;
            ctx.ok = true;
          } else if (memRes.status === 401) {
            ctx.authRequired = true;
            ctx.error = '登录已过期，请重新登录';
          } else if (memRes.status === 404 && memRes.body) {
            ctx.gone = true;
          } else {
            ctx.error = '成员信息获取失败（HTTP ' + memRes.status + '）';
          }
          return ctx;
        });
      }).catch(function (err) {
        ctx.error = (err && err.message) || '网络异常';
        return ctx;
      });
    }

    /**
     * 单条草稿的预检异常列表（纯函数，供测试）。
     * 返回空数组 = 可直接提交；非空 = 禁止提交并展示具体原因。
     */
    function draftIssues(draft, ctx) {
      var issues = [];
      if (!ctx || !ctx.ok) {
        issues.push(ctx && ctx.gone ? '行程已删除或你已无访问权限' : '行程信息未确认，无法预检');
        return issues;
      }
      if (!has(EDITABLE_ROLES, ctx.role)) {
        issues.push('你当前的角色（' + (ctx.role || '未知') + '）没有记账权限');
        return issues;
      }
      var ids = ctx.members.map(function (m) { return String(m.userId); });
      var payer = String(draft.payerUserId || '');
      if (ids.indexOf(payer) < 0) {
        var payerName = memberName(draft.__cachedMembers || [], payer) || payer;
        issues.push('付款人 ' + payerName + ' 已不是行程成员，请重新选择付款人');
      }
      var shareIds = [];
      if ((draft.splitType || 'equal') === 'equal') {
        shareIds = (draft.shareUserIds || []).map(String);
      } else {
        shareIds = (draft.shares || []).map(function (s) { return String(s.userId); });
      }
      var removed = shareIds.filter(function (id) { return ids.indexOf(id) < 0; });
      if (removed.length) {
        issues.push('分摊成员 ' + removed.map(function (id) {
          return memberName(draft.__cachedMembers || [], id) || id;
        }).join('、') + ' 已离开行程，请修正分摊成员与金额');
      }
      if (!/^[A-Z]{3}$/.test(draft.currency || '')) issues.push('请使用三位大写币种代码');
      if (!issues.length) {
        var validation = drafts.validateDraft(draft, { members: ctx.members });
        if (validation) issues = issues.concat(validation.errors);
      }
      return issues;
    }

    /* ================= 结果汇总 ================= */

    /** 按币种分别汇总（分 → 显示字符串），绝不跨币种相加。 */
    function totalsByCurrency(draftsApi, list) {
      var totals = {};
      list.forEach(function (d) {
        var cur = String(d.currency || 'CNY');
        try {
          var cents = draftsApi._parseCents(d.amount, false);
          totals[cur] = (totals[cur] || 0n) + cents;
        } catch (_) { /* 非法金额在预检中已标记，汇总跳过 */ }
      });
      var out = [];
      Object.keys(totals).forEach(function (cur) {
        out.push({ currency: cur, amount: draftsApi._centsString(totals[cur]) });
      });
      return out;
    }

    /** 批次结果汇总文案：成功入账 X 笔 / 提交失败 Y 笔 / 结果待确认 Z 笔。 */
    function summaryText(summary) {
      var parts = ['成功入账 ' + summary.submitted + ' 笔'];
      if (summary.failed) parts.push('提交失败 ' + summary.failed + ' 笔');
      if (summary.unknown) parts.push('结果待确认 ' + summary.unknown + ' 笔');
      if (summary.paused) parts.push('登录已过期，暂停 ' + summary.paused + ' 笔');
      if (summary.stopped) parts.push('账号已变更，停止 ' + summary.stopped + ' 笔');
      return parts.join('，');
    }

    /* ================= UI ================= */

    var stylesInjected = false;
    function injectStyles() {
      if (stylesInjected || !doc) return;
      stylesInjected = true;
      var style = doc.createElement('style');
      style.id = 'ecStyles';
      style.textContent = [
        '.ec-chip{position:fixed;right:16px;bottom:100px;z-index:90;border:1px solid var(--ui-border,rgba(255,255,255,.14));',
        'border-radius:999px;padding:8px 14px;background:var(--ui-surface,#182724);color:var(--ui-text,#fff);',
        'font:500 13px var(--grot,sans-serif);cursor:pointer;box-shadow:0 6px 20px rgba(0,0,0,.25)}',
        '.ec-chip b{color:var(--brand-soft,#5BC5C0)}',
        '.ec-banner{position:fixed;left:50%;transform:translateX(-50%);bottom:16px;z-index:95;display:flex;gap:12px;align-items:center;',
        'max-width:min(560px,calc(100vw - 24px));padding:12px 16px;border-radius:12px;background:var(--ui-surface,#182724);',
        'color:var(--ui-text,#fff);border:1px solid var(--ui-border,rgba(255,255,255,.14));box-shadow:0 12px 36px rgba(0,0,0,.35);',
        'font:400 13.5px var(--grot,sans-serif)}',
        '.ec-banner .ec-actions{display:flex;gap:8px;flex:none}',
        '.ec-btn{border:1px solid var(--ui-border,rgba(255,255,255,.18));border-radius:8px;padding:8px 14px;cursor:pointer;',
        'background:transparent;color:var(--ui-text,#fff);font:500 13px var(--grot,sans-serif)}',
        '.ec-btn-primary{background:var(--brand,#0D6E6E);border-color:var(--brand,#0D6E6E);color:#fff}',
        '.ec-btn[disabled]{opacity:.5;cursor:not-allowed}',
        '.ec-overlay{position:fixed;inset:0;z-index:10010;background:rgba(0,0,0,.5);display:flex;justify-content:flex-end}',
        '.ec-panel{width:min(560px,100%);height:100%;overflow-y:auto;background:var(--ui-surface,#fff);color:var(--ui-text,#16383a);',
        'padding:20px;display:flex;flex-direction:column;gap:12px;font:400 13.5px var(--grot,sans-serif)}',
        '@media (max-width:640px){.ec-overlay{align-items:flex-end}.ec-panel{width:100%;height:92%;border-radius:14px 14px 0 0}}',
        '.ec-row{border:1px solid var(--ui-border,rgba(22,56,58,.14));border-radius:12px;padding:12px;display:flex;gap:10px}',
        '.ec-row.ec-disabled{opacity:.72}',
        '.ec-main{flex:1;min-width:0}',
        '.ec-title{font-weight:600;display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap}',
        '.ec-amount{font-size:16px;color:var(--brand,#0D6E6E);white-space:nowrap}',
        '.ec-meta{font-size:12px;color:var(--ui-muted,#50696b);margin-top:3px;line-height:1.7}',
        '.ec-shares{font-size:12px;margin-top:4px;color:var(--ui-text,#16383a)}',
        '.ec-issue{font-size:12px;color:var(--ui-danger,#D2543A);margin-top:4px;line-height:1.6}',
        '.ec-status{font-size:11.5px;font-weight:600;white-space:nowrap}',
        '.ec-row-actions{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px}',
        '.ec-row-actions .ec-btn{padding:4px 10px;font-size:12px}',
        '.ec-foot{position:sticky;bottom:-20px;margin:4px -20px -20px;padding:12px 20px;background:var(--ui-surface,#fff);',
        'border-top:1px solid var(--ui-border,rgba(22,56,58,.14));display:flex;flex-direction:column;gap:8px}',
        '.ec-progress{font-size:12.5px;color:var(--ui-muted,#50696b)}',
        '.ec-head{display:flex;align-items:center;justify-content:space-between;gap:8px}',
        '.ec-head h2{margin:0;font:700 18px var(--slab,var(--grot,sans-serif))}',
        '.ec-select-all{font-size:12.5px;display:flex;align-items:center;gap:6px;color:var(--ui-muted,#50696b)}',
        '.ec-group-title{font:600 13px var(--grot,sans-serif);color:var(--ui-muted,#50696b);margin-top:6px}',
        '.ec-empty{color:var(--ui-muted,#50696b);text-align:center;padding:32px 0}',
        '.ec-form label{display:block;margin-bottom:8px;font-size:13px}',
        '.ec-form input,.ec-form select,.ec-form textarea{width:100%;padding:7px;border:1px solid var(--ui-border,rgba(22,56,58,.2));',
        'border-radius:7px;margin-top:2px;background:var(--ui-surface,#fff);color:var(--ui-text,#16383a);font:400 13px var(--grot,sans-serif)}',
        '.ec-panel,.ec-panel *{box-sizing:border-box}.ec-panel>*{flex-shrink:0}.ec-form input:is([type=radio],[type=checkbox]){width:auto}',
        '@media(max-width:640px){.ec-banner{width:calc(100vw - 24px);flex-wrap:wrap;bottom:66px}.ec-chip{bottom:150px}.ec-panel{padding:16px}.ec-foot{margin:0 -16px -16px;bottom:-16px}}',
        '.ec-btn:focus-visible,.ec-chip:focus-visible{outline:2.5px solid var(--brand-soft,#5BC5C0);outline-offset:2px}'
      ].join('');
      doc.head.appendChild(style);
    }

    function notifyChanged(detail) {
      try {
        if (detail && detail.submitted) {
          try { storage.setItem('travelos.drafts.updated', String(Date.now())); } catch (_) {}
        }
        if (typeof global.dispatchEvent === 'function' && typeof global.CustomEvent === 'function') {
          global.dispatchEvent(new global.CustomEvent('travelos:drafts-changed', { detail: detail || {} }));
        }
      } catch (_) { /* 通知失败不影响主流程 */ }
    }

    /* ---------- 常驻入口 + 提醒条 ---------- */

    var chipEl = null;
    function refreshChip() {
      if (!doc || !doc.body) return;
      var user = currentUser();
      if (!user || !user.id) { removeChip(); return; }
      listPending(user.id).then(function (list) {
        if (!currentUser() || currentUser().id !== user.id) return;
        var banner = doc.querySelector('.ec-banner');
        if (!list.length) { removeChip(); if (banner) banner.remove(); return; }
        if (banner) banner.querySelector('b').textContent = list.length;
        if (!chipEl) {
          chipEl = doc.createElement('button');
          chipEl.type = 'button';
          chipEl.className = 'ec-chip';
          chipEl.addEventListener('click', function () { openCenter(null); });
          doc.body.appendChild(chipEl);
        }
        var failed = list.filter(function (d) { return d.status === 'failed'; }).length;
        var unknown = list.filter(function (d) { return has(UNKNOWN, d.status); }).length;
        chipEl.innerHTML = '待入账 <b>' + list.length + '</b> 笔' +
          (failed ? ' · 失败 ' + failed : '') + (unknown ? ' · 待核实 ' + unknown : '');
      }).catch(function () { /* 数据库不可用时隐藏 */ });
    }
    function removeChip() {
      if (chipEl) { try { chipEl.remove(); } catch (_) {} chipEl = null; }
    }

    function showBanner(reminder, count) {
      if (!doc || !doc.body || doc.querySelector('.ec-banner')) return;
      var banner = doc.createElement('div');
      banner.className = 'ec-banner';
      banner.setAttribute('role', 'status');
      banner.innerHTML = '<span>网络已恢复，你有 <b>' + count + '</b> 笔离线费用待确认。</span>' +
        '<span class="ec-actions">' +
        '<button type="button" class="ec-btn" data-ec="later">稍后处理</button>' +
        '<button type="button" class="ec-btn ec-btn-primary" data-ec="open">查看并入账</button></span>';
      banner.querySelector('[data-ec="later"]').addEventListener('click', function () {
        var user = currentUser();
        if (user && user.id) listPending(user.id).then(function (list) { reminder.dismiss(list); });
        banner.remove();
        refreshChip(); // 稍后处理：保留常驻入口与待处理数量
      });
      banner.querySelector('[data-ec="open"]').addEventListener('click', function () {
        banner.remove();
        openCenter(null);
      });
      doc.body.appendChild(banner);
    }

    /** 页面挂载：回网探测 + 提醒 + 常驻入口。幂等（重复调用不重复绑定）。 */
    function mount(opts) {
      if (!doc) return function () {};
      injectStyles();
      opts = opts || {};
      if (global.__ecReminderMounted) return global.__ecReminderMounted;
      var reminder = createReminder();
      var disposed = false;

      function run() {
        if (disposed) return;
        var account = currentUser();
        if (!account) return;
        reminder.check().then(function (r) {
          if (disposed || !currentUser() || currentUser().id !== account.id) return;
          if (r.show) showBanner(reminder, r.count);
          refreshChip();
        }).catch(removeChip);
      }
      function onOffline() { reminder.reset(); }
      function onOnline() { run(); }
      function onStorage(e) {
        if (e.key === 'travelos.user' || !e.key || e.key.startsWith('travelos.offline.epoch.')) onAccountChange();
        if (e.key === 'travelos.drafts.updated') refreshChip();
      }
      function onVisible() { if (doc.visibilityState === 'visible') run(); }
      function onDraftsChanged() { refreshChip(); }
      function onAccountChange() {
        if (centerState) centerState.close();
        reminder.reset();
        removeChip();
        var banner = doc.querySelector('.ec-banner');
        if (banner) banner.remove();
      }
      global.addEventListener('offline', onOffline);
      global.addEventListener('storage', onStorage);
      global.addEventListener('online', onOnline);
      doc.addEventListener('visibilitychange', onVisible);
      global.addEventListener('travelos:drafts-changed', onDraftsChanged);
      global.addEventListener('travelos:accountchange', onAccountChange);
      global.addEventListener('travelos:offline-access-lost', onAccountChange);

      refreshChip();
      run(); // 页面打开时若已在线且有草稿，同样提示一次

      var unmount = function () {
        disposed = true;
        global.removeEventListener('offline', onOffline);
        global.removeEventListener('storage', onStorage);
        global.removeEventListener('online', onOnline);
        doc.removeEventListener('visibilitychange', onVisible);
        global.removeEventListener('travelos:drafts-changed', onDraftsChanged);
        global.removeEventListener('travelos:accountchange', onAccountChange);
        global.removeEventListener('travelos:offline-access-lost', onAccountChange);
        global.__ecReminderMounted = null;
      };
      global.__ecReminderMounted = unmount;
      return unmount;
    }

    /* ---------- 确认入账中心 ---------- */

    var centerState = null; // 同时只允许一个实例

    function openCenter(tripId) {
      if (!doc || !doc.body) return Promise.resolve();
      if (centerState) return Promise.resolve(); // 避免重复打开/重复绑定
      injectStyles();
      var user = currentUser();
      if (!user || !user.id) return Promise.resolve();
      var userId = user.id;
      var opener = doc.activeElement;

      var overlay = doc.createElement('div');
      overlay.className = 'ec-overlay';
      overlay.setAttribute('role', 'dialog');
      overlay.setAttribute('aria-modal', 'true');
      overlay.setAttribute('aria-label', '离线费用确认入账');
      var panel = doc.createElement('div');
      panel.className = 'ec-panel';
      panel.tabIndex = -1;
      overlay.appendChild(panel);
      doc.body.appendChild(overlay);
      var previousOverflow = doc.body.style.overflow;
      doc.body.style.overflow = 'hidden';

      var epoch = storage.getItem('travelos.offline.epoch.' + userId) || '';
      var editOverlay = null;
      var instance = centerState = {
        close: close,
        overlay: overlay, panel: panel, userId: userId, tripId: tripId || null,
        drafts: [], contexts: {}, viewed: {}, selected: {}, submitting: false
      };

      function active() {
        return centerState === instance && currentUser() && currentUser().id === userId &&
          (storage.getItem('travelos.offline.epoch.' + userId) || '') === epoch;
      }
      function close() {
        if (centerState !== instance) return;
        if (editOverlay) editOverlay.remove();
        global.removeEventListener('keydown', onKeydown, true);
        overlay.remove();
        doc.body.style.overflow = previousOverflow;
        centerState = null;
        if (opener && typeof opener.focus === 'function') {
          try { opener.focus(); } catch (_) { /* 焦点恢复失败可忽略 */ }
        }
        notifyChanged({});
      }
      function onKeydown(event) {
        if (event.key === 'Escape') {
          event.preventDefault();
          if (editOverlay && editOverlay.isConnected) { editOverlay.remove(); panel.focus(); }
          else if (!instance.submitting) close();
          return;
        }
        if (event.key !== 'Tab') return;
        // 焦点圈定：Tab 在弹层内循环
        var focusables = (editOverlay && editOverlay.isConnected ? editOverlay : panel).querySelectorAll('button:enabled,input:enabled,select:enabled,textarea:enabled,a[href]');
        if (!focusables.length) return;
        var first = focusables[0];
        var last = focusables[focusables.length - 1];
        if (event.shiftKey && doc.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && doc.activeElement === last) { event.preventDefault(); first.focus(); }
      }
      global.addEventListener('keydown', onKeydown, true);
      overlay.addEventListener('click', function (event) {
        if (event.target === overlay && !centerState.submitting) close();
      });

      function reload() {
        if (!active()) return Promise.resolve();
        instance.selected = {};
        // 页面重新打开：先把遗留的 submitting 恢复为结果待确认，避免永久卡死。
        return drafts.recoverSubmitting(userId, centerState.tripId).catch(function () {
          return null;
        }).then(function () {
          return drafts.listDrafts(userId, instance.tripId);
        }).then(function (list) {
          if (!active()) return;
          centerState.drafts = list;
          // 记录用户实际查看的草稿版本；提交时原子校验，其他标签页修改后本次确认失效。
          list.forEach(function (d) { centerState.viewed[d.draftId] = d.version; });
          var tripIds = [];
          list.forEach(function (d) { if (tripIds.indexOf(d.tripId) < 0) tripIds.push(d.tripId); });
          return Promise.all(tripIds.map(function (id) {
            return precheckTrip(id).then(function (ctx) {
              if (!active()) return null;
              centerState.contexts[id] = ctx;
              if (ctx.gone) {
                // 失去整次旅行访问权限：执行现有隐私清理规则（本机草稿清除）。
                var db = global.TravelOSOfflineDB;
                var purge = db && db.clearTrip ? db.clearTrip(userId, id) : drafts.clearDrafts(userId, id);
                return purge.then(function () {
                  return { clearedTrip: id };
                });
              }
              return null;
            });
          })).then(function (cleared) {
            if (active() && cleared.some(Boolean)) {
              return drafts.listDrafts(userId, centerState.tripId).then(function (fresh) {
                if (active()) instance.drafts = fresh;
              });
            }
            return null;
          });
        });
      }

      function shareLines(draft, ctx) {
        var members = ctx && ctx.ok ? ctx.members
          : (draft.memberIds || []).map(function (id) { return { userId: id }; });
        var shares = drafts.previewShares(draft, ctx && ctx.ok ? { members: ctx.members } : null, epoch);
        if (!shares.length) return '';
        return shares.map(function (s) {
          var name = memberName(members, s.userId) || s.userId;
          return esc(name) + ' ' + esc(s.shareAmount);
        }).join('、');
      }

      function render() {
        if (!active()) return;
        var st = centerState;
        var list = st.drafts;
        var submittable = list.filter(function (d) {
          return has(SUBMITTABLE, d.status) && !draftIssues(d, st.contexts[d.tripId] || { ok: false }).length;
        });
        var html = '<div class="ec-head"><h2>确认入账</h2>' +
          '<button type="button" class="ec-btn" data-ec="close"' + (st.submitting ? ' disabled' : '') + '>关闭</button></div>' +
          '<div class="ec-meta">逐笔核对后再入账；未确认的草稿不会计入费用、预算与结算。</div>';
        if (!list.length) {
          html += '<div class="ec-empty">没有待确认的离线费用。</div>';
        } else {
          if (submittable.length) {
            html += '<label class="ec-select-all"><input type="checkbox" data-ec="select-all"' +
              (submittable.every(function (d) { return st.selected[d.draftId]; }) ? ' checked' : '') +
              (st.submitting ? ' disabled' : '') + '> 全选有效草稿（' + submittable.length + '）</label>';
          }
          var tripIds = [];
          list.forEach(function (d) { if (tripIds.indexOf(d.tripId) < 0) tripIds.push(d.tripId); });
          tripIds.forEach(function (tid) {
            var ctx = st.contexts[tid] || { ok: false };
            var rows = list.filter(function (d) { return d.tripId === tid; });
            html += '<div class="ec-group-title">行程：' + esc(ctx.tripTitle || tid) +
              (ctx.gone ? '（已删除或无权限，本机数据已清理）' : '') +
              (ctx.ok && !has(EDITABLE_ROLES, ctx.role) ? '（当前角色无记账权限）' : '') +
              (ctx.error ? '（' + esc(ctx.error) + '）' : '') + '</div>';
            if (ctx.authRequired) {
              html += '<button type="button" class="ec-btn ec-btn-primary" data-ec="login">重新登录</button>';
            }
            rows.forEach(function (d) {
              var issues = has(SUBMITTABLE, d.status) ? draftIssues(d, ctx) : [];
              var canSubmit = has(SUBMITTABLE, d.status) && !issues.length;
              var payerName = memberName(ctx.members || [], d.payerUserId) || d.payerUserId || '未指定';
              html += '<div class="ec-row' + (canSubmit ? '' : ' ec-disabled') + '" data-draft="' + esc(d.draftId) + '">' +
                (canSubmit
                  ? '<input type="checkbox" data-ec="pick" data-id="' + esc(d.draftId) + '"' +
                    (st.selected[d.draftId] ? ' checked' : '') + (st.submitting ? ' disabled' : '') +
                    ' aria-label="选择 ' + esc(d.title || d.category) + '">'
                  : '<span style="width:13px"></span>') +
                '<div class="ec-main">' +
                '<div class="ec-title"><span>' + esc(d.title || CATEGORY_LABELS[d.category] || d.category) + '</span>' +
                '<span class="ec-amount">' + esc(d.amount) + ' ' + esc(d.currency) + '</span></div>' +
                '<div class="ec-meta">' + esc(CATEGORY_LABELS[d.category] || d.category) +
                ' · ' + esc(fmtDay(d.spentAt)) +
                ' · 付款人 <b>' + esc(payerName) + '</b>' +
                ' · ' + esc(SPLIT_LABELS[d.splitType] || d.splitType || '均摊') + '</div>' +
                (function () {
                  var line = shareLines(d, ctx);
                  return line ? '<div class="ec-shares">分摊：' + line + ' ' + esc(d.currency) + '</div>' : '';
                })() +
                '<div class="ec-status" style="color:' + (STATUS_COLORS[d.status] || 'inherit') + '">' +
                esc(STATUS_LABELS[d.status] || d.status) + '</div>' +
                issues.map(function (msg) { return '<div class="ec-issue">' + esc(msg) + '</div>'; }).join('') +
                (d.validation && d.validation.errors && !issues.length
                  ? '<div class="ec-issue">' + esc(d.validation.errors.join('；')) + '</div>' : '') +
                '<div class="ec-row-actions">' +
                (has(SUBMITTABLE, d.status)
                  ? '<button type="button" class="ec-btn" data-ec="edit" data-id="' + esc(d.draftId) + '"' + (st.submitting ? ' disabled' : '') + '>编辑</button>' +
                    '<button type="button" class="ec-btn" data-ec="del" data-id="' + esc(d.draftId) + '"' + (st.submitting ? ' disabled' : '') + '>删除</button>'
                  : '') +
                (d.status === 'result-unknown' || d.status === 'auth-required'
                  ? '<button type="button" class="ec-btn" data-ec="check" data-id="' + esc(d.draftId) + '"' + (st.submitting ? ' disabled' : '') + '>查询结果</button>' +
                    '<button type="button" class="ec-btn" data-ec="retry" data-id="' + esc(d.draftId) + '"' + (st.submitting ? ' disabled' : '') + '>安全重试</button>'
                  : '') +
                (d.status === 'submitted' && d.expenseId
                  ? '<a class="ec-btn" href="/expenses/?trip=' + encodeURIComponent(d.tripId) + '">查看已入账费用</a>'
                  : '') +
                '</div></div></div>';
            });
          });
        }
        html += '<div class="ec-foot">' +
          '<div class="ec-progress" role="status" data-ec="progress"></div>' +
          '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">' +
          '<span data-ec="totals"></span>' +
          '<button type="button" class="ec-btn ec-btn-primary" data-ec="confirm"' + (st.submitting ? ' disabled' : '') + '>批量确认入账</button>' +
          '</div></div>';
        panel.innerHTML = html;
        wirePanel();
        updateFooter();
      }

      function updateFooter() {
        var st = centerState;
        var chosen = st.drafts.filter(function (d) { return st.selected[d.draftId]; });
        var all = panel.querySelector('[data-ec="select-all"]');
        if (all) {
          var size = panel.querySelectorAll('[data-ec="pick"]').length;
          all.checked = size > 0 && size === chosen.length;
          all.indeterminate = chosen.length > 0 && chosen.length < size;
        }
        var totals = totalsByCurrency(drafts, chosen);
        var el = panel.querySelector('[data-ec="totals"]');
        if (el) {
          el.textContent = totals.length
            ? '已选 ' + chosen.length + ' 笔 · ' + totals.map(function (t) { return t.currency + ' ' + t.amount; }).join(' · ')
            : '未选择草稿';
        }
        var btn = panel.querySelector('[data-ec="confirm"]');
        if (btn) btn.disabled = st.submitting || !chosen.length;
      }

      function setProgress(text) {
        var el = panel.querySelector('[data-ec="progress"]');
        if (el) el.textContent = text || '';
      }

      function rerender() {
        return reload().then(function () {
          if (centerState) render();
        });
      }

      function wirePanel() {
        var closeBtn = panel.querySelector('[data-ec="close"]');
        if (closeBtn) closeBtn.addEventListener('click', function () { if (!centerState.submitting) close(); });
        var selectAll = panel.querySelector('[data-ec="select-all"]');
        if (selectAll) selectAll.addEventListener('change', function () {
          var st = centerState;
          var list = st.drafts.filter(function (d) {
            return has(SUBMITTABLE, d.status) && !draftIssues(d, st.contexts[d.tripId] || { ok: false }).length;
          });
          list.forEach(function (d) { st.selected[d.draftId] = selectAll.checked; });
          render();
        });
        panel.querySelectorAll('[data-ec="pick"]').forEach(function (box) {
          box.addEventListener('change', function () {
            centerState.selected[box.getAttribute('data-id')] = box.checked;
            updateFooter();
          });
        });
        panel.querySelectorAll('[data-ec="edit"]').forEach(function (btn) {
          btn.addEventListener('click', function () { openEdit(btn.getAttribute('data-id')); });
        });
        panel.querySelectorAll('[data-ec="del"]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            var id = btn.getAttribute('data-id');
            if (!global.confirm || global.confirm('确定删除这条草稿？删除后不可恢复。')) {
              // 删除同样校验版本与冻结状态。
              drafts.deleteDraft(centerState.userId, centerState.tripIdOf(id), id, centerState.viewed[id], epoch)
                .then(rerender)
                .then(function () { notifyChanged({}); })
                .catch(function (err) { setProgress(err.message || '删除失败'); });
            }
          });
        });
        panel.querySelectorAll('[data-ec="check"]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            var id = btn.getAttribute('data-id');
            btn.disabled = true;
            drafts.checkSubmitStatus(centerState.userId, centerState.tripIdOf(id), id)
              .then(function (result) {
                if (!active()) return;
                if (result.status === 'submitted') global.dispatchEvent(new global.CustomEvent('travelos:expenses-changed', { detail: { tripId: instance.tripIdOf(id) } }));
                return rerender();
              })
              .catch(function (err) { setProgress(err.message || '查询失败'); })
              .finally(function () { notifyChanged({}); });
          });
        });
        panel.querySelectorAll('[data-ec="login"]').forEach(function (btn) {
          btn.addEventListener('click', async function () {
            if (!active()) return;
            btn.disabled = true;
            try {
              // Recheck before redirecting. Another tab may have renewed the session.
              await apiGet('/auth/me');
              if (active()) await rerender();
            } catch (error) {
              if (error.status === 401 && !isLoggedIn()) requireLogin();
              else if (active()) setProgress('暂时无法核验登录状态，请重试');
            } finally {
              btn.disabled = false;
            }
          });
        });
        panel.querySelectorAll('[data-ec="retry"]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            var id = btn.getAttribute('data-id');
            btn.disabled = true;
            // 安全重试：仅使用原 operationId 与冻结载荷。
            drafts.submitDraft(centerState.userId, centerState.tripIdOf(id), id, null,
              { expectedVersion: centerState.viewed[id] })
              .then(function (result) {
                if (!active()) return;
                if (result.status === 'submitted') global.dispatchEvent(new global.CustomEvent('travelos:expenses-changed', { detail: { tripId: instance.tripIdOf(id) } }));
                return rerender();
              })
              .catch(function (err) { setProgress(err.message || '重试失败'); rerender(); })
              .finally(function () { notifyChanged({}); });
          });
        });
        var confirmBtn = panel.querySelector('[data-ec="confirm"]');
        if (confirmBtn) confirmBtn.addEventListener('click', startBatch);
      }

      function startBatch() {
        var st = centerState;
        if (!active() || st.submitting) return;
        var byTrip = {};
        st.drafts.forEach(function (d) {
          if (!st.selected[d.draftId]) return;
          if (!has(SUBMITTABLE, d.status)) return;
          if (draftIssues(d, st.contexts[d.tripId] || { ok: false }).length) return;
          (byTrip[d.tripId] = byTrip[d.tripId] || []).push(d.draftId);
        });
        var trips = Object.keys(byTrip);
        if (!trips.length) { setProgress('没有可提交的草稿'); return; }
        var batchSize = trips.reduce(function (n, id) { return n + byTrip[id].length; }, 0);
        var conflicts = [];
        st.submitting = true;
        render();
        var chain = Promise.resolve({ submitted: 0, failed: 0, unknown: 0, paused: 0, stopped: 0, total: 0, halted: null });
        trips.forEach(function (tid) {
          chain = chain.then(function (acc) {
            if (!active()) acc.halted = 'session-changed';
            if (acc.halted) {
              if (acc.halted === 'auth-required') acc.paused += byTrip[tid].length;
              else acc.stopped += byTrip[tid].length;
              acc.total += byTrip[tid].length;
              return acc;
            }
            var ctx = st.contexts[tid];
            var expected = {};
            byTrip[tid].forEach(function (id) { expected[id] = st.viewed[id]; });
            return drafts.submitAll(st.userId, tid, byTrip[tid], function (done, total) {
              setProgress('正在入账 ' + (acc.total + done) + '/' + batchSize + ' …');
            }, { members: ctx.members }, { expectedVersions: expected }).then(function (out) {
              out.results.forEach(function (item) {
                if (item.result.kind === 'version-conflict') conflicts.push(item.draftId);
              });
              acc.submitted += out.summary.submitted;
              acc.failed += out.summary.failed;
              acc.unknown += out.summary.unknown;
              acc.paused += out.summary.paused;
              acc.stopped += out.summary.stopped;
              acc.total += out.summary.total;
              if (out.summary.halted) acc.halted = out.summary.halted;
              return acc;
            });
          });
        });
        chain.then(function (acc) {
          st.submitting = false;
          if (!active()) return;
          return rerender().then(function () {
            if (!active()) return;
            setProgress(summaryText(acc) +
              (conflicts.length ? '；草稿已发生变化，请重新确认' : '') +
              (acc.halted === 'session-changed' ? '；账号已变更，剩余费用未提交' : '') +
              (acc.halted === 'auth-required' ? '；请重新登录后继续' : ''));
            notifyChanged({ submitted: acc.submitted });
            if (acc.submitted > 0) {
              try {
                global.dispatchEvent(new global.CustomEvent('travelos:expenses-changed', { detail: { tripId: st.tripId } }));
              } catch (_) { /* 页面未监听时忽略 */ }
            }

          });
        }).catch(function () {
          st.submitting = false;
          rerender();
        });
      }

      function openEdit(draftId) {
        var st = centerState;
        if (editOverlay && editOverlay.isConnected) return;
        var draft = st.drafts.filter(function (d) { return d.draftId === draftId; })[0];
        if (!draft) return;
        var ctx = st.contexts[draft.tripId] || { ok: false, members: [] };
        var members = ctx.ok ? ctx.members : (draft.memberIds || []).map(function (id) { return { userId: id }; });
        var currencies = ['CNY','USD','EUR','JPY','HKD','GBP','AUD','KRW'];
        if (draft.currency && currencies.indexOf(draft.currency) < 0) currencies.push(draft.currency);

        editOverlay = doc.createElement('div');
        editOverlay.setAttribute('role','dialog');
        editOverlay.setAttribute('aria-label','编辑草稿');
        editOverlay.className = 'ec-overlay';
        editOverlay.style.zIndex = '10011';
        var form = doc.createElement('div');
        form.className = 'ec-panel ec-form';
        form.style.maxWidth = '440px';
        form.style.margin = 'auto';
        form.style.height = 'auto';
        form.style.maxHeight = '88vh';
        form.style.borderRadius = '12px';
        editOverlay.appendChild(form);
        doc.body.appendChild(editOverlay);

        var split = draft.splitType || 'equal';
        form.innerHTML = '<div class="ec-head"><h2>编辑草稿</h2></div>' +
          '<label>金额 *<input id="ecfAmount" type="number" step="0.01" min="0.01" value="' + esc(draft.amount) + '"></label>' +
          '<label>币种<select id="ecfCurrency">' + currencies.map(function (c) {
            return '<option value="' + esc(c) + '"' + (c === draft.currency ? ' selected' : '') + '>' + esc(c) + '</option>';
          }).join('') + '</select></label>' +
          '<label>分类<select id="ecfCategory">' + Object.keys(CATEGORY_LABELS).map(function (c) {
            return '<option value="' + c + '"' + (c === draft.category ? ' selected' : '') + '>' + CATEGORY_LABELS[c] + '</option>';
          }).join('') + '</select></label>' +
          '<label>标题<input id="ecfTitle" value="' + esc(draft.title) + '"></label>' +
          '<label>消费日期<input id="ecfSpentAt" type="date" value="' + esc(fmtDay(draft.spentAt) === '未填写日期' ? '' : fmtDay(draft.spentAt)) + '"></label>' +
          '<label>付款人<select id="ecfPayer">' +
          (!memberName(members, draft.payerUserId) ? '<option value="">请重新选择付款人</option>' : '') + members.map(function (m) {
            return '<option value="' + esc(m.userId) + '"' + (String(m.userId) === String(draft.payerUserId) ? ' selected' : '') + '>' +
              esc(m.displayName || m.userId) + '</option>';
          }).join('') + '</select></label>' +
          '<label>备注<textarea id="ecfNotes" rows="2">' + esc(draft.notes) + '</textarea></label>' +
          '<label>分摊方式</label><div style="display:flex;gap:10px;margin-bottom:8px">' +
          [['equal', '均摊'], ['ratio', '按比例'], ['amount', '按金额']].map(function (pair) {
            return '<label style="font-size:12.5px"><input type="radio" name="ecfSplit" value="' + pair[0] + '"' +
              (split === pair[0] ? ' checked' : '') + '> ' + pair[1] + '</label>';
          }).join('') + '</div>' +
          '<div id="ecfSharesArea"></div>' +
          '<div id="ecfMsg" class="ec-issue" style="min-height:16px"></div>' +
          '<div style="display:flex;gap:8px;justify-content:flex-end">' +
          '<button type="button" class="ec-btn" id="ecfCancel">取消</button>' +
          '<button type="button" class="ec-btn ec-btn-primary" id="ecfSave">保存</button></div>';

        function renderSharesArea() {
          var mode = form.querySelector('input[name="ecfSplit"]:checked').value;
          var area = form.querySelector('#ecfSharesArea');
          if (mode === 'equal') {
            area.innerHTML = '<div style="font-size:12.5px;margin-bottom:6px">参与分摊成员：</div>' +
              '<div style="display:flex;flex-wrap:wrap;gap:8px">' + members.map(function (m) {
                var checked = (draft.shareUserIds || []).map(String).indexOf(String(m.userId)) >= 0;
                return '<label style="font-size:12.5px"><input type="checkbox" class="ecfShareChk" value="' +
                  esc(m.userId) + '"' + (checked ? ' checked' : '') + '> ' + esc(m.displayName || m.userId) + '</label>';
              }).join('') + '</div>';
          } else {
            var rows = members.map(function (m) {
              return (draft.shares || []).find(function (s) { return s.userId === m.userId; }) ||
                { userId: m.userId, ratio: '', shareAmount: '' };
            });
            area.innerHTML = '<small>仅填写参与成员的数值，留空表示不参与。</small>' + rows.map(function (r) {
              var name = memberName(members, r.userId) || r.userId;
              var value = mode === 'ratio' ? (r.ratio || '') : (r.shareAmount || '');
              return '<label style="display:flex;justify-content:space-between;align-items:center;font-size:12.5px;margin-bottom:4px">' +
                '<span>' + esc(name) + '</span><input type="number" step="' + (mode === 'ratio' ? '0.1' : '0.01') +
                '" min="0" class="ecfShareVal" data-uid="' + esc(r.userId) + '" value="' + esc(value) +
                '" style="width:110px"></label>';
            }).join('');
          }
        }
        renderSharesArea();
        form.addEventListener('change', function (event) {
          if (event.target.name === 'ecfSplit') renderSharesArea();
        });
        form.querySelector('#ecfCancel').addEventListener('click', function () { editOverlay.remove(); panel.focus(); });
        form.querySelector('#ecfSave').addEventListener('click', function () {
          var mode = form.querySelector('input[name="ecfSplit"]:checked').value;
          var fields = {
            amount: form.querySelector('#ecfAmount').value.trim(),
            currency: form.querySelector('#ecfCurrency').value,
            category: form.querySelector('#ecfCategory').value,
            title: form.querySelector('#ecfTitle').value.trim(),
            spentAt: form.querySelector('#ecfSpentAt').value,
            notes: form.querySelector('#ecfNotes').value.trim(),
            payerUserId: form.querySelector('#ecfPayer').value,
            splitType: mode
          };
          if (mode === 'equal') {
            fields.shareUserIds = Array.prototype.slice.call(form.querySelectorAll('.ecfShareChk:checked'))
              .map(function (c) { return c.value; });
          } else {
            fields.shares = Array.prototype.slice.call(form.querySelectorAll('.ecfShareVal')).filter(function (i) { return i.value !== ''; }).map(function (inp) {
              var entry = { userId: inp.getAttribute('data-uid') };
              entry[mode === 'ratio' ? 'ratio' : 'shareAmount'] = inp.value;
              return entry;
            });
          }
          var msg = form.querySelector('#ecfMsg');
          if (draftIssues(draft, ctx).some(function (msg) { return msg.includes('已离开行程'); }) &&
              !global.confirm('原分摊成员已离开行程。确认按当前选择和金额重新分摊？')) return;
          if (!active()) return;
          var saveBtn = form.querySelector('#ecfSave');
          saveBtn.disabled = true;
          // 版本校验：其他标签页修改后保存失败并提示重新确认。
          drafts.updateDraft(st.userId, draft.tripId, draft.draftId, fields, st.viewed[draft.draftId],
            ctx.ok ? { members: ctx.members } : null, epoch)
            .then(function () {
              editOverlay.remove();
              notifyChanged({});
              rerender();
            })
            .catch(function (err) {
              saveBtn.disabled = false;
              msg.textContent = err && err.kind === 'version-conflict'
                ? '草稿已发生变化，请重新确认'
                : (err.message || '保存失败');
              if (err && err.kind === 'version-conflict') rerender();
            });
        });
        var titleInput = form.querySelector('#ecfAmount');
        if (titleInput) titleInput.focus();
      }

      // tripIdOf：按 draftId 查所属行程
      centerState.tripIdOf = function (draftId) {
        var found = centerState.drafts.filter(function (d) { return d.draftId === draftId; })[0];
        return found ? found.tripId : centerState.tripId;
      };

      return reload().then(function () {
        if (!active()) return;
        render();
        panel.focus();
      }).catch(function (err) {
        if (!active()) return;
        panel.innerHTML = '<button type="button" class="ec-btn" data-ec="close">关闭</button>' +
          '<div class="ec-empty">加载失败：' + esc(err.message || err) + '</div>';
        panel.querySelector('button').onclick = close;
      });
    }

    return {
      mount: mount,
      open: openCenter,
      probeServer: probeServer,
      precheckTrip: precheckTrip,
      createReminder: createReminder,
      draftIssues: draftIssues,
      totalsByCurrency: totalsByCurrency,
      summaryText: summaryText,
      signatureOf: signatureOf
    };
  }

  var singleton = null;
  function ensure() {
    if (!singleton) singleton = createApi();
    return singleton;
  }

  global.TravelOSExpenseConfirm = {
    mount: function (opts) { return ensure().mount(opts); },
    open: function (tripId) { return ensure().open(tripId); },
    createApi: createApi
  };
})(typeof window !== 'undefined' ? window : globalThis);
