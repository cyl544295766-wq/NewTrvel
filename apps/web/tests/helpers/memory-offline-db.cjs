'use strict';

// 小型事务型 IndexedDB 测试替身：读改写串行、abort 回滚、oncomplete 后才 resolve。
class MemoryOfflineDB {
  constructor(seed) {
    this.stores = seed || { 'expense-drafts': new Map() };
    this.tail = Promise.resolve();
    this.completed = 0;
  }

  transaction(names, mode, operation) {
    const run = this.tail.then(() => this._run(names, mode, operation));
    this.tail = run.then(() => {}, () => {});
    return run;
  }

  _run(names, mode, operation) {
    return new Promise((resolve, reject) => {
      const original = new Map(names.map(name => [name, this.stores[name] || new Map()]));
      const staged = new Map(names.map(name => [name, new Map([...original.get(name)].map(([k, v]) => [k, structuredClone(v)]))]));
      const tx = {
        objectStore(name) {
          const data = staged.get(name);
          if (!data) throw new Error('missing store ' + name);
          return {
            get(key) {
              const request = {};
              queueMicrotask(() => {
                try {
                  request.result = data.has(key) ? structuredClone(data.get(key)) : undefined;
                  request.onsuccess?.();
                } catch (error) { tx.__offlineFailure = error; tx.abort(); }
              });
              return request;
            },
            put(value) { data.set(value.key, structuredClone(value)); },
            delete(key) { data.delete(key); },
            openCursor(range) {
              const request = {};
              queueMicrotask(() => {
                try {
                  const keys = [...data.keys()].filter(key => key >= range.lower && key <= range.upper).sort();
                  let index = 0;
                  const next = () => queueMicrotask(() => {
                    const key = keys[index++];
                    if (key === undefined) { request.result = null; request.onsuccess?.(); return; }
                    request.result = {
                      key,
                      get value() { return structuredClone(data.get(key)); },
                      delete() { data.delete(key); },
                      update(value) { data.set(key, structuredClone(value)); },
                      continue: next,
                    };
                    request.onsuccess?.();
                  });
                  next();
                } catch (error) { tx.__offlineFailure = error; tx.abort(); }
              });
              return request;
            },
          };
        },
        abort() {
          if (tx.done) return;
          tx.done = true;
          const error = tx.__offlineFailure || new Error('transaction-aborted');
          tx.onabort?.();
          reject(error);
        },
      };
      let result;
      try { result = operation(tx); } catch (error) { tx.__offlineFailure = error; tx.abort(); return; }
      // 等待请求及 cursor 链完成；每次 put/get 都至少产生一个微任务。
      const finish = () => {
        if (tx.done) return;
        if (tx.abortAfter) { tx.abort(); return; }
        tx.done = true;
        if (mode === 'readwrite') {
          for (const name of names) this.stores[name] = staged.get(name);
        }
        this.completed++;
        tx.oncomplete?.();
        resolve(typeof result === 'function' ? result() : result);
      };
      setImmediate(finish);
    });
  }
}

module.exports = { MemoryOfflineDB };
