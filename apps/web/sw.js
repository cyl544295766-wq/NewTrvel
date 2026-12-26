/* Travel OS · 离线出行包 Service Worker
 *
 * 职责边界（红线，勿扩大）：
 *   - 只缓存「离线阅读页」自身明确列出的静态资源（HTML/CSS/JS）——安装时全量预缓存，
 *     任一核心资源缺失则安装失败（宁可没有离线能力，也不给半成品）。
 *   - 导航请求：/offline-pack/* 走缓存优先（断网可开）；/trip-detail/* 走网络优先、
 *     失败回落到缓存的离线阅读页（同一份 HTML 同时支持 ?trip= 与 ?id= 参数）。
 *   - /api/** 与 /files/** 一律不拦截、不缓存（登录接口、业务数据、错误响应绝不进缓存）；
 *     跨域资源（字体/地图 SDK 等）一律放行。
 *   - 非 GET 请求一律放行（离线写入由页面层保证不发起，SW 不做兜底缓存）。
 *
 * 缓存版本：SHELL_CACHE 前缀 + VERSION；activate 时删除同前缀的旧版本缓存（升级清理）。
 * 浏览器存储被整体清理后：SW 注册与预缓存会在下次联网打开行程页/离线页时自动重建，
 * 结构化数据（IndexedDB）丢失则由页面层提示「尚未保存」重新下载。
 *
 * HTTPS 前置条件：Service Worker 需要安全上下文（HTTPS 或 localhost）。
 * 本地验收用 http://127.0.0.1:3001 即可；生产 8082 目前是纯 HTTP，上线前必须先配 TLS
 * （见交接文档「离线出行包」一节），否则 register() 会直接抛错，页面会如实显示
 * 「当前部署不支持离线保存（需 HTTPS）」。
 */
'use strict';

const VERSION = 'v14';
const SHELL_CACHE = 'travelos-offline-shell-' + VERSION;

/* 预缓存清单 = 离线阅读页的全部依赖（绝对路径；改 viewer 引用时必须同步这里）。
 * 不含外部字体、地图 SDK、图标库——阅读页只用内联 SVG + theme.css，断网不依赖它们。 */
const SHELL_ASSETS = [
  '/assets/css/hub-return.css?v=1',
  '/assets/js/hub-return.js?v=1',
  '/offline-pack/',
  '/offline-pack/index.html',
  '/assets/css/offline-pack.css?v=offline-7',
  '/assets/css/theme.css?v=site-atlas-1',
  '/assets/js/theme-mode.js',
  '/assets/js/offline-db.js?v=offline-9',
  '/assets/js/api.js?v=offline-accounts-4',
  '/assets/js/offline-pack.js?v=offline-12',
  '/assets/js/offline-expense-drafts.js?v=drafts-4',
  '/assets/js/expense-confirm.js?v=drafts-6',
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL_CACHE);
    // 逐个抓取：任一核心资源非 2xx 即抛出 → 安装失败 → 下次注册重试（保证完整性）
    await Promise.all(SHELL_ASSETS.map(async (url) => {
      const res = await fetch(url, { cache: 'reload' });
      if (!res.ok) throw new Error('shell precache failed: ' + url + ' -> ' + res.status);
      await cache.put(url, res);
    }));
    await self.skipWaiting(); // 新版本立即接管，避免旧页持有旧 SW
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys
      .filter((k) => k.startsWith('travelos-offline-shell-') && k !== SHELL_CACHE)
      .map((k) => caches.delete(k)));   // 升级清理：只删本特性自己的旧版本
    await self.clients.claim();
  })());
});

function isShellAsset(url) {
  return SHELL_ASSETS.some((a) => {
    const [p] = a.split('?');
    return (url.pathname + url.search) === a || (url.search === '' && url.pathname === p);
  });
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;                      // 写请求一律放行
  let url;
  try { url = new URL(req.url); } catch (_) { return; }
  if (url.origin !== self.location.origin) return;       // 跨域（字体/高德等）一律放行
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/files/')) return; // 业务数据绝不缓存
  if (url.pathname.startsWith('/auth/')) return;

  if (req.mode === 'navigate') {
    if (url.pathname.startsWith('/offline-pack/')) {
      // 离线阅读页：缓存优先（忽略 query：?trip= / ?id= 共用同一份 HTML）
      event.respondWith((async () => {
        const cached = await caches.match('/offline-pack/index.html');
        if (cached) return cached;
        try { return await fetch(req); } catch (e) { throw e; }
      })());
      return;
    }
    if (url.pathname.startsWith('/trip-detail/')) {
      // 行程详情：网络优先；断网时回落到离线阅读页（HTML 内部同时认 ?id= 参数）
      event.respondWith((async () => {
        try { return await fetch(req); } catch (_) {
          const cached = await caches.match('/offline-pack/index.html');
          if (cached) return cached;
          throw _;
        }
      })());
      return;
    }
    return; // 其它页面导航：放行（离线时浏览器自身错误页，不冒充在线页）
  }

  if (isShellAsset(url)) {
    event.respondWith((async () => {
      const cached = await caches.match(req, { ignoreSearch: false })
        || await caches.match(req, { ignoreSearch: true });
      if (cached) return cached;
      try { return await fetch(req); } catch (e) { throw e; }
    })());
  }
  // 其余同源静态资源：放行（不无差别缓存）
});
