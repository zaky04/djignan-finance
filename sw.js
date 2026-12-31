/* ==========================================================================
   Djignan Financial System — Service Worker
   Stratégie : precache complet de l'app shell + cache-first avec mise à jour
   en arrière-plan (stale-while-revalidate) pour un fonctionnement 100% hors-ligne.
   ========================================================================== */

const CACHE_VERSION = 'v242';
const CACHE_NAME = `geofinance-${CACHE_VERSION}`;
// Nom volontairement SANS le préfixe "geofinance-" : le nettoyage de l'activate ci-dessous
// supprime tout cache "geofinance-*" différent de CACHE_NAME à chaque déploiement (mécanisme de
// versioning de l'app shell) — ce cache-ci n'a rien à voir avec l'app shell et ne doit jamais
// être balayé par cette règle, même transitoirement pendant une mise à jour.
const SHARE_TARGET_CACHE = 'share-target-cache';

const APP_SHELL = [
  './',
  './index.html',
  './manifest.json',
  './css/styles.css',
  './js/app.js',
  './js/sw-register.js',
  './js/app-mode.js',
  './js/db.js',
  './js/ledger.js',
  './js/ocr.js',
  './js/auth.js',
  './js/state.js',
  './js/themes.js',
  './js/utils.js',
  './js/icons.js',
  './js/card-actions.js',
  './js/panels.js',
  './js/i18n.js',
  './js/investment-edit.js',
  './js/charts.js',
  './js/backup.js',
  './js/proof-export.js',
  './js/firebase-config.js',
  './js/activation-config.js',
  './js/firebase-sync.js',
  './js/demo-data.js',
  './js/install-prompt.js',
  './js/notifications.js',
  './js/receipts.js',
  './js/voice-clips.js',
  './js/modules/receipts.js',
  './js/mobile-money-parser.js',
  './js/voice-input.js',
  './js/quick-templates.js',
  './js/ui-mode.js',
  './js/speech-out.js',
  './js/easy-home.js',
  './js/easy-debts.js',
  './js/backup-integrity.js',
  './js/backup-verify.js',
  './js/sms-queue.js',
  './js/cloud-photos.js',
  './js/back-navigation.js',
  './js/ai-assistant.js',
  './js/ai-assistant-ui.js',
  './js/native-reminders.js',
  './js/recurrence.js',
  './js/loan-schedule.js',
  './js/shared-loan.js',
  './js/annual-recap.js',
  './js/debt-acknowledgement.js',
  './js/privacy.js',
  './js/forecast.js',
  './js/monthly-recap.js',
  './js/nl-query.js',
  './js/modules/dashboard.js',
  './js/modules/wallets.js',
  './js/modules/transactions.js',
  './js/modules/budgets.js',
  './js/modules/month-budget.js',
  './js/modules/savings.js',
  './js/modules/investments.js',
  './js/modules/debts.js',
  './js/modules/tools.js',
  './js/modules/reports.js',
  './js/modules/reports-extras.js',
  './js/modules/shared.js',
  './js/modules/safe-to-spend-detail.js',
  './js/modules/group-projects.js',
  './js/group-project.js',
  './js/modules/kept-accounts.js',
  './js/modules/tontines.js',
  './js/modules/sms-import.js',
  './js/modules/provisions.js',
  './js/modules/person-ledger.js',
  './js/modules/search.js',
  './js/modules/settings.js',
  './vendor/chart.min.js',
  './vendor/jspdf.umd.min.js',
  './vendor/tesseract.min.js',
  './vendor/tesseract-worker.min.js',
  './vendor/tesseract-core-lstm.js',
  './vendor/tesseract-core-lstm.wasm',
  './vendor/fra.traineddata.gz',
  './vendor/fonts/source-sans-3-latin-wght-normal.woff2',
  './vendor/fonts/source-serif-4-latin-wght-normal.woff2',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-192.png',
  './icons/icon-maskable-512.png',
];

/* ---------- Install : precache de l'app shell ---------- */
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      // addAll/cache.add() échouent globalement si une seule ressource est absente
      // (ex: vendor pas encore téléchargé) -> on précache individuellement pour être
      // tolérant. On utilise fetch({cache:'reload'}) plutôt que cache.add() : GitHub
      // Pages sert tous les fichiers avec "Cache-Control: max-age=600", et cache.add()
      // respecte ce cache HTTP — un visiteur revenu dans les 10 minutes précédentes
      // se retrouverait à re-précacher ses propres fichiers déjà obsolètes au lieu
      // d'aller chercher la nouvelle version sur le réseau.
      return Promise.allSettled(
        APP_SHELL.map((url) =>
          fetch(url, { cache: 'reload' })
            .then((response) => {
              if (!response.ok) throw new Error(`HTTP ${response.status}`);
              return cache.put(url, response);
            })
            .catch((err) => {
              console.warn('[SW] Précache échoué pour', url, err);
            })
        )
      );
    }).then(() => self.skipWaiting())
  );
});

