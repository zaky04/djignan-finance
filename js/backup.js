/* ==========================================================================
   Djignan Financial System — Sauvegarde / Restauration
   Export/import JSON complet (avec variante chiffrée AES-GCM pour la copie
   distante hebdomadaire) + rappel hebdomadaire de sauvegarde.
   ========================================================================== */

import { STORES, dbGetAll, dbAdd, dbPut, dbBulkPut, dbWriteBatch, exportAllData, importAllData, getSetting, setSetting, assertOwner } from './db.js';
import { getEnrichedTransactions, guessCategoryFrom } from './ledger.js';
import { ASSET_CLASSES, ENTRY_TYPE_LABELS } from './modules/investments.js';
import { uuid, todayISO, currentMonthKey, downloadFile, readFileAsText, showToast, safeNumber, compressImageBlob, intlLocale, escapeHtml, ZERO_DECIMAL_CURRENCIES, trackEscapableModal } from './utils.js';
import { receiptsOf, setReceipts, isPdf } from './receipts.js';
import { notifyDataChanged } from './state.js';
import { computeIntegrity, checkIntegrity } from './backup-integrity.js';
// Aliasé en tr (pas t) : ce fichier utilise `t` comme nom de variable pour une transaction dans
// plusieurs fonctions — même piège documenté dans dashboard.js/transactions.js/debts.js/tools.js/
// reports-extras.js/search.js.
import { t as tr, applyStaticTranslations } from './i18n.js';

export function bufToBase64(buf) {
  const bytes = new Uint8Array(buf);
  // Par blocs : une concaténation octet par octet sur plusieurs dizaines de Mo est lente et
  // gourmande en mémoire (jusqu'à figer l'onglet sur mobile). Résultat strictement identique.
  const parts = [];
  for (let i = 0; i < bytes.length; i += 0x8000) {
    parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)));
  }
  return btoa(parts.join(''));
}
export function base64ToBuf(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

export async function deriveAesKey(passphrase, saltBuf) {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey('raw', enc.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: saltBuf, iterations: 150000, hash: 'SHA-256' },
    keyMaterial, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
  );
}

/* JSON.stringify() sérialise silencieusement un Blob en "{}" (aucune propriété
   énumérable) : les justificatifs photo des transactions (receiptBlob) seraient
   perdus sans bruit à l'export. On les convertit en data URL (chaîne base64)
   avant stringify, et on les reconvertit en Blob après parse à l'import. */
async function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}
async function dataUrlToBlob(dataUrl) {
  const res = await fetch(dataUrl);
  return res.blob();
}
/** Réduction des photos DANS LA COPIE de sauvegarde (jamais dans la base de l'appareil, qui garde ses photos telles quelles).
    - « normal » : celle de la saisie (1 600 px, qualité 0,72, rien en dessous de 250 Ko) ;
    - « léger » (par défaut) : 1 200 px, qualité 0,6, et aussi les photos déjà réduites à partir de 60 Ko. Un ticket de caisse reste
      lisible, et le poids par photo est à peu près divisé par 2 (mesuré sur des images de test : 320 → 158 Ko, 2 475 → 88 Ko ; une photo déjà
      petite gagne à peine, 193 → 179 Ko) — or chaque photo est encore gonflée d'environ 1,8×
      dans la sauvegarde chiffrée (base64 de la photo, puis base64 du chiffré). Réglage `backupLightPhotos` (Paramètres → Sauvegarde). */
export const BACKUP_PHOTO_PROFILES = {
  normal: { maxDim: 1600, quality: 0.72, skipBelow: 250 * 1024 },
  light: { maxDim: 1200, quality: 0.6, skipBelow: 60 * 1024 },
};
export async function isLightBackupPhotos() {
  return (await getSetting('backupLightPhotos', true)) !== false;
}
async function serializeReceiptsForExport(data) {
  const profile = (await isLightBackupPhotos()) ? BACKUP_PHOTO_PROFILES.light : BACKUP_PHOTO_PROFILES.normal;
  // Copie d'export seulement : une photo est réduite, un PDF reste tel quel (compressImageBlob n'y touche pas).
  const encode = async (blob) => blobToDataUrl(await compressImageBlob(blob, profile));
  for (const t of data.stores?.[STORES.TRANSACTIONS] || []) {
    if (Array.isArray(t.receiptExtras)) {
      const urls = [];
      for (const blob of t.receiptExtras) if (blob instanceof Blob) urls.push(await encode(blob));
      if (urls.length) { t.receiptExtraDataUrls = urls; t.receiptOptimized = true; }
      delete t.receiptExtras;
    }
    if (t.receiptBlob instanceof Blob) {
      // Copie d'export seulement (les lignes viennent de dbGetAll, la base n'est pas modifiée) :
      // les photos enregistrées avant l'ajout de la compression (plusieurs Mo chacune) sont
      // réduites ici, sinon la sauvegarde — chiffrée, donc encore gonflée par un double base64 —
      // devient trop lourde à envoyer.
      t.receiptDataUrl = await blobToDataUrl(await compressImageBlob(t.receiptBlob, profile));
      t.receiptOptimized = true; // la copie exportée est réduite : à la restauration, rien à re-réduire
      delete t.receiptBlob;
    }
  }
}
/** Identifiant d'une photo = empreinte SHA-256 de ses octets d'origine (32 caractères hexadécimaux). Deux transactions qui partagent la
    même photo n'en envoient qu'une ; une photo déjà envoyée au cloud est reconnue d'une sauvegarde à l'autre, sans la renvoyer. */
