// Gemmer kun selve appen. API-kald og ntfy går udenom, så login og tider aldrig caches.
const CACHE = 'vasketider-v15';
// Kodeordet til tjekket, lagt her af appen, så knapperne i notifikationer kan sende kommandoer.
const CONFIG_CACHE = 'vasketider-config';
const FILES = ['./', 'index.html', 'style.css', 'app.js', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'badge-96.png'];
const ICON = 'icon-192.png';
// Android viser det lille ikon i statuslinjen som en hvid silhuet.
const BADGE = 'badge-96.png';

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(FILES)));
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(
      keys.filter((k) => k !== CACHE && k !== CONFIG_CACHE).map((k) => caches.delete(k)),
    )),
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== location.origin) return;
  // Status og nøgle fra vores egen server skal altid være friske og må aldrig gemmes.
  if (url.pathname.startsWith('/api/')) return;
  event.respondWith(
    // Spørger altid serveren, så HTML og JS ikke kommer fra hver sin version.
    fetch(event.request.url, { cache: 'no-cache' })
      .then((response) => {
        const copy = response.clone();
        caches.open(CACHE).then((cache) => cache.put(event.request, copy));
        return response;
      })
      .catch(() => caches.match(event.request, { ignoreSearch: true })),
  );
});

// --- Push-notifikationer fra push_api.py -----------------------------------------------------------

async function config() {
  const cache = await caches.open(CONFIG_CACHE);
  const response = await cache.match('config');
  return response ? response.json() : null;
}

function keyBytes(base64) {
  const padded = base64.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (base64.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

async function callServer(path, options = {}) {
  const settings = await config();
  if (!settings) throw new Error('no config');
  const response = await fetch(`${settings.server}${path}`, {
    ...options,
    headers: { Authorization: `Bearer ${settings.password}`, 'Content-Type': 'application/json' },
  });
  if (!response.ok) throw new Error(String(response.status));
  return response.json();
}

self.addEventListener('push', (event) => {
  let data;
  try {
    data = event.data.json();
  } catch {
    data = { title: 'Vasketider', body: event.data ? event.data.text() : '' };
  }
  const actions = Array.isArray(data.actions) ? data.actions : [];
  event.waitUntil(self.registration.showNotification(data.title || 'Vasketider', {
    body: data.body || '',
    icon: ICON,
    badge: BADGE,
    tag: data.tag || undefined,
    silent: Boolean(data.silent),
    // Android bruger ellers kun kanalens standard. Lydløse beskeder vibrerer ikke.
    vibrate: data.silent ? undefined : [300, 150, 300, 150, 300],
    timestamp: data.time || Date.now(),
    data: { url: data.url || './', actions },
    actions: actions.map((a, i) => ({ action: String(i), title: a.title })),
  }));
});

async function openApp(url) {
  const target = new URL(url || './', self.registration.scope);
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const open = windows.find((client) => new URL(client.url).origin === target.origin);
  if (open) {
    await open.focus();
    open.postMessage({ type: 'open', hash: target.hash.slice(1) });
    return;
  }
  await self.clients.openWindow(target.href);
}

async function runCommand(command) {
  try {
    await callServer('/api/command', { method: 'POST', body: JSON.stringify({ command }) });
    // Tjekket svarer selv med en notifikation (fx "Pause slået til"), så der vises intet her.
  } catch {
    await self.registration.showNotification('Vasketider', {
      body: 'Kunne ikke sende til overvågningen. Prøv igen fra appen.', icon: ICON, badge: BADGE, tag: 'command-failed',
    });
  }
}

self.addEventListener('notificationclick', (event) => {
  const { url, actions = [] } = event.notification.data || {};
  event.notification.close();
  const chosen = event.action === '' ? null : actions[Number(event.action)];
  event.waitUntil(chosen ? runCommand(chosen.command) : openApp(url));
});

// Push-tjenesten kan skifte telefonens adresse. Så meldes den nye til serveren. Den gamle
// fjerner serveren selv, når push-tjenesten svarer, at den er væk.
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil((async () => {
    try {
      const { key } = await callServer('/api/key');
      const subscription = await self.registration.pushManager.subscribe({
        userVisibleOnly: true, applicationServerKey: keyBytes(key),
      });
      await callServer('/api/subscribe', {
        method: 'POST', body: JSON.stringify({ subscription: subscription.toJSON(), label: 'Android' }),
      });
    } catch {
      // Appen melder abonnementet igen ved næste start (resyncPush).
    }
  })());
});
