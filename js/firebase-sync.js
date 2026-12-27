/* ==========================================================================
   Djignan Financial System — Sauvegarde cloud optionnelle (Firebase Auth + Firestore)
   Connexion Google + sauvegarde/restauration À LA DEMANDE d'un blob chiffré
   AES-GCM (buildEncryptedPayload/decryptPayload, backup.js — même chiffrement
   que l'export chiffré local, déjà testé). Volontairement PAS de synchro
   continue/bidirectionnelle : pas de moteur de résolution de conflits à
   construire, juste "envoyer la dernière sauvegarde" / "récupérer la
   dernière sauvegarde", au choix de l'utilisateur.

   Le SDK Firebase (modular, CDN ESM — pas de build/npm, cohérent avec le
   reste du projet) n'est chargé qu'au premier besoin réel (connexion, ou
   ouverture des Paramètres si une connexion précédente est connue) — jamais
   sur le chemin par défaut de l'app. Même principe que le chargement
   paresseux de Tesseract dans ocr.js.

   Le blob chiffré est découpé en morceaux (backups/{uid}/chunks/{i}, voir
   CHUNK_SIZE) plutôt que stocké dans un seul document backups/{uid} : Firestore
   refuse tout document de plus de ~1 Mo, et l'historique de transactions +
   les justificatifs photo en base64 dépassent vite cette limite en usage réel.
   ========================================================================== */

import { firebaseConfig, isFirebaseConfigured, googleClientId, googleDesktopClientId, googleAndroidClientId } from './firebase-config.js';
import { buildEncryptedPayload, decryptPayload, deserializeReceiptsForImport, markBackupDone, estimateBackupSize, formatBytes, BACKUP_SIZE_CRITICAL_BYTES } from './backup.js';
import { uploadPhotos, downloadPhotos, pruneUnreferencedPhotos } from './cloud-photos.js';
import { STORES, importAllData, getSetting, setSetting } from './db.js';
import { openModal, showToast, confirmDialog, confirmReplaceAllData, formatDate, escapeHtml } from './utils.js';
import { notifyDataChanged, bus, EVENTS } from './state.js';
import { t } from './i18n.js';

/* ==========================================================================
   16 août 2026 — Connexion Google réécrite : Google Identity Services au lieu
   de signInWithPopup/signInWithRedirect de Firebase.

   Diagnostic complet mené avec l'auteur : signInWithRedirect() échouait de façon
   systématique sur mobile (iPhone icône + Safari + Chrome, Android) — la connexion
   Google réussissait bien côté serveur (Firebase Console > Authentication > Users
   montrait un horodatage de connexion à jour) mais getRedirectResult() ne retrouvait
   jamais le résultat côté client. Firebase a fini par renvoyer l'erreur explicite
   "auth/missing-initial-state" : "signInWithRedirect in a storage-partitioned browser
   environment". Cause racine confirmée : le mécanisme popup/redirect de Firebase
   dépend d'un pont de stockage tiers entre ce site (zaky04.github.io) et le domaine
   d'authentification (geofinance-backup.firebaseapp.com), via une iframe intégrée.
   Les navigateurs mobiles modernes (Safari depuis longtemps, Chrome/Android de plus
   en plus) cloisonnent le stockage tiers par site — cette iframe ne voit donc pas le
   même stockage selon qu'elle est chargée en tant qu'iframe intégrée (avant le départ
   vers Google) ou en page complète (au retour) : l'état initial est introuvable. Ce
   pont casse AUSSI signInWithPopup dès qu'il doit y recourir en interne, pas
   seulement signInWithRedirect — donc aucun réglage popup/redirect de Firebase seul
   ne pouvait définitivement corriger le problème.

   Solution retenue : contourner entièrement ce pont. Google Identity Services (la
   bibliothèque moderne de Google, accounts.google.com/gsi/client) récupère un jeton
   d'accès Google directement via son propre mécanisme OAuth (compatible FedCM,
   conçu précisément pour fonctionner sans dépendre du stockage tiers), puis ce jeton
   est échangé contre une session Firebase via signInWithCredential() — sans jamais
   passer par le pont iframe/storage de Firebase. Popup ouverte par Google Identity
   Services elle-même (pas par Firebase), toujours dans le même clic utilisateur
   (voir warmUpGoogleSignIn()) pour éviter le blocage de popup déjà rencontré.

   Limite restante, non résolue par ce changement (aucune solution JS ne le peut) :
   une PWA installée en plein écran (icône sur l'écran d'accueil, display-mode:
   standalone) ne peut littéralement ouvrir AUCUNE fenêtre de navigateur — ni popup
   Firebase, ni popup Google Identity Services. Dans ce contexte précis, la sauvegarde
   locale chiffrée (import/export) reste le seul chemin de migration fiable — voir
   l'écran de restauration au premier lancement (app.js) et la bannière de migration
   (dépôt geofinance). Mais cette limite ne concernait qu'une minorité des échecs
   rapportés : la plupart avaient lieu dans un onglet Safari/Chrome normal, où ce
   nouveau mécanisme fonctionne comme sur desktop. */

let gsiPromise = null;
function ensureGoogleIdentityServices() {
  if (gsiPromise) return gsiPromise;
  gsiPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.defer = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error(t("Échec du chargement du service de connexion Google.")));
    document.head.appendChild(script);
  });
  return gsiPromise;
}

let tokenClient = null;
// { resolve, reject } de l'appel signInWithGoogle() en cours — le callback du tokenClient (créé une
// seule fois, voir ensureTokenClient()) est partagé entre tous les appels futurs, donc il ne peut pas
// fermer directement sur les resolve/reject d'un appel précis : il lit ce pointeur mutable à chaque
// déclenchement, mis à jour par signInWithGoogle() juste avant de démarrer le flux.
let pendingSignIn = null;

async function ensureTokenClient() {
  await ensureGoogleIdentityServices();
  if (tokenClient) return tokenClient;
  tokenClient = window.google.accounts.oauth2.initTokenClient({
    client_id: googleClientId,
    scope: 'email profile',
    callback: async (tokenResponse) => {
      const pending = pendingSignIn;
      pendingSignIn = null;
      if (!pending) return; // pas d'appel signInWithGoogle() en cours (ne devrait pas arriver)
      if (tokenResponse.error) { pending.reject(new Error(tokenResponse.error)); return; }
      try {
        const { authMod } = await ensureFirebase();
        const credential = authMod.GoogleAuthProvider.credential(null, tokenResponse.access_token);
        const result = await authMod.signInWithCredential(firebaseAuth, credential);
        pending.resolve(result.user);
      } catch (err) {
        pending.reject(err);
      }
    },
    error_callback: (err) => {
      const pending = pendingSignIn;
      pendingSignIn = null;
      if (pending) pending.reject(new Error(err?.type || 'popup_failed_to_open'));
    },
  });
  return tokenClient;
}

/* ==========================================================================
   17 août 2026 — Connexion Google sur les builds natifs (APK Capacitor, exécutable
   Windows Tauri) : le mécanisme Google Identity Services ci-dessus NE FONCTIONNE PAS
   dans ces contextes. Diagnostic confirmé par test direct : sur Android, une requête
   vers accounts.google.com/gsi/client avec un User-Agent de WebView Android (contenant
   "; wv") reçoit une réponse HTTP 403 — Google bloque activement toute requête OAuth
   émise depuis une WebView embarquée (politique anti-hameçonnage documentée, pas un
   bug corrigible côté app). Sur Windows/WebView2, le script se charge, mais l'origine
   de la page (http://tauri.localhost) n'est de toute façon pas une origine autorisée
   pour googleClientId (type "Web").

   Solution : flux "autorisation par code + PKCE" ouvert dans le VRAI navigateur du
   système (RFC 8252, recommandation officielle de Google pour les apps natives/de
   bureau), jamais dans la WebView de l'app :
   - Windows (Tauri) : navigateur système ouvert via la commande Rust open_external
     (voir src-tauri/src/lib.rs), redirection captée par un petit serveur HTTP local
     (127.0.0.1:<port aléatoire>, RFC 8252 §7.3) qui émet l'événement "oauth-callback".
   - Android (Capacitor) : Chrome ouvert en Custom Tabs via @capacitor/browser (PAS une
     WebView — Custom Tabs utilise le vrai processus Chrome, non détecté par Google
     comme une WebView embarquée), redirection captée via un schéma d'URL personnalisé
     (com.zaky04.djignanfinance:/oauth2redirect) et l'événement appUrlOpen de
     @capacitor/app.
   Les deux utilisent PKCE (pas de client secret à embarquer — client public, comme
   googleClientId) et échangent le code via oauth2.googleapis.com/token (CSP : voir
   connect-src dans index.html). Résultat final identique au flux GSI : un
   access_token/id_token échangé contre une session Firebase via signInWithCredential. */

function isTauriDesktop() {
  return typeof window !== 'undefined' && !!window.__TAURI__;
}

function isCapacitorNative() {
  return typeof window !== 'undefined' && !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
}

