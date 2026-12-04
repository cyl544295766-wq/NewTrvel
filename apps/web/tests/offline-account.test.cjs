'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');

function pageWithoutOfflineUi(legacy=false){
  const values=new Map([['travelos.user',JSON.stringify({id:'A'})],['travelos.token','synthetic-token']]);
  const stores={meta:new Map(),data:new Map(),attach:new Map(),pending:new Map()};
  if(legacy)delete stores.pending;
  for(const name of Object.keys(stores)){
    stores[name].set('A\0trip\0'+name,{});
    stores[name].set('B\0trip\0'+name,{});
  }
  const events=[];
  const db={objectStoreNames:{contains:name=>Object.hasOwn(stores,name)},close(){},transaction(){
    const tx={objectStore:name=>({
      openCursor(range){
        const request={};const keys=[...stores[name].keys()].filter(k=>k>=range.lower&&k<=range.upper);
        let index=0;
        function next(){queueMicrotask(()=>{
          const key=keys[index++];request.result=key===undefined?null:{key,delete(){stores[name].delete(key)},continue:next};
          request.onsuccess?.();
        });}
        next();return request;
      },
      count(range){
        const request={result:[...stores[name].keys()].filter(k=>k>=range.lower&&k<=range.upper).length};
        queueMicrotask(()=>request.onsuccess?.());return request;
      }
    })};
    setImmediate(()=>tx.oncomplete?.());return tx;
  }};
  const context={console,setTimeout,clearTimeout,CustomEvent:class{constructor(type,options){this.type=type;this.detail=options.detail}},
    dispatchEvent:event=>{events.push(event);return true;},document:{readyState:'loading',addEventListener(){}},
    location:{replace(url){context.redirect=url}},sessionStorage:{removeItem(){}},
    confirm:()=>{context.confirmed=(context.confirmed||0)+1;return true;},
    localStorage:{getItem:k=>values.get(k)||null,setItem:(k,v)=>values.set(k,String(v)),removeItem:k=>values.delete(k)},
    fetch:async()=>({ok:true,status:200,text:async()=>'{}'}),
    IDBKeyRange:{bound:(lower,upper)=>({lower,upper})},
    // 清理/统计按「打开既有库」语义（不指定版本号）；断网页面同样成立
    indexedDB:{open(name,version){
      assert.equal(name,'travelos-offline');
      assert.equal(version,undefined);
      const req={result:db};queueMicrotask(()=>req.onsuccess());return req;
    }}};
  context.window=context;vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../assets/js/api.js'),'utf8'),context);
  return {context,stores,values,events};
}

test('普通页面退出也清理离线数据库，保留其他账号资料',async()=>{
  const p=pageWithoutOfflineUi();
  assert.equal(p.context.TravelOSOffline,undefined);
  await vm.runInContext('performLogout()',p.context);
  assert.equal(p.values.has('travelos.user'),false);
  for(const store of Object.values(p.stores)){
    assert.equal([...store.keys()].some(k=>k.startsWith('A\0')),false);
    assert.equal([...store.keys()].some(k=>k.startsWith('B\0')),true);
  }
  assert.ok(p.values.get('travelos.offline.epoch.A'));
  assert.equal(p.context.redirect,'/login/');
});

test('旧版数据库没有 pending store 时退出仍完成清理',async()=>{
  const p=pageWithoutOfflineUi(true);
  await vm.runInContext('performLogout()',p.context);
  for(const store of Object.values(p.stores))assert.equal([...store.keys()].some(k=>k.startsWith('A\0')),false);
  assert.equal(p.context.redirect,'/login/');
});

test('登录失效立即停止旧任务，但不把登录过期当作旅行删除',()=>{
  const p=pageWithoutOfflineUi();
  vm.runInContext('clearAuth()',p.context);
  assert.ok(p.values.get('travelos.offline.epoch.A'));
  assert.equal(p.values.has('travelos.user'),false);
  assert.equal(p.stores.meta.size,2);
  assert.ok(p.events.some(e=>e.type==='travelos:accountchange'&&e.detail.userId==='A'));
});

test('切换账号的公共登录入口清理前一个账号',async()=>{
  const p=pageWithoutOfflineUi();
  vm.runInContext("setAuth('new-synthetic-token',{id:'B'})",p.context);
  await new Promise(setImmediate);await new Promise(setImmediate);
  assert.equal(JSON.parse(p.values.get('travelos.user')).id,'B');
  for(const store of Object.values(p.stores))assert.equal([...store.keys()].some(k=>k.startsWith('A\0')),false);
});

test('旧账号的迟到401响应不能清除新账号登录态',async()=>{
  const p=pageWithoutOfflineUi();let complete;
  p.context.fetch=()=>new Promise(resolve=>{complete=resolve;});
  const request=vm.runInContext("apiFetch('/trips/old/offline/manifest')",p.context).catch(error=>error.status);
  vm.runInContext("setAuth('new-synthetic-token',{id:'B'})",p.context);
  complete({ok:false,status:401,text:async()=>'{}'});
  assert.equal(await request,401);
  assert.equal(JSON.parse(p.values.get('travelos.user')).id,'B');
  assert.equal(p.values.get('travelos.token'),'new-synthetic-token');
});
