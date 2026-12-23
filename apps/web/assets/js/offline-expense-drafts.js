/* Travel OS · 离线费用草稿：持久化、精确分摊与人工确认提交。 */
(function (global) {
  'use strict';

  var STORE = 'expense-drafts';
  var EDITABLE = ['local', 'failed'];
  var FROZEN = ['submitting', 'result-unknown', 'auth-required'];
  var MAX_CENTS = 9223372036854775807n; // 与服务端 long 最小货币单位上限一致。
  var DEFAULT_MEMBER_FIELDS = [
    'amount', 'currency', 'category', 'title', 'notes', 'spentAt',
    'payerUserId', 'splitType', 'shareUserIds', 'shares'
  ];

  function nowIso() { return new Date().toISOString(); }
  function randomId() {
    return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }
  function draftKey(userId, tripId, draftId) {
    return userId + '\u0000' + tripId + '\u0000' + draftId;
  }
  function draftPrefix(userId, tripId) {
    return userId + '\u0000' + (tripId ? tripId + '\u0000' : '');
  }
  function clone(value) { return JSON.parse(JSON.stringify(value)); }
  function has(list, value) { return list.indexOf(value) >= 0; }
  function failure(message, kind) {
    var error = new Error(message);
    if (kind) error.kind = kind;
    return error;
  }

  function createApi(options) {
    options = options || {};
    var db = options.database || global.TravelOSOfflineDB;
    var fetchImpl = options.fetch || function () { return global.fetch.apply(global, arguments); };
    var storage = options.localStorage || global.localStorage;
    var newId = options.randomId || randomId;
    var clock = options.now || nowIso;
    if (!db) throw new Error('离线数据库公共模块未加载');

    function rangeFor(userId, tripId) {
      var prefix = draftPrefix(userId, tripId);
      return global.IDBKeyRange.bound(prefix, prefix + '\uffff');
    }

    function putRecord(record, session) {
      return db.transaction([STORE], 'readwrite', function (tx) {
        assertSession(session);
        tx.objectStore(STORE).put(record);
        return record;
      });
    }

    function getDraft(userId, tripId, draftId) {
      return db.transaction([STORE], 'readonly', function (tx) {
        var result = null;
        var request = tx.objectStore(STORE).get(draftKey(userId, tripId, draftId));
        request.onsuccess = function () { result = request.result || null; };
        return function () { return result; };
      });
    }

    /* 单事务读改写：请求回调中的异常会 abort，只有提交完成才 resolve。 */
    function mutateDraft(userId, tripId, draftId, expectedVersion, allowed, mutator) {
      return db.transaction([STORE], 'readwrite', function (tx) {
        var store = tx.objectStore(STORE);
        var output = null;
        var caught = null;
        var request = store.get(draftKey(userId, tripId, draftId));
        request.onsuccess = function () {
          try {
            var current = request.result;
            if (!current) throw failure('草稿不存在', 'draft-not-found');
            if (expectedVersion != null && current.version !== expectedVersion) {
              throw failure('草稿已被其他标签页修改', 'version-conflict');
            }
            if (allowed && !has(allowed, current.status)) {
              throw failure(current.status === 'submitted' ? '费用已入账，不能修改' : '草稿已冻结，不能修改', 'draft-frozen');
            }
            output = mutator(current);
            if (output && output.__noWrite) return;
            store.put(output);
          } catch (error) {
            caught = error;
            tx.__offlineFailure = caught;
            try { tx.abort(); } catch (_) { /* 已中止。 */ }
          }
        };
        request.onerror = function () {
          caught = request.error || failure('草稿读取失败', 'read-failed');
          tx.__offlineFailure = caught;
          try { tx.abort(); } catch (_) { /* 已中止。 */ }
        };
        return function () { return output; };
      });
    }

    function listDrafts(userId, tripId) {
      return db.transaction([STORE], 'readonly', function (tx) {
        var list = [];
        var request = tx.objectStore(STORE).openCursor(rangeFor(userId, tripId));
        request.onsuccess = function () {
          var cursor = request.result;
          if (cursor) { list.push(cursor.value); cursor.continue(); }
        };
        return function () {
          list.sort(function (a, b) { return (a.createdAt || '').localeCompare(b.createdAt || ''); });
          return list;
        };
      });
    }

    function deleteDraft(userId, tripId, draftId, expectedVersion, epoch) {
      var session = localSession(userId, epoch);
      return db.transaction([STORE], 'readwrite', function (tx) {
        var store = tx.objectStore(STORE);
        var request = store.get(draftKey(userId, tripId, draftId));
        request.onsuccess = function () {
          var current = request.result;
          if (!sessionCurrent(session)) {
            tx.__offlineFailure = failure('账号已变更，已停止删除', 'session-changed');
            tx.abort();
            return;
          }
          if (current && expectedVersion != null && current.version !== expectedVersion) {
            tx.__offlineFailure = failure('草稿已发生变化，请重新确认', 'version-conflict');
            try { tx.abort(); } catch (_) { /* 已中止。 */ }
            return;
          }
          if (!current || !has(EDITABLE, current.status)) {
            tx.__offlineFailure = failure('结果未知或已提交的费用不能删除', 'draft-frozen');
            try { tx.abort(); } catch (_) { /* 已中止。 */ }
            return;
          }
          store.delete(draftKey(userId, tripId, draftId));
        };
        return true;
      });
    }

    function clearDrafts(userId, tripId) {
      if (typeof db.clearTripDrafts === 'function') return db.clearTripDrafts(userId, tripId);
      return db.transaction([STORE], 'readwrite', function (tx) {
        var request = tx.objectStore(STORE).openCursor(rangeFor(userId, tripId));
        request.onsuccess = function () {
          var cursor = request.result;
          if (cursor) { cursor.delete(); cursor.continue(); }
        };
        return true;
      });
    }

    function countPending(userId, tripId) {
      return listDrafts(userId, tripId).then(function (list) {
        return list.filter(function (draft) { return draft.status !== 'submitted'; }).length;
      });
    }

    function cleanFields(fields) {
      fields = fields || {};
      var output = {};
      DEFAULT_MEMBER_FIELDS.forEach(function (name) {
        if (Object.prototype.hasOwnProperty.call(fields, name)) output[name] = clone(fields[name]);
      });
      output.amount = output.amount == null ? '' : String(output.amount).trim();
      output.currency = String(output.currency || 'CNY').trim();
      output.category = output.category || 'other';
      output.title = output.title || '';
      output.notes = output.notes || '';
      output.spentAt = output.spentAt || '';
      output.payerUserId = output.payerUserId || '';
      output.splitType = output.splitType || 'equal';
      // 模式切换时同时清掉旧模式数据，避免后端按隐藏字段推断另一种分摊方式。
      if (output.splitType === 'equal') {
        output.shareUserIds = Array.isArray(output.shareUserIds) ? output.shareUserIds.slice() : [];
        output.shares = [];
      } else {
        output.shares = Array.isArray(output.shares) ? output.shares.map(function (share) {
          var cleaned = { userId: share.userId };
          if (output.splitType === 'ratio') cleaned.ratio = share.ratio == null ? '' : String(share.ratio).trim();
          if (output.splitType === 'amount') cleaned.shareAmount = share.shareAmount == null ? '' : String(share.shareAmount).trim();
          return cleaned;
        }) : [];
        output.shareUserIds = [];
      }
      return output;
    }

    function createDraft(userId, tripId, fields, meta, epoch) {
      var cleaned = cleanFields(fields);
      if (!cleaned.payerUserId) cleaned.payerUserId = userId;
      var candidate = Object.assign({ memberIds: memberIds(meta) }, cleaned);
      var validation = validateDraft(candidate, meta);
      if (validation) {
        var error = failure(validation.errors.join('；'), 'validation');
        error.validation = validation;
        return Promise.reject(error);
      }
      var draftId = 'draft-' + newId();
      var timestamp = clock();
      var record = Object.assign({}, cleaned, {
        key: draftKey(userId, tripId, draftId),
        userId: userId,
        tripId: tripId,
        draftId: draftId,
        operationId: 'op-' + newId(),
        memberIds: memberIds(meta),
        version: 1,
        status: 'local',
        validation: null,
        frozenPayload: null,
        expenseId: null,
        createdAt: timestamp,
        updatedAt: timestamp
      });
      return putRecord(record, localSession(userId, epoch));
    }

    function updateDraft(userId, tripId, draftId, fields, expectedVersion, meta, epoch) {
      var session = localSession(userId, epoch);
      return mutateDraft(userId, tripId, draftId, expectedVersion, EDITABLE, function (current) {
        assertSession(session);
        var merged = Object.assign({}, current, cleanFields(Object.assign({}, current, fields || {})));
        if (meta) merged.memberIds = memberIds(meta);
        var validation = validateDraft(merged, meta || { members: merged.memberIds.map(function (id) { return { userId: id }; }) });
        if (validation) throw failure(validation.errors.join('；'), 'validation');
        merged.version = current.version + 1;
        merged.updatedAt = clock();
        merged.status = 'local';
        merged.validation = null;
        merged.operationId = 'op-' + newId();
        merged.frozenPayload = null;
        merged.expenseId = null;
        merged.submittedAt = null;
        return merged;
      });
    }

    function memberIds(meta) {
      return ((meta && meta.members) || []).map(function (member) { return String(member.userId); });
    }

    function parseCents(value, allowZero) {
      var text = value == null ? '' : String(value).trim();
      if (/^-/.test(text)) throw failure('金额不能小于 0', 'validation');
      if (!/^\d+(?:\.\d{1,2})?$/.test(text)) {
        throw failure('金额格式不正确，最多保留两位小数', 'validation');
      }
      var parts = text.split('.');
      var cents = BigInt(parts[0]) * 100n + BigInt((parts[1] || '').padEnd(2, '0') || '0');
      if (cents > MAX_CENTS) throw failure('金额格式不正确或超出范围', 'validation');
      if (!allowZero && cents === 0n) throw failure('金额必须大于 0', 'validation');
      return cents;
    }

    function centsString(cents) {
      var negative = cents < 0n;
      var value = negative ? -cents : cents;
      var text = value.toString().padStart(3, '0');
      return (negative ? '-' : '') + text.slice(0, -2) + '.' + text.slice(-2);
    }

    function parseRatio(value) {
      var text = value == null ? '' : String(value).trim();
      if (/^-/.test(text)) throw failure('分摊比例不能为负数', 'validation');
      if (!/^\d+(?:\.\d{1,12})?$/.test(text)) throw failure('分摊比例格式不正确', 'validation');
      var parts = text.split('.');
      return { digits: BigInt(parts[0] + (parts[1] || '')), scale: (parts[1] || '').length };
    }

    function checkedMembers(draft, meta) {
      var members = meta && Array.isArray(meta.members)
        ? meta.members.map(function (member) { return String(member.userId); })
        : (draft.memberIds || []);
      if (!members.length) throw failure('缺少行程成员信息，请联网更新离线包后再记账', 'validation');
      if (members.indexOf(String(draft.payerUserId || '')) < 0) {
        throw failure('付款人必须是当前旅行成员，请修正后再保存', 'validation');
      }
      return members;
    }

    function allocate(draft, meta) {
      var members = checkedMembers(draft, meta);
      var total = parseCents(draft.amount, false);
      var splitType = draft.splitType || 'equal';
      var shares;
      if (splitType === 'equal') {
        var ids = Array.isArray(draft.shareUserIds) ? draft.shareUserIds.map(String) : [];
        validateShareMembers(ids, members);
        var base = total / BigInt(ids.length);
        var allocated = 0n;
        shares = ids.map(function (userId, index) {
          var cents = index === ids.length - 1 ? total - allocated : base;
          allocated += cents;
          return { userId: userId, shareAmount: centsString(cents) };
        });
      } else if (splitType === 'ratio') {
        var entries = Array.isArray(draft.shares) ? draft.shares : [];
        validateShareMembers(entries.map(function (entry) { return String(entry.userId); }), members);
        var ratios = entries.map(function (entry) { return parseRatio(entry.ratio); });
        var commonScale = ratios.reduce(function (max, ratio) { return Math.max(max, ratio.scale); }, 0);
        var integers = ratios.map(function (ratio) {
          return ratio.digits * (10n ** BigInt(commonScale - ratio.scale));
        });
        var sum = integers.reduce(function (acc, value) { return acc + value; }, 0n);
        if (sum <= 0n) throw failure('分摊比例之和必须大于 0', 'validation');
        var cumulative = 0n;
        var ratioTotal = 0n;
        shares = entries.map(function (entry, index) {
          ratioTotal += integers[index];
          var target;
          if (index === entries.length - 1) {
            target = total;
          } else {
            var numerator = total * ratioTotal;
            target = (2n * numerator + sum) / (2n * sum); // 正数四舍五入，与正式规则一致。
          }
          var cents = target - cumulative;
          cumulative = target;
          return { userId: String(entry.userId), shareAmount: centsString(cents) };
        });
      } else if (splitType === 'amount') {
        var amounts = Array.isArray(draft.shares) ? draft.shares : [];
        var amountIds = amounts.map(function (entry) { return String(entry.userId); });
        validateShareMembers(amountIds, members);
        shares = amounts.map(function (entry) {
          return { userId: String(entry.userId), shareAmount: centsString(parseCents(entry.shareAmount, true)) };
        });
        var amountSum = shares.reduce(function (acc, share) {
          return acc + parseCents(share.shareAmount, true);
        }, 0n);
        var diff = total - amountSum;
        if (diff > 1n || diff < -1n) {
          throw failure('分摊金额之和与总额相差超过 0.01 元，请检查分摊明细', 'validation');
        }
        if (diff !== 0n) {
          var payerAdjusted = false;
          shares = shares.map(function (share) {
            if (share.userId !== String(draft.payerUserId)) return share;
            var adjusted = parseCents(share.shareAmount, true) + diff;
            if (adjusted < 0n) throw failure('尾差调整后付款人份额不能为负数', 'validation');
            payerAdjusted = true;
            return { userId: share.userId, shareAmount: centsString(adjusted) };
          });
          if (!payerAdjusted) shares.push({ userId: String(draft.payerUserId), shareAmount: centsString(diff) });
        }
      } else {
        throw failure('不支持的分摊方式', 'validation');
      }
      var normalizedTotal = shares.reduce(function (acc, share) {
        return acc + parseCents(share.shareAmount, true);
      }, 0n);
      if (normalizedTotal !== total) throw failure('分摊金额之和必须等于消费总额', 'validation');
      return shares;
    }

    function validateShareMembers(ids, members) {
      if (!ids.length) throw failure('分摊成员不能为空', 'validation');
      var seen = new Set();
      ids.forEach(function (userId) {
        if (seen.has(userId)) throw failure('分摊成员不能重复', 'validation');
        seen.add(userId);
        if (members.indexOf(userId) < 0) throw failure('分摊成员包含已移除成员，请修正后再保存', 'validation');
      });
    }

    function validateDraft(draft, meta) {
      var errors = [];
      try { allocate(draft, meta); } catch (error) { errors.push(error.message); }
      if (!/^[A-Z]{3}$/.test(draft.currency || '')) errors.push('请使用三位大写币种代码');
      if (draft.spentAt && Number.isNaN(new Date(draft.spentAt).getTime())) errors.push('消费时间格式不正确');
      return errors.length ? { errors: errors } : null;
    }

    function previewShares(draft, meta) {
      try { return allocate(draft, meta); } catch (_) { return []; }
    }

    function buildPayload(draft) {
      var payload = {
        amount: String(draft.amount),
        currency: String(draft.currency),
        category: draft.category,
        title: draft.title,
        notes: draft.notes,
        spentAt: draft.spentAt || null,
        payerUserId: draft.payerUserId,
        splitType: draft.splitType
      };
      if (draft.splitType === 'equal') payload.shareUserIds = (draft.shareUserIds || []).slice();
      else payload.shares = clone(draft.shares || []);
      return payload;
    }

    function captureSession(userId) {
      var token = '';
      var epoch = '';
      try {
        token = storage.getItem('travelos.token') || '';
        epoch = storage.getItem('travelos.offline.epoch.' + userId) || '';
      } catch (_) { /* 无凭证时由服务端 401 处理。 */ }
      return { userId: userId, token: token, epoch: epoch };
    }

    function localSession(userId, epoch) {
      return { userId: userId, epoch: epoch == null ? captureSession(userId).epoch : epoch };
    }

    function sessionCurrent(session) {
      try {
        var user = JSON.parse(storage.getItem('travelos.user') || 'null');
        return user && user.id === session.userId &&
          (storage.getItem('travelos.offline.epoch.' + session.userId) || '') === session.epoch;
      } catch (_) { return false; }
    }

    function assertSession(session) {
      if (!sessionCurrent(session)) throw failure('账号已变更，已停止费用提交', 'session-changed');
    }

    function beginSubmission(userId, tripId, draftId, meta, options) {
      var expectedVersion = options && options.expectedVersion;
      return getDraft(userId, tripId, draftId).then(function (draft) {
        if (!draft) throw failure('草稿不存在', 'draft-not-found');
        if (draft.status === 'submitted') return { already: true, draft: draft };
        if (draft.status === 'submitting') return { inFlight: true, draft: draft };
        if (expectedVersion != null && draft.version !== expectedVersion) {
          // 用户确认界面看到的是旧版本，其他标签页已修改 → 本次确认必须失效。
          throw failure('草稿已发生变化，请重新确认', 'version-conflict');
        }
        if (!has(EDITABLE.concat(['result-unknown', 'auth-required']), draft.status)) {
          throw failure('当前状态不能提交', 'draft-frozen');
        }
        if (has(EDITABLE, draft.status)) {
          var validation = validateDraft(draft, meta || { members: (draft.memberIds || []).map(function (id) { return { userId: id }; }) });
          if (validation) throw failure(validation.errors.join('；'), 'validation');
        }
        var session = captureSession(userId);
        return mutateDraft(userId, tripId, draftId, draft.version,
          EDITABLE.concat(['result-unknown', 'auth-required']), function (current) {
            assertSession(session); // 与状态、版本和冻结载荷处于同一事务。
            var retryUnknown = has(FROZEN, current.status);
            if (retryUnknown && (!current.operationId || !current.frozenPayload)) {
              throw failure('原提交信息不完整，请先核对正式费用', 'draft-frozen');
            }
            var operationId = retryUnknown ? current.operationId : 'op-' + newId();
            var payload = retryUnknown && current.frozenPayload
              ? clone(current.frozenPayload)
              : buildPayload(current);
            payload.operationId = operationId;
            var next = Object.assign({}, current, {
              status: 'submitting',
              operationId: operationId,
              frozenPayload: payload,
              submittedAt: clock(),
              updatedAt: clock(),
              validation: null,
              version: current.version + 1
            });
            return next;
          }).then(function (next) { return { draft: next, session: session, retry: has(FROZEN, draft.status) }; });
      });
    }

    function transitionAfterResponse(userId, tripId, draftId, operationId, session, changer) {
      if (!sessionCurrent(session)) return Promise.reject(failure('账号已变更，忽略旧请求回写', 'session-changed'));
      return mutateDraft(userId, tripId, draftId, null, null, function (current) {
        if (current.status === 'submitted') return Object.assign({ __noWrite: true }, current);
        if (current.operationId !== operationId || !has(FROZEN, current.status)) {
          return Object.assign({ __noWrite: true }, current);
        }
        assertSession(session);
        var next = changer(current);
        next.version = current.version + 1;
        next.updatedAt = clock();
        return next;
      });
    }

    function expenseIdFrom(body) {
      var id = body && body.expense && body.expense.id;
      if (id == null && body && body.result && body.result.expense) id = body.result.expense.id;
      return id == null || String(id).trim() === '' ? null : String(id);
    }

    function submitDraft(userId, tripId, draftId, meta, options) {
      return beginSubmission(userId, tripId, draftId, meta, options).then(function (started) {
        if (started.already) return { status: 'already-submitted', expenseId: started.draft.expenseId };
        if (started.inFlight) return { status: 'in-flight' };
        var draft = started.draft;
        var session = started.session;
        assertSession(session);
        var payload = clone(draft.frozenPayload); // 网络层只读冻结副本，不再读取可变表单。
        var controller = typeof global.AbortController === 'function' ? new global.AbortController() : null;
        var timer = controller ? setTimeout(function () { controller.abort(); }, 30000) : null;
        var response;
        return fetchImpl('/api/trips/' + encodeURIComponent(tripId) + '/expenses/confirm-draft', {
          method: 'POST',
          credentials: 'same-origin',
          headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json',
            'Authorization': 'Bearer ' + session.token
          },
          body: JSON.stringify(payload),
          signal: controller && controller.signal
        }).then(function (res) {
          response = res;
          return res.text(); // 响应解析失败同样属于结果未知。
        }).then(function (text) {
          var body;
          try { body = text ? JSON.parse(text) : {}; } catch (_) {
            return markUnknown('响应格式无法解析，入账结果待确认');
          }
          if (response.ok) {
            var expenseId = expenseIdFrom(body);
            if (!expenseId) return markUnknown('服务响应缺少有效费用 ID，入账结果待确认');
            return transitionAfterResponse(userId, tripId, draftId, draft.operationId, session, function (current) {
              return Object.assign({}, current, {
                status: 'submitted', expenseId: expenseId, replayed: body.replayed === true,
                validation: null, submittedAt: current.submittedAt || clock()
              });
            }).then(function (current) {
              return { status: current.status === 'submitted' ? 'submitted' : 'stale-response', expenseId: current.expenseId };
            });
          }
          if (response.status === 401) {
            return transitionAfterResponse(userId, tripId, draftId, draft.operationId, session, function (current) {
              return Object.assign({}, current, { status: 'auth-required', validation: { errors: ['登录已过期，请使用原账号重新登录后继续'] } });
            }).then(function () { return { status: 'auth-required' }; });
          }
          if (response.status === 400 || response.status === 403) {
            // 本次拒绝无法证明此前的请求未入账。
            if (started.retry) return markUnknown('重试被拒绝，原提交仍需核实，请查询入账结果');
            // 后端业务校验/权限拒绝在事务内回滚，确认未入账后才允许编辑。
            return transitionAfterResponse(userId, tripId, draftId, draft.operationId, session, function (current) {
              if (current.version !== draft.version || current.status !== 'submitting') {
                return Object.assign({ __noWrite: true }, current);
              }
              return Object.assign({}, current, {
                status: 'failed', validation: { errors: [(body && body.message) || '提交被拒绝，请修正后重新确认'] },
                frozenPayload: null, operationId: null
              });
            }).then(function (current) { return { status: current.status, error: body && body.message }; });
          }
          // 409 可能代表同键其他载荷已经入账，不能擅自认定未入账。
          return markUnknown((body && body.message) || ('HTTP ' + response.status + '，入账结果待确认'));
        }).catch(function (error) {
          if (error && error.kind === 'session-changed') throw error;
          return markUnknown((error && error.message) || '网络异常，入账结果待确认');
        }).finally(function () { if (timer) clearTimeout(timer); });

        function markUnknown(message) {
          return transitionAfterResponse(userId, tripId, draftId, draft.operationId, session, function (current) {
            return Object.assign({}, current, { status: 'result-unknown', validation: { errors: [message] } });
          }).then(function () { return { status: 'result-unknown', error: message }; });
        }
      });
    }

    function checkSubmitStatus(userId, tripId, draftId) {
      return getDraft(userId, tripId, draftId).then(function (draft) {
        if (!draft) throw failure('草稿不存在', 'draft-not-found');
        if (draft.status === 'submitted') return { status: 'submitted', expenseId: draft.expenseId };
        if (!draft.operationId || !has(FROZEN, draft.status)) throw failure('当前草稿没有待确认提交', 'invalid-state');
        var session = captureSession(userId);
        assertSession(session);
        var response;
        return fetchImpl('/api/trips/' + encodeURIComponent(tripId) + '/expenses/draft-status?operationId=' + encodeURIComponent(draft.operationId), {
          method: 'GET', credentials: 'same-origin',
          headers: { 'Accept': 'application/json', 'Authorization': 'Bearer ' + session.token }
        }).then(function (res) { response = res; return res.text(); }).then(function (text) {
          var body;
          try { body = text ? JSON.parse(text) : {}; } catch (_) {
            return keepUnknown('查询响应无法解析，请稍后重试');
          }
          if (response.status === 401) {
            return transitionAfterResponse(userId, tripId, draftId, draft.operationId, session, function (current) {
              return Object.assign({}, current, { status: 'auth-required', validation: { errors: ['登录已过期，请使用原账号重新登录后继续'] } });
            }).then(function () { return { status: 'auth-required' }; });
          }
          if (!response.ok) return keepUnknown('查询失败（HTTP ' + response.status + '），请稍后重试');
          if (body.status === 'succeeded') {
            var id = expenseIdFrom(body);
            if (!id) return keepUnknown('查询结果缺少有效费用 ID，请稍后重试');
            return transitionAfterResponse(userId, tripId, draftId, draft.operationId, session, function (current) {
              return Object.assign({}, current, { status: 'submitted', expenseId: id, validation: null });
            }).then(function () { return { status: 'submitted', expenseId: id }; });
          }
          // none / unreadable / 未知状态都只说明本次未获得成功证据，绝不恢复可编辑。
          return keepUnknown(body.status === 'none' ? '暂未查询到入账记录；如已超时，请使用原提交重试' : '入账结果仍待确认');
        }).catch(function (error) {
          if (error && error.kind === 'session-changed') throw error;
          return keepUnknown((error && error.message) || '查询失败，请稍后重试');
        });

        function keepUnknown(message) {
          return transitionAfterResponse(userId, tripId, draftId, draft.operationId, session, function (current) {
            return Object.assign({}, current, { status: 'result-unknown', validation: { errors: [message] } });
          }).then(function () { return { status: 'retry-needed', error: message }; });
        }
      });
    }

    function recoverSubmitting(userId, tripId) {
      return db.transaction([STORE], 'readwrite', function (tx) {
        var request = tx.objectStore(STORE).openCursor(rangeFor(userId, tripId));
        request.onsuccess = function () {
          var cursor = request.result;
          if (!cursor) return;
          if (cursor.value.status === 'submitting') {
            var recovered = Object.assign({}, cursor.value, {
              status: 'result-unknown', version: cursor.value.version + 1, updatedAt: clock(),
              validation: { errors: ['页面重新打开，上次提交结果待确认'] }
            });
            cursor.update(recovered);
          }
          cursor.continue();
        };
        return true;
      });
    }

    /**
     * 批量确认入账：逐条串行提交。
     * - options.expectedVersions：{ draftId: version }，只提交用户实际查看过的版本；
     * - 任一条返回 401（auth-required）→ 暂停后续提交，剩余标记 paused；
     * - 会话失效（切换账号/退出登录）→ 立即停止整个批次，剩余标记 stopped；
     * - 单条失败不影响其他符合条件的费用；已成功记录不会被重复创建（服务端幂等）。
     */
    function submitAll(userId, tripId, ids, onProgress, meta, options) {
      options = options || {};
      var batchSession = captureSession(userId);
      var expected = options.expectedVersions || {};
      var results = [];
      var chain = Promise.resolve();
      var halted = null; // 'auth-required' | 'session-changed'
      ids.forEach(function (id) {
        chain = chain.then(function () {
          if (!sessionCurrent(batchSession)) halted = 'session-changed';
          if (halted) {
            results.push({ draftId: id, result: { status: halted === 'auth-required' ? 'paused' : 'stopped' } });
            if (onProgress) onProgress(results.length, ids.length, { status: results[results.length - 1].result.status });
            return;
          }
          var opts = expected[id] != null ? { expectedVersion: expected[id] } : undefined;
          return submitDraft(userId, tripId, id, meta, opts).then(function (result) {
            if (result.status === 'auth-required') halted = 'auth-required';
            results.push({ draftId: id, result: result });
            if (onProgress) onProgress(results.length, ids.length, result);
          }).catch(function (error) {
            if (error && error.kind === 'session-changed') {
              halted = 'session-changed';
              results.push({ draftId: id, result: { status: 'stopped', error: error.message } });
            } else {
              results.push({ draftId: id, result: { status: 'error', error: error.message, kind: error && error.kind } });
            }
            if (onProgress) onProgress(results.length, ids.length, results[results.length - 1].result);
          });
        });
      });
      return chain.then(function () {
        var summary = { submitted: 0, failed: 0, unknown: 0, paused: 0, stopped: 0, total: results.length, halted: halted };
        results.forEach(function (entry) {
          var s = entry.result && entry.result.status;
          if (s === 'submitted' || s === 'already-submitted') summary.submitted += 1;
          else if (s === 'result-unknown' || s === 'retry-needed' || s === 'in-flight' || s === 'auth-required') summary.unknown += 1;
          else if (s === 'paused') summary.paused += 1;
          else if (s === 'stopped') summary.stopped += 1;
          else summary.failed += 1;
        });
        return { results: results, summary: summary };
      });
    }

    return {
      createDraft: createDraft,
      updateDraft: updateDraft,
      deleteDraft: deleteDraft,
      listDrafts: listDrafts,
      getDraft: getDraft,
      countPending: countPending,
      clearDrafts: clearDrafts,
      validateDraft: validateDraft,
      previewShares: previewShares,
      buildPayload: buildPayload,
      submitDraft: submitDraft,
      checkSubmitStatus: checkSubmitStatus,
      recoverSubmitting: recoverSubmitting,
      submitAll: submitAll,
      _parseCents: parseCents,
      _centsString: centsString,
    };
  }

  var singleton = createApi();
  singleton.createApi = createApi;
  global.TravelOSExpenseDrafts = singleton;
})(typeof window !== 'undefined' ? window : globalThis);