function base64UrlEncode(bytes) {
  let str = '';
  for (const b of bytes) str += String.fromCharCode(b);
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Paramètre `state` (RFC 6749 §10.12) : valeur aléatoire envoyée à Google puis exigée au retour, pour qu'une
    redirection fabriquée par un tiers ne soit pas prise pour la réponse à NOTRE demande de connexion. Le PKCE
    protège déjà l'échange du code ; `state` ferme aussi la porte à une réponse non sollicitée. */
function generateOAuthState() {
  const array = new Uint8Array(16);
  crypto.getRandomValues(array);
  return base64UrlEncode(array);
}

function generateCodeVerifier() {
  const array = new Uint8Array(32);
  crypto.getRandomValues(array);
  return base64UrlEncode(array);
}

async function pkceChallenge(verifier) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64UrlEncode(new Uint8Array(digest));
}

async function exchangeAuthorizationCode({ clientId, code, redirectUri, codeVerifier }) {
  const resp = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: clientId,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
      code_verifier: codeVerifier,
    }),
  });
  if (!resp.ok) throw new Error(t("Échec de l'échange du code d'autorisation Google."));
  return resp.json();
}

async function finishNativeSignIn(tokens) {
  const { authMod } = await ensureFirebase();
  const credential = authMod.GoogleAuthProvider.credential(tokens.id_token || null, tokens.access_token);
  const result = await authMod.signInWithCredential(firebaseAuth, credential);
  return result.user;
}

// { resolve, reject } de l'appel de connexion native en cours (desktop ou Android) — même principe
// que pendingSignIn ci-dessus pour le flux GSI, un seul flux natif à la fois.
let pendingNativeCallback = null;

