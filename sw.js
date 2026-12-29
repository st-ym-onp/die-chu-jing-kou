/* 叠出井口：把首页和启动脚本放进本机缓存，第二次点开不再重新下载。
   改过 index.html / index.js / fast_load.js 时要同时把 SHELL_CACHE 的编号加 1。 */
const SHELL_CACHE = 'dsh-shell-4';

self.addEventListener('install', function () {
	self.skipWaiting();
});

self.addEventListener('activate', function (event) {
	event.waitUntil(self.clients.claim());
});

function isShellFile(url) {
	const scope = new URL('./', self.registration.scope);
	if (url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) return false;
	const rel = url.pathname.slice(scope.pathname.length);
	return rel === '' || rel === 'index.html' || rel === 'index.js' || rel === 'fast_load.js';
}

self.addEventListener('fetch', function (event) {
	const req = event.request;
	if (req.method !== 'GET') return;
	let url;
	try { url = new URL(req.url); } catch (err) { return; }
	if (!isShellFile(url)) return;
	event.respondWith((async function () {
		const cache = await caches.open(SHELL_CACHE);
		const hit = await cache.match(req, { ignoreSearch: true });
		if (hit) return hit;
		// GitHub Pages 的 HTTP 缓存最多有 10 分钟；缓存未命中时必须绕过它，
		// 否则刚发布的 fast_load.js 会被旧版本占住缓存。
		const res = await fetch(req, { cache: 'no-store' });
		if (res && res.ok) {
			const copy = res.clone();
			cache.put(req, copy).catch(function () {});
		}
		return res;
	})());
});
