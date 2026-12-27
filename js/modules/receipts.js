/* ==========================================================================
   Djignan Financial System — Écran « Mes reçus »
   Toutes les photos et factures PDF jointes aux opérations, au même endroit.
   Un achat divisé n'apparaît qu'une fois, avec son total.
   ========================================================================== */

import { STORES, dbGet } from '../db.js';
import { getEnrichedTransactions } from '../ledger.js';
import { formatCurrency, formatDate, formatMonthLabel, escapeHtml, safeNumber } from '../utils.js';
import { receiptsOf, isPdf, openReceiptViewer, receiptSizeLabel } from '../receipts.js';
import { openQuickAdd } from './transactions.js';
import { t } from '../i18n.js';

const PAGE = 24; // chaque vignette charge sa photo en mémoire : on en montre peu à la fois

let entries = [];
let month = '';
let query = '';
let shown = PAGE;
let thumbUrls = [];

const fold = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/** Une entrée par achat ayant au moins un justificatif, la plus récente d'abord. Pure. */
export function buildReceiptEntries(transactions) {
  const groups = new Map();
  for (const tx of transactions) {
    const key = tx.splitGroupId || tx.id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(tx);
  }
  const list = [];
  for (const rows of groups.values()) {
    const holder = rows.find((row) => receiptsOf(row).length);
    if (!holder) continue;
    list.push({
      tx: holder,
      receipts: receiptsOf(holder),
      amount: rows.reduce((sum, row) => sum + safeNumber(row.amount), 0),
      split: rows.length > 1,
    });
  }
  return list.sort((a, b) => String(b.tx.date).localeCompare(String(a.tx.date))
    || String(b.tx.createdAt || '').localeCompare(String(a.tx.createdAt || '')));
}

/** Filtre par mois (« AAAA-MM ») et par texte : note, catégorie, portefeuille, étiquettes, montant. Pure. */
export function filterReceiptEntries(list, { month: wanted = '', query: text = '' } = {}) {
  const needle = fold(text).trim();
  return list.filter((e) => (!wanted || String(e.tx.date).startsWith(wanted))
    && (!needle || fold([e.tx.note, e.tx.category?.name, e.tx.wallet?.name, ...(e.tx.tags || []), e.amount].join(' ')).includes(needle)));
}

const titleOf = (e) => e.tx.note || e.tx.category?.name || (e.tx.type === 'transfer' ? t('Transfert') : t('Sans catégorie'));

function cardHtml(entry, index) {
  const first = entry.receipts[0];
  let thumb = `<span class="receipt-card-pdf">PDF<small>${escapeHtml(receiptSizeLabel(first))}</small></span>`;
  if (!isPdf(first)) {
    thumbUrls.push(URL.createObjectURL(first));
    thumb = `<img src="${thumbUrls[thumbUrls.length - 1]}" alt="" loading="lazy">`;
  }
  return `
    <div class="receipt-card">
      <button type="button" class="receipt-card-thumb" data-receipt-view="${index}" aria-label="${escapeHtml(t('Voir le justificatif'))} : ${escapeHtml(titleOf(entry))}">
        ${thumb}${entry.receipts.length > 1 ? `<span class="receipt-card-count">${entry.receipts.length}</span>` : ''}
      </button>
      <div class="receipt-card-body">
        <div class="fw-600 receipt-card-title">${escapeHtml(titleOf(entry))}</div>
        <div class="amount">${formatCurrency(entry.amount, entry.tx.wallet?.currency || 'EUR')}</div>
        <div class="fs-12 c-muted">${formatDate(entry.tx.date)}${entry.split ? ` · ${escapeHtml(t('Scindée'))}` : ''}</div>
        <button type="button" class="link-btn fs-12" data-receipt-open="${index}">${escapeHtml(t("Ouvrir l'opération"))}</button>
      </div>
    </div>`;
}

function renderGrid() {
  const grid = document.getElementById('receipts-grid');
  if (!grid) return;
  thumbUrls.forEach((url) => URL.revokeObjectURL(url));
  thumbUrls = [];
  const list = filterReceiptEntries(entries, { month, query });
  if (!list.length) {
    grid.innerHTML = `<div class="empty-state">${escapeHtml(entries.length ? t('Aucun reçu ne correspond.') : t('Aucun reçu. Joignez une photo ou un PDF en notant une dépense : vous les retrouverez tous ici.'))}</div>`;
    return;
  }
  grid.innerHTML = `<div class="receipt-grid">${list.slice(0, shown).map((entry) => cardHtml(entry, entries.indexOf(entry))).join('')}</div>
    ${list.length > shown ? `<button type="button" class="btn btn-ghost mt-10" data-receipt-more>${escapeHtml(t('Voir plus ({count})', { count: list.length - shown }))}</button>` : ''}`;
}

export async function renderReceipts() {
  const root = document.getElementById('receipts-content');
  if (!root) return;
  entries = buildReceiptEntries(await getEnrichedTransactions());
  const months = [...new Set(entries.map((e) => String(e.tx.date).slice(0, 7)))];
  if (month && !months.includes(month)) month = '';
  root.innerHTML = `
    <div class="filters-bar">
      <select id="receipts-month" aria-label="${escapeHtml(t('Mois'))}">
        <option value="">${escapeHtml(t('Tous les mois'))}</option>
        ${months.map((m) => `<option value="${escapeHtml(m)}" ${m === month ? 'selected' : ''}>${escapeHtml(formatMonthLabel(m))}</option>`).join('')}
      </select>
      <input type="search" id="receipts-query" value="${escapeHtml(query)}" placeholder="${escapeHtml(t('Note, catégorie, montant…'))}" aria-label="${escapeHtml(t('Rechercher dans les reçus'))}">
    </div>
    <div id="receipts-grid"></div>`;
  renderGrid();
}

export function initReceiptsModule() {
  const root = document.getElementById('receipts-content');
  if (!root) return;
  root.addEventListener('input', (e) => {
    if (e.target.id !== 'receipts-query') return;
    query = e.target.value;
    shown = PAGE;
    renderGrid();
  });
  root.addEventListener('change', (e) => {
    if (e.target.id !== 'receipts-month') return;
    month = e.target.value;
    shown = PAGE;
    renderGrid();
  });
  root.addEventListener('click', async (e) => {
    if (e.target.closest('[data-receipt-more]')) { shown += PAGE; renderGrid(); return; }
    const view = e.target.closest('[data-receipt-view]');
    if (view) {
      const entry = entries[Number(view.dataset.receiptView)];
      if (entry) openReceiptViewer(entry.receipts, { title: titleOf(entry) });
      return;
    }
    const open = e.target.closest('[data-receipt-open]');
    if (!open) return;
    const entry = entries[Number(open.dataset.receiptOpen)];
    // Relu en base : l'entrée affichée porte des champs ajoutés (portefeuille, catégorie) qui ne doivent pas être enregistrés.
    const record = entry && await dbGet(STORES.TRANSACTIONS, entry.tx.id);
    if (record) openQuickAdd({ editTransaction: record });
  });
}