async function signInWithGoogleDesktop() {
  const { core, event } = window.__TAURI__;
  const port = await core.invoke('start_oauth_loopback');
  const redirectUri = `http://127.0.0.1:${port}`;
  const codeVerifier = generateCodeVerifier();
  const codeChallenge = await pkceChallenge(codeVerifier);
  const oauthState = generateOAuthState();

  const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  authUrl.searchParams.set('state', oauthState);
  authUrl.searchParams.set('client_id', googleDesktopClientId);
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('scope', 'email profile');
  authUrl.searchParams.set('code_challenge', codeChallenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('prompt', 'consent');

  const codePromise = new Promise((resolve, reject) => { pendingNativeCallback = { resolve, reject }; });
  // Enregistré AVANT d'ouvrir le navigateur : sinon l'événement pourrait arriver (l'utilisateur va
  // vite) avant que ce listener n'existe côté frontend, et serait perdu silencieusement.
  const unlisten = await event.listen('oauth-callback', (evt) => {
    const pending = pendingNativeCallback;
    pendingNativeCallback = null;
    if (!pending) return;
    const { code, error, state } = evt.payload;
    // Le shell Windows actuel ne renvoie pas encore `state` (undefined) : on ne le refuse que s'il est présent ET différent.
    if (state != null && state !== oauthState) pending.reject(new Error(t('Connexion annulée.')));
    else if (error) pending.reject(new Error(error));
    else if (code) pending.resolve(code);
    else pending.reject(new Error(t('Connexion annulée.')));
  });

  try {
    await core.invoke('open_external', { url: authUrl.toString() });
    const code = await codePromise;
    const tokens = await exchangeAuthorizationCode({ clientId: googleDesktopClientId, code, redirectUri, codeVerifier });
    return await finishNativeSignIn(tokens);
  } finally {
    unlisten();
  }
}

const ANDROID_REDIRECT_URI = 'com.zaky04.djignanfinance:/oauth2redirect';

async function signInWithGoogleAndroid() {
  const { Browser, App } = window.Capacitor.Plugins;
  const codeVerifier = generateCodeVerifier();
  const codeChallenge = await pkceChallenge(codeVerifier);
  const oauthState = generateOAuthState();

  const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  authUrl.searchParams.set('state', oauthState);
  authUrl.searchParams.set('client_id', googleAndroidClientId);
  authUrl.searchParams.set('redirect_uri', ANDROID_REDIRECT_URI);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('scope', 'email profile');
  authUrl.searchParams.set('code_challenge', codeChallenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');

  const codePromise = new Promise((resolve, reject) => { pendingNativeCallback = { resolve, reject }; });
  const listenerHandle = await App.addListener('appUrlOpen', (data) => {
    if (!data.url || !data.url.startsWith(ANDROID_REDIRECT_URI)) return; // autre deep link, pas le nôtre
    const pending = pendingNativeCallback;
    pendingNativeCallback = null;
    if (!pending) return;
    const queryStart = data.url.indexOf('?');
    const params = new URLSearchParams(queryStart >= 0 ? data.url.slice(queryStart + 1) : '');
    const code = params.get('code');
    const error = params.get('error');
    if (params.get('state') !== oauthState) pending.reject(new Error(t('Connexion annulée.')));
    else if (error) pending.reject(new Error(error));
    else if (code) pending.resolve(code);
    else pending.reject(new Error(t('Connexion annulée.')));
  });

  try {
    await Browser.open({ url: authUrl.toString() });
    const code = await codePromise;
    await Browser.close().catch(() => {});
    const tokens = await exchangeAuthorizationCode({ clientId: googleAndroidClientId, code, redirectUri: ANDROID_REDIRECT_URI, codeVerifier });
    return await finishNativeSignIn(tokens);
  } finally {
    listenerHandle.remove();
  }
}

// À ajuster si une version plus récente est disponible au moment du déploiement
// (voir firebase.google.com/docs/web/setup) — sans build, la version est figée ici.
const SDK_VERSION = '12.17.1';

let sdkPromise = null;
let firebaseAuth = null;
let firebaseDb = null;

/** Charge le SDK Firebase et initialise l'app — mémoïsé, un seul chargement réseau même si
    appelé plusieurs fois. Renvoie les sous-modules auth/firestore (les fonctions dont on a
    besoin, ex. GoogleAuthProvider, signInWithCredential, doc, setDoc — l'API modulaire de Firebase
    les expose ainsi). */
function ensureFirebase() {
  if (sdkPromise) return sdkPromise;
  sdkPromise = (async () => {
    const [{ initializeApp }, authMod, firestoreMod] = await Promise.all([
      import(/* @vite-ignore */ `https://www.gstatic.com/firebasejs/${SDK_VERSION}/firebase-app.js`),
      import(/* @vite-ignore */ `https://www.gstatic.com/firebasejs/${SDK_VERSION}/firebase-auth.js`),
      import(/* @vite-ignore */ `https://www.gstatic.com/firebasejs/${SDK_VERSION}/firebase-firestore.js`),
    ]);
    const app = initializeApp(firebaseConfig);
    firebaseAuth = authMod.getAuth(app);
    // Détection automatique du repli en "long polling" : certains réseaux, proxys et WebViews
    // bloquent le flux WebChannel de Firestore, et les écritures restent alors suspendues sans
    // erreur. Repli sur getFirestore() si l'instance existe déjà ou si l'option est refusée.
    try {
      firebaseDb = firestoreMod.initializeFirestore(app, { experimentalAutoDetectLongPolling: true });
    } catch {
      firebaseDb = firestoreMod.getFirestore(app);
    }
    return { authMod, firestoreMod };
  })();
  return sdkPromise;
}

/** L'état de connexion de Firebase Auth se restaure de façon ASYNCHRONE après initialisation
    (lecture d'une session persistée) — lire authInstance.currentUser immédiatement après getAuth()
    peut donc renvoyer null même pour un utilisateur déjà connecté. onAuthStateChanged() est le
    seul moyen fiable de savoir l'état réel, sa première notification arrivant une fois la
    restauration terminée (avec l'utilisateur, ou null si vraiment déconnecté). */
function waitForAuthReady(authMod) {
  return new Promise((resolve) => {
    const unsubscribe = authMod.onAuthStateChanged(firebaseAuth, (user) => { unsubscribe(); resolve(user); });
  });
}

/** Déclenche le flux de connexion Google via Google Identity Services (voir le commentaire d'en-tête
    du fichier) : ouvre la popup OAuth de Google elle-même (pas celle de Firebase), récupère un jeton
    d'accès, l'échange contre une session Firebase. Résout avec l'utilisateur Firebase, ou rejette
    (jamais de retour `null` façon "flux redirection" — il n'y a plus de redirection du tout). Doit
    être appelée directement depuis un handler de clic (pas après un premier `await` non préchargé) :
    voir warmUpGoogleSignIn(), qui prépare tokenClient à l'avance pour que requestAccessToken() reste
    dans le même geste utilisateur que le clic. */
export async function signInWithGoogle() {
  if (isTauriDesktop()) return signInWithGoogleDesktop();
  if (isCapacitorNative()) return signInWithGoogleAndroid();
  const client = await ensureTokenClient(); // déjà mémoïsé si warmUpGoogleSignIn() a tourné avant
  return new Promise((resolve, reject) => {
    pendingSignIn = { resolve, reject };
    client.requestAccessToken();
  });
}

/** Précharge Google Identity Services + le SDK Firebase en arrière-plan, sans attendre ni faire
    échouer l'appelant en cas d'erreur (hors-ligne, etc.) — à appeler dès qu'un bouton "Se connecter
    avec Google" devient visible (pas à chaque démarrage de l'app, toujours dans le respect du
    chargement paresseux : seulement quand l'UI concernée est réellement affichée). Sans ce
    préchargement, signInWithGoogle() devrait attendre le chargement réseau du script GSI avant de
    pouvoir appeler requestAccessToken() — sur mobile, ce délai suffit à faire perdre au navigateur la
    notion de "geste utilisateur direct" nécessaire pour autoriser l'ouverture d'une fenêtre, donc la
    popup se ferait bloquer (déjà rencontré avec l'ancien mécanisme signInWithPopup de Firebase). */
export function warmUpGoogleSignIn() {
  ensureFirebase().catch(() => {});
  // Le préchargement GSI ne sert (et ne fonctionne) que pour le flux web normal — inutile de
  // charger accounts.google.com/gsi/client sur les builds natifs (échouerait de toute façon sur
  // Android, voir commentaire plus haut) puisqu'ils utilisent un chemin de connexion différent.
  if (!isTauriDesktop() && !isCapacitorNative()) {
    ensureTokenClient().catch(() => {});
  }
}

export async function signOutGoogle() {
  const { authMod } = await ensureFirebase();
  await authMod.signOut(firebaseAuth);
}

/** Renvoie l'utilisateur Firebase actuellement connecté, ou `null`. Utilisée par
    renderCloudBackupSection() (Paramètres) et checkCloudStaleness() ci-dessous. */
export async function resolveCloudUser() {
  const { authMod } = await ensureFirebase();
  return waitForAuthReady(authMod);
}

// Firestore refuse un document de plus de ~1 048 487 octets. Avec l'historique de transactions
// et les justificatifs photo (convertis en data URL base64 dans le payload — voir
// serializeReceiptsForExport() dans backup.js), la sauvegarde complète dépasse vite cette limite
// pour un usage réel. On découpe donc le JSON chiffré en morceaux stockés dans une sous-collection
// plutôt que dans un seul champ — marge confortable sous la limite exacte.
const CHUNK_SIZE = 900000;

// 11 septembre 2026 — Découper en morceaux résout la limite PAR DOCUMENT (1 Mo) mais pas la limite
// PAR REQUÊTE : tous les morceaux étaient écrits dans un seul writeBatch() atomique, qui a sa
// propre limite de taille totale (~10-11 Mo, tous les morceaux combinés). Une fois la sauvegarde
// d'un utilisateur réel devenue assez grosse (plusieurs mois d'usage, justificatifs photo), le lot
// entier a fini par dépasser cette limite : "Request payload size exceeds the limit: 11534336
// bytes" (= exactement 11 Mio) remonté par l'auteur, sauvegarde cloud alors totalement bloquée.
// BATCH_BYTE_BUDGET borne chaque lot d'écriture individuellement plutôt qu'un seul lot géant.
// 4 Mo (et non 8) : un lot plus petit passe sur une connexion mobile lente sans atteindre le délai
// maximum de NETWORK_STEP_TIMEOUT_MS, et un échec n'oblige à renvoyer qu'une petite part.
const BATCH_BYTE_BUDGET = 4000000;

// 18 octobre 2026 — Une écriture Firestore (batch.commit, setDoc...) ne rejette JAMAIS quand le
// réseau est coupé, lent ou que le flux est bloqué : le SDK met l'écriture en file d'attente et la
// promesse reste pendante indéfiniment. Résultat constaté : mot de passe validé, puis plus rien —
// ni succès ni erreur. Chaque étape réseau est donc bornée par un délai, pour qu'un blocage
// remonte comme une vraie erreur affichée.
const NETWORK_STEP_TIMEOUT_MS = 120000;

function withTimeout(promise, ms = NETWORK_STEP_TIMEOUT_MS) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(
      t("Google ne répond pas (connexion lente ou coupée). Vérifiez votre réseau puis réessayez."),
    )), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Stockage des photos (cloud-photos.js) sur Firestore : même sous-collection `chunks` que les morceaux de la sauvegarde — les règles de
    sécurité déjà en place (chaque utilisateur n'accède qu'à ses propres documents) les couvrent, rien à modifier dans la console. Les
    identifiants (`p_<empreinte>_<n>`, `photoIndex`) ne peuvent pas se confondre avec ceux des morceaux (`<génération>_<n>`). */
function firestorePhotoStore(firestoreMod, chunksRef) {
  return {
    async get(id) {
      const snap = await withTimeout(firestoreMod.getDoc(firestoreMod.doc(chunksRef, id)), 30000);
      return snap.exists() ? snap.data() : null;
    },
    async set(id, data) {
      await withTimeout(firestoreMod.setDoc(firestoreMod.doc(chunksRef, id), data));
    },
    async deleteMany(ids) {
      for (let i = 0; i < ids.length; i += 400) {
        const batch = firestoreMod.writeBatch(firebaseDb);
        for (const id of ids.slice(i, i + 400)) batch.delete(firestoreMod.doc(chunksRef, id));
        await withTimeout(batch.commit());
      }
    },
  };
}

// Un seul envoi à la fois : la sauvegarde automatique (ci-dessous) et le bouton manuel peuvent se
// déclencher en même temps ; deux envois entrelacés écriraient les mêmes morceaux en parallèle.
let pushQueue = Promise.resolve();

/** `onProgress(message)` (facultatif) reçoit l'étape en cours, pour l'afficher à l'utilisateur. */
export function pushBackupToCloud(passphrase, onProgress = () => {}) {
  const run = async () => {
    const seqBefore = changeSeq;
    await pushBackupToCloudNow(passphrase, onProgress);
    // Propre seulement si rien n'a changé PENDANT l'envoi : sinon la modification faite entre-temps
    // ne serait dans aucune sauvegarde et ne serait plus jamais signalée.
    if (changeSeq === seqBefore) await markAutoBackupClean();
  };
  const result = pushQueue.then(run, run);
  pushQueue = result.catch(() => {});
  return result;
}

async function pushBackupToCloudNow(passphrase, onProgress) {
  const { firestoreMod } = await ensureFirebase();
  const user = firebaseAuth.currentUser;
  if (!user) throw new Error(t('Non connecté.'));
  onProgress(t('Chiffrement des données…'));
  // Les photos ne sont PAS dans la sauvegarde des données : chacune est envoyée une seule fois à part (cloud-photos.js).
  const photos = new Map();
  const payloadStr = JSON.stringify(await buildEncryptedPayload(passphrase, { collectPhotos: photos }));
  const chunks = [];
  for (let i = 0; i < payloadStr.length; i += CHUNK_SIZE) chunks.push(payloadStr.slice(i, i + CHUNK_SIZE));

  const chunksRef = firestoreMod.collection(firebaseDb, 'backups', user.uid, 'chunks');
  const backupDocRef = firestoreMod.doc(firebaseDb, 'backups', user.uid);
  const photoStore = firestorePhotoStore(firestoreMod, chunksRef);

  // Phase 0 : les photos pas encore dans le cloud, AVANT de basculer la sauvegarde — une coupure ici laisse l'ancienne sauvegarde
  // intacte, et le prochain essai reprend sans renvoyer les photos déjà parties (l'index est tenu à jour au fil de l'envoi).
  if (photos.size) {
    await uploadPhotos({
      store: photoStore, passphrase, photos,
      onProgress: ({ done, total }) => { if (total) onProgress(t('Envoi des photos… {done}/{total}', { done, total })); },
    });
  }
  // Chaque envoi écrit ses morceaux sous une NOUVELLE « génération » (identifiants distincts des précédents) :
  // l'ancienne sauvegarde reste intacte tant que le pointeur du document parent ne bascule pas. Avec des
  // identifiants numériques réutilisés (0, 1, 2…), un envoi interrompu au 2e lot avait déjà écrasé les premiers
  // morceaux de l'ancienne sauvegarde, alors que le parent la désignait encore : sauvegarde illisible.
  const generation = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const chunkId = (i) => `${generation}_${i}`;
  let sent = 0;
  const reportSent = () => onProgress(t('Envoi vers Google… {done}/{total}', { done: sent, total: chunks.length }));
  reportSent();

  // Phase 1 : écrit tous les NOUVEAUX morceaux, répartis en plusieurs lots sous BATCH_BYTE_BUDGET
  // chacun. Le pointeur chunkCount du document parent n'est PAS touché ici — voir phase 2 — pour
  // qu'une coupure réseau en cours de route (lot 2 sur 3 par exemple) laisse le document parent
  // pointer vers l'ANCIENNE sauvegarde complète et valide, jamais vers une sauvegarde à moitié
  // écrite. Un nouvel essai repart proprement (les morceaux déjà écrits sont juste réécrits).
  let batch = firestoreMod.writeBatch(firebaseDb);
  let batchBytes = 0;
  let batchChunks = 0;
  for (let i = 0; i < chunks.length; i++) {
    if (batchBytes > 0 && batchBytes + chunks[i].length > BATCH_BYTE_BUDGET) {
      await withTimeout(batch.commit());
      sent += batchChunks;
      reportSent();
      batch = firestoreMod.writeBatch(firebaseDb);
      batchBytes = 0;
      batchChunks = 0;
    }
    batch.set(firestoreMod.doc(chunksRef, chunkId(i)), { data: chunks[i] });
    batchBytes += chunks[i].length;
    batchChunks++;
  }
  if (batchBytes > 0) {
    await withTimeout(batch.commit());
    sent += batchChunks;
    reportSent();
  }

  // Phase 2 : le pointeur bascule vers la nouvelle sauvegarde — à partir d'ici, pullBackupFromCloud
  // lit bien les nouveaux morceaux (elle ne lit que 0..chunkCount-1, jamais au-delà).
  onProgress(t('Finalisation…'));
  // Ancien nombre de morceaux, pour la phase 3 (lecture du seul petit document parent).
  let previousChunkCount = 0;
  let previousGeneration = null;
  try {
    const prevSnap = await withTimeout(firestoreMod.getDoc(backupDocRef), 20000);
    previousChunkCount = Number(prevSnap.data()?.chunkCount) || 0;
    previousGeneration = prevSnap.data()?.generation || null;
  } catch { /* au pire, d'anciens morceaux orphelins restent en place : sans effet sur la restauration */ }
  await withTimeout(firestoreMod.setDoc(backupDocRef, { chunkCount: chunks.length, generation, updatedAt: firestoreMod.serverTimestamp() }));

  // Phase 3 : nettoyage des anciens morceaux devenus superflus (index ≥ chunks.length, ex. une
  // sauvegarde précédente plus volumineuse) — purement cosmétique à ce stade, sans risque pour la
  // sauvegarde déjà validée en phase 2 ; par lots de 400 par prudence (limite Firestore de 500
  // opérations par lot, jamais approchée par les écritures ci-dessus vu la taille de CHUNK_SIZE).
  // Déjà validée en phase 2 : un blocage ici ne doit pas faire échouer une sauvegarde réussie.
  // Les morceaux en trop sont désignés par leur numéro (previousChunkCount lu AVANT la phase 2) au
  // lieu de relire toute la sous-collection : getDocs() téléchargeait le CONTENU de chaque ancien
  // morceau (des dizaines de Mo) à chaque sauvegarde, de plus en plus lourd à mesure que la
  // sauvegarde grossissait.
  try {
    const staleIds = [];
    // Toute l'ancienne génération (ses identifiants diffèrent de ceux qu'on vient d'écrire). Une sauvegarde
    // antérieure à ce mécanisme n'a pas de génération : ses morceaux s'appellent 0, 1, 2…
    for (let i = 0; i < previousChunkCount; i++) staleIds.push(previousGeneration ? `${previousGeneration}_${i}` : String(i));
    for (let i = 0; i < staleIds.length; i += 400) {
      const cleanupBatch = firestoreMod.writeBatch(firebaseDb);
      for (const id of staleIds.slice(i, i + 400)) cleanupBatch.delete(firestoreMod.doc(chunksRef, id));
      await withTimeout(cleanupBatch.commit());
    }
  } catch (err) {
    console.warn('Nettoyage des anciens morceaux cloud impossible :', err);
  }

  // Phase 4 : photos que cette sauvegarde ne référence plus (transaction supprimée). Après la bascule, jamais avant, et jamais si la
  // dernière restauration sur cet appareil a laissé des photos de côté (leurs transactions n'ont alors plus de photo ici : les
  // supprimer du cloud les perdrait pour toujours). Sans conséquence si ça échoue.
  try {
    if (!(await getSetting('cloudPhotoPruneBlocked', false))) {
      await pruneUnreferencedPhotos({ store: photoStore, referenced: new Set(photos.keys()) });
    }
  } catch (err) {
    console.warn('Nettoyage des photos cloud impossible :', err);
  }

  await markBackupDone();
  await setSetting('lastCloudBackupAt', new Date().toISOString());
  // Repart "poli" (snooze 24h de nouveau autorisé) quel que soit le chemin ayant déclenché cette
  // sauvegarde — bouton des Paramètres ou rappel périodique — même logique que markBackupDone()
  // pour le rappel local.
  await setSetting('cloudBackupSnoozeCount', 0);
  // Marque CET appareil comme à jour avec le cloud (voir checkCloudStaleness) — distinct de
  // lastCloudBackupAt (qui ne veut dire "j'ai poussé depuis ici", affiché en Paramètres) : celui-ci
  // sert uniquement à savoir si cet appareil est en retard sur le cloud, mis à jour par push ET pull.
  // Relit le document pour récupérer l'horodatage réellement résolu côté serveur (serverTimestamp()
  // dans le batch ci-dessus ne renvoie pas sa valeur résolue au client) : comparer une horloge
  // serveur à une horloge serveur, jamais une horloge serveur à l'horloge locale de cet appareil —
  // sans ça, un appareil dont l'horloge retarde même légèrement verrait son PROPRE push relu comme
  // "plus récent" que ce qu'il vient d'enregistrer localement, et checkCloudStaleness() afficherait
  // à tort "une sauvegarde plus récente existe sur un autre appareil" pour sa propre sauvegarde.
  try {
    const freshSnap = await withTimeout(firestoreMod.getDoc(backupDocRef), 15000);
    const resolvedUpdatedAt = freshSnap.data()?.updatedAt;
    await setSetting('cloudLastKnownSyncAt', resolvedUpdatedAt?.toDate ? resolvedUpdatedAt.toDate().toISOString() : new Date().toISOString());
  } catch {
    await setSetting('cloudLastKnownSyncAt', new Date().toISOString());
  }
}

/* ---------- Rappel périodique de sauvegarde cloud ----------
   Même principe que le rappel hebdomadaire d'export local (backup.js, checkWeeklyBackupReminder) :
   report par tranches de 24h, mode "urgent" (bouton "Plus tard" retiré) au-delà de 3 reports.
   Ne s'affiche QUE pour un utilisateur qui s'est déjà connecté une fois (cloudBackupWasSignedIn) —
   ce réglage est purement local, donc cette vérification ne charge JAMAIS le SDK Firebase pour un
   utilisateur qui n'utilise pas cette fonctionnalité (même principe de chargement paresseux que le
   reste de ce fichier). Le SDK n'est chargé qu'une fois que l'utilisateur clique "Sauvegarder
   maintenant" dans le rappel — jamais pour décider si le rappel doit s'afficher. */
const CLOUD_BACKUP_SNOOZE_LIMIT = 3;

export async function checkWeeklyCloudBackupReminder() {
  if (!isFirebaseConfigured) return;
  if (!(await getSetting('cloudBackupWasSignedIn', false))) return;
  // Sauvegarde automatique active : plus de rappel hebdomadaire (un échec répété, lui, s'affiche sur le
  // tableau de bord — voir getCloudAutoBackupAlert).
  if (await getSetting('cloudAutoBackupEnabled', false)) return;

  const snoozedUntil = await getSetting('cloudBackupSnoozedUntil');
  const snoozeCount = await getSetting('cloudBackupSnoozeCount', 0);
  const now = Date.now();
  // > (pas >=) : même correctif que checkWeeklyBackupReminder() (backup.js) — sinon le 3e clic
  // "Plus tard" (qui pose le répit de 24h) se voit annulé immédiatement par le passage en mode
  // urgent avant que ce répit n'ait eu la moindre chance de s'écouler.
  const urgent = snoozeCount > CLOUD_BACKUP_SNOOZE_LIMIT;
  if (!urgent && snoozedUntil && now < new Date(snoozedUntil).getTime()) return;

  const last = await getSetting('lastCloudBackupAt');
  const lastMs = last ? new Date(last).getTime() : 0;
  const sevenDaysMs = 7 * 24 * 3600 * 1000;
  if (now - lastMs < sevenDaysMs) return;

  showCloudBackupReminderModal(urgent);
}

function showCloudBackupReminderModal(urgent = false) {
  const message = urgent
    ? t("Vous avez repoussé ce rappel plusieurs fois. Sans sauvegarde cloud récente, une réinstallation ou un changement d'appareil vous ferait perdre les données saisies depuis votre dernière sauvegarde. Sauvegardez maintenant.")
    : t("Ça fait plus de 7 jours que vos données n'ont pas été sauvegardées dans le cloud. Voulez-vous le faire maintenant ?");
  const modal = openModal(`
    <p style="margin:0 0 16px;" class="fs-14 c-muted">${message}</p>
    <div style="display:flex;flex-wrap:wrap;gap:10px;">
      <button type="button" class="btn btn-primary" id="cloud-reminder-backup-btn">${t('Sauvegarder maintenant')}</button>
      ${urgent ? '' : `<button type="button" class="btn btn-ghost" id="cloud-reminder-later-btn">${t('Plus tard')}</button>`}
    </div>`, { title: t('Sauvegarde cloud') });

  modal.el.querySelector('#cloud-reminder-later-btn')?.addEventListener('click', async () => {
    await setSetting('cloudBackupSnoozedUntil', new Date(Date.now() + 24 * 3600 * 1000).toISOString());
    await setSetting('cloudBackupSnoozeCount', (await getSetting('cloudBackupSnoozeCount', 0)) + 1);
    modal.close();
  });

  modal.el.querySelector('#cloud-reminder-backup-btn').addEventListener('click', async () => {
    modal.close();
    const p = await promptPassphrase(t('Chiffrer la sauvegarde cloud'));
    if (!p) return;
    if (!(await confirmLargeBackup())) return;
    showToast(t('Sauvegarde en cours…'));
    try {
      await pushBackupToCloud(p);
      showToast(t('Sauvegarde envoyée dans le cloud.'));
    } catch (err) {
      showToast(t('Erreur : {message}', { message: err.message || t('envoi impossible.') }), { duration: 8000 });
    }
  });
}

/** Sauvegarde « photos à part » : remet chaque photo sur sa transaction (récupération + déchiffrement). Renvoie le nombre de photos
    introuvables ou illisibles — la restauration continue sans elles, jamais bloquée par une photo. */
async function restoreExternalPhotos(data, firestoreMod, user, passphrase, onProgress) {
  const rows = data.stores?.[STORES.TRANSACTIONS] || [];
  const extraHashes = (r) => (Array.isArray(r.receiptExtraHashes) ? r.receiptExtraHashes : []);
  const wanted = [...new Set(rows.flatMap((r) => [r.receiptHash, ...extraHashes(r)]).filter((h) => typeof h === 'string' && /^[0-9a-f]{32}$/.test(h)))];
  const chunksRef = firestoreMod.collection(firebaseDb, 'backups', user.uid, 'chunks');
  const { blobs, missing } = await downloadPhotos({
    store: firestorePhotoStore(firestoreMod, chunksRef), passphrase, hashes: wanted,
    onProgress: ({ done, total }) => { if (total) onProgress(t('Récupération des photos… {done}/{total}', { done, total })); },
  });
  for (const r of rows) {
    const extras = extraHashes(r).map((h) => blobs.get(h)).filter(Boolean);
    if (extras.length) r.receiptExtras = extras;
    delete r.receiptExtraHashes;
    if (r.receiptHash === undefined) continue;
    const blob = blobs.get(r.receiptHash);
    if (blob) r.receiptBlob = blob;
    delete r.receiptHash;
  }
  delete data.photosExternal;
  return missing.length;
}

/** Renvoie { missingPhotos } : photos du cloud qui n'ont pas pu être récupérées (0 dans le cas normal). */
export async function pullBackupFromCloud(passphrase, { merge = false, onProgress = () => {} } = {}) {
  const { firestoreMod } = await ensureFirebase();
  const user = firebaseAuth.currentUser;
  if (!user) throw new Error(t('Non connecté.'));
  const snap = await firestoreMod.getDoc(firestoreMod.doc(firebaseDb, 'backups', user.uid));
  if (!snap.exists()) throw new Error(t('Aucune sauvegarde cloud trouvée pour ce compte.'));
  const { chunkCount, updatedAt, generation } = snap.data();
  const chunksRef = firestoreMod.collection(firebaseDb, 'backups', user.uid, 'chunks');
  const chunkDocs = await Promise.all(
    Array.from({ length: chunkCount }, (_, i) => firestoreMod.getDoc(firestoreMod.doc(chunksRef, generation ? `${generation}_${i}` : String(i))))
  );
  const payloadStr = chunkDocs.map((d) => d.data().data).join('');
  const payload = JSON.parse(payloadStr);
  const data = await decryptPayload(payload, passphrase);
  // Sauvegardes récentes : photos à part (data.photosExternal). Anciennes : photos dans le payload, reprises ci-dessous comme avant.
  let missingPhotos = 0;
  if (data.photosExternal) missingPhotos = await restoreExternalPhotos(data, firestoreMod, user, passphrase, onProgress);
  // Des photos laissées de côté : cet appareil ne doit pas les faire supprimer du cloud à sa prochaine sauvegarde (voir phase 4 de l'envoi).
  await setSetting('cloudPhotoPruneBlocked', missingPhotos > 0);
  const skippedReceipts = await deserializeReceiptsForImport(data); // photos abîmées laissées de côté (la restauration continue sans elles)
  await importAllData(data, { merge });
  if (merge) {
    notifyDataChanged('all'); // l'union des deux jeux de données diffère du cloud : à renvoyer
  } else {
    // Remplacement complet : l'appareil devient identique au cloud, pas de renvoi à déclencher.
    isRestoringFromCloud = true;
    try { notifyDataChanged('all'); } finally { isRestoringFromCloud = false; }
  }
  // Cet appareil est maintenant à jour avec le cloud tel qu'il était à updatedAt (l'horodatage
  // serveur de LA sauvegarde qu'on vient de récupérer, pas l'heure locale de fin de restauration —
  // plus précis, évite tout décalage d'horloge appareil/serveur). Voir checkCloudStaleness().
  if (updatedAt?.toDate) await setSetting('cloudLastKnownSyncAt', updatedAt.toDate().toISOString());
  // « Dernière sauvegarde cloud » (Paramètres) : le réglage lastCloudBackupAt est écrit APRÈS chaque envoi,
  // donc la sauvegarde elle-même contient la date de l'envoi PRÉCÉDENT. Après un remplacement complet, il
  // restait donc la date d'avant (ex: 12 oct. alors que la sauvegarde restaurée date du 18) — alors que
  // les données, elles, étaient bien à jour. Après une restauration en remplacement, l'appareil est
  // identique à cette sauvegarde : c'est sa date qu'il faut afficher.
  if (!merge && updatedAt?.toDate) await setSetting('lastCloudBackupAt', updatedAt.toDate().toISOString());
  // Laisse un répit de 24h avant le prochain rappel de sauvegarde cloud (checkWeeklyCloudBackupReminder)
  // : sans ça, un appareil qui vient de recevoir les données du cloud (via ce pull, éventuellement
  // déclenché par la modale de fraîcheur ci-dessous) pouvait se voir aussitôt réclamer "sauvegardez
  // maintenant" alors qu'il vient littéralement de se synchroniser — déroutant. Ne touche PAS
  // lastCloudBackupAt (qui reste honnête sur la dernière fois qu'on a réellement poussé une
  // sauvegarde depuis cet appareil, affiché tel quel en Paramètres).
  await setSetting('cloudBackupSnoozedUntil', new Date(Date.now() + 24 * 3600 * 1000).toISOString());
  if (!merge) {
    await markAutoBackupClean();
    await setSetting('cloudAutoBackupBlocked', null);
  }
  return { missingPhotos, skippedReceipts };
}

/** Message à afficher après une restauration cloud (les trois endroits qui la déclenchent). */
export function restoreDoneMessage(result) {
  const n = result?.missingPhotos || 0;
  const bad = result?.skippedReceipts || 0;
  let msg = n > 0
    ? t('Données restaurées depuis le cloud. {count} photo(s) de justificatifs n\'ont pas pu être récupérées : réessayez la restauration avec une bonne connexion.', { count: n })
    : t('Données restaurées depuis le cloud.');
  if (bad > 0) msg += ' ' + t('{count} photo(s) de justificatifs illisible(s) ont été ignorées ; les transactions correspondantes sont conservées.', { count: bad });
  return msg;
}

/** Vrai quand le message de restauration mérite d'être lu plus longtemps (des photos manquent ou ont été ignorées). */
export function restoreHadPhotoIssues(result) {
  return !!(result?.missingPhotos || result?.skippedReceipts);
}

/* ---------- Vérification de fraîcheur au démarrage ----------
   Scénario visé : plusieurs appareils partagent le même compte cloud. L'appareil A sauvegarde de
   nouvelles transactions ; l'appareil B, resté sur une version plus ancienne, se rouvre et
   l'utilisateur commence à y saisir SES propres nouvelles transactions sans savoir que le cloud a
   avancé pendant ce temps — B pousserait alors une sauvegarde qui écraserait les transactions de A
   (ou B raterait les transactions de A jusqu'à sa prochaine restauration manuelle). En comparant
   l'horodatage serveur de la dernière sauvegarde cloud à la dernière fois que CET appareil a été
   synchronisé (push OU pull, cloudLastKnownSyncAt), on peut prévenir AVANT que B ne commence à
   diverger, plutôt que de découvrir le problème après coup.
   Ne résout pas le cas où les deux appareils ont chacun des changements non synchronisés en même
   temps (vrai conflit des deux côtés) — ça nécessiterait le moteur de résolution de conflits qu'on
   a délibérément évité de construire (voir plan de conception). Mais ça couvre le cas courant :
   un appareil simplement en retard, averti avant de commencer à taper dessus. */
export async function checkCloudStaleness() {
  if (!isFirebaseConfigured) return;
  if (!(await getSetting('cloudBackupWasSignedIn', false))) return;

  // Timeout défensif : ne doit jamais laisser une modale surgir bien après que l'utilisateur a déjà
  // commencé à travailler (connexion lente/capricieuse). Pas un blocage du démarrage de l'app —
  // cette fonction est déjà appelée en tâche de fond via setTimeout (app.js), jamais attendue par le
  // boot lui-même.
  let cancelled = false;
  const timeout = setTimeout(() => { cancelled = true; }, 8000);

  try {
    const { firestoreMod } = await ensureFirebase();
    const user = await resolveCloudUser();
    if (!user || cancelled) return;

    const snap = await firestoreMod.getDoc(firestoreMod.doc(firebaseDb, 'backups', user.uid));
    if (!snap.exists() || cancelled) return;
    const cloudUpdatedAt = snap.data().updatedAt?.toDate?.();
    if (!cloudUpdatedAt || cancelled) return;

    const localSyncAt = await getSetting('cloudLastKnownSyncAt');
    if (!localSyncAt) {
      // Aucun repère connu pour cet appareil — soit il n'a jamais synchronisé depuis l'ajout de ce
      // réglage (utilisateur déjà connecté au cloud AVANT cette fonctionnalité, cloudLastKnownSyncAt
      // n'existait pas encore), soit c'est un cas limite déjà couvert ailleurs. Traiter l'absence de
      // repère comme "en retard par défaut" avertirait à tort tout utilisateur mono-appareil de sa
      // propre sauvegarde, la toute première fois qu'il démarre après cette mise à jour. On établit
      // silencieusement un repère sur l'état actuel du cloud, sans alarmer — les prochains démarrages
      // compareront correctement contre un vrai changement.
      if (!cancelled) await setSetting('cloudLastKnownSyncAt', cloudUpdatedAt.toISOString());
      return;
    }
    const localMs = new Date(localSyncAt).getTime();
    if (!cancelled && cloudUpdatedAt.getTime() > localMs) {
      showCloudStalenessModal(cloudUpdatedAt);
    }
  } catch {
    // Hors-ligne ou service indisponible : l'app continue de fonctionner normalement, sans
    // message d'erreur — la vérification sera retentée au prochain démarrage.
  } finally {
    clearTimeout(timeout);
  }
}

let stalenessModalOpen = false;

function showCloudStalenessModal(cloudUpdatedAt) {
  // Une seule modale à la fois : la vérification au démarrage et la sauvegarde automatique peuvent
  // toutes deux découvrir le même retard.
  if (stalenessModalOpen) return;
  stalenessModalOpen = true;
  const modal = openModal(`
    <p style="margin:0 0 16px;" class="fs-14 c-muted">${t('Une sauvegarde plus récente existe dans le cloud, faite le {date} — probablement depuis un autre appareil. Pour éviter des doublons ou de remplacer des données par erreur, il est recommandé de la récupérer avant de continuer sur cet appareil.', { date: formatDate(cloudUpdatedAt.toISOString()) })}</p>
    <div style="display:flex;flex-wrap:wrap;gap:10px;">
      <button type="button" class="btn btn-primary" id="cloud-stale-restore-btn">${t('Restaurer maintenant')}</button>
      <button type="button" class="btn btn-ghost" id="cloud-stale-dismiss-btn">${t('Continuer quand même')}</button>
    </div>`, { title: t('Sauvegarde cloud plus récente'), onClose: () => { stalenessModalOpen = false; } });

  modal.el.querySelector('#cloud-stale-dismiss-btn').addEventListener('click', async () => {
    // Avance le repère local jusqu'à l'état du cloud qu'on vient de voir (sans le récupérer) : sans
    // ça, la modale identique réapparaîtrait à chaque démarrage tant que le cloud ne bouge pas — ici
    // elle ne reviendra que si le cloud avance ENCORE après ce constat, pas pour le même état déjà vu.
    await setSetting('cloudLastKnownSyncAt', cloudUpdatedAt.toISOString());
    // Choix assumé de continuer : la sauvegarde automatique (en pause pour conflit) peut reprendre.
    await setSetting('cloudAutoBackupBlocked', null);
    scheduleAutoBackup(2000);
    modal.close();
  });

  modal.el.querySelector('#cloud-stale-restore-btn').addEventListener('click', async () => {
    modal.close();
    const p = await promptPassphrase(t('Mot de passe de la sauvegarde cloud'));
    if (!p) return;
    const merge = await confirmDialog(t('Fusionner avec les données existantes ? "Annuler" remplacera entièrement les données actuelles par celles du cloud.'), { confirmText: t('Fusionner'), cancelText: t('Remplacer tout') });
    if (!merge && !(await confirmReplaceAllData())) return;
    try {
      const restored = await pullBackupFromCloud(p, { merge });
      showToast(restoreDoneMessage(restored), { duration: restoreHadPhotoIssues(restored) ? 9000 : undefined });
    } catch (err) {
      showToast(t('Erreur : {message}', { message: err.message || t('restauration impossible.') }));
    }
  });
}

/** Avant un envoi : si la sauvegarde est très volumineuse, prévient et laisse choisir (l'envoi peut
    être très long, voire manquer de mémoire sur un téléphone). Renvoie `true` pour continuer. Une
    estimation impossible ne bloque jamais l'envoi. */
async function confirmLargeBackup() {
  try {
    const est = await estimateBackupSize();
    // Cloud : les photos partent à part et une seule fois ; seule la partie « données » pèse à chaque envoi.
    if (!(est.dataBytes >= BACKUP_SIZE_CRITICAL_BYTES)) return true;
    return await confirmDialog(
      t("La sauvegarde pèse environ {size} : l'envoi peut être très long, voire échouer sur un téléphone. Astuce : « Réduire les photos » dans Paramètres l'allège nettement. Envoyer quand même ?", { size: formatBytes(est.estimatedBytes) }),
      { confirmText: t('Envoyer quand même') },
    );
  } catch {
    return true;
  }
}

/* ---------- Sauvegarde cloud AUTOMATIQUE ----------
   Un cahier ne « perd » jamais ses pages ; une appli dont les données ne vivent que dans le téléphone,
   si. Quand l'utilisateur l'active (opt-in explicite, voir renderCloudBackupSection), chaque modification
   déclenche — après une courte inactivité, et au plus toutes les 15 minutes — le MÊME envoi chiffré que le
   bouton manuel (pushBackupToCloud). Pas de synchronisation bidirectionnelle (voir l'en-tête du fichier) :
   un appareil en retard sur le cloud ne l'écrase JAMAIS en silence, il affiche la modale de fraîcheur.

   Le mot de passe de chiffrement est conservé sur CET appareil (réglage local, jamais exporté — voir
   DEVICE_LOCAL_SETTING_KEYS dans db.js) pour pouvoir envoyer sans le redemander. Compromis assumé : les
   données de l'appareil sont de toute façon lisibles par quiconque y a accès déverrouillé ; le chiffrement
   protège la copie CLOUD (Google, fuite de compte), pas l'appareil. */
const AUTO_DEBOUNCE_MS = 90 * 1000;
const AUTO_MIN_INTERVAL_MS = 15 * 60 * 1000;
const AUTO_FLUSH_SPACING_MS = 2 * 60 * 1000;
const AUTO_FAILURE_ALERT_THRESHOLD = 3;

let changeSeq = 0;
let autoTimer = null;
let autoRunning = false;
let autoInitialized = false;
let isRestoringFromCloud = false;
let lastAutoAttemptAt = 0;

async function markAutoBackupClean() {
  clearTimeout(autoTimer);
  autoTimer = null;
  await setSetting('cloudAutoBackupDirty', false);
}

function scheduleAutoBackup(delay = AUTO_DEBOUNCE_MS) {
  clearTimeout(autoTimer);
  autoTimer = setTimeout(() => runAutoBackup().catch((err) => console.warn('[AutoBackup]', err)), delay);
}

async function isAutoBackupReady() {
  return !!(await getSetting('cloudAutoBackupEnabled', false)) && !!(await getSetting('cloudAutoBackupPassphrase', null));
}

/** Date de la dernière sauvegarde du compte connecté (horloge serveur), ou null s'il n'y en a pas. */
async function fetchCloudUpdatedAt(user) {
  const { firestoreMod } = await ensureFirebase();
  const snap = await withTimeout(firestoreMod.getDoc(firestoreMod.doc(firebaseDb, 'backups', user.uid)), 20000);
  return snap.exists() ? (snap.data().updatedAt?.toDate?.() || null) : null;
}

export async function enableCloudAutoBackup(passphrase) {
  await setSetting('cloudAutoBackupPassphrase', passphrase);
  await setSetting('cloudAutoBackupEnabled', true);
  await setSetting('cloudAutoBackupDirty', true);
  await setSetting('cloudAutoBackupFailures', 0);
  await setSetting('cloudAutoBackupLastError', null);
  await setSetting('cloudAutoBackupBlocked', null);
}

export async function disableCloudAutoBackup() {
  clearTimeout(autoTimer);
  autoTimer = null;
  await setSetting('cloudAutoBackupEnabled', false);
  await setSetting('cloudAutoBackupPassphrase', null); // le mot de passe ne reste pas sur l'appareil
  await setSetting('cloudAutoBackupDirty', false);
  await setSetting('cloudAutoBackupLastError', null);
  await setSetting('cloudAutoBackupFailures', 0);
  await setSetting('cloudAutoBackupBlocked', null);
}

/** Lance un envoi automatique si nécessaire. Renvoie la raison de l'issue : 'ok', 'clean', 'disabled',
    'offline', 'throttled', 'busy', 'conflict' ou 'error' (jamais d'exception : appelée en tâche de fond). */
export async function runAutoBackup({ force = false } = {}) {
  if (autoRunning) return 'busy';
  if (!isFirebaseConfigured) return 'disabled';
  if (!(await isAutoBackupReady())) return 'disabled';
  if (!force && !(await getSetting('cloudAutoBackupDirty', false))) return 'clean';
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return 'offline';
  const lastIso = await getSetting('lastCloudBackupAt');
  const sinceLast = lastIso ? Date.now() - new Date(lastIso).getTime() : Infinity;
  if (!force && sinceLast < AUTO_MIN_INTERVAL_MS) {
    scheduleAutoBackup(AUTO_MIN_INTERVAL_MS - sinceLast + 1000);
    return 'throttled';
  }
  autoRunning = true;
  lastAutoAttemptAt = Date.now();
  try {
    const user = await resolveCloudUser();
    if (!user) throw new Error(t('Session Google expirée : reconnectez-vous dans Paramètres.'));

    // Jamais d'écrasement silencieux : si le cloud est plus récent que ce que CET appareil a vu (un autre
    // appareil a sauvegardé), ou si cet appareil n'a encore aucun repère, on laisse l'utilisateur choisir.
    const cloudUpdatedAt = await fetchCloudUpdatedAt(user);
    if (cloudUpdatedAt) {
      const localSyncAt = await getSetting('cloudLastKnownSyncAt');
      if (!localSyncAt || cloudUpdatedAt.getTime() > new Date(localSyncAt).getTime()) {
        await setSetting('cloudAutoBackupBlocked', 'conflict');
        showCloudStalenessModal(cloudUpdatedAt);
        return 'conflict';
      }
    }

    const estimate = await estimateBackupSize().catch(() => null);
    if (estimate && estimate.level === 'critical') {
      throw new Error(t("Sauvegarde trop volumineuse pour l'envoi automatique : utilisez « Réduire les photos » (Paramètres) puis « Sauvegarder maintenant »."));
    }

    await pushBackupToCloud(await getSetting('cloudAutoBackupPassphrase'));
    await setSetting('cloudAutoBackupBlocked', null);
    await setSetting('cloudAutoBackupLastError', null);
    await setSetting('cloudAutoBackupFailures', 0);
    return 'ok';
  } catch (err) {
    const failures = (await getSetting('cloudAutoBackupFailures', 0)) + 1;
    await setSetting('cloudAutoBackupFailures', failures);
    await setSetting('cloudAutoBackupLastError', err?.message || String(err));
    scheduleAutoBackup(Math.min(60, 5 * failures) * 60 * 1000); // réessaie, de plus en plus espacé (1 h max)
    return 'error';
  } finally {
    autoRunning = false;
  }
}

/** Message à afficher sur le tableau de bord quand la sauvegarde automatique ne fonctionne plus
    (pause pour conflit, ou échecs répétés) — sinon `null`. Ne lit que des réglages : aucun chargement
    du SDK Firebase. Corrige le défaut déjà connu d'une sauvegarde qui échoue sans que personne le voie. */
export async function getCloudAutoBackupAlert() {
  if (!(await getSetting('cloudAutoBackupEnabled', false))) return null;
  if (await getSetting('cloudAutoBackupBlocked', null)) {
    return t("La sauvegarde cloud automatique est en pause : le cloud contient une version plus récente. Ouvrez Paramètres > Sauvegarde cloud.");
  }
  if ((await getSetting('cloudAutoBackupFailures', 0)) >= AUTO_FAILURE_ALERT_THRESHOLD) {
    return t('La sauvegarde cloud automatique échoue : {message}', { message: (await getSetting('cloudAutoBackupLastError', '')) || t('erreur inconnue') });
  }
  return null;
}

/** À appeler une fois l'appli déverrouillée (idempotent). Ne charge pas le SDK Firebase tant que la
    sauvegarde automatique n'est pas activée ET qu'il n'y a rien à envoyer. */
export function initCloudAutoBackup() {
  if (autoInitialized) return;
  autoInitialized = true;
  bus.on(EVENTS.DATA_CHANGED, () => {
    if (isRestoringFromCloud) return;
    changeSeq++;
    getSetting('cloudAutoBackupEnabled', false).then(async (enabled) => {
      if (!enabled) return;
      await setSetting('cloudAutoBackupDirty', true);
      scheduleAutoBackup();
    }).catch(() => {});
  });
  // En quittant l'appli (changement d'onglet, retour à l'écran d'accueil) : dernier moment sûr pour envoyer.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'hidden' || Date.now() - lastAutoAttemptAt < AUTO_FLUSH_SPACING_MS) return;
    getSetting('cloudAutoBackupDirty', false).then((dirty) => { if (dirty) runAutoBackup({ force: true }); }).catch(() => {});
  });
  window.addEventListener('online', () => scheduleAutoBackup(5000));
  // Modifications faites avant la dernière fermeture et pas encore envoyées.
  setTimeout(() => runAutoBackup().catch(() => {}), 8000);
}

