const CACHE_NAME = 'keiba-ai-v27-enc';
const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 1日 (24時間)
const NETWORK_TIMEOUT_MS = 8000;

function getCacheKey(request) {
    try {
        const url = new URL(request.url);
        if (url.origin === self.location.origin) {
            url.searchParams.delete('t');
            url.searchParams.delete('v');
            return url.toString();
        }
    } catch (e) {
        // fallback below
    }
    return request.url;
}

// インストール時にコアアセットをプリキャッシュ
self.addEventListener('install', (event) => {
    event.waitUntil((async () => {
        const cache = await caches.open(CACHE_NAME);
        await cache.addAll([
            './',
            './index.html',
            './keygen.html'
        ]);
        const warmTargets = ['./keys.json', './content.enc', './app_content.html'];
        await Promise.allSettled(warmTargets.map(async (rel) => {
            try {
                const absUrl = new URL(rel, self.location.href).toString();
                const res = await fetch(absUrl, { cache: 'no-cache' });
                if (res && res.status === 200) {
                    await saveToCache(new Request(absUrl), res);
                }
            } catch (e) {
                // 暗号化ビルドでは app_content.html が 404、非暗号化環境では content.enc 等が 404 のため無視
            }
        }));
        await self.skipWaiting();
    })());
});

// アクティベート時に古いキャッシュを破棄
self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys().then((cacheNames) => {
            return Promise.all(
                cacheNames.map((name) => {
                    if (name !== CACHE_NAME) {
                        return caches.delete(name);
                    }
                })
            );
        }).then(() => self.clients.claim())
    );
});

// キャッシュに保存（正規化キーで上書きし常に最新値のみを保持）
async function saveToCache(request, response) {
    if (!response || response.status !== 200 || response.type === 'opaque') {
        return response;
    }

    try {
        const cache = await caches.open(CACHE_NAME);
        const headers = new Headers(response.headers);
        headers.set('x-sw-cached-time', Date.now().toString());

        const responseToCache = new Response(await response.clone().blob(), {
            status: response.status,
            statusText: response.statusText,
            headers: headers
        });

        await cache.put(getCacheKey(request), responseToCache);
    } catch (e) {
        console.warn('[SW] Cache save error:', e);
    }
    return response;
}

async function matchCachedResponse(request, url) {
    let cachedResponse = await caches.match(getCacheKey(request));
    if (!cachedResponse) {
        cachedResponse = await caches.match(request, { ignoreSearch: true });
    }
    if (!cachedResponse && url.pathname.endsWith('/')) {
        cachedResponse = await caches.match(getCacheKey(new Request(new URL('./index.html', self.location.href).toString())));
        if (!cachedResponse) {
            cachedResponse = await caches.match('./index.html');
        }
    }
    return cachedResponse || null;
}

async function buildCachedFallbackResponse(cachedResponse, requestUrl) {
    const headers = new Headers(cachedResponse.headers);
    headers.set('x-sw-from-cache', 'true');
    const cachedTimeStr = headers.get('x-sw-cached-time');
    if (cachedTimeStr) {
        const cachedTime = parseInt(cachedTimeStr, 10);
        const age = Date.now() - cachedTime;
        if (age > CACHE_TTL_MS) {
            console.warn('[SW] Cache expired (>1 day), still serving latest cache:', requestUrl);
            headers.set('x-sw-cache-expired', 'true');
        }
    }
    return new Response(await cachedResponse.blob(), {
        status: cachedResponse.status,
        statusText: cachedResponse.statusText,
        headers: headers
    });
}

// ネットワーク優先 (Network First, タイムアウト付き) + 最新キャッシュフォールバック
self.addEventListener('fetch', (event) => {
    // GETリクエスト以外は無視
    if (event.request.method !== 'GET') return;

    // HTTP / HTTPS リクエストのみ対象
    const url = new URL(event.request.url);
    if (!url.protocol.startsWith('http')) return;

    event.respondWith(
        (async () => {
            let networkResponse = null;
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), NETWORK_TIMEOUT_MS);
            try {
                // 1. まずネットワークから最新データを取得を試みる（タイムアウト付き）
                networkResponse = await fetch(event.request, { signal: controller.signal });
                if (networkResponse && networkResponse.status === 200) {
                    event.waitUntil(saveToCache(event.request, networkResponse.clone()));
                    return networkResponse;
                }
            } catch (networkError) {
                console.log('[SW] Network fetch failed or timed out, falling back to cache:', event.request.url);
            } finally {
                clearTimeout(timeoutId);
            }

            // 2. ネットワーク失敗・タイムアウト・非200応答時は最新キャッシュを検索
            const cachedResponse = await matchCachedResponse(event.request, url);
            if (cachedResponse) {
                return await buildCachedFallbackResponse(cachedResponse, event.request.url);
            }

            // キャッシュが無い場合でオンライン404等の正規レスポンスがあればそのまま返す（optional呼び出しが404を識別できるようにする）
            if (networkResponse && networkResponse.status === 404) {
                return networkResponse;
            }

            // キャッシュにも無い場合
            return new Response('Offline and no cache available', {
                status: 503,
                statusText: 'Service Unavailable',
                headers: new Headers({ 'Content-Type': 'text/plain; charset=utf-8' })
            });
        })()
    );
});