/* ---------- Activate : purge des anciens caches ---------- */
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    const oldCaches = keys.filter((key) => key.startsWith('geofinance-') && key !== CACHE_NAME);
    await Promise.all(oldCaches.map((key) => caches.delete(key)));
    await self.clients.claim();
    // Mise à jour d'une version déjà installée (pas la toute première installation) : les pages ouvertes tournent encore sur l'ancienne
    // version — sans ça, l'utilisateur ne voyait la nouvelle qu'après avoir fermé puis rouvert l'application, et croyait donc ne jamais
    // recevoir les mises à jour. Une page cachée (appli en arrière-plan, téléphone verrouillé) est rechargée tout de suite sans gêner
    // personne ; une page visible est prévenue (bandeau « Recharger », js/sw-register.js) pour ne pas effacer une saisie en cours.
    if (!oldCaches.length) return;
    const clients = await self.clients.matchAll({ type: 'window' });
    await Promise.all(clients.map((client) => {
      if (client.visibilityState === 'hidden' && typeof client.navigate === 'function') return client.navigate(client.url).catch(() => {});
      client.postMessage({ type: 'NEW_VERSION', version: CACHE_VERSION });
      return null;
    }));
  })());
});

/* ---------- Partage entrant (Web Share Target, manifest.json) ----------
   Une autre app (galerie, messagerie...) envoie ici une photo en POST — jamais un GET normal,
   donc ça ne peut pas interférer avec le cache-first ci-dessous. Le fichier est mis en cache (une
   redirection HTTP ne peut pas transporter un Blob) puis la page se recharge en GET normal avec
   ?share-target=1, lu par applyShareTarget() (app.js) au démarrage suivant pour ouvrir Saisie
   express avec la photo déjà chargée dans l'OCR. */
self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);

  if (request.method === 'POST' && url.pathname.endsWith('/share-target')) {
    event.respondWith((async () => {
      try {
        // Un partage venant d'une autre app (galerie, messagerie) n'a pas d'origine web, ou la nôtre. Un formulaire posté par un
        // AUTRE SITE porte son origine (Origin) et Sec-Fetch-Site « cross-site » : refusé, sinon n'importe quelle page pourrait
        // remplir la file de SMS à valider. On ne refuse que ce qui est sûrement étranger, jamais un partage légitime.
        const origin = request.headers.get('Origin');
        const foreignOrigin = origin && origin !== 'null' && origin !== self.location.origin;
        if (foreignOrigin || request.headers.get('Sec-Fetch-Site') === 'cross-site') {
          return Response.redirect(new URL('./', self.location.href).href, 303);
        }
        const formData = await request.formData();
        // Texte partagé (ex: un SMS Mobile Money transféré depuis la messagerie) : gardé tel quel,
        // borné en taille (n'importe quel site peut poster ici) ; lu par applyShareTarget() (app.js).
        const sharedText = [formData.get('title'), formData.get('text')].filter((v) => typeof v === 'string' && v.trim()).join('\n').slice(0, 6000);
        if (sharedText) {
          const textCache = await caches.open(SHARE_TARGET_CACHE);
          await textCache.put('shared-text', new Response(sharedText, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } }));
        }
        const file = formData.get('receipt');
        // N'importe quel site peut poster un formulaire vers cette URL : on ne garde qu'une vraie
        // photo raster (pas de SVG, pas de gros fichier arbitraire qui remplirait le stockage).
        const isRasterImage = file && typeof file.type === 'string' && file.type.startsWith('image/') && !file.type.includes('svg');
        if (isRasterImage && file.size > 0 && file.size <= 15 * 1024 * 1024) {
          const cache = await caches.open(SHARE_TARGET_CACHE);
          await cache.put('shared-receipt', new Response(file, { headers: { 'Content-Type': file.type || 'image/jpeg' } }));
        }
      } catch (err) {
        console.warn('[SW] Partage entrant échoué', err);
      }
      return Response.redirect(new URL('./?share-target=1', self.location.href).href, 303);
    })());
    return;
  }

  // Seules les requêtes GET same-origin sont gérées par le cache applicatif.
  if (request.method !== 'GET' || !request.url.startsWith(self.location.origin)) {
    return;
  }

  event.respondWith(
    caches.match(request).then(async (cached) => {
      // Cache-first strict : si la ressource est déjà précachée, on la sert
      // directement sans tenter de requête réseau concurrente (inutile ici,
      // la mise à jour se fait via CACHE_VERSION à chaque déploiement — et une
      // requête réseau systématique, y compris hors-ligne, ralentit/perturbe
      // le chargement du graphe de modules ES).
      //
      // La réponse est reconstruite explicitement (au lieu de renvoyer l'objet
      // Response de la Cache Storage API tel quel) : les scripts de module ES
      // sont chargés en mode "cors" (contrairement aux scripts classiques) et
      // certains navigateurs échouent silencieusement le chargement d'un
      // <script type="module">/import() servi par un Service Worker si la
      // Response provient directement du cache sans être reconstruite.
      if (cached) {
        const body = await cached.arrayBuffer();
        return new Response(body, { status: cached.status, statusText: cached.statusText, headers: cached.headers });
      }
      try {
        const response = await fetch(request);
        if (response && response.status === 200) {
          const cache = await caches.open(CACHE_NAME);
          cache.put(request, response.clone());
        }
        return response;
      } catch {
        return caches.match('./index.html');
      }
    })
  );
});

/* ---------- Messages : permet à app.js de forcer une mise à jour ---------- */
self.addEventListener('message', (event) => {
  if (event.data === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

/* ---------- Clic sur une notification : ramène l'app au premier plan ---------- */
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ('focus' in client) return client.focus();
      }
      if (self.clients.openWindow) return self.clients.openWindow('./index.html');
    })
  );
});
