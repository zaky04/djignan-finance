/* ==========================================================================
   Djignan Financial System — Favoris (modèles de saisie à un geste)
   Un favori = une dépense/recette qu'on refait souvent (le taxi du matin, le pain, le forfait…) :
   type, portefeuille, catégorie, libellé et, si fixe, le montant. Stockés dans les réglages
   (clé « quickTemplates ») : aucun nouveau store IndexedDB, et ils suivent donc les sauvegardes.

   Deux usages (UI dans transactions.js et dashboard.js) :
   - Saisie express : un favori pré-remplit le formulaire ;
   - Tableau de bord : un favori AVEC montant s'enregistre en un seul toucher (annulable).

   « Suggestions » : opérations répétées trouvées dans l'historique, proposées sans configuration.
   ========================================================================== */

import { STORES, dbGetAll, dbAdd, dbDelete, dbWriteBatch, getSetting, setSetting, logAudit } from './db.js';
import { isDailyWallet, isInvestmentMovementExcluded, isExceptionalExpense, markExceptionalTransactions } from './ledger.js';
import { uuid, todayISO, safeNumber, localISODate } from './utils.js';

const KEY = 'quickTemplates';
const MAX_TEMPLATES = 12;

export async function getTemplates() {
  const list = await getSetting(KEY, []);
  return Array.isArray(list) ? list.filter((x) => x && typeof x === 'object' && x.id) : [];
}

function sameShape(a, b) {
  return a.type === b.type && a.walletId === b.walletId && (a.categoryId || '') === (b.categoryId || '')
    && (a.note || '').trim().toLowerCase() === (b.note || '').trim().toLowerCase();
}

/** Ajoute un favori (ou met à jour le montant/libellé du même favori s'il existe déjà).
    Renvoie `{ template, created }`, ou `null` si la liste est pleine. */
export async function addTemplate({ type, walletId, categoryId, amount, note, label }) {
  const list = await getTemplates();
  const candidate = {
    id: uuid(), type, walletId, categoryId: categoryId || null,
    amount: amount > 0 ? safeNumber(amount) : null,
    note: (note || '').trim().slice(0, 140),
    label: ((label || note || '').trim() || '—').slice(0, 40),
  };
  const existing = list.find((x) => sameShape(x, candidate));
  if (existing) {
    existing.amount = candidate.amount;
    existing.label = candidate.label;
    await setSetting(KEY, list);
    return { template: existing, created: false };
  }
  if (list.length >= MAX_TEMPLATES) return null;
  list.push(candidate);
  await setSetting(KEY, list);
  return { template: candidate, created: true };
}

export async function removeTemplate(id) {
  await setSetting(KEY, (await getTemplates()).filter((x) => x.id !== id));
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Opérations répétées (≥ 3 fois en 120 jours, même libellé/catégorie/portefeuille), classées par
    fréquence. Montant proposé = médiane (insensible à une valeur aberrante). Exclut ce qui est déjà
    un favori. */
export async function computeFrequentSuggestions({ limit = 4, today = new Date() } = {}) {
  const [transactions, wallets, categories, templates] = await Promise.all([
    dbGetAll(STORES.TRANSACTIONS), dbGetAll(STORES.WALLETS), dbGetAll(STORES.CATEGORIES), getTemplates(),
  ]);
  markExceptionalTransactions(transactions, categories);
  const usable = new Set(wallets.filter(isDailyWallet).map((w) => w.id));
  const categoryName = new Map(categories.map((c) => [c.id, c.name]));
  const since = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 120);
  const sinceIso = localISODate(since);
  const groups = new Map();
  for (const tx of transactions) {
    if ((tx.type !== 'expense' && tx.type !== 'income') || tx.debtId || isInvestmentMovementExcluded(tx) || isExceptionalExpense(tx)) continue;
    if (!tx.note || !tx.note.trim() || !usable.has(tx.walletId) || !(tx.amount > 0) || (tx.date || '') < sinceIso) continue;
    const key = [tx.type, tx.walletId, tx.categoryId || '', tx.note.trim().toLowerCase()].join('|');
    const g = groups.get(key) || { type: tx.type, walletId: tx.walletId, categoryId: tx.categoryId || null, note: tx.note.trim(), amounts: [] };
    g.amounts.push(tx.amount);
    groups.set(key, g);
  }
  return [...groups.values()]
    .filter((g) => g.amounts.length >= 3)
    .map((g) => ({
      id: `suggestion-${uuid()}`, suggestion: true, type: g.type, walletId: g.walletId, categoryId: g.categoryId,
      note: g.note, label: (g.note || categoryName.get(g.categoryId) || '—').slice(0, 40),
      amount: median(g.amounts), count: g.amounts.length,
    }))
    .filter((s) => !templates.some((x) => sameShape(x, s)))
    .sort((a, b) => b.count - a.count)
    .slice(0, limit);
}