/* ---------- UI (Paramètres) ---------- */
function promptPassphrase(title) {
  return new Promise((resolve) => {
    const modal = openModal(`
      <form id="cloud-passphrase-form">
        <div class="form-row"><label>${t('Mot de passe de chiffrement')}</label><input type="password" name="passphrase" required minlength="6" autofocus></div>
        <button type="submit" class="btn btn-primary btn-block">${t('Continuer')}</button>
      </form>`, { title, onClose: () => resolve(null) });
    modal.el.querySelector('#cloud-passphrase-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const p = new FormData(e.target).get('passphrase');
      // resolve() AVANT modal.close() : close() déclenche onClose() (=> resolve(null))
      // synchroniquement — appeler resolve(p) après serait un no-op (une promesse déjà
      // résolue ignore les résolutions suivantes), le mot de passe réel serait perdu.
      resolve(p);
      modal.close();
    });
  });
}

/** Choix du mot de passe de la sauvegarde automatique : saisi DEUX fois (une faute de frappe rendrait
    toutes les sauvegardes futures irrécupérables) et accompagné de l'avertissement qui compte. */
function promptNewAutoBackupPassphrase() {
  return new Promise((resolve) => {
    const modal = openModal(`
      <p style="margin:0 0 10px;" class="fs-14 c-muted">${t("Vos données seront envoyées chiffrées à chaque modification, après un court délai. Le mot de passe est mémorisé sur CET appareil pour envoyer sans vous le redemander ; il n'est jamais transmis.")}</p>
      <p class="alert alert-warn" style="margin:0 0 12px;">${t("Notez-le ailleurs : sans ce mot de passe, personne — ni vous, ni Google, ni nous — ne peut restaurer la sauvegarde.")}</p>
      <form id="auto-backup-form">
        <div class="form-row"><label>${t('Mot de passe de chiffrement')}</label><input type="password" name="passphrase" required minlength="6" autocomplete="new-password" autofocus></div>
        <div class="form-row"><label>${t('Confirmez le mot de passe')}</label><input type="password" name="confirm" required minlength="6" autocomplete="new-password"></div>
        <p class="lock-error" id="auto-backup-error" role="alert" hidden></p>
        <button type="submit" class="btn btn-primary btn-block">${t('Activer')}</button>
      </form>`, { title: t('Sauvegarde cloud automatique'), onClose: () => resolve(null) });
    const errorEl = modal.el.querySelector('#auto-backup-error');
    modal.el.querySelector('#auto-backup-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      if (fd.get('passphrase') !== fd.get('confirm')) {
        errorEl.textContent = t('Les deux mots de passe ne correspondent pas.');
        errorEl.hidden = false;
        return;
      }
      resolve(fd.get('passphrase')); // avant close() : close() déclenche onClose => resolve(null)
      modal.close();
    });
  });
}

