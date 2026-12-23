/* Travel OS · 唯一 IndexedDB 入口
 * 所有离线模块共用名称、版本、升级和连接生命周期；禁止删除数据库重建。
 */
(function (global) {
  'use strict';

  var DB_NAME = 'travelos-offline';
  var DB_VERSION = 4;
  var STORES = ['meta', 'data', 'attach', 'pending', 'expense-drafts'];
  var connection = null;
  var database = null;

  function databaseError(message, kind, cause) {
    var error = new Error(message);
    error.kind = kind || 'storage';
    error.cause = cause;
    return error;
  }

  function notify(type, detail) {
    try {
      if (typeof global.dispatchEvent === 'function' && typeof global.CustomEvent === 'function') {
        global.dispatchEvent(new global.CustomEvent(type, { detail: detail || {} }));
      }
    } catch (_) { /* 通知失败不影响连接生命周期。 */ }
  }

  function close() {
    if (database) {
      try { database.close(); } catch (_) { /* 已关闭。 */ }
    }
    database = null;
    connection = null;
  }

  function installStores(db) {
    STORES.forEach(function (name) {
      if (!db.objectStoreNames.contains(name)) {
        db.createObjectStore(name, { keyPath: 'key' });
      }
    });
  }

  function open() {
    if (database) return Promise.resolve(database);
    if (connection) return connection;
    if (!global.indexedDB) {
      return Promise.reject(databaseError('当前浏览器不支持 IndexedDB，无法使用离线功能', 'unsupported'));
    }
    connection = new Promise(function (resolve, reject) {
      var request;
      try { request = global.indexedDB.open(DB_NAME, DB_VERSION); } catch (error) {
        connection = null;
        reject(databaseError('离线数据库打开失败，请重试', 'open-failed', error));
        return;
      }
      request.onupgradeneeded = function () {
        // 只补缺漏 store，保留 v1/v2/v3 中所有已有记录。
        installStores(request.result);
      };
      request.onblocked = function () {
        connection = null;
        notify('travelos:offline-db-blocked', { version: DB_VERSION });
        reject(databaseError('离线数据库升级被其他标签页阻塞，请关闭其他行程页面后重试', 'blocked'));
      };
      request.onerror = function () {
        connection = null;
        reject(databaseError('离线数据库打开失败，请检查浏览器存储权限后重试', 'open-failed', request.error));
      };
      request.onsuccess = function () {
        var db = request.result;
        // 防御性检查：正常升级已补齐，异常旧实现也不能留下半套结构。
        var missing = STORES.filter(function (name) { return !db.objectStoreNames.contains(name); });
        if (missing.length) {
          try { db.close(); } catch (_) { /* ignore */ }
          connection = null;
          reject(databaseError('离线数据库结构不完整（缺少 ' + missing.join('、') + '），请重试升级', 'schema-missing'));
          return;
        }
        db.onversionchange = function () {
          close();
          notify('travelos:offline-db-versionchange', { version: DB_VERSION });
        };
        db.onclose = function () {
          if (database === db) close();
          notify('travelos:offline-db-close', {});
        };
        database = db;
        resolve(db);
      };
    });
    return connection;
  }

  function requestResult(request) {
    return new Promise(function (resolve, reject) {
      request.onsuccess = function () { resolve(request.result); };
      request.onerror = function () { reject(request.error || databaseError('离线数据读取失败', 'request-failed')); };
    });
  }

  /**
   * operation 必须同步启动本事务中的请求。只有 tx.oncomplete 后才返回结果；
   * 异常会 abort，调用方不会把 request.onsuccess 误当持久化成功。
   */
  function transaction(storeNames, mode, operation) {
    return open().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx;
        var result;
        var failure = null;
        try { tx = db.transaction(storeNames, mode); } catch (error) {
          reject(databaseError('离线数据库连接已关闭，请重试', 'closed', error));
          return;
        }
        tx.oncomplete = function () { resolve(typeof result === 'function' ? result() : result); };
        tx.onerror = function () { reject(failure || tx.__offlineFailure || tx.error || databaseError('离线数据事务失败，原数据未修改', 'transaction-failed')); };
        tx.onabort = function () { reject(failure || tx.__offlineFailure || tx.error || databaseError('离线数据事务已取消，原数据未修改', 'transaction-aborted')); };
        try {
          result = operation(tx);
          if (result && typeof result.then === 'function') {
            throw databaseError('离线事务操作不能跨异步等待', 'invalid-transaction');
          }
        } catch (error) {
          failure = error;
          try { tx.abort(); } catch (_) { /* 请求错误可能已使事务中止。 */ }
        }
      });
    });
  }

  function clearUser(userId) {
    if (!userId) return Promise.resolve();
    var prefix = userId + '\u0000';
    return transaction(STORES, 'readwrite', function (tx) {
      STORES.forEach(function (name) {
        var cursor = tx.objectStore(name).openCursor(global.IDBKeyRange.bound(prefix, prefix + '\uffff'));
        cursor.onsuccess = function () {
          var row = cursor.result;
          if (row) { row.delete(); row.continue(); }
        };
      });
      return true;
    });
  }

  // 仅在服务端确认行程不可访问后调用，普通删除下载包仍保留未完成操作。
  function clearTrip(userId, tripId) {
    if (!userId || !tripId) return Promise.resolve();
    var key = userId + '\u0000' + tripId;
    return transaction(STORES, 'readwrite', function (tx) {
      tx.objectStore('meta').delete(key);
      var range = global.IDBKeyRange.bound(key + '\u0000', key + '\u0001', false, true);
      STORES.filter(function (name) { return name !== 'meta'; }).forEach(function (name) {
        tx.objectStore(name).delete(range);
      });
    });
  }

  function clearTripDrafts(userId, tripId) {
    if (!userId || !tripId) return Promise.resolve();
    var prefix = userId + '\u0000' + tripId + '\u0000';
    return transaction(['expense-drafts'], 'readwrite', function (tx) {
      var cursor = tx.objectStore('expense-drafts').openCursor(global.IDBKeyRange.bound(prefix, prefix + '\uffff'));
      cursor.onsuccess = function () {
        var row = cursor.result;
        if (row) { row.delete(); row.continue(); }
      };
      return true;
    });
  }

  function pendingSummary(userId) {
    var empty = { changes: 0, drafts: 0, unknown: 0, total: 0 };
    if (!userId) return Promise.resolve(empty);
    var prefix = userId + '\u0000';
    return transaction(['pending', 'expense-drafts'], 'readonly', function (tx) {
      var summary = Object.assign({}, empty);
      var range = global.IDBKeyRange.bound(prefix, prefix + '\uffff');
      var changes = tx.objectStore('pending').openCursor(range);
      changes.onsuccess = function () {
        var row = changes.result;
        if (!row) return;
        summary.changes += 1;
        row.continue();
      };
      var drafts = tx.objectStore('expense-drafts').openCursor(range);
      drafts.onsuccess = function () {
        var row = drafts.result;
        if (!row) return;
        var status = row.value.status;
        if (status !== 'submitted') summary.drafts += 1;
        if (status === 'submitting' || status === 'result-unknown' || status === 'auth-required') {
          summary.unknown += 1;
        }
        row.continue();
      };
      return summary;
    }).then(function (summary) {
      summary.total = summary.changes + summary.drafts;
      return summary;
    });
  }

  global.TravelOSOfflineDB = {
    DB_NAME: DB_NAME,
    DB_VERSION: DB_VERSION,
    STORES: STORES.slice(),
    open: open,
    close: close,
    transaction: transaction,
    request: requestResult,
    clearUser: clearUser,
    clearTrip: clearTrip,
    clearTripDrafts: clearTripDrafts,
    pendingSummary: pendingSummary,
    _installStores: installStores,
  };
})(typeof window !== 'undefined' ? window : globalThis);