export async function photoHash(blob) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
  return Array.from(digest.slice(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Variante « photos à part » (sauvegarde cloud, cloud-photos.js) : la copie exportée ne contient AUCUNE photo, seulement
    `receiptHash` sur chaque transaction concernée ; les photos d'origine sont rangées dans `collected` (empreinte → Blob) pour être
    envoyées une seule fois chacune. `data.photosExternal` (dans la partie chiffrée, donc authentifié) le signale à la restauration. */
async function externalizeReceipts(data, collected) {
  const keep = async (blob) => {
    const hash = await photoHash(blob);
    if (!collected.has(hash)) collected.set(hash, blob);
    return hash;
  };
  for (const t of data.stores?.[STORES.TRANSACTIONS] || []) {
    if (Array.isArray(t.receiptExtras)) {
      const hashes = [];
      for (const blob of t.receiptExtras) if (blob instanceof Blob) hashes.push(await keep(blob));
      if (hashes.length) { t.receiptExtraHashes = hashes; t.receiptOptimized = true; }
      delete t.receiptExtras;
    }
    if (!(t.receiptBlob instanceof Blob)) continue;
    t.receiptHash = await keep(t.receiptBlob);
    t.receiptOptimized = true; // la photo envoyée est réduite (voir cloud-photos.js) : rien à re-réduire à la restauration
    delete t.receiptBlob;
  }
  data.photosExternal = true;
}

/** Reconvertit les photos (data URL) en Blob avant l'import. Renvoie le NOMBRE de photos illisibles qui ont été laissées de côté
    (0 dans le cas normal) : une photo abîmée (base64 tronqué, fichier coupé) ne doit jamais empêcher de restaurer tout le
    reste. Pour cette ligne, `receiptDataUrl` est retiré, la transaction elle-même est gardée (sans sa photo). */
export async function deserializeReceiptsForImport(data) {
  let skipped = 0;
  // Seule une vraie image ou un PDF encodé en data: est reconverti (jamais une URL arbitraire passée à fetch()).
  const decode = async (url) => {
    if (typeof url !== 'string' || !/^data:(image\/[a-z0-9.+-]+|application\/pdf);base64,/i.test(url)) return null;
    try {
      const blob = await dataUrlToBlob(url);
      if (!blob || blob.size === 0) throw new Error('justificatif vide');
      return blob;
    } catch (err) {
      console.warn('[backup] Justificatif illisible, ignoré (la transaction est conservée) :', err);
      skipped++;
      return null;
    }
  };
  for (const t of data.stores?.[STORES.TRANSACTIONS] || []) {
    // Un fichier de sauvegarde n'est pas une entrée fiable : un « receiptBlob » qui n'est pas un vrai Blob
    // (anciennes sauvegardes où il avait été sérialisé en {}, fichier forgé) ferait planter l'affichage du
    // justificatif.
    if (t.receiptBlob && !(t.receiptBlob instanceof Blob)) delete t.receiptBlob;
    if (t.receiptDataUrl) {
      const blob = await decode(t.receiptDataUrl);
      if (blob) t.receiptBlob = blob;
      delete t.receiptDataUrl;
    }
    if (t.receiptExtras !== undefined && !Array.isArray(t.receiptExtras)) delete t.receiptExtras;
    const extras = (t.receiptExtras || []).filter((b) => b instanceof Blob);
    if (Array.isArray(t.receiptExtraDataUrls)) {
      for (const url of t.receiptExtraDataUrls) {
        const blob = await decode(url);
        if (blob) extras.push(blob);
      }
    }
    delete t.receiptExtraDataUrls;
    if (extras.length) t.receiptExtras = extras; else delete t.receiptExtras;
  }
  return skipped;
}

/** Message de fin d'un import local (JSON clair ou chiffré) : mentionne les photos ignorées, s'il y en a. */
export function importDoneMessage(result) {
  const n = result?.skippedReceipts || 0;
  return n > 0
    ? tr('Import réussi. {count} photo(s) de justificatifs illisible(s) ont été ignorées ; les transactions correspondantes sont conservées.', { count: n })
    : tr('Import réussi.');
}

/** À appeler après toute sauvegarde réussie (export manuel, chiffré, ou auto) : marque
    lastBackupAt ET remet à zéro le compteur de report, pour que le rappel hebdomadaire
    redevienne "poli" (snooze 24h autorisé) tant que l'utilisateur ne l'ignore pas à nouveau
    plusieurs fois de suite. Voir checkWeeklyBackupReminder(). */
export async function markBackupDone() {
  await setSetting('lastBackupAt', new Date().toISOString());
  await setSetting('backupSnoozeCount', 0);
}

/* ---------- Taille de la sauvegarde et optimisation des photos ----------
   Une photo de justificatif est de loin ce qui pèse le plus dans une sauvegarde. Elle est réduite
   à l'enregistrement (compressImageBlob) et, pour les anciennes photos, dans la copie d'export ;
   ces fonctions permettent en plus de VOIR la taille attendue et de réduire une bonne fois pour
   toutes les photos déjà stockées (sinon elles sont recompressées à chaque sauvegarde). */
export const BACKUP_SIZE_WARN_BYTES = 30 * 1024 * 1024;     // au-delà : l'envoi devient lent
export const BACKUP_SIZE_CRITICAL_BYTES = 60 * 1024 * 1024; // au-delà : risque de manquer de mémoire sur mobile
const OPTIMIZE_MIN_BYTES = 250 * 1024; // même seuil que compressImageBlob() : en dessous, rien à gagner
const PHOTO_ESTIMATE_CAP_BYTES = 450 * 1024; // taille typique d'une photo une fois réduite
const PHOTO_ESTIMATE_CAP_LIGHT_BYTES = 150 * 1024; // idem avec la copie allégée (BACKUP_PHOTO_PROFILES.light) : 90 à 180 Ko mesurés sur des images de test

export function formatBytes(bytes) {
  const mb = bytes / (1024 * 1024);
  const nf = new Intl.NumberFormat(intlLocale(), { maximumFractionDigits: mb < 10 ? 1 : 0 });
  return mb >= 1 ? tr('{size} Mo', { size: nf.format(mb) }) : tr('{size} Ko', { size: nf.format(Math.max(1, Math.round(bytes / 1024))) });
}

/** Estimation de la taille de la sauvegarde chiffrée ENVOYÉE (pas de la base locale) : le JSON de
    toutes les données hors photos (+33 % de base64 du chiffré) et chaque photo (data URL + base64
    du chiffré = ~1,78×), en comptant les photos encore grosses comme elles seront après réduction. */
export async function estimateBackupSize() {
  const data = await exportAllData();
  const light = await isLightBackupPhotos();
  let photoCount = 0;
  let photoStoredBytes = 0;
  let photoSentBytes = 0;
  let optimizableCount = 0;
  for (const t of data.stores?.[STORES.TRANSACTIONS] || []) {
    for (const blob of receiptsOf(t)) {
      photoCount++;
      photoStoredBytes += blob.size;
      // Un PDF part tel quel. Copie allégée : toute photo est réduite à l'export, on compte sa taille typique après réduction.
      // Sinon : une photo déjà réduite (receiptOptimized) garde sa taille réelle ; les autres seront réduites à l'export.
      if (isPdf(blob)) photoSentBytes += blob.size;
      else if (light) photoSentBytes += Math.min(blob.size, PHOTO_ESTIMATE_CAP_LIGHT_BYTES);
      else photoSentBytes += t.receiptOptimized ? blob.size : Math.min(blob.size, PHOTO_ESTIMATE_CAP_BYTES);
      if (!t.receiptOptimized && !isPdf(blob) && blob.size > OPTIMIZE_MIN_BYTES) optimizableCount++;
    }
    delete t.receiptBlob;
    delete t.receiptExtras;
  }
  const otherBytes = JSON.stringify(data).length;
  // Facteurs : avec compression (format 2) le JSON de données tombe à ~0,3 de sa taille avant le base64 du chiffré (×1,34) → ~0,4 ; une
  // photo (JPEG, incompressible, mais son base64 est « défait » par la compression) ne pèse plus que son base64 final → ×1,34.
  // Sans compression (navigateur ancien) : 1,34 et 1,78 comme avant.
  const gz = isCompressionSupported();
  const dataBytes = Math.round(otherBytes * (gz ? 0.4 : 1.34));
  const estimatedBytes = Math.round(dataBytes + photoSentBytes * (gz ? 1.34 : 1.78));
  const level = estimatedBytes >= BACKUP_SIZE_CRITICAL_BYTES ? 'critical' : estimatedBytes >= BACKUP_SIZE_WARN_BYTES ? 'warn' : 'ok';
  // `dataBytes` : la sauvegarde cloud ne contient plus les photos (envoyées à part, une seule fois) — seule cette part compte à chaque envoi.
  return { photoCount, photoStoredBytes, optimizableCount, estimatedBytes, level, light, dataBytes };
}

/** Réduit une fois pour toutes les photos de justificatifs déjà stockées (plus de ~250 Ko).
    Irréversible : l'original n'est pas conservé. Ne remplace une photo que si le gain est net
    (≥ 10 %) ; une photo illisible ou non convertible reste telle quelle. Chaque transaction est
    réécrite séparément : une interruption en cours de route laisse simplement les photos restantes
    à réduire au prochain essai, sans rien casser. `onProgress(fait, total)` est facultatif. */
export async function optimizeStoredReceipts(onProgress = () => {}) {
  const candidates = (await dbGetAll(STORES.TRANSACTIONS)).filter((t) => !t.receiptOptimized && receiptsOf(t).some((b) => !isPdf(b) && b.size > OPTIMIZE_MIN_BYTES));
  let optimized = 0;
  let savedBytes = 0;
  for (let i = 0; i < candidates.length; i++) {
    const tx = candidates[i];
    const blobs = [];
    for (const blob of receiptsOf(tx)) {
      const smaller = await compressImageBlob(blob);
      const gain = smaller !== blob && smaller.size < blob.size * 0.9;
      if (gain) { optimized++; savedBytes += blob.size - smaller.size; }
      blobs.push(gain ? smaller : blob);
    }
    // Dans tous les cas les photos sont marquées comme traitées (receiptOptimized) : sans ça, une photo
    // qu'on ne peut pas réduire davantage resterait proposée à chaque fois.
    setReceipts(tx, blobs);
    tx.receiptOptimized = true;
    await dbPut(STORES.TRANSACTIONS, tx);
    onProgress(i + 1, candidates.length);
  }
  if (optimized > 0) notifyDataChanged('transactions');
  return { scanned: candidates.length, optimized, savedBytes };
}

/* ---------- Export / import JSON en clair ---------- */
/** Le fichier ne correspond plus à son empreinte (backup-integrity.js) : abîmé, tronqué ou modifié. L'appelant peut demander
    confirmation à l'utilisateur puis réessayer avec `ignoreIntegrity: true` (jamais en silence). */
export class BackupIntegrityError extends Error {
  constructor() {
    super(tr("Ce fichier a été modifié ou abîmé depuis son export : son contenu ne correspond plus à son empreinte."));
    this.name = 'BackupIntegrityError';
  }
}

export async function exportJsonBackup() {
  assertOwner(); // un aidant voit les données mais ne les sort pas de l'appareil
  const data = await exportAllData();
  await serializeReceiptsForExport(data);
  data.integrity = await computeIntegrity(data.stores); // APRÈS la sérialisation des photos : c'est le contenu du fichier
  downloadFile(`djignan-backup-${todayISO()}.json`, JSON.stringify(data, null, 2), 'application/json');
  await markBackupDone();
}

export async function importJsonBackup(file, { merge = false, ignoreIntegrity = false } = {}) {
  const text = await readFileAsText(file);
  const data = JSON.parse(text);
  // Avant deserializeReceiptsForImport, qui transforme les photos : l'empreinte porte sur le contenu tel qu'exporté.
  if (!ignoreIntegrity && (await checkIntegrity(data)) === 'mismatch') throw new BackupIntegrityError();
  const skippedReceipts = await deserializeReceiptsForImport(data);
  await importAllData(data, { merge });
  notifyDataChanged('all');
  return { skippedReceipts };
}

/* ---------- Export / import JSON chiffré (AES-GCM 256, PBKDF2) ----------
   buildEncryptedPayload()/decryptPayload() portent tout le cœur cryptographique, indépendamment
   de la destination (fichier téléchargé ici, document Firestore dans firebase-sync.js) : le même
   chiffrement, testé une seule fois, sert aux deux. */
export async function buildEncryptedPayload(passphrase, { collectPhotos = null, compress = true } = {}) {
  const data = await exportAllData();
  // Fichier : photos dans le fichier. Cloud : photos à part (`collectPhotos` = Map à remplir, voir externalizeReceipts).
  if (collectPhotos) await externalizeReceipts(data, collectPhotos);
  else await serializeReceiptsForExport(data);
  data.integrity = await computeIntegrity(data.stores); // vérifiée après déchiffrement (exportEncryptedBackup, importEncryptedBackup)
  // Compression AVANT chiffrement (un contenu chiffré ne se compresse plus). Format 2. Pourquoi : le JSON contient les photos en base64
  // (+33 %), puis le chiffré est lui-même encodé en base64 (+33 % encore) : une photo pesait ~1,78× ses octets. Compressé, le texte
  // base64 retombe à peu près à la taille des octets d'origine, et le JSON des données (très répétitif) à environ un quart.
  const bytes = new TextEncoder().encode(JSON.stringify(data));
  const useGzip = compress && isCompressionSupported();
  const plain = useGzip ? await gzipBytes(bytes) : bytes;
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveAesKey(passphrase, salt);
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain);
  return {
    geofinanceEncryptedBackup: true,
    version: 2,
    compression: useGzip ? 'gzip' : 'none',
    salt: bufToBase64(salt),
    iv: bufToBase64(iv),
    ciphertext: bufToBase64(ciphertext),
  };
}

export async function decryptPayload(payload, passphrase) {
  if (!payload?.geofinanceEncryptedBackup) throw new Error(tr("Ce n'est pas une sauvegarde chiffrée Djignan valide."));
  const key = await deriveAesKey(passphrase, base64ToBuf(payload.salt));
  let plainBuf;
  try {
    plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: base64ToBuf(payload.iv) }, key, base64ToBuf(payload.ciphertext));
  } catch {
    throw new Error(tr('Mot de passe incorrect ou sauvegarde corrompue.'));
  }
  // Format 1 (avant) : JSON en clair sous le chiffrement. Format 2 : JSON compressé (`compression: 'gzip'`).
  let bytes = new Uint8Array(plainBuf);
  if (payload.compression === 'gzip') {
    if (!isCompressionSupported()) throw new Error(tr("Ce navigateur est trop ancien pour lire cette sauvegarde compressée : mettez-le à jour, ou ouvrez-la sur un autre appareil."));
    try { bytes = await gunzipBytes(bytes); } catch { throw new Error(tr('Mot de passe incorrect ou sauvegarde corrompue.')); }
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}

