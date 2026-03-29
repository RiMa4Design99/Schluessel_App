/**
 * Service Worker – Schlüsselverwaltung PWA
 * ==========================================
 * - Offline-Caching (App Shell)
 * - Cache-First Strategie für statische Dateien
 * - Background Sync für Offline-Einträge
 * - Funktioniert mit GitHub Pages (relative Pfade)
 */

const CACHE_NAME = 'schluessel-v3';
const APP_FILES  = [
  './',
  './index.html',
  './manifest.json',
  './icon-192.png',
  './icon-512.png'
];
const CDN_FILES = [
  'https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js'
];

// ===== INSTALL: Statische Dateien cachen =====
self.addEventListener('install', function(event) {
  event.waitUntil(
    caches.open(CACHE_NAME).then(function(cache) {
      return cache.addAll(APP_FILES).then(function() {
        // CDN-Dateien optional cachen (kein Fehler wenn offline)
        return Promise.all(CDN_FILES.map(function(url) {
          return cache.add(new Request(url, { mode: 'no-cors' })).catch(function(e) {
            console.log('[SW] Konnte CDN nicht cachen:', url);
          });
        }));
      });
    }).then(function() {
      return self.skipWaiting();
    })
  );
});

// ===== ACTIVATE: Alte Caches löschen =====
self.addEventListener('activate', function(event) {
  event.waitUntil(
    caches.keys().then(function(keys) {
      return Promise.all(
        keys.filter(function(k) { return k !== CACHE_NAME; })
            .map(function(k)   { return caches.delete(k); })
      );
    }).then(function() {
      return self.clients.claim();
    })
  );
});

// ===== FETCH: Cache-First Strategie =====
self.addEventListener('fetch', function(event) {
  var url = new URL(event.request.url);

  // Google APIs immer direkt vom Netzwerk (kein Cache)
  if (url.hostname.includes('script.google.com') ||
      url.hostname.includes('googleapis.com') ||
      url.hostname.includes('drive.google.com')) {
    return;
  }

  event.respondWith(
    caches.match(event.request).then(function(cached) {
      if (cached) return cached;

      return fetch(event.request).then(function(response) {
        // Nur gültige Antworten cachen
        if (response && (response.ok || response.type === 'opaque')) {
          var clone = response.clone();
          caches.open(CACHE_NAME).then(function(cache) {
            cache.put(event.request, clone);
          });
        }
        return response;
      }).catch(function() {
        // Offline: Navigations-Anfragen → index.html
        if (event.request.mode === 'navigate') {
          return caches.match('./index.html');
        }
      });
    })
  );
});

// ===== BACKGROUND SYNC: Offline-Einträge nachsenden =====
self.addEventListener('sync', function(event) {
  if (event.tag === 'sync-pending-keys') {
    event.waitUntil(syncPendingKeys());
  }
});

async function syncPendingKeys() {
  var db     = await openIDB();
  var apiUrl = await getIDB(db, 'config', 'apiUrl');
  if (!apiUrl) return;

  var pending = await getAllIDB(db, 'pending');
  var synced  = 0;

  for (var i = 0; i < pending.length; i++) {
    var item = pending[i];
    try {
      await fetch(apiUrl, {
        method: 'POST',
        mode:   'no-cors',
        headers:{ 'Content-Type': 'application/json' },
        body:   JSON.stringify(item.data)
      });
      await deleteIDB(db, 'pending', item.id);
      synced++;

      var clients = await self.clients.matchAll();
      clients.forEach(function(c) {
        c.postMessage({ type: 'SYNC_COMPLETE', syncedId: item.id, remaining: pending.length - synced });
      });
    } catch (e) {
      // Beim nächsten Sync erneut versuchen
    }
  }

  if (synced > 0) {
    var allClients = await self.clients.matchAll({ includeUncontrolled: false });
    var allHidden  = allClients.every(function(c) { return c.visibilityState === 'hidden'; });
    if (allClients.length === 0 || allHidden) {
      self.registration.showNotification('🔑 Schlüsselverwaltung', {
        body:   synced + ' Eintrag' + (synced > 1 ? 'e' : '') + ' erfolgreich synchronisiert',
        icon:   './icon-192.png',
        badge:  './icon-192.png',
        tag:    'sync-done'
      });
    }
  }
}

// ===== PUSH-BENACHRICHTIGUNGEN =====
self.addEventListener('push', function(event) {
  if (!event.data) return;
  var data;
  try { data = event.data.json(); }
  catch (e) { data = { title: 'Schlüsselverwaltung', body: event.data.text() }; }

  event.waitUntil(
    self.registration.showNotification(data.title || '🔑 Schlüsselverwaltung', {
      body:              data.body  || '',
      icon:              './icon-192.png',
      badge:             './icon-192.png',
      tag:               data.tag   || 'schluessel-push',
      requireInteraction:data.urgent || false,
      data:              { url: data.url || './' }
    })
  );
});

self.addEventListener('notificationclick', function(event) {
  event.notification.close();
  var url = (event.notification.data && event.notification.data.url) || './';
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function(wins) {
      for (var i = 0; i < wins.length; i++) {
        if (wins[i].url.includes('index.html') && 'focus' in wins[i]) {
          return wins[i].focus();
        }
      }
      return clients.openWindow(url);
    })
  );
});

// ===== MESSAGES VOM HAUPT-THREAD =====
self.addEventListener('message', function(event) {
  if (event.data && event.data.type === 'SAVE_API_URL') {
    openIDB().then(function(db) { putIDB(db, 'config', 'apiUrl', event.data.url); });
  }
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

// ===== INDEXEDDB HILFSFUNKTIONEN =====
function openIDB() {
  return new Promise(function(resolve, reject) {
    var req = indexedDB.open('schluessel-idb', 1);
    req.onupgradeneeded = function(e) {
      var db = e.target.result;
      if (!db.objectStoreNames.contains('pending')) db.createObjectStore('pending', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('config'))  db.createObjectStore('config');
    };
    req.onsuccess = function(e) { resolve(e.target.result); };
    req.onerror   = function(e) { reject(e.target.error); };
  });
}
function getIDB(db, store, key) {
  return new Promise(function(resolve, reject) {
    var req = db.transaction(store, 'readonly').objectStore(store).get(key);
    req.onsuccess = function(e) { resolve(e.target.result); };
    req.onerror   = function(e) { reject(e.target.error); };
  });
}
function putIDB(db, store, key, value) {
  return new Promise(function(resolve, reject) {
    var req = db.transaction(store, 'readwrite').objectStore(store).put(value, key);
    req.onsuccess = function() { resolve(); };
    req.onerror   = function(e) { reject(e.target.error); };
  });
}
function getAllIDB(db, store) {
  return new Promise(function(resolve, reject) {
    var req = db.transaction(store, 'readonly').objectStore(store).getAll();
    req.onsuccess = function(e) { resolve(e.target.result || []); };
    req.onerror   = function(e) { reject(e.target.error); };
  });
}
function deleteIDB(db, store, key) {
  return new Promise(function(resolve, reject) {
    var req = db.transaction(store, 'readwrite').objectStore(store).delete(key);
    req.onsuccess = function() { resolve(); };
    req.onerror   = function(e) { reject(e.target.error); };
  });
}
