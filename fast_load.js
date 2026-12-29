/* 叠出井口 — Web 启动优化：gzip/WASM 加速加载 + 手机自动横屏 */
(function () {
	'use strict';

	/* ============ 1. 手机自动横屏（竖屏时 CSS 旋转 90°；并尝试全屏锁定） ============ */
	const root = document.documentElement;
	const ROT_CLASS = 'dsh-force-landscape';
	const bootW = window.innerWidth;
	const bootH = window.innerHeight;
	let rotated = false;

	function realW() { return root.clientWidth || bootW; }
	function realH() { return root.clientHeight || bootH; }

	let canRotate = true;
	try {
		Object.defineProperty(window, 'innerWidth', {
			configurable: true,
			get: function () { return rotated ? realH() : realW(); }
		});
		Object.defineProperty(window, 'innerHeight', {
			configurable: true,
			get: function () { return rotated ? realW() : realH(); }
		});
	} catch (err) {
		canRotate = false;
		console.warn('[dsh] cannot override window size for landscape fallback:', err);
	}

	function isTouchDevice() {
		if (navigator.maxTouchPoints > 0) return true;
		try { return window.matchMedia('(pointer: coarse)').matches; } catch (e) { return false; }
	}
	function phoneSized() {
		const sw = (window.screen && screen.width) || 9999;
		const sh = (window.screen && screen.height) || 9999;
		return Math.min(sw, sh) <= 1200;
	}
	function syncRotate() {
		const want = canRotate && isTouchDevice() && phoneSized() && root.clientHeight > root.clientWidth + 2;
		if (want !== rotated) {
			rotated = want;
			root.classList.toggle(ROT_CLASS, rotated);
			try { window.dispatchEvent(new Event('resize')); } catch (e) {}
		}
	}
	if ('addEventListener' in window) {
		window.addEventListener('resize', syncRotate, { passive: true });
		window.addEventListener('orientationchange', function () {
			setTimeout(syncRotate, 150);
			setTimeout(syncRotate, 600);
		}, { passive: true });
		if (window.visualViewport) window.visualViewport.addEventListener('resize', syncRotate, { passive: true });
		if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', syncRotate);
		else syncRotate();
		setTimeout(syncRotate, 300);
	}

	/* 页面被 CSS 旋转后，Godot 的 getBoundingClientRect 坐标换算会错位；这里在捕获阶段把坐标换回逻辑屏幕坐标。 */
	function remapPoint(cx, cy) {
		if (!rotated) return [cx, cy];
		const canvas = document.getElementById('canvas');
		if (!canvas) return [cx, cy];
		const r = canvas.getBoundingClientRect();
		const lw = parseFloat(canvas.style.width) || r.height;   // 旋转前的逻辑宽
		const lh = parseFloat(canvas.style.height) || r.width;   // 旋转前的逻辑高
		const px = r.left + (cy - r.top) * (r.width / lw);
		const py = r.top + (r.right - cx) * (r.height / lh);
		return [px, py];
	}
	function shadow(obj, name, value) {
		try { Object.defineProperty(obj, name, { configurable: true, enumerable: true, get: function () { return value; } }); }
		catch (e) {}
	}
	function patchEvent(evt) {
		if (!rotated) return;
		if (evt.changedTouches) {
			for (let i = 0; i < evt.changedTouches.length; i++) {
				const t = evt.changedTouches[i];
				const p = remapPoint(t.clientX, t.clientY);
				shadow(t, 'clientX', p[0]);
				shadow(t, 'clientY', p[1]);
			}
		}
		if (typeof evt.clientX === 'number') {
			const p = remapPoint(evt.clientX, evt.clientY);
			shadow(evt, 'clientX', p[0]);
			shadow(evt, 'clientY', p[1]);
		}
	}
	['touchstart', 'touchmove', 'touchend', 'touchcancel', 'mousedown', 'mouseup', 'mousemove',
		'pointerdown', 'pointerup', 'pointermove', 'pointercancel'].forEach(function (type) {
		window.addEventListener(type, patchEvent, { capture: true, passive: true });
	});

	let orientationAsked = false;
	function tryFullscreenLandscape() {
		if (orientationAsked) return;
		orientationAsked = true;
		if (!isTouchDevice() || !document.fullscreenEnabled) return;
		try {
			const req = root.requestFullscreen || root.webkitRequestFullscreen;
			if (!req) return;
			const p = req.call(root, { navigationUI: 'hide' });
			const lock = function () {
				try {
					if (screen.orientation && screen.orientation.lock) {
						const lp = screen.orientation.lock('landscape');
						if (lp && lp.catch) lp.catch(function () {});
					}
				} catch (e) {}
			};
			if (p && p.then) p.then(lock).catch(function () {});
			else lock();
		} catch (e) {}
	}
	// 第一次触摸抬起后再请求全屏 + 锁定横屏：避免按下和抬起跨越旋转而错位。
	window.addEventListener('pointerup', function (e) { if (e.pointerType === 'touch') tryFullscreenLandscape(); }, { capture: true, passive: true });
	window.addEventListener('touchend', function () { tryFullscreenLandscape(); }, { capture: true, passive: true });

	/* ============ 2. 快速加载：wasm 用 gzip，pck 走 jsDelivr CDN ============ */
	const ORIG_FETCH = window.fetch ? window.fetch.bind(window) : null;
	const fastBuffers = { wasm: null, pck: null };

	const CDN_BASES = [
		'https://cdn.jsdelivr.net/gh/st-ym-onp/die-chu-jing-kou@main/',
		'https://fastly.jsdelivr.net/gh/st-ym-onp/die-chu-jing-kou@main/',
		'https://gcore.jsdelivr.net/gh/st-ym-onp/die-chu-jing-kou@main/',
		'https://testingcf.jsdelivr.net/gh/st-ym-onp/die-chu-jing-kou@main/'
	];

	function concatChunks(chunks, total) {
		const out = new Uint8Array(total);
		let off = 0;
		for (let i = 0; i < chunks.length; i++) {
			out.set(chunks[i], off);
			off += chunks[i].length;
		}
		return out;
	}

	function downloadBytes(url, onProgress) {
		return new Promise(function (resolve, reject) {
			if (!ORIG_FETCH) { reject(new Error('fetch unavailable')); return; }
			const ctrl = new AbortController();
			let done = false;
			let timer = null;
			function arm(ms) {
				clearTimeout(timer);
				timer = setTimeout(function () { if (!done) { try { ctrl.abort(); } catch (e) {} } }, ms);
			}
			arm(15000);
			ORIG_FETCH(url, { signal: ctrl.signal }).then(function (res) {
				if (!res.ok) throw new Error('HTTP ' + res.status);
				const total = parseInt(res.headers.get('content-length') || '0', 10) || 0;
				if (!res.body || !res.body.getReader) {
					return res.arrayBuffer().then(function (ab) { return new Uint8Array(ab); });
				}
				const reader = res.body.getReader();
				const chunks = [];
				let loaded = 0;
				function pump() {
					return reader.read().then(function (r) {
						if (r.done) return concatChunks(chunks, loaded);
						chunks.push(r.value);
						loaded += r.value.length;
						onProgress(loaded, total);
						arm(25000);
						return pump();
					});
				}
				return pump();
			}).then(function (u8) {
				done = true;
				clearTimeout(timer);
				resolve(u8);
			}, function (err) {
				done = true;
				clearTimeout(timer);
				reject(err);
			});
		});
	}

	/* 分片并发下载：单条连接只有 ~50KB/s，256KB 一块并发拉快很多。每块轮换镜像，失败自动重试其他镜像。 */
	const RANGE_CHUNK = 262144;
	const RANGE_WORKERS = 20;
	const RANGE_SIZES = { wasm: 10054758, pck: 6638974 };

	/* 把下载到的 .gz 原样放进浏览器缓存（Cache Storage）：再打开时不必重新下载。
	   __dsh_cache__ 只是缓存里的键名，不会真的向服务器请求这个路径。
	   换资源版本时把 ASSET_CACHE 加个数字，旧缓存就不会再被读到。 */
	const ASSET_CACHE = 'dsh-assets-3';

	function assetCacheUrl(key) {
		return new URL('./__dsh_cache__/index.' + key + '.gz?' + RANGE_SIZES[key], location.href).href;
	}

	async function cacheGetAsset(key) {
		if (typeof caches === 'undefined') return null;
		try {
			const c = await caches.open(ASSET_CACHE);
			const res = await c.match(assetCacheUrl(key));
			if (!res) return null;
			const u8 = new Uint8Array(await res.arrayBuffer());
			if (u8.length !== RANGE_SIZES[key]) return null;
			return u8;
		} catch (err) {
			console.warn('[dsh] cache read failed:', err);
			return null;
		}
	}

	async function cachePutAsset(key, u8) {
		if (typeof caches === 'undefined') return;
		try {
			const c = await caches.open(ASSET_CACHE);
			await c.put(assetCacheUrl(key), new Response(u8, {
				headers: { 'Content-Type': 'application/octet-stream' }
			}));
			if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(function () {});
		} catch (err) {
			console.warn('[dsh] cache write failed:', err);
		}
	}

	function rangeBases() {
		const raw = 'https://raw.githubusercontent.com/st-ym-onp/die-chu-jing-kou/main/';
		return CDN_BASES.concat([
			'https://ghfast.top/' + raw,
			'https://gh-proxy.com/' + raw
		], [new URL('./', location.href).href]);
	}

	function fetchRangeBytes(url, start, end, totalSize) {
		return new Promise(function (resolve, reject) {
			if (!ORIG_FETCH) { reject(new Error('fetch unavailable')); return; }
			const ctrl = new AbortController();
			let done = false;
			let timer = null;
			function arm(ms) {
				clearTimeout(timer);
				timer = setTimeout(function () { if (!done) { try { ctrl.abort(); } catch (e) {} } }, ms);
			}
			arm(15000);
			ORIG_FETCH(url, {
				signal: ctrl.signal,
				headers: { Range: 'bytes=' + start + '-' + end }
			}).then(function (res) {
				if (res.status !== 206) throw new Error('HTTP ' + res.status);
				const cr = (res.headers.get('content-range') || '').trim();
				const mm = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(cr);
				if (!mm || parseInt(mm[1], 10) !== start || parseInt(mm[2], 10) !== end ||
					parseInt(mm[3], 10) !== totalSize) {
					throw new Error('bad content-range ' + cr);
				}
				arm(25000);
				return res.arrayBuffer();
			}).then(function (ab) {
				done = true;
				clearTimeout(timer);
				if (ab.byteLength !== end - start + 1) {
					reject(new Error('short range ' + ab.byteLength));
					return;
				}
				resolve(new Uint8Array(ab));
			}, function (err) {
				done = true;
				clearTimeout(timer);
				reject(err);
			});
		});
	}

	function gunzipBytes(u8) {
		if (u8.length < 2 || u8[0] !== 0x1f || u8[1] !== 0x8b) return Promise.resolve(u8); // 服务器可能已自动解压
		return new Response(new Blob([u8]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()
			.then(function (ab) { return new Uint8Array(ab); });
	}

	function makeTasks() {
		const sizes = (window.GODOT_CONFIG && GODOT_CONFIG.fileSizes) || { 'index.wasm': 39514754, 'index.pck': 7058196 };
		const here = new URL('./', location.href).href;
		const wasmSources = CDN_BASES.map(function (b) { return { url: b + 'index.wasm.gz', gz: true }; });
		wasmSources.push({ url: here + 'index.wasm.gz', gz: true });
		wasmSources.push({ url: here + 'index.wasm', gz: false });
		const pckSources = CDN_BASES.map(function (b) { return { url: b + 'index.pck', gz: false }; });
		pckSources.push({ url: here + 'index.pck', gz: false });
		return [
			{ key: 'wasm', label: '游戏引擎', expected: sizes['index.wasm'], weight: sizes['index.wasm'], sources: wasmSources },
			{ key: 'pck', label: '游戏数据', expected: sizes['index.pck'], weight: sizes['index.pck'], sources: pckSources }
		];
	}

	function installFetchOverride() {
		window.fetch = function (input, init) {
			const url = typeof input === 'string' ? input : ((input && input.url) || '');
			const last = url.split('?')[0].split('#')[0].split('/').pop();
			if (fastBuffers.wasm && last === 'index.wasm') {
				return Promise.resolve(new Response(fastBuffers.wasm, {
					status: 200,
					headers: { 'Content-Type': 'application/wasm', 'Content-Length': String(fastBuffers.wasm.byteLength) }
				}));
			}
			if (fastBuffers.pck && last === 'index.pck') {
				return Promise.resolve(new Response(fastBuffers.pck, {
					status: 200,
					headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(fastBuffers.pck.byteLength) }
				}));
			}
			return ORIG_FETCH(input, init);
		};
	}

	function fmtMB(n) { return (n / 1048576).toFixed(1) + ' MB'; }

	window.dshFastStart = async function () {
		const startNormal = window.__dshStartGame;
		if (!startNormal) return Promise.reject(new Error('game bootstrap missing'));
		const params = new URLSearchParams(location.search);
		if (!ORIG_FETCH || params.get('fast') === '0' ||
			typeof DecompressionStream === 'undefined' || typeof Response === 'undefined') {
			return startNormal();
		}

		const info = document.getElementById('dsh-load-info');
		const bar = document.getElementById('status-progress');
		const tasks = makeTasks();
		const totalWeight = tasks.reduce(function (a, t) { return a + t.weight; }, 0);
		const loadedWeight = tasks.map(function () { return 0; });
		const totalStart = performance.now();
		let lastPaint = 0;
		let cacheHits = 0;

		function paint(force) {
			const now = performance.now();
			if (!force && now - lastPaint < 120) return;
			lastPaint = now;
			let sum = 0;
			for (let i = 0; i < tasks.length; i++) sum += loadedWeight[i];
			if (bar) {
				bar.max = totalWeight;
				bar.value = Math.max(1, Math.min(totalWeight, sum));
			}
			if (info) {
				const pct = Math.floor(sum / totalWeight * 100);
				const sec = Math.max(0.2, (now - totalStart) / 1000);
				const mbps = (sum / 1048576) / sec;
				info.textContent = (cacheHits > 0 ? '本机缓存 · ' : '') + '加速加载中 ' + pct + '% · ' + fmtMB(sum) + ' / ' + fmtMB(totalWeight) + ' · ' + mbps.toFixed(1) + ' MB/s' +
					(cacheHits === 0 ? '\n首次加载要下载资源；加载完成后会留在本机，下次不用再下载。' : '');
			}
		}
		paint(true);

		async function runTask(task, idx) {
			const cached = await cacheGetAsset(task.key);
			if (cached) {
				try {
					const out = await gunzipBytes(cached);
					if (out.length !== task.expected) throw new Error('cached size ' + out.length);
					if (task.key === 'wasm' && !(out[0] === 0 && out[1] === 0x61 && out[2] === 0x73 && out[3] === 0x6d)) {
						throw new Error('cached wasm is bad');
					}
					fastBuffers[task.key] = out.buffer;
					loadedWeight[idx] = task.weight;
					cacheHits++;
					paint(true);
					console.info('[dsh] loaded ' + task.key + ' from local cache');
					return true;
				} catch (err) {
					console.warn('[dsh] cached ' + task.key + ' is invalid:', err);
				}
			}
			if (await tryRangeTask(task, idx)) return true;
			let lastErr = null;
			for (let si = 0; si < task.sources.length; si++) {
				const src = task.sources[si];
				try {
					const raw = await downloadBytes(src.url, function (loaded, total) {
						const denom = task.weight; // 以解压后大小为进度权重
						let frac;
						if (src.gz) frac = total > 0 ? Math.min(1, loaded / total) : Math.min(1, loaded / 10054758);
						else frac = total > 0 ? Math.min(1, loaded / total) : Math.min(1, loaded / task.weight);
						loadedWeight[idx] = Math.max(loadedWeight[idx], frac * denom);
						paint(false);
					});
					let out = raw;
					if (src.gz) out = await gunzipBytes(raw);
					if (out.length !== task.expected) {
						throw new Error('unexpected size ' + out.length + ' != ' + task.expected);
					}
					if (task.key === 'wasm' && !(out[0] === 0 && out[1] === 0x61 && out[2] === 0x73 && out[3] === 0x6d)) {
						throw new Error('not a wasm file');
					}
					fastBuffers[task.key] = out.buffer;
					loadedWeight[idx] = task.weight;
					paint(true);
					if (src.gz) await cachePutAsset(task.key, raw);
					console.info('[dsh] loaded ' + task.key + ' via ' + src.url);
					return true;
				} catch (err) {
					lastErr = err;
					console.warn('[dsh] source failed:', src.url, err);
				}
			}
			loadedWeight[idx] = task.weight;
			paint(true);
			console.warn('[dsh] all fast sources failed for ' + task.key, lastErr);
			return false;
		}

		async function tryRangeTask(task, idx) {
			const totalSize = RANGE_SIZES[task.key];
			if (!totalSize) return false;
			const srcList = rangeBases().map(function (b) { return b + 'index.' + task.key + '.gz'; });
			const count = Math.ceil(totalSize / RANGE_CHUNK);
			const chunks = new Array(count);
			let doneBytes = 0;
			let nextChunk = 0;
			let abandoned = false;
			let lastErr = null;

			async function worker() {
				while (true) {
					if (abandoned) throw new Error('range abandoned');
					const ci = nextChunk++;
					if (ci >= count) return;
					const start = ci * RANGE_CHUNK;
					const end = Math.min(totalSize - 1, start + RANGE_CHUNK - 1);
					let got = false;
					for (let attempt = 0; attempt < srcList.length * 2 && !got && !abandoned; attempt++) {
						const src = srcList[(ci + attempt) % srcList.length];
						try {
							const part = await fetchRangeBytes(src, start, end, totalSize);
							chunks[ci] = part;
							doneBytes += part.length;
							loadedWeight[idx] = Math.max(loadedWeight[idx], doneBytes / totalSize * task.weight);
							paint(false);
							got = true;
						} catch (err) {
							lastErr = err;
						}
					}
					if (!got) {
						abandoned = true;
						throw new Error('range chunk failed: ' + (lastErr && lastErr.message));
					}
				}
			}

			const workers = [];
			for (let i = 0; i < RANGE_WORKERS && i < count; i++) workers.push(worker());
			const settled = await Promise.allSettled(workers);
			if (abandoned || settled.some(function (r) { return r.status !== 'fulfilled'; })) {
				console.warn('[dsh] range loader failed for ' + task.key, lastErr);
				return false;
			}
			try {
				const raw = concatChunks(chunks, totalSize);
				const out = await gunzipBytes(raw);
				if (out.length !== task.expected) {
					throw new Error('unexpected size ' + out.length + ' != ' + task.expected);
				}
				if (task.key === 'wasm' && !(out[0] === 0 && out[1] === 0x61 && out[2] === 0x73 && out[3] === 0x6d)) {
					throw new Error('not a wasm file');
				}
				await cachePutAsset(task.key, raw);
				fastBuffers[task.key] = out.buffer;
				loadedWeight[idx] = task.weight;
				paint(true);
				console.info('[dsh] loaded ' + task.key + ' via ranged mirrors');
				return true;
			} catch (err) {
				console.warn('[dsh] range result rejected for ' + task.key, err);
				return false;
			}
		}

		const results = await Promise.all(tasks.map(function (t, i) { return runTask(t, i); }));
		if (results.some(Boolean)) installFetchOverride();
		if (info) info.textContent = cacheHits > 0 ? '本机缓存命中，启动游戏…' : '启动游戏…';
		const started = startNormal();
		if (started && started.then) {
			started.then(function () {
				setTimeout(function () { fastBuffers.wasm = null; fastBuffers.pck = null; }, 30000);
			});
		}
		return started;
	};

	/* 让 index.html / index.js / fast_load.js 也留在本机：下次点开由 sw.js 直接返回，
	   不用再等 GitHub Pages 把这几百 KB 的启动文件送过来。资源缓存由上面的 caches 负责。 */
	function installOfflineShell() {
		if (!('serviceWorker' in navigator) || !window.caches) return;
		if (location.protocol !== 'https:' && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') return;
		const doIt = function () {
			navigator.serviceWorker.register('./sw.js', { scope: './', updateViaCache: 'none' }).then(function () {
				return navigator.serviceWorker.ready;
			}).then(function () {
				return caches.open('dsh-shell-4');
			}).then(function (c) {
				return c.addAll(['./', './index.html', './index.js', './fast_load.js']).catch(function () {});
			}).catch(function (err) {
				console.warn('[dsh] shell cache unavailable:', err);
			});
		};
		if (document.readyState === 'complete') doIt();
		else window.addEventListener('load', doIt, { once: true });
	}
	installOfflineShell();
})();