/* ---------- Compression (gzip, natif du navigateur) ---------- */
export function isCompressionSupported() {
  return typeof CompressionStream === 'function' && typeof DecompressionStream === 'function' && typeof Response === 'function';
}
async function pipeBytes(bytes, transform) {
  const stream = new Blob([bytes]).stream().pipeThrough(transform);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
export const gzipBytes = (bytes) => pipeBytes(bytes, new CompressionStream('gzip'));
export const gunzipBytes = (bytes) => pipeBytes(bytes, new DecompressionStream('gzip'));

export async function exportEncryptedBackup(passphrase) {
  assertOwner(); // un aidant voit les données mais ne les sort pas de l'appareil
  const payload = await buildEncryptedPayload(passphrase);
  // Relecture immédiate : une sauvegarde qu'on ne saurait pas rouvrir ne vaut rien. Déchiffre avec le même mot de passe et
  // recompare l'empreinte AVANT de proposer le fichier — mieux vaut une erreur maintenant qu'une surprise le jour de la restauration.
  // Au-delà de ~30 Mo de texte chiffré la relecture doublerait la mémoire utilisée (risque de saturer un téléphone) : on s'en passe, le
  // chiffrement AES-GCM étant déjà authentifié. En dessous, c'est un contrôle gratuit.
  const SELF_CHECK_MAX_CHARS = 40 * 1024 * 1024; // ≈ 30 Mo en clair une fois encodé en base64
  let reopened;
  const checkable = payload.ciphertext.length < SELF_CHECK_MAX_CHARS;
  if (checkable) { try { reopened = await decryptPayload(payload, passphrase); } catch { reopened = null; } }
  if (checkable && (!reopened || (await checkIntegrity(reopened)) !== 'ok')) {
    throw new Error(tr("La sauvegarde chiffrée n'a pas pu être relue : ne l'utilisez pas. Réessayez, et si le problème persiste, exportez en JSON non chiffré."));
  }
  downloadFile(`djignan-backup-chiffre-${todayISO()}.json`, JSON.stringify(payload), 'application/json');
  await markBackupDone();
}

export async function importEncryptedBackup(file, passphrase, { merge = false, ignoreIntegrity = false } = {}) {
  const text = await readFileAsText(file);
  const payload = JSON.parse(text);
  const data = await decryptPayload(payload, passphrase);
  if (!ignoreIntegrity && (await checkIntegrity(data)) === 'mismatch') throw new BackupIntegrityError();
  const skippedReceipts = await deserializeReceiptsForImport(data);
  await importAllData(data, { merge });
  notifyDataChanged('all');
  return { skippedReceipts };
}

/* ---------- Import / export CSV des transactions ---------- */
function csvEscape(value) {
  let s = String(value ?? '');
  // Neutralise l'injection de formule façon "CSV injection" (OWASP) : un champ commençant
  // par =, +, -, @ peut être interprété comme une formule par Excel/Sheets à l'ouverture.
  // Les notes peuvent provenir d'un relevé bancaire tiers importé (pas toujours sous le
  // contrôle direct de l'utilisateur), d'où la prudence même dans un export "de confiance".
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[;"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Exporte les transactions en CSV. Sans monthKey : historique complet. */
export async function exportTransactionsCsv(monthKey = null) {
  assertOwner(); // un aidant voit les données mais ne les sort pas de l'appareil
  const rows = await getEnrichedTransactions(monthKey ? { monthKey } : {});
  const header = GEOFINANCE_CSV_HEADER_FR.map(tr);
  const lines = [header.join(';')];
  for (const t of rows) {
    // csvEscape() appliqué une seule fois, via le .map() final : l'appeler aussi individuellement
    // sur wallet/targetWallet/category/note ci-dessus doublait l'échappement (un nom contenant un
    // ";" ressortait entouré de guillemets QUADRUPLÉS, `"""nom"""`, et se réimportait avec des
    // guillemets littéraux au lieu du nom d'origine).
    lines.push([
      t.date, t.type, t.wallet?.name || '', t.targetWallet?.name || '',
      t.category?.name || '', t.amount, t.wallet?.currency || '', t.note || '', t.reconciled ? tr('Oui') : tr('Non'),
      // Virement entre deux devises : le montant reçu et sa devise (celle du portefeuille cible), sinon vide. Sans la devise, un réimport sur une
      // base neuve ne saurait pas dans quelle devise créer le portefeuille d'arrivée.
      t.type === 'transfer' && t.targetAmount > 0 ? t.targetAmount : '',
      t.type === 'transfer' && t.targetAmount > 0 ? t.targetWallet?.currency || '' : '',
    ].map(csvEscape).join(';'));
  }
  const suffix = monthKey || tr('historique-complet');
  downloadFile(`djignan-transactions-${suffix}.csv`, '﻿' + lines.join('\n'), 'text/csv;charset=utf-8');
}

const INVESTMENT_CSV_HEADER_FR = ['Date', 'Investissement', "Classe d'actif", 'Type', 'Montant', 'Devise', 'Portefeuille', 'Note'];

/** Exporte l'historique complet des investissements (apports/dividendes/retraits/valorisations,
    toutes classes d'actif confondues) en CSV — un investissement supprimé entre-temps laisse ses
    entrées orphelines de côté plutôt que de planter l'export. */
export async function exportInvestmentEntriesCsv() {
  assertOwner(); // un aidant voit les données mais ne les sort pas de l'appareil
  const [entries, investments, wallets] = await Promise.all([
    dbGetAll(STORES.INVESTMENT_ENTRIES), dbGetAll(STORES.INVESTMENTS), dbGetAll(STORES.WALLETS),
  ]);
  const invById = Object.fromEntries(investments.map((i) => [i.id, i]));
  const walletById = Object.fromEntries(wallets.map((w) => [w.id, w]));

  const sorted = [...entries].sort((a, b) => (a.date || '').localeCompare(b.date || ''));
  const header = INVESTMENT_CSV_HEADER_FR.map(tr);
  const lines = [header.join(';')];
  for (const e of sorted) {
    const inv = invById[e.investmentId];
    if (!inv) continue;
    lines.push([
      e.date, inv.name, tr(ASSET_CLASSES[inv.assetClass] || inv.assetClass), tr(ENTRY_TYPE_LABELS[e.type] || e.type),
      e.amount, inv.currency, walletById[e.walletId]?.name || '', e.note || '',
    ].map(csvEscape).join(';'));
  }
  downloadFile(`djignan-investissements-${todayISO()}.csv`, '﻿' + lines.join('\n'), 'text/csv;charset=utf-8');
}

/** Découpe un CSV en enregistrements SANS couper à l'intérieur d'un champ entre guillemets : une note ou un libellé de relevé
    bancaire peut contenir un saut de ligne (l'export le met entre guillemets), et un simple découpage par lignes en faisait
    deux lignes fausses. Les enregistrements vides sont ignorés ; `parseCsvLine` lit ensuite les champs de chacun. */
export function splitCsvRecords(text) {
  const records = [];
  let cur = '', inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      if (inQuotes && text[i + 1] === '"') { cur += '""'; i++; continue; } // guillemet échappé : reste dans le champ
      inQuotes = !inQuotes;
      cur += ch;
    } else if (!inQuotes && (ch === '\n' || ch === '\r')) {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      if (cur.trim().length) records.push(cur);
      cur = '';
    } else cur += ch;
  }
  // Guillemet jamais refermé (fichier mal formé, ex. une apostrophe de pouces `5"` dans un libellé) : le découpage sensible aux
  // guillemets aurait avalé tout le reste du fichier dans un seul enregistrement, on revient au découpage ligne par ligne.
  if (inQuotes) return text.split(/\r?\n/).filter((l) => l.trim().length);
  if (cur.trim().length) records.push(cur);
  return records;
}

function parseCsvLine(line, delimiter = ';') {
  const out = [];
  let cur = '', inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else { inQuotes = false; } }
      else cur += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === delimiter) { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

// Nom canonique (français) de chaque colonne — sert à la fois de clé i18n pour l'en-tête exporté
// (tr(...) à l'export, voir exportTransactionsCsv) et de référence pour la détection du format à
// l'import (analyzeTransactionsCsv) : un CSV exporté par cette app en anglais doit être reconnu au
// re-import tout comme un export fait en français, donc la détection compare aux DEUX variantes
// (FR canonique et EN traduite), jamais à une seule — même principe que RECURRING_NOTE_PREFIXES
// (ledger.js) et DEBT_CATEGORY_NAME_VARIANTS (debts.js).
const GEOFINANCE_CSV_HEADER_FR = ['Date', 'Type', 'Portefeuille', 'Vers portefeuille', 'Catégorie', 'Montant', 'Devise', 'Note', 'Pointée', 'Montant reçu', 'Devise reçue'];

function detectDelimiter(headerLine) {
  let best = ';', bestCount = 0;
  for (const d of [';', ',', '\t']) {
    const count = parseCsvLine(headerLine, d).length;
    if (count > bestCount) { bestCount = count; best = d; }
  }
  return best;
}

/** Lit et analyse un CSV de transactions : détecte le délimiteur et si le format correspond
    exactement à l'export Djignan (import direct possible) ou non (relevé bancaire générique,
    nécessite un mapping manuel des colonnes par l'utilisateur avant import). */
export async function analyzeTransactionsCsv(file) {
  const text = await readFileAsText(file);
  const lines = splitCsvRecords(text.replace(/^﻿/, ''));
  if (lines.length < 2) throw new Error(tr('Fichier CSV vide.'));
  const delimiter = detectDelimiter(lines[0]);
  const headerCells = parseCsvLine(lines[0], delimiter).map((h) => h.trim());
  const rows = lines.slice(1).map((l) => parseCsvLine(l, delimiter));
  const headerFrEn = GEOFINANCE_CSV_HEADER_FR.map((h) => [h.toLowerCase(), tr(h).toLowerCase()]);
  // Les deux dernières colonnes (« Montant reçu », « Devise reçue » : virements entre deux devises) sont facultatives : les exports d'avant leur ajout
  // (9 ou 10 colonnes) restent reconnus.
  const isDjignanFormat = headerCells.length >= headerFrEn.length - 2 && headerCells.length <= headerFrEn.length
    && headerCells.every((h, i) => headerFrEn[i].includes(h.toLowerCase()));
  return { format: isDjignanFormat ? 'djignan' : 'generic', headerCells, rows, delimiter };
}

/** Détecte les doublons d'un import : même portefeuille (et même destination pour un déplacement), même date, même montant,
    même type ET même note — cas typique d'un relevé réimporté sur une période qui chevauche un import précédent.
    Seules les opérations DÉJÀ en base comptent, et chacune n'écarte qu'UNE ligne du fichier : deux lignes identiques d'un même
    relevé (deux retraits de 5 000 le même jour) sont deux vraies opérations, et réimporter le fichier ne double toujours rien.
    Renvoie une fonction « cette ligne est-elle déjà là ? », à appeler une fois par ligne. */
function duplicateMatcher(existingTransactions) {
  const keyOf = (t) => JSON.stringify([t.walletId, t.targetWalletId || '', t.date, t.type, Math.round((t.amount || 0) * 100), t.note || '']);
  const left = new Map();
  for (const t of existingTransactions) left.set(keyOf(t), (left.get(keyOf(t)) || 0) + 1);
  return (candidate) => {
    const key = keyOf(candidate);
    const count = left.get(key) || 0;
    if (count) left.set(key, count - 1);
    return count > 0;
  };
}

/** Importe des lignes déjà parsées au format Djignan (Date;Type;Portefeuille;...). Crée les portefeuilles/catégories manquants.
    Retourne { imported, skipped } — skipped compte les lignes ignorées car déjà présentes. */
export async function importDjignanCsvRows(rows) {
  const wallets = await dbGetAll(STORES.WALLETS);
  const categories = await dbGetAll(STORES.CATEGORIES);
  const isDuplicate = duplicateMatcher(await dbGetAll(STORES.TRANSACTIONS));
  // Ce que l'import CRÉE (portefeuilles, catégories, transactions) est écrit à la fin en UN SEUL lot atomique (dbWriteBatch) : avant, chaque transaction
  // s'écrivait seule et les portefeuilles/catégories créés par l'import en dernier — un import interrompu (quota plein, onglet tué) laissait des
  // transactions rattachées à un portefeuille jamais écrit, invisibles. Maintenant tout ou rien, et bien plus rapide (une transaction IndexedDB).
  const newWallets = [], newCategories = [], newTransactions = [];

  function findOrCreateWallet(name, currency) {
    if (!name) return null;
    let w = wallets.find((x) => x.name.toLowerCase() === name.toLowerCase());
    if (!w) {
      // Même contrainte que readCurrencyValue() (utils.js) applique à la saisie normale (3
      // caractères max, majuscules) : un CSV importé ne passe pas par ce chemin, donc sans borne
      // ici une colonne devise malveillante/corrompue atterrirait telle quelle dans wallet.currency.
      const safeCurrency = (currency || 'EUR').toString().toUpperCase().slice(0, 3) || 'EUR';
      w = { id: uuid(), name, type: 'bank', currency: safeCurrency, initialBalance: 0, archived: false, createdAt: new Date().toISOString() };
      wallets.push(w); newWallets.push(w);
    }
    return w;
  }
  function findOrCreateCategory(name, type) {
    if (!name || type === 'transfer') return null;
    let c = categories.find((x) => x.type === type && x.name.toLowerCase() === name.toLowerCase());
    if (!c) {
      c = { id: uuid(), name, type, parentId: null, createdAt: new Date().toISOString() };
      categories.push(c); newCategories.push(c);
    }
    return c;
  }

  const findWallet = (name) => (name ? wallets.find((x) => x.name.toLowerCase() === name.toLowerCase()) : null);
  const currencyCode = (value) => (value || '').toString().trim().toUpperCase().slice(0, 3) || null;
  // Devise de chaque portefeuille d'après les lignes où il est le portefeuille de DÉPART (colonne « Devise ») : sert à créer un portefeuille d'arrivée
  // inconnu quand le fichier n'a pas de colonne « Devise reçue » (exports précédents).
  const fileCurrencies = new Map();
  for (const cols of rows) {
    const name = (cols[2] || '').toLowerCase();
    const code = currencyCode(cols[6]);
    if (name && code && !fileCurrencies.has(name)) fileCurrencies.set(name, code);
  }
  let skipped = 0, invalid = 0;
  for (const cols of rows) {
    const [date, type, walletName, targetWalletName, categoryName, amountStr, currency, note, reconciledStr, receivedStr, receivedCurrencyStr] = cols;
    if (!['income', 'expense', 'transfer'].includes(type)) { invalid++; continue; }
    // Même exigences que la saisie normale : vraie date, montant strictement positif et raisonnable.
    const cleanDate = parseFlexibleDate(date);
    const cleanAmount = safeNumber(parseFloat(amountStr));
    if (!cleanDate || !(cleanAmount > 0 && cleanAmount < MAX_IMPORTED_AMOUNT)) { invalid++; continue; }
    // La colonne « Devise » ne doit jamais contredire un portefeuille qui existe déjà (le montant serait lu dans une autre devise), et un déplacement
    // ne peut pas relier deux devises (le même montant brut est appliqué aux deux portefeuilles : l'argent serait créé — le formulaire classique l'interdit
    // aussi). Vérifié AVANT de créer quoi que ce soit, pour qu'une ligne refusée ne laisse pas un portefeuille vide derrière elle. Devise vide = celle du portefeuille.
    const rowCurrency = currencyCode(currency);
    const knownWallet = findWallet(walletName);
    const knownTarget = type === 'transfer' ? findWallet(targetWalletName) : null;
    // Exception : un virement entre deux devises qui porte son « Montant reçu » (dernière colonne de l'export) est une vraie opération, pas de l'argent créé.
    const receivedAmount = type === 'transfer' ? safeNumber(parseFloat(receivedStr)) : 0;
    const hasReceived = receivedAmount > 0 && receivedAmount < MAX_IMPORTED_AMOUNT;
    if (rowCurrency && ((knownWallet && knownWallet.currency !== rowCurrency) || (knownTarget && !hasReceived && knownTarget.currency !== rowCurrency))) { invalid++; continue; }
    if (knownWallet && knownTarget && knownWallet.currency !== knownTarget.currency && !hasReceived) { invalid++; continue; }
    // Devise du portefeuille d'arrivée : celle de la colonne « Devise reçue », sinon celle que le fichier lui connaît. Avec un montant reçu mais aucune
    // des deux, on ne devine pas (le portefeuille serait créé dans la devise de départ et recevrait le montant envoyé) : la ligne est refusée.
    const receivedCurrency = hasReceived ? currencyCode(receivedCurrencyStr) : null;
    if (knownTarget && receivedCurrency && knownTarget.currency !== receivedCurrency) { invalid++; continue; }
    const targetCurrency = hasReceived
      ? knownTarget?.currency || receivedCurrency || fileCurrencies.get((targetWalletName || '').toLowerCase()) || null
      : currency;
    if (hasReceived && !targetCurrency) { invalid++; continue; }
    const wallet = findOrCreateWallet(walletName, currency);
    if (!wallet) { invalid++; continue; }
    const targetWallet = type === 'transfer' ? findOrCreateWallet(targetWalletName, targetCurrency) : null;
    if (type === 'transfer' && (!targetWallet || targetWallet.id === wallet.id)) { invalid++; continue; }
    const category = findOrCreateCategory(categoryName, type);
    const tx = {
      id: uuid(), type, walletId: wallet.id, targetWalletId: targetWallet?.id || null,
      categoryId: category?.id || null, amount: cleanAmount, date: cleanDate,
      ...(hasReceived && targetWallet && targetWallet.currency !== wallet.currency ? { targetAmount: receivedAmount } : {}),
      // Accepte "oui" (FR) et "yes" (EN, tr('Oui') en mode anglais) : un CSV exporté par cette app
      // dans l'une ou l'autre langue doit se réimporter correctement, voir GEOFINANCE_CSV_HEADER_FR
      // ci-dessus pour le même principe appliqué à l'en-tête.
      // L'export met une apostrophe devant une note qui commence par = + - @ (csvEscape, contre l'injection de formule) : on la retire ici, sinon la note
      // d'un réimport n'est plus celle de l'original (apostrophe affichée) et la détection de doublons ne reconnaît plus la ligne.
      note: (note || '').replace(/^'(?=[=+\-@\t\r])/, ''), reconciled: ['oui', 'yes'].includes((reconciledStr || '').toLowerCase()),
      createdAt: new Date().toISOString(),
    };
    if (isDuplicate(tx)) { skipped++; continue; }
    newTransactions.push(tx);
  }
  await dbWriteBatch([
    ...newWallets.map((value) => ({ store: STORES.WALLETS, type: 'put', value })),
    ...newCategories.map((value) => ({ store: STORES.CATEGORIES, type: 'put', value })),
    ...newTransactions.map((value) => ({ store: STORES.TRANSACTIONS, type: 'add', value })),
  ]);
  notifyDataChanged('all');
  return { imported: newTransactions.length, skipped, invalid };
}

/** Plafond d'un montant importé : au-delà c'est une erreur de colonne ou un fichier forgé (un seul
    "99999999999999999999" suffirait à écraser tout le patrimoine affiché). */
const MAX_IMPORTED_AMOUNT = 1e12;

/** Lit un montant de relevé (« 1 500 », « 25 000 F », « 2.500,75 », « 2,500.75 », « 15.000 »…). 0 = illisible (ligne invalide chez les appelants).
    Règles, du plus sûr au plus douteux :
    - les DEUX séparateurs (« 1.234,56 », « 1,234.56 ») : le dernier est la décimale ;
    - UN SEUL séparateur répété (« 1.234.567 », « 1,234,567 ») : séparateur de milliers (jamais une décimale) ; des groupes qui ne font pas 3 chiffres → illisible ;
    - UN seul séparateur suivi d'EXACTEMENT 3 chiffres, avec 1 à 3 chiffres sans zéro initial devant (« 15.000 », « 1,234 ») : ambigu. Pour une devise SANS
      décimales (`zeroDecimal` : F CFA…) ce ne peut être que des milliers (« 15.000 » = 15 000 F, pas 15 F : c'était une erreur ×1000 silencieuse) ; pour une devise
      à décimales on garde la lecture décimale d'avant et on le SIGNALE (`context.ambiguous` est incrémenté) ;
    - sinon (1, 2 ou plus de 3 chiffres après) : décimale.
    Quand l'utilisateur a CHOISI le format (`context.decimal` = ',' ou '.'), plus rien n'est deviné : ce signe est la décimale, l'autre
    sépare les milliers (par groupes de 3 chiffres, sinon le montant est refusé). */
export function parseFlexibleNumber(raw, context = {}) {
  if (raw == null) return 0;
  // Notation scientifique ("1e999") : une fois les lettres retirées elle se lirait comme un autre
  // nombre ("1999") — mieux vaut la refuser (0 = ligne invalide chez les appelants).
  if (/\d[eE][+\-]?\d/.test(String(raw))) return 0;
  let s = String(raw).trim().replace(/[^\d,.\-]/g, '');
  if (!s) return 0;
  if (context.decimal) return parseChosenFormat(s, context.decimal);
  const commas = (s.match(/,/g) || []).length;
  const dots = (s.match(/\./g) || []).length;
  if (commas && dots) {
    s = s.lastIndexOf(',') > s.lastIndexOf('.') ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  } else if (commas + dots > 1) {
    // Un seul séparateur, répété : des milliers. Chaque groupe après le premier doit faire 3 chiffres, sinon on ne devine pas.
    const groups = s.replace('-', '').split(/[,.]/);
    if (!groups.slice(1).every((g) => /^\d{3}$/.test(g)) || !/^\d{1,3}$/.test(groups[0])) return 0;
    s = s.replace(/[,.]/g, '');
  } else if (commas + dots === 1) {
    const sep = commas ? ',' : '.';
    const [whole, fraction] = s.replace('-', '').split(sep);
    const looksLikeThousands = /^[1-9]\d{0,2}$/.test(whole) && /^\d{3}$/.test(fraction);
    if (looksLikeThousands && context.zeroDecimal) s = s.replace(sep, '');
    else {
      if (looksLikeThousands && context.ambiguous !== undefined) context.ambiguous++;
      s = s.replace(sep, '.');
    }
  }
  const n = parseFloat(s);
  return Number.isFinite(n) && Math.abs(n) < MAX_IMPORTED_AMOUNT ? n : 0;
}

function parseChosenFormat(s, decimal) {
  const group = decimal === ',' ? '.' : ',';
  const parts = s.replace('-', '').split(decimal);
  if (parts.length > 2 || parts[1]?.includes(group)) return 0;
  const groups = parts[0].split(group);
  if (groups.length > 1 && !(/^\d{1,3}$/.test(groups[0]) && groups.slice(1).every((g) => /^\d{3}$/.test(g)))) return 0;
  const n = parseFloat(`${s.startsWith('-') ? '-' : ''}${groups.join('')}.${parts[1] ?? ''}`);
  return Number.isFinite(n) && Math.abs(n) < MAX_IMPORTED_AMOUNT ? n : 0;
}

/** Vraie date du calendrier (le 31 février ou un 13e mois ne sont pas des dates). */
function isRealCalendarDate(y, m, d) {
  if (y < 1900 || y > 2200 || m < 1 || m > 12 || d < 1) return false;
  return d <= new Date(y, m, 0).getDate();
}

const SLASHED_DATE = /^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{4})$/;

/** Accepte YYYY-MM-DD, ou JJ/MM/AAAA (avec /, . ou - comme séparateur) — format usuel des relevés bancaires européens —,
    ou MM/JJ/AAAA quand `order` vaut 'mdy' (voir detectDateOrder). */
export function parseFlexibleDate(raw, order = 'dmy') {
  if (!raw) return null;
  const s = raw.trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return isRealCalendarDate(+m[1], +m[2], +m[3]) ? `${m[1]}-${m[2]}-${m[3]}` : null;
  m = s.match(SLASHED_DATE);
  if (!m) return null;
  const [day, month] = order === 'mdy' ? [m[2], m[1]] : [m[1], m[2]];
  return isRealCalendarDate(+m[3], +month, +day) ? `${m[3]}-${month.padStart(2, '0')}-${day.padStart(2, '0')}` : null;
}

/** Devine l'ordre jour/mois d'une colonne entière : un nombre au-dessus de 12 ne peut être qu'un jour.
    `certain` : le fichier tranche tout seul ; `conflict` : il contient des preuves des deux ordres. Dans le doute, JJ/MM/AAAA. */
export function detectDateOrder(values) {
  let dmy = false, mdy = false;
  for (const value of values) {
    const m = String(value || '').trim().match(SLASHED_DATE);
    if (!m) continue;
    if (+m[1] > 12 && +m[2] <= 12) dmy = true;
    if (+m[2] > 12 && +m[1] <= 12) mdy = true;
  }
  return { order: mdy && !dmy ? 'mdy' : 'dmy', certain: dmy !== mdy, conflict: dmy && mdy };
}

/** Importe des lignes de relevé bancaire générique selon un mapping de colonnes choisi par
    l'utilisateur. mapping: { walletId, dateCol, noteCol, amountMode: 'single'|'debitCredit',
    amountCol, invertSign, debitCol, creditCol, dateOrder: 'dmy'|'mdy' (deviné sur la colonne si absent),
    decimal: ',' ou '.' quand le format des nombres est choisi (deviné ligne par ligne si absent) }. La catégorie est devinée via guessCategoryId()
    (ledger.js — règles explicites de Budgets > Règles puis ressemblance avec des transactions
    déjà catégorisées, partagé avec la Saisie express), sinon laissée vide.
    Retourne { imported, skipped, invalid } — skipped compte les lignes ignorées car déjà
    présentes (même portefeuille, date, montant et type — cas d'un relevé réimporté sur une
    période qui chevauche un import précédent) ; invalid compte les lignes dont la date ou le
    montant n'a pas pu être lu (colonne vide, format inattendu…) — avant ce compteur, ces lignes
    disparaissaient silencieusement sans que l'utilisateur sache qu'un relevé était mal mappé. */
export async function importGenericCsvRows(rows, mapping) {
  const wallets = await dbGetAll(STORES.WALLETS);
  const wallet = wallets.find((w) => w.id === mapping.walletId);
  if (!wallet) throw new Error(tr('Portefeuille introuvable.'));

  const allTransactions = await dbGetAll(STORES.TRANSACTIONS);
  const isDuplicate = duplicateMatcher(allTransactions);
  const dateOrder = mapping.dateOrder || detectDateOrder(rows.map((cols) => cols[mapping.dateCol])).order;
  const categorizationRules = await dbGetAll(STORES.CATEGORIZATION_RULES);

  // Une devise sans décimales (F CFA…) : « 15.000 » ne peut être que 15 000 ; une devise à décimales : le doute est compté et signalé (`ambiguous`).
  const numberContext = { zeroDecimal: ZERO_DECIMAL_CURRENCIES.has(wallet.currency), decimal: mapping.decimal || '', ambiguous: 0 };
  // Toutes les lignes lues sont écrites à la fin en UN SEUL lot atomique (voir importDjignanCsvRows) : tout ou rien, et bien plus rapide.
  const newTransactions = [];
  let skipped = 0, invalid = 0, ambiguous = 0;
  for (const cols of rows) {
    const date = parseFlexibleDate(cols[mapping.dateCol], dateOrder);
    if (!date) { invalid++; continue; }
    const note = mapping.noteCol != null ? (cols[mapping.noteCol] || '').trim().slice(0, 140) : '';
    const doubtBefore = numberContext.ambiguous;

    let amount, type;
    if (mapping.amountMode === 'debitCredit') {
      const debit = parseFlexibleNumber(cols[mapping.debitCol], numberContext);
      const credit = parseFlexibleNumber(cols[mapping.creditCol], numberContext);
      if (debit > 0) { amount = debit; type = 'expense'; }
      else if (credit > 0) { amount = credit; type = 'income'; }
      else { invalid++; continue; }
    } else {
      let raw = parseFlexibleNumber(cols[mapping.amountCol], numberContext);
      if (mapping.invertSign) raw = -raw;
      if (!raw) { invalid++; continue; }
      amount = Math.abs(raw);
      type = raw < 0 ? 'expense' : 'income';
    }

    const tx = {
      id: uuid(), type, walletId: wallet.id, targetWalletId: null,
      categoryId: null, amount, date, note,
      reconciled: false, createdAt: new Date().toISOString(),
    };
    if (isDuplicate(tx)) { skipped++; continue; } // avant de deviner la catégorie : une ligne ignorée ne coûte rien de plus
    // Règles et transactions lues UNE fois (avant : deux tables entières relues à chaque ligne) ; chaque ligne ajoutée apprend aux suivantes.
    tx.categoryId = guessCategoryFrom(note, type, categorizationRules, allTransactions);
    allTransactions.push(tx);
    newTransactions.push(tx);
    if (numberContext.ambiguous > doubtBefore) ambiguous++;
  }
  await dbWriteBatch(newTransactions.map((value) => ({ store: STORES.TRANSACTIONS, type: 'add', value })));
  notifyDataChanged('all');
  return { imported: newTransactions.length, skipped, invalid, ambiguous };
}

/* ---------- Sauvegarde automatique locale (File System Access API) ----------
   Optionnelle : l'utilisateur choisit un dossier une fois, Djignan y écrit
   ensuite un export JSON automatiquement au moment du rappel hebdomadaire,
   sans qu'il ait à cliquer sur "Exporter" à chaque fois. Uniquement supporté
   par les navigateurs basés Chromium sur ordinateur ; repli gracieux sinon
   sur le rappel manuel existant. */
export function isFileSystemAccessSupported() {
  return 'showDirectoryPicker' in window;
}

export async function chooseAutoBackupDirectory() {
  if (!isFileSystemAccessSupported()) throw new Error(tr("Votre navigateur ne permet pas cette fonctionnalité (Chrome/Edge sur ordinateur uniquement)."));
  const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
  await setSetting('autoBackupDirHandle', handle);
  await setSetting('autoBackupLastError', null); // nouveau dossier : l'ancienne erreur ne le concerne plus
  return handle;
}

export async function getAutoBackupDirectory() {
  return getSetting('autoBackupDirHandle', null);
}

export async function clearAutoBackupDirectory() {
  await setSetting('autoBackupDirHandle', null);
  await setSetting('autoBackupLastError', null);
}

/** Erreur « permission » propre à ce fichier (distingue un refus d'autorisation d'une erreur d'écriture). */
class AutoBackupPermissionError extends Error {}

/** Vérifie l'autorisation d'écrire dans le dossier. `requestPermission()` n'est tentée QUE si l'appel vient d'un geste de
    l'utilisateur (clic) : sans geste, le navigateur la refuse sans bruit — au démarrage on se contente de constater. */
async function ensureAutoBackupPermission(handle, { userGesture = false } = {}) {
  const opts = { mode: 'readwrite' };
  if ((await handle.queryPermission(opts)) === 'granted') return true;
  if (userGesture && (await handle.requestPermission(opts)) === 'granted') return true;
  return false;
}

/** Dernière erreur de la sauvegarde automatique dans un dossier : { message, at } ou null. Réglage propre à l'appareil
    (`autoBackupLastError`, DEVICE_LOCAL_SETTING_KEYS) : jamais exporté, et effacé dès qu'une sauvegarde réussit. */
export async function getAutoBackupLastError() {
  const e = await getSetting('autoBackupLastError', null);
  return e && typeof e.message === 'string' ? e : null;
}
async function setAutoBackupLastError(message) {
  await setSetting('autoBackupLastError', message ? { message, at: new Date().toISOString() } : null);
}
/** Raison lisible (traduite) d'un échec d'écriture dans le dossier. */
function describeAutoBackupError(err) {
  if (err instanceof AutoBackupPermissionError) return tr("l'autorisation d'écrire dans le dossier a expiré ou été retirée");
  switch (err?.name) {
    case 'NotFoundError': return tr('le dossier est introuvable (supprimé ou déplacé)');
    case 'NotAllowedError':
    case 'SecurityError': return tr("l'autorisation d'écrire dans le dossier a expiré ou été retirée");
    case 'QuotaExceededError': return tr('espace de stockage insuffisant');
    default: return err?.message || err?.name || tr('erreur inconnue');
  }
}

/** Écrit un export JSON dans le dossier de sauvegarde automatique choisi, si configuré et
    autorisé. Retourne true si l'écriture a réussi (auquel cas lastBackupAt est mis à jour et l'erreur mémorisée effacée).
    En cas d'échec, la raison est mémorisée (getAutoBackupLastError) pour être affichée dans Paramètres et dans le rappel.
    `userGesture: true` seulement depuis un clic (bouton « Réautoriser le dossier ») : seul cas où l'autorisation peut être redemandée. */
export async function runAutoBackupIfConfigured({ userGesture = false } = {}) {
  const handle = await getAutoBackupDirectory();
  if (!handle) return false;
  try {
    if (!(await ensureAutoBackupPermission(handle, { userGesture }))) throw new AutoBackupPermissionError();
    const data = await exportAllData();
    await serializeReceiptsForExport(data);
    const fileHandle = await handle.getFileHandle(`djignan-backup-${todayISO()}.json`, { create: true });
    const writable = await fileHandle.createWritable();
    await writable.write(JSON.stringify(data, null, 2));
    await writable.close();
    await markBackupDone();
    await setAutoBackupLastError(null);
    return true;
  } catch (err) {
    console.warn('[backup] Sauvegarde automatique échouée :', err);
    try { await setAutoBackupLastError(describeAutoBackupError(err)); } catch { /* mémorisation impossible : on ne masque pas l'échec d'origine */ }
    return false;
  }
}

/** Bouton « Réautoriser le dossier » : à appeler directement depuis un clic. Redemande l'autorisation puis relance une sauvegarde
    (ce qui prouve que le dossier fonctionne et efface l'erreur). Renvoie true si la sauvegarde a réussi. */
export async function reauthorizeAutoBackupDirectory() {
  return runAutoBackupIfConfigured({ userGesture: true });
}

/* ---------- Rappel hebdomadaire ----------
   "Plus tard" ne peut pas être utilisé indéfiniment : au-delà de 3 reports consécutifs, le
   rappel passe en mode "urgent" (bouton "Plus tard" retiré, ne reste que "Exporter maintenant"
   ou fermer). Fermer sans exporter en mode urgent NE pose PAS de nouveau snooze, donc le rappel
   réapparaîtra au prochain déverrouillage — c'est volontaire : au-delà de 3 reports, on considère
   que le rappel poli n'a pas fonctionné et qu'il faut relancer l'utilisateur à chaque session
   jusqu'à ce qu'il exporte réellement (voir markBackupDone() qui remet le compteur à 0). */
const BACKUP_SNOOZE_LIMIT = 3;

export async function checkWeeklyBackupReminder() {
  const last = await getSetting('lastBackupAt');
  const snoozedUntil = await getSetting('backupSnoozedUntil');
  const snoozeCount = await getSetting('backupSnoozeCount', 0);
  const now = Date.now();
  // > (pas >=) : "au-delà de 3 reports" doit laisser le 3e report lui-même bénéficier de son répit
  // de 24h. Avec >=, le clic "Plus tard" qui fait passer snoozeCount à 3 se voyait immédiatement
  // annulé : urgent devenait vrai avant même que le délai qu'il venait de poser ait eu la moindre
  // chance de s'écouler, donc la modale (en mode urgent, sans bouton "Plus tard") réapparaissait
  // au tout prochain démarrage au lieu d'attendre les 24h.
  const urgent = snoozeCount > BACKUP_SNOOZE_LIMIT;
  if (!urgent && snoozedUntil && now < new Date(snoozedUntil).getTime()) return;
  const lastMs = last ? new Date(last).getTime() : 0;
  const sevenDaysMs = 7 * 24 * 3600 * 1000;
  if (now - lastMs < sevenDaysMs) return;
  // Rien à sauvegarder (tout premier lancement : l'assistant de configuration est encore ouvert) :
  // le rappel s'empilait par-dessus l'assistant en réclamant l'export d'une base vide.
  if (!(await dbGetAll(STORES.WALLETS)).length && !(await dbGetAll(STORES.TRANSACTIONS)).length) return;

  if (await runAutoBackupIfConfigured()) { showToast(tr('Sauvegarde automatique effectuée.')); return; }

  showBackupReminderModal(urgent, await getAutoBackupLastError());
}

export function showBackupReminderModal(urgent = false, autoError = null) {
  document.querySelectorAll('#modal-root .modal-backdrop[data-modal="backup-reminder"]').forEach((el) => el.remove());
  const tpl = document.getElementById('tpl-modal-backup-reminder');
  const root = document.getElementById('modal-root');
  root.appendChild(tpl.content.cloneNode(true));
  // Le contenu d'un <template> n'est pas dans le document tant qu'il n'est pas cloné — les
  // attributs data-i18n dessus n'ont donc jamais été traduits par le passage unique
  // d'applyStaticTranslations() au démarrage (app.js). On le relance ici, sur le clone qui vient
  // d'être inséré dans le vrai document — même pattern que openQuickAdd() (transactions.js).
  applyStaticTranslations();
  const backdrop = root.querySelector('.modal-backdrop[data-modal="backup-reminder"]');

  if (urgent) {
    backdrop.querySelector('#backup-title').textContent = tr('Sauvegarde en retard');
    backdrop.querySelector('.modal-body > p').textContent = tr("Vous avez repoussé ce rappel plusieurs fois. Vos données ne vivent que sur cet appareil : sans export, un changement de téléphone, une réinstallation ou un nettoyage du cache les effacerait définitivement. Exportez-les maintenant.");
    backdrop.querySelector('#backup-later-btn').remove();
  }

  // Un dossier de sauvegarde automatique est configuré mais n'a pas pu être écrit : on le dit (avec la raison) au lieu de
  // laisser croire qu'il protège encore l'utilisateur, et on propose de réautoriser (clic = geste exigé par le navigateur).
  if (autoError?.message) {
    const box = document.createElement('div');
    box.id = 'backup-auto-error';
    box.setAttribute('role', 'alert');
    box.style.cssText = 'margin:0 0 12px;padding:10px 12px;border-radius:8px;border:1px solid var(--neg);';
    box.innerHTML = `
      <p class="fs-13 c-neg" style="margin:0 0 8px;">${escapeHtml(tr("La sauvegarde automatique n'a pas pu écrire : {reason}", { reason: autoError.message }))}</p>
      <button type="button" class="btn btn-ghost" id="backup-auto-reauth-btn">${escapeHtml(tr('Réautoriser le dossier'))}</button>`;
    backdrop.querySelector('.modal-body > p').insertAdjacentElement('afterend', box);
    box.querySelector('#backup-auto-reauth-btn').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      let ok = false;
      try { ok = await reauthorizeAutoBackupDirectory(); } catch { ok = false; }
      if (ok) {
        showToast(tr('Sauvegarde automatique effectuée.'));
        close();
      } else {
        btn.disabled = false;
        const again = await getAutoBackupLastError();
        box.querySelector('p').textContent = tr("La sauvegarde automatique n'a pas pu écrire : {reason}", { reason: again?.message || tr('erreur inconnue') });
      }
    });
  }

  let untrackEscape = () => {};
  function close() { backdrop.remove(); untrackEscape(); }
  backdrop.addEventListener('click', (e) => { if (e.target === backdrop) close(); });
  backdrop.querySelector('.modal-close').addEventListener('click', close);
  untrackEscape = trackEscapableModal(backdrop, close); // Échap ne ferme que la fenêtre du dessus (pile partagée avec openModal)

  backdrop.querySelector('#backup-later-btn')?.addEventListener('click', async () => {
    await setSetting('backupSnoozedUntil', new Date(Date.now() + 24 * 3600 * 1000).toISOString());
    await setSetting('backupSnoozeCount', (await getSetting('backupSnoozeCount', 0)) + 1);
    close();
  });

  backdrop.querySelector('#backup-export-btn').addEventListener('click', () => {
    const body = backdrop.querySelector('.modal-body');
    body.innerHTML = `
      <form id="encrypted-export-form">
        <p style="margin:0 0 12px;" class="fs-13 c-muted">${tr("Choisissez un mot de passe pour chiffrer votre sauvegarde avant de l'envoyer vers votre stockage distant (Drive, etc.). Conservez-le précieusement : sans lui, la sauvegarde ne pourra pas être restaurée.")}</p>
        <div class="form-row"><label>${tr('Mot de passe')}</label><input type="password" name="passphrase" required minlength="6" autofocus></div>
        <div class="form-row"><label>${tr('Confirmer le mot de passe')}</label><input type="password" name="passphraseConfirm" required minlength="6"></div>
        <button type="submit" class="btn btn-primary btn-block">${tr('Chiffrer et exporter')}</button>
      </form>`;
    body.querySelector('#encrypted-export-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      if (fd.get('passphrase') !== fd.get('passphraseConfirm')) { showToast(tr('Les mots de passe ne correspondent pas.')); return; }
      try {
        await exportEncryptedBackup(fd.get('passphrase'));
      } catch (err) { // relecture de contrôle échouée : on le dit, le fichier n'a pas été proposé
        showToast(err.message || tr('Erreur lors de la sauvegarde chiffrée.'), { duration: 9000 });
        return;
      }
      showToast(tr('Sauvegarde chiffrée exportée.'));
      close();
    });
  });
}