/** Date d'une saisie rapide : celle demandée si c'est un jour valide qui n'est pas dans le futur, sinon aujourd'hui. */
export function pastOrTodayISO(date) {
  const today = todayISO();
  return typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) && !Number.isNaN(new Date(date + 'T00:00:00').getTime()) && date <= today ? date : today;
}

/** Une opération identique existe-t-elle déjà ? Même portefeuille, même sens, même montant (au centime), même jour, même catégorie
    (et même portefeuille cible pour un déplacement). Renvoie la première trouvée, ou `null`. Pure : sert à prévenir d'une saisie en double
    (double toucher, SMS déjà noté à la main) AVANT d'enregistrer ; ce n'est jamais un blocage, l'utilisateur peut confirmer.
    `ignoreId` : l'opération en cours de modification, qui ne compte pas comme son propre doublon. */
export function findSimilarTransaction(candidate, transactions, ignoreId = null) {
  const cents = (n) => Math.round((Number(n) || 0) * 100);
  const wanted = cents(candidate.amount);
  if (!(wanted > 0)) return null;
  const isTransfer = candidate.type === 'transfer';
  return (transactions || []).find((x) =>
    x.id !== ignoreId
    && x.walletId === candidate.walletId
    && x.type === candidate.type
    && x.date === candidate.date
    && cents(x.amount) === wanted
    && (isTransfer ? (x.targetWalletId || null) === (candidate.targetWalletId || null) : (x.categoryId || null) === (candidate.categoryId || null))
  ) || null;
}

/** Même contrôle, en lisant les opérations en base (une seule lecture, au moment d'enregistrer). */
export async function findSimilarSavedTransaction(candidate, ignoreId = null) {
  return findSimilarTransaction(candidate, await dbGetAll(STORES.TRANSACTIONS), ignoreId);
}

/** Enregistre un favori / une saisie guidée comme transaction, en un geste. Renvoie l'enregistrement créé, ou `null` si le montant manque
    ou si un portefeuille n'existe plus. Dépense / recette : portefeuille COURANT seulement. Déplacement (`type: 'transfer'`) : deux
    portefeuilles non archivés, différents (l'épargne est permise : « mettre de côté » est un déplacement). Entre deux DEVISES, `template.targetAmount`
    (le montant reçu, dans la devise de l'arrivée) est obligatoire : sans lui, l'argent serait créé ou perdu (voir transferReceivedAmount, ledger.js). */
export async function recordTemplateNow(template) {
  if (!(template.amount > 0)) return null;
  const allWallets = await dbGetAll(STORES.WALLETS);
  const wallet = allWallets.find((w) => w.id === template.walletId);
  const isTransfer = template.type === 'transfer';
  let targetWalletId = null;
  let targetAmount = null;
  if (isTransfer) {
    const target = allWallets.find((w) => w.id === template.targetWalletId);
    if (!wallet || wallet.archived || !target || target.archived || target.id === wallet.id) return null;
    if (target.currency !== wallet.currency) {
      if (!(Number(template.targetAmount) > 0)) return null;
      targetAmount = Number(template.targetAmount);
    }
    targetWalletId = target.id;
  } else if (!wallet || !isDailyWallet(wallet)) return null;
  const record = {
    id: uuid(), type: template.type, walletId: template.walletId, targetWalletId,
    categoryId: template.categoryId || null, amount: template.amount, date: pastOrTodayISO(template.date),
    // Étiquettes facultatives (saisie guidée) : texte propre, sans doublon, dix au plus (comme le formulaire classique).
    note: template.note || '', tags: [...new Set((Array.isArray(template.tags) ? template.tags : []).filter((s) => typeof s === 'string').map((s) => s.trim().slice(0, 30)).filter(Boolean))].slice(0, 10),
    reconciled: false, createdAt: new Date().toISOString(),
  };
  if (targetAmount) record.targetAmount = targetAmount; // déplacement entre deux devises : le montant réellement reçu
  // Dépense exceptionnelle (hors suivi mensuel) : seulement si le choix diffère de celui de la catégorie (sinon la dépense suit sa catégorie).
  if (template.type === 'expense' && typeof template.exceptional === 'boolean') record.exceptional = template.exceptional;
  // Photo de justificatif facultative (saisie guidée) : déjà réduite par l'appelant, marquée comme telle (Paramètres > « Réduire les photos » ne la reproposera pas).
  if (template.receiptBlob instanceof Blob && template.receiptBlob.size > 0) { record.receiptBlob = template.receiptBlob; record.receiptOptimized = true; }
  await dbAdd(STORES.TRANSACTIONS, record);
  await logAudit({ entityType: 'transaction', entityId: record.id, action: 'create', after: record, note: template.auditNote || 'favori' }); // « favori » seulement pour un vrai favori (tableau de bord)
  return record;
}