export async function renderCloudBackupSection(container) {
  if (!isFirebaseConfigured) {
    container.innerHTML = `
      <div class="panel mb-16">
        <div class="panel-header"><h3>${t('Sauvegarde cloud (optionnelle)')}</h3></div>
        <p class="empty-state" style="padding:12px 0;">${t("Fonctionnalité pas encore configurée par l'auteur de l'app.")}</p>
      </div>`;
    return;
  }

  const lastCloudBackupAt = await getSetting('lastCloudBackupAt');
  let user = null;
  // Ne charge le SDK au chargement des Paramètres que si une connexion précédente est connue —
  // sinon un utilisateur qui n'a jamais touché à cette fonctionnalité ne déclenche jamais le
  // chargement réseau du SDK Firebase rien qu'en ouvrant ses Paramètres.
  if (await getSetting('cloudBackupWasSignedIn', false)) {
    try {
      user = await resolveCloudUser();
      if (!user) await setSetting('cloudBackupWasSignedIn', false);
    } catch {
      // Hors-ligne ou service indisponible : reste affiché comme déconnecté, pas d'erreur bloquante.
    }
  } else {
    // Ce visiteur n'a jamais utilisé la fonctionnalité : le bouton "Se connecter avec Google" est
    // sur le point d'être affiché plus bas — précharge Google Identity Services + le SDK Firebase
    // dès maintenant en arrière-plan pour que le clic à venir ouvre la popup sans délai réseau
    // (voir warmUpGoogleSignIn()).
    warmUpGoogleSignIn();
  }

  const autoEnabled = !!(await getSetting('cloudAutoBackupEnabled', false));
  const autoAlert = autoEnabled ? await getCloudAutoBackupAlert() : null;

  container.innerHTML = `
    <div class="panel mb-16">
      <div class="panel-header"><h3>${t('Sauvegarde cloud (optionnelle)')}</h3></div>
      <p class="fs-13 c-muted mb-12">${t("Sauvegarde chiffrée sur votre compte Google, pour la récupérer après une réinstallation. Le mot de passe de chiffrement n'est jamais transmis — sans lui, personne (y compris Google) ne peut lire vos données.")}</p>
      ${user ? `
        <div class="stat-row"><span class="stat-row-label">${t('Connecté')}</span><span>${escapeHtml(user.email || user.displayName || '')}</span></div>
        <div class="stat-row mt-6"><span class="stat-row-label">${t('Dernière sauvegarde cloud')}</span><span id="cloud-last-backup">${lastCloudBackupAt ? formatDate(lastCloudBackupAt) : t('jamais')}</span></div>
        <div class="stat-row mt-6"><span class="stat-row-label">${t('Sauvegarde automatique')}</span><span>${autoEnabled ? t('Activée') : t('Désactivée')}</span></div>
        ${autoAlert ? `<p class="alert alert-warn" style="margin:10px 0 0;">${escapeHtml(autoAlert)}</p>` : ''}
        <div style="display:flex;flex-wrap:wrap;gap:10px;" class="mt-12">
          <button type="button" class="btn btn-primary" id="cloud-push-btn">${t('Sauvegarder maintenant')}</button>
          <button type="button" class="btn btn-ghost" id="cloud-auto-toggle-btn">${autoEnabled ? t('Désactiver la sauvegarde automatique') : t('Activer la sauvegarde automatique')}</button>
          <button type="button" class="btn btn-ghost" id="cloud-pull-btn">${t('Restaurer depuis le cloud')}</button>
          <button type="button" class="btn btn-ghost" id="cloud-signout-btn">${t('Se déconnecter')}</button>
        </div>` : `
        <button type="button" class="btn btn-primary" id="cloud-signin-btn">${t('Se connecter avec Google')}</button>`}
    </div>`;

  // La date affichée est celle de la sauvegarde qui est RÉELLEMENT dans le cloud (horloge serveur), pas
  // celle mémorisée sur cet appareil (qui peut être celle d'un autre appareil ou d'un envoi précédent).
  // Mise à jour en arrière-plan : hors-ligne, l'écran ne doit pas attendre le réseau.
  if (user) {
    withTimeout(fetchCloudUpdatedAt(user), 8000).then((cloudDate) => {
      const el = container.querySelector('#cloud-last-backup');
      if (el && cloudDate) el.textContent = formatDate(cloudDate.toISOString());
    }).catch(() => { /* on garde la valeur locale */ });
  }

  container.querySelector('#cloud-signin-btn')?.addEventListener('click', async (e) => {
    const btn = e.target;
    btn.disabled = true;
    btn.textContent = t('Connexion…');
    try {
      const user = await signInWithGoogle();
      await setSetting('cloudBackupWasSignedIn', true);
      showToast(t('Connecté.'));
      await renderCloudBackupSection(container);
    } catch (err) {
      showToast(t('Erreur : {message}', { message: err.message || t('connexion impossible.') }));
      btn.disabled = false;
      btn.textContent = t('Se connecter avec Google');
    }
  });

  container.querySelector('#cloud-signout-btn')?.addEventListener('click', async () => {
    await signOutGoogle();
    await setSetting('cloudBackupWasSignedIn', false);
    showToast(t('Déconnecté.'));
    await renderCloudBackupSection(container);
  });

  container.querySelector('#cloud-auto-toggle-btn')?.addEventListener('click', async () => {
    if (autoEnabled) {
      const ok = await confirmDialog(t("Désactiver la sauvegarde automatique ? Le mot de passe mémorisé sur cet appareil sera effacé ; vos sauvegardes déjà dans le cloud restent intactes."), { confirmText: t('Désactiver') });
      if (!ok) return;
      await disableCloudAutoBackup();
      showToast(t('Sauvegarde automatique désactivée.'));
      await renderCloudBackupSection(container);
      return;
    }
    const passphrase = await promptNewAutoBackupPassphrase();
    if (!passphrase) return;
    // Cet appareil n'a jamais vu le cloud alors qu'une sauvegarde y existe : l'envoi automatique la
    // remplacerait. À confirmer explicitement UNE fois, maintenant, plutôt qu'à chaque envoi.
    try {
      const cloudUpdatedAt = await fetchCloudUpdatedAt(user);
      if (cloudUpdatedAt && !(await getSetting('cloudLastKnownSyncAt'))) {
        const ok = await confirmDialog(t("Une sauvegarde existe déjà dans le cloud pour ce compte. L'envoi automatique la remplacera par les données de cet appareil. Si elle vient d'un autre appareil, restaurez-la d'abord. Continuer ?"), { confirmText: t('Remplacer') });
        if (!ok) return;
        await setSetting('cloudLastKnownSyncAt', cloudUpdatedAt.toISOString());
      }
    } catch (err) {
      showToast(t('Erreur : {message}', { message: err.message || t('envoi impossible.') }), { duration: 8000 });
      return;
    }
    await enableCloudAutoBackup(passphrase);
    showToast(t('Sauvegarde automatique activée. Premier envoi en cours…'));
    const outcome = await runAutoBackup({ force: true });
    showToast(outcome === 'ok' ? t('Sauvegarde envoyée dans le cloud.') : t("L'envoi n'a pas abouti — il sera retenté automatiquement."), { duration: 6000 });
    await renderCloudBackupSection(container);
  });

  container.querySelector('#cloud-push-btn')?.addEventListener('click', async () => {
    // Sauvegarde automatique active : le mot de passe est déjà mémorisé sur cet appareil.
    const p = (await getSetting('cloudAutoBackupPassphrase', null)) || await promptPassphrase(t('Chiffrer la sauvegarde cloud'));
    if (!p) return;
    if (!(await confirmLargeBackup())) return;
    // Retour visible pendant tout l'envoi (plusieurs secondes, voire minutes, avec beaucoup de
    // justificatifs photo) : le bouton est désactivé et affiche l'étape en cours, pour qu'on ne
    // croie jamais que "rien ne se passe" — et qu'un second clic ne lance pas un envoi en double.
    const btn = container.querySelector('#cloud-push-btn');
    const idleLabel = btn?.textContent;
    if (btn) btn.disabled = true;
    const setLabel = (msg) => { if (btn) btn.textContent = msg; };
    setLabel(t('Sauvegarde en cours…'));
    try {
      await pushBackupToCloud(p, setLabel);
      showToast(t('Sauvegarde envoyée dans le cloud.'));
      await renderCloudBackupSection(container);
    } catch (err) {
      showToast(t('Erreur : {message}', { message: err.message || t('envoi impossible.') }), { duration: 8000 });
      if (btn) { btn.disabled = false; btn.textContent = idleLabel; }
    }
  });

  container.querySelector('#cloud-pull-btn')?.addEventListener('click', async () => {
    const p = await promptPassphrase(t('Mot de passe de la sauvegarde cloud'));
    if (!p) return;
    const merge = await confirmDialog(t('Fusionner avec les données existantes ? "Annuler" remplacera entièrement les données actuelles par celles du cloud.'), { confirmText: t('Fusionner'), cancelText: t('Remplacer tout') });
    if (!merge && !(await confirmReplaceAllData())) return;
    try {
      const restored = await pullBackupFromCloud(p, { merge });
      showToast(restoreDoneMessage(restored), { duration: restoreHadPhotoIssues(restored) ? 9000 : undefined });
    } catch (err) {
      showToast(t('Erreur : {message}', { message: err.message || t('restauration impossible.') }));
    }
  });
}