/** Enregistre UN achat (ou une recette) réparti entre plusieurs catégories (saisie guidée « Diviser ») : une transaction par catégorie, liées par un même
    `splitGroupId` (comme le formulaire classique), écrites en UN SEUL lot atomique (jamais un achat à moitié enregistré). `rows` : `[{ categoryId, amount }]`,
    au moins deux lignes dont la somme est EXACTEMENT `template.amount` (au centime) ; sinon `null`. Dépense ou recette, portefeuille COURANT seulement.
    Étiquettes et note : sur chaque ligne ; la photo : sur la PREMIÈRE ligne seulement (pas une copie par ligne). L'exceptionnel suit la catégorie de chaque ligne.
    Renvoie les enregistrements créés, ou `null` ; on les annule avec undoRecordedSplit(). */
export async function recordSplitNow(template, rows) {
  if (template.type !== 'expense' && template.type !== 'income') return null;
  const cents = (n) => Math.round((Number(n) || 0) * 100);
  const lines = (Array.isArray(rows) ? rows : []).map((r) => ({ categoryId: r.categoryId || null, cents: cents(r.amount) })).filter((r) => r.cents > 0);
  if (lines.length < 2 || lines.reduce((s, r) => s + r.cents, 0) !== cents(template.amount)) return null;
  const wallet = (await dbGetAll(STORES.WALLETS)).find((w) => w.id === template.walletId);
  if (!wallet || !isDailyWallet(wallet)) return null;
  const splitGroupId = uuid();
  const date = pastOrTodayISO(template.date);
  const tags = [...new Set((Array.isArray(template.tags) ? template.tags : []).filter((s) => typeof s === 'string').map((s) => s.trim().slice(0, 30)).filter(Boolean))].slice(0, 10);
  const records = lines.map((r, i) => ({
    id: uuid(), type: template.type, walletId: template.walletId, targetWalletId: null,
    categoryId: r.categoryId, amount: r.cents / 100, date, note: template.note || '', tags: [...tags], reconciled: false, splitGroupId, createdAt: new Date().toISOString(),
    ...(i === 0 && template.receiptBlob instanceof Blob && template.receiptBlob.size > 0 ? { receiptBlob: template.receiptBlob, receiptOptimized: true } : {}),
  }));
  await dbWriteBatch(records.map((value) => ({ store: STORES.TRANSACTIONS, type: 'add', value })));
  for (const record of records) await logAudit({ entityType: 'transaction', entityId: record.id, action: 'create', after: record, note: template.auditNote || 'favori' });
  return records;
}

/** Annule un achat divisé créé par recordSplitNow() : toutes ses lignes d'un coup. */
export async function undoRecordedSplit(records, auditNote = 'favori (annulation)') {
  await dbWriteBatch(records.map((record) => ({ store: STORES.TRANSACTIONS, type: 'delete', value: record.id })));
  for (const record of records) await logAudit({ entityType: 'transaction', entityId: record.id, action: 'delete', before: record, note: auditNote });
}

/** Annule un enregistrement créé par recordTemplateNow(). */
export async function undoRecordedTemplate(record, auditNote = 'favori (annulation)') {
  await dbDelete(STORES.TRANSACTIONS, record.id);
  await logAudit({ entityType: 'transaction', entityId: record.id, action: 'delete', before: record, note: auditNote });
}
