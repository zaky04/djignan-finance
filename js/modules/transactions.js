/* ==========================================================================
   Djignan Financial System — Module Transactions
   Contient : la modale "Saisie express" (création + édition, réutilisée
   dans toute l'app), la liste filtrée des transactions, et le
   rapprochement bancaire ("check-in").
   ========================================================================== */

import { STORES, dbGet, dbGetAll, dbAdd, dbPut, dbDelete, dbWriteBatch, logAudit, getSetting, setSetting } from '../db.js';
import { openSmsImportModal, initSmsImport } from './sms-import.js';
import { isVoiceSupported, listenOnce, parseSpokenEntry } from '../voice-input.js';
import { getTemplates, addTemplate, removeTemplate, computeFrequentSuggestions, findSimilarSavedTransaction } from '../quick-templates.js';
import { getEnrichedTransactions, guessCategoryId, checkUnusualExpense, isDailyWallet, computeExceptionalShare, EXCEPTIONAL_SHARE_WARNING_PCT, transferReceivedAmount, transferReceivedLabel, describeExchangeRate } from '../ledger.js';
import { movementOfTransaction, saveMovement } from '../investment-edit.js';
import { uuid, formatCurrency, formatDate, formatMonthLabel, escapeHtml, todayISO, currentMonthKey, monthKeyOffset, openModal, confirmDialog, showToast, safeNumber, compressImageBlob, pickPhoto, ZERO_DECIMAL_CURRENCIES, onceSubmit, trackEscapableModal } from '../utils.js';
import { MAX_RECEIPTS, isPdf, receiptsOf, setReceipts, receiptProblem, receiptSizeLabel, openReceiptViewer } from '../receipts.js';
import { notifyDataChanged } from '../state.js';
import { extractReceiptDataFromImage } from '../ocr.js';
// Aliasé en tr (pas t) : ce fichier utilise `t` comme nom de variable pour une transaction dans
// plusieurs fonctions (txRowHtml(t), reconTxRowHtml(t), et une const t locale dans le handler de
// clic de initTransactionsModule) — voir le même piège documenté dans dashboard.js.
import { t as tr, applyStaticTranslations, getLanguage } from '../i18n.js';
import { icon as svgIcon, knownCategoryLook } from '../icons.js';

const TX_ICONS = {
  income: '<svg viewBox="0 0 24 24" width="18" height="18"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M12 20V6M6 12l6-6 6 6"/></svg>',
  expense: '<svg viewBox="0 0 24 24" width="18" height="18"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M12 4v14M6 12l6 6 6-6"/></svg>',
  transfer: '<svg viewBox="0 0 24 24" width="18" height="18"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M7 7h11l-3-3M17 17H6l3 3"/></svg>',
};
function parseTags(raw) {
  return [...new Set((raw || '').split(',').map((t) => t.trim()).filter(Boolean))].slice(0, 10);
}

const CHECK_CIRCLE = svgIcon('checkCircle', 18);
const EMPTY_CIRCLE = svgIcon('emptyCircle', 18);
const EDIT_ICON = svgIcon('edit', 16);
const DELETE_ICON = svgIcon('trash', 16);
const RECEIPT_ICON = svgIcon('receipt', 16);

/* ==========================================================================
   Modale Saisie express (création + édition)
   ========================================================================== */
/* Transaction créée par un autre écran (dette/créance, investissement, tontine, dépense partagée) : son
   montant, sa date, son portefeuille et son type sont aussi portés par l'élément d'origine (remboursement,
   apport, cotisation…). Les modifier ici désynchroniserait les deux (le solde du portefeuille ne
   correspondrait plus à la dette ou à l'investissement) ; la supprimer ici laisserait l'élément orphelin.
   On les verrouille donc : seuls la note, les étiquettes, la catégorie et le justificatif restent libres.
   Exception : un mouvement d'investissement se modifie ici (montant, date, portefeuille), et la
   modification est reportée dans son historique (voir investment-edit.js). */
function transactionLinkKind(t) {
  if (!t) return null;
  if (t.debtId || t.debtInterestId) return 'debt';
  if (t.investmentId) return 'investment';
  if (t.tontineId) return 'tontine';
  if (t.sharedExpenseId) return 'shared';
  if (t.projectId) return 'project'; // participation à un projet collectif (group-projects.js) : montant repris dans le projet
  return null;
}
const LINK_KIND_LABELS = { debt: 'une dette ou créance', investment: 'un investissement', tontine: 'une tontine', shared: 'une dépense partagée', project: 'un projet collectif' };

export function openQuickAdd({ editTransaction = null, sharedReceiptBlob = null, prefill = null } = {}) {
  document.querySelectorAll('#modal-root .modal-backdrop[data-modal="quick-add"]').forEach((el) => el.remove());
  const tpl = document.getElementById('tpl-modal-quick-add');
  const root = document.getElementById('modal-root');
  root.appendChild(tpl.content.cloneNode(true));
  const backdrop = root.querySelector('.modal-backdrop[data-modal="quick-add"]');
  // Le contenu d'un <template> n'est pas dans le document tant qu'il n'est pas cloné — les
  // attributs data-i18n dessus n'ont donc jamais été traduits par le passage unique
  // d'applyStaticTranslations() au démarrage (auth.js). On le relance ici, sur le clone qui vient
  // d'être inséré dans le vrai document.
  applyStaticTranslations();

  let untrackEscape = () => {};
  function close() {
    // Une dictée en cours s'arrête avec la fenêtre (sinon le micro resterait ouvert).
    if (typeof voiceController !== 'undefined' && voiceController) voiceController.stop();
    backdrop.remove();
    untrackEscape();
  }
  backdrop.addEventListener('click', (e) => { if (e.target === backdrop) close(); });
  backdrop.querySelector('.modal-close').addEventListener('click', close);
  untrackEscape = trackEscapableModal(backdrop, close); // Échap ne ferme que la fenêtre du dessus (pile partagée avec openModal)

  const form = backdrop.querySelector('#quick-add-form');
  const segButtons = backdrop.querySelectorAll('.segmented-btn');
  const targetWalletRow = backdrop.querySelector('[data-field="targetWalletRow"]');
  const categoryRow = backdrop.querySelector('[data-field="categoryRow"]');
  const exceptionalRow = backdrop.querySelector('[data-field="exceptionalRow"]');
  const amountRow = backdrop.querySelector('[data-field="amountRow"]');
  const splitToggleRow = backdrop.querySelector('[data-field="splitToggleRow"]');
  const splitToggleBtn = backdrop.querySelector('#qa-split-toggle');
  const splitRowsWrap = backdrop.querySelector('[data-field="splitRows"]');
  const splitList = backdrop.querySelector('#qa-split-list');
  const splitAddBtn = backdrop.querySelector('#qa-split-add');
  const splitTotalEl = backdrop.querySelector('#qa-split-total');
  const titleEl = backdrop.querySelector('#qa-title');
  const walletSelect = form.elements.walletId;
  const targetWalletSelect = form.elements.targetWalletId;
  const targetAmountRow = backdrop.querySelector('[data-field="targetAmountRow"]');
  const targetAmountInput = form.elements.targetAmount;
  const targetCurrencyEl = backdrop.querySelector('#qa-target-currency');
  const rateHintEl = backdrop.querySelector('#qa-rate-hint');
  const categorySelect = form.elements.categoryId;
  const lockedLink = editTransaction ? transactionLinkKind(editTransaction) : null;
  // Mouvement d'investissement retrouvé (chargé à l'ouverture) : montant, date et portefeuille redeviennent libres.
  let movement = null;
  const receiptInput = form.elements.receipt;
  const receiptTriggerBtn = backdrop.querySelector('#qa-receipt-trigger');
  const receiptPreviewWrap = backdrop.querySelector('#qa-receipt-preview');
  const receiptListEl = backdrop.querySelector('#qa-receipt-list');
  const receiptScanBtn = backdrop.querySelector('#qa-receipt-scan');
  const chipsEl = backdrop.querySelector('#qa-chips');
  const toolsEl = backdrop.querySelector('[data-field="tools"]');
  const voiceBtn = backdrop.querySelector('#qa-voice-btn');
  const smsBtn = backdrop.querySelector('#qa-sms-btn');
  const voiceStatusEl = backdrop.querySelector('#qa-voice-status');
  const favoriteBtn = backdrop.querySelector('#qa-favorite-btn');
  // Favoris, dictée et SMS servent à CRÉER une transaction : sans objet quand on en modifie une.
  if (editTransaction) { toolsEl.hidden = true; favoriteBtn.hidden = true; }

  let currentType = editTransaction?.type || 'expense';
  let splitMode = false;
  let allWallets = [];
  // Justificatifs joints : ceux déjà enregistrés, puis les nouveaux (`isNew` : photo à réduire à l'enregistrement).
  let attachments = receiptsOf(editTransaction).map((blob) => ({ blob, isNew: false }));
  let thumbUrls = [];

  function renderAttachments() {
    thumbUrls.forEach((url) => URL.revokeObjectURL(url));
    thumbUrls = [];
    receiptListEl.innerHTML = attachments.map(({ blob }, i) => {
      let thumb = `<span class="receipt-thumb receipt-thumb-pdf">PDF<small>${escapeHtml(receiptSizeLabel(blob))}</small></span>`;
      if (!isPdf(blob)) {
        thumbUrls.push(URL.createObjectURL(blob));
        thumb = `<img class="receipt-thumb" src="${thumbUrls[thumbUrls.length - 1]}" alt="${tr('Aperçu du justificatif')}">`;
      }
      return `<div class="receipt-item">${thumb}<button type="button" class="link-btn fs-12" data-remove-receipt="${i}">${tr('Retirer')}</button></div>`;
    }).join('');
    receiptPreviewWrap.hidden = !attachments.length;
    receiptScanBtn.hidden = !attachments.some((a) => !isPdf(a.blob));
  }

  function addAttachments(files) {
    for (const file of files) {
      const problem = receiptProblem(file);
      if (problem) { showToast(problem); continue; }
      if (attachments.length >= MAX_RECEIPTS) { showToast(tr('{count} pièces jointes au plus par opération.', { count: MAX_RECEIPTS })); break; }
      attachments.push({ blob: file, isNew: true });
    }
    renderAttachments();
  }
  renderAttachments();

  // Boutons stylés à la place du bouton natif de <input type="file"> : son libellé ("Choisir un
  // fichier"/"Aucun fichier choisi") suit la langue du NAVIGATEUR (pas celle de la page), donc
  // notre i18n ne peut jamais le traduire. Deux boutons : appareil photo, ou photo déjà enregistrée.
  backdrop.querySelector('#qa-receipt-camera').addEventListener('click', () => pickPhoto(receiptInput, { camera: true }));
  receiptTriggerBtn.addEventListener('click', () => pickPhoto(receiptInput, { multiple: true }));
  backdrop.querySelector('#qa-receipt-pdf').addEventListener('click', () => pickPhoto(receiptInput, { accept: 'application/pdf', multiple: true }));
  receiptInput.addEventListener('change', () => {
    const files = [...receiptInput.files];
    receiptInput.value = ''; // la liste est tenue ici : le champ sert seulement à choisir
    addAttachments(files);
  });
  receiptListEl.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-remove-receipt]');
    if (!btn) return;
    attachments.splice(Number(btn.dataset.removeReceipt), 1);
    renderAttachments();
  });

  receiptScanBtn.addEventListener('click', async () => {
    const source = attachments.find((a) => !isPdf(a.blob))?.blob || null; // la lecture du montant ne vaut que pour une photo
    if (!source) return;
    const originalLabel = receiptScanBtn.textContent;
    receiptScanBtn.textContent = tr('Analyse en cours…');
    receiptScanBtn.disabled = true;
    try {
      // La devise du portefeuille choisi dit comment lire un montant (F CFA : sans décimales).
      const scanCurrency = allWallets.find((w) => w.id === walletSelect.value)?.currency;
      const { amount, merchant, date } = await extractReceiptDataFromImage(source, { zeroDecimal: ZERO_DECIMAL_CURRENCIES.has(scanCurrency) });
      if (amount != null && !splitMode) {
        form.elements.amount.value = amount.toFixed(2);
        showToast(tr("Montant détecté : {amount} — vérifiez avant d'enregistrer.", { amount: amount.toFixed(2) }));
      } else if (amount != null) {
        showToast(tr('Montant détecté : {amount} — ajoutez-le manuellement à une ligne (mode scindé).', { amount: amount.toFixed(2) }));
      } else {
        showToast(tr('Aucun montant détecté sur cette photo, saisissez-le manuellement.'));
      }
      // Commerçant/date : complètent la saisie sans jamais écraser ce que l'utilisateur a déjà
      // renseigné lui-même (note non vide, date déjà changée de la valeur par défaut du jour) —
      // contrairement au montant, toujours écrasé puisque le toast invite explicitement à le
      // vérifier avant d'enregistrer.
      if (merchant && !form.elements.note.value.trim()) {
        form.elements.note.value = merchant;
        form.elements.note.dispatchEvent(new Event('input'));
      }
      if (date && form.elements.date.value === todayISO()) {
        form.elements.date.value = date;
      }
    } catch (err) {
      console.warn('[OCR]', err);
      showToast(tr('Échec de la lecture automatique. Saisissez le montant manuellement.'));
    } finally {
      receiptScanBtn.textContent = originalLabel;
      receiptScanBtn.disabled = false;
    }
  });

  function updateSplitTotal() {
    const rows = [...splitList.querySelectorAll('[data-split-row]')];
    const sum = rows.reduce((s, row) => s + (parseFloat(row.querySelector('.split-amount').value) || 0), 0);
    splitTotalEl.textContent = tr('Total : {sum}', { sum: sum.toFixed(2) });
  }

  /** Options de catégorie pour une ligne de division : sans l'entrée « Choisir une catégorie » du formulaire principal. */
  const splitCategoryOptions = () => categorySelect.innerHTML.replace(/<option value="">[^<]*<\/option>/, '');

  function addSplitRow(categoryId = '') {
    const row = document.createElement('div');
    row.dataset.splitRow = '1';
    row.style.cssText = 'display:flex;gap:8px;align-items:center;margin-bottom:8px;';
    row.innerHTML = `
      <select class="split-category" style="flex:2;"></select>
      <input type="number" step="0.01" min="0" class="split-amount" placeholder="0.00" style="flex:1;">
      <button type="button" class="icon-btn split-remove" aria-label="${tr('Retirer')}">${DELETE_ICON}</button>`;
    splitList.appendChild(row);
    row.querySelector('.split-category').innerHTML = splitCategoryOptions();
    if (categoryId) row.querySelector('.split-category').value = categoryId;
    row.querySelector('.split-amount').addEventListener('input', updateSplitTotal);
    row.querySelector('.split-remove').addEventListener('click', () => { row.remove(); updateSplitTotal(); });
  }

  function setSplitMode(on) {
    splitMode = on && currentType !== 'transfer';
    amountRow.hidden = splitMode;
    categoryRow.hidden = splitMode || currentType === 'transfer';
    splitRowsWrap.hidden = !splitMode;
    refreshExceptionalRow();
    splitToggleBtn.textContent = splitMode ? tr('Revenir à une seule catégorie') : tr('Diviser en plusieurs catégories');
    form.elements.amount.required = !splitMode;
    categorySelect.required = !splitMode && currentType !== 'transfer' && categoryRequired();
    if (splitMode && !splitList.children.length) {
      addSplitRow();
      addSplitRow();
      updateSplitTotal();
    }
  }

  splitToggleBtn.addEventListener('click', () => setSplitMode(!splitMode));
  splitAddBtn.addEventListener('click', () => { addSplitRow(); updateSplitTotal(); });

  async function populateWallets() {
    // Portefeuilles courants uniquement (voir isDailyWallet, ledger.js) : un portefeuille Épargne ou
    // Bloqué n'est jamais proposé ici. Exception : ceux déjà liés à la transaction qu'on MODIFIE
    // (ex: un virement créé depuis la fiche d'un portefeuille d'épargne), pour que l'édition ne vide
    // pas silencieusement la sélection.
    const keepIds = new Set([editTransaction?.walletId, editTransaction?.targetWalletId].filter(Boolean));
    allWallets = (await dbGetAll(STORES.WALLETS)).filter((w) => isDailyWallet(w) || keepIds.has(w.id));
    const opts = allWallets.map((w) => `<option value="${escapeHtml(w.id)}">${escapeHtml(w.name)} (${escapeHtml(w.currency)})</option>`).join('');
    walletSelect.innerHTML = opts || `<option value="">${tr("Créez un portefeuille d'abord")}</option>`;
    refreshTargetWalletOptions();
  }

  // Un virement applique le même montant aux deux portefeuilles… sauf entre deux devises : appliquer
  // « 100 EUR » à un portefeuille en dollars créerait de l'argent (voir ledger.js, transferReceivedAmount).
  // Quand les deux portefeuilles n'ont pas la même devise, le formulaire demande donc le montant
  // réellement REÇU (`targetAmount`, dans la devise de la cible) en plus du montant envoyé.
  function refreshTargetWalletOptions() {
    const source = allWallets.find((w) => w.id === walletSelect.value);
    const prevTarget = targetWalletSelect.value;
    const eligible = source ? allWallets.filter((w) => w.id !== source.id) : allWallets;
    targetWalletSelect.innerHTML = eligible.map((w) => `<option value="${escapeHtml(w.id)}">${escapeHtml(w.name)} (${escapeHtml(w.currency)})</option>`).join('')
      || `<option value="">${tr('Aucun autre portefeuille')}</option>`;
    if (eligible.some((w) => w.id === prevTarget)) targetWalletSelect.value = prevTarget;
    refreshTargetAmountRow();
  }
  /** Les deux portefeuilles d'un virement sont-ils dans des devises différentes ? Renvoie la devise de la cible, sinon `null`. */
  function crossCurrencyTarget() {
    if (currentType !== 'transfer') return null;
    const source = allWallets.find((w) => w.id === walletSelect.value);
    const target = allWallets.find((w) => w.id === targetWalletSelect.value);
    return source && target && source.currency !== target.currency ? target : null;
  }
  let targetAmountPair = ''; // devises (départ>arrivée) pour lesquelles le montant reçu a été saisi
  function refreshTargetAmountRow() {
    const target = crossCurrencyTarget();
    targetAmountRow.hidden = !target;
    targetAmountInput.required = !!target && !lockedLink;
    const pair = target ? `${allWallets.find((w) => w.id === walletSelect.value)?.currency}>${target.currency}` : '';
    // Autre devise au départ ou à l'arrivée : un montant déjà saisi ne veut plus rien dire (65 600 F CFA deviendraient 65 600 $).
    if (pair !== targetAmountPair) targetAmountInput.value = '';
    targetAmountPair = pair;
    if (!target) { rateHintEl.textContent = ''; return; }
    targetCurrencyEl.textContent = target.currency;
    targetAmountInput.placeholder = ZERO_DECIMAL_CURRENCIES.has(target.currency) ? '0' : '0.00';
    refreshRateHint();
  }
  /** Taux réellement obtenu, déduit des deux montants saisis (« 1 EUR = 656 XOF »), pour que l'erreur de frappe saute aux yeux. */
  function refreshRateHint() {
    const target = crossCurrencyTarget();
    if (!target) return;
    const source = allWallets.find((w) => w.id === walletSelect.value);
    const sent = parseFloat(form.elements.amount.value);
    const received = parseFloat(targetAmountInput.value);
    if (!(sent > 0 && received > 0)) {
      rateHintEl.textContent = tr('Saisissez ce que le portefeuille de destination a réellement reçu (frais et taux du jour compris).');
      return;
    }
    rateHintEl.textContent = describeExchangeRate(sent, source.currency, received, target.currency);
  }
  targetWalletSelect.addEventListener('change', refreshTargetAmountRow);
  form.elements.amount.addEventListener('input', refreshRateHint);
  targetAmountInput.addEventListener('input', refreshRateHint);
  /** Le montant est le champ principal : devise du portefeuille affichée à côté, « 0 » pour les devises sans centimes. */
  const amountCurrencyEl = form.querySelector('#qa-amount-currency');
  function refreshAmountHint() {
    const currency = allWallets.find((w) => w.id === walletSelect.value)?.currency || '';
    if (amountCurrencyEl) amountCurrencyEl.textContent = currency;
    form.elements.amount.placeholder = ZERO_DECIMAL_CURRENCIES.has(currency) ? '0' : '0.00';
  }
  walletSelect.addEventListener('change', () => { refreshTargetWalletOptions(); refreshAmountHint(); });

  /* Dépense exceptionnelle : la case suit la catégorie choisie (marquée « exceptionnelle » dans Budgets > Catégories)
     tant que l'utilisateur n'y a pas touché ; elle reste modifiable transaction par transaction (les soins courants
     ne sont pas exceptionnels, l'opération d'un parent l'est). On n'enregistre `exceptional` que si le choix diffère
     du défaut de la catégorie : sinon la transaction continue de suivre sa catégorie (reclassement rétroactif). */
  let allCategories = [];
  let exceptionalTouchedByUser = false;
  const exceptionalBox = form.elements.exceptional;
  const categoryIsExceptional = (id) => {
    let c = allCategories.find((x) => x.id === id);
    for (let depth = 0; c && depth < 4; depth++) {
      if (c.exceptional === true) return true;
      c = c.parentId ? allCategories.find((x) => x.id === c.parentId) : null;
    }
    return false;
  };
  function refreshExceptionalRow() {
    // Caché pour une transaction liée (intérêts de prêt…) : le choix y serait ignoré sans le dire.
    exceptionalRow.hidden = !!lockedLink || currentType !== 'expense' || splitMode;
  }
  /** La case suit la catégorie tant que l'utilisateur n'y a pas touché. À rappeler chaque fois que le CODE change la
      catégorie (auto-catégorisation d'après la note, favoris, changement de type) : un `change` posé par programme ne
      déclenche pas l'écouteur du <select>, et la case restait alors décochée — la dépense était enregistrée comme
      « courante » alors que sa catégorie est exceptionnelle. */
  function syncExceptionalFromCategory() {
    if (!exceptionalTouchedByUser) exceptionalBox.checked = categoryIsExceptional(categorySelect.value);
  }
  exceptionalBox.addEventListener('change', () => { exceptionalTouchedByUser = true; });

  async function populateCategories() {
    const all = await dbGetAll(STORES.CATEGORIES);
    allCategories = all;
    const roots = all.filter((c) => c.type === currentType && !c.parentId);
    let html = '';
    for (const r of roots) {
      html += `<option value="${escapeHtml(r.id)}">${escapeHtml(r.name)}</option>`;
      for (const child of all.filter((c) => c.parentId === r.id)) {
        html += `<option value="${escapeHtml(child.id)}">— ${escapeHtml(child.name)}</option>`;
      }
    }
    categorySelect.innerHTML = html ? `<option value="">${tr('Choisir une catégorie')}</option>${html}` : `<option value="">${tr('Aucune catégorie (créez-en dans Budgets)')}</option>`;
  }

  // Une transaction déjà enregistrée sans catégorie reste modifiable sans qu'on l'oblige à en choisir une.
  const categoryRequired = () => !editTransaction || !!editTransaction.categoryId;

  function setType(type) {
    currentType = type;
    if (type === 'transfer' && splitMode) setSplitMode(false);
    segButtons.forEach((b) => b.classList.toggle('is-active', b.dataset.value === type));
    targetWalletRow.hidden = type !== 'transfer';
    categoryRow.hidden = type === 'transfer' || splitMode;
    splitToggleRow.hidden = type === 'transfer';
    targetWalletSelect.required = type === 'transfer';
    refreshTargetAmountRow();
    categorySelect.required = type !== 'transfer' && !splitMode && categoryRequired();
    refreshExceptionalRow();
    titleEl.textContent = editTransaction ? tr('Modifier la transaction') : (type === 'transfer' ? tr('Transfert entre portefeuilles') : tr('Saisie express'));
    // Renvoie la promesse : l'ouverture en modification doit ATTENDRE les options avant de poser la
    // catégorie d'origine, sinon la valeur est posée sur un <select> encore vide puis les options
    // arrivent et sélectionnent la première (la catégorie changeait en silence à chaque modification).
    if (type === 'transfer') return Promise.resolve();
    return populateCategories().then(() => {
      syncExceptionalFromCategory(); // la liste vient d'être refaite : la catégorie est revenue à « Choisir »
      splitList.querySelectorAll('.split-category').forEach((sel) => {
        const prevVal = sel.value;
        sel.innerHTML = splitCategoryOptions();
        sel.value = prevVal;
      });
    });
  }

  segButtons.forEach((b) => b.addEventListener('click', () => setType(b.dataset.value)));

  /* Auto-catégorisation : si la note ressemble à une transaction déjà catégorisée,
     pré-sélectionne sa catégorie (tant que l'utilisateur n'a pas choisi la sienne). */
  let categoryTouchedByUser = !!editTransaction;
  categorySelect.addEventListener('change', () => {
    categoryTouchedByUser = true;
    syncExceptionalFromCategory();
  });

  async function suggestCategoryFromNote() {
    if (categoryTouchedByUser || currentType === 'transfer') return;
    const note = form.elements.note.value;
    const categoryId = await guessCategoryId(note, currentType);
    if (categoryId && categorySelect.querySelector(`option[value="${escapeHtml(categoryId)}"]`)) {
      categorySelect.value = categoryId;
      syncExceptionalFromCategory();
    }
  }
  let suggestDebounce = null;
  form.elements.note.addEventListener('input', () => {
    clearTimeout(suggestDebounce);
    suggestDebounce = setTimeout(suggestCategoryFromNote, 250);
  });

  /* ---------- Favoris : pré-remplissent le formulaire d'un toucher ---------- */
  let chipItems = new Map();
  async function renderChips() {
    if (editTransaction) return;
    const [templates, suggestions] = await Promise.all([getTemplates(), computeFrequentSuggestions()]);
    chipItems = new Map([...templates, ...suggestions].map((x) => [x.id, x]));
    if (!chipItems.size) { chipsEl.hidden = true; chipsEl.innerHTML = ''; return; }
    const chip = (x) => {
      const wallet = allWallets.find((w) => w.id === x.walletId);
      const amount = x.amount > 0 ? ` · ${escapeHtml(formatCurrency(x.amount, wallet?.currency || 'EUR'))}` : '';
      return `<span class="qa-chip-wrap">
        <button type="button" class="qa-chip ${x.suggestion ? 'is-suggestion' : ''}" data-chip-id="${escapeHtml(x.id)}" title="${x.suggestion ? escapeHtml(tr('Suggestion d\'après vos habitudes')) : ''}">${escapeHtml(x.label)}${amount}</button>
        ${x.suggestion ? '' : `<button type="button" class="qa-chip-x" data-chip-remove="${escapeHtml(x.id)}" aria-label="${escapeHtml(tr('Retirer ce favori'))}">${svgIcon('close', 12)}</button>`}
      </span>`;
    };
    chipsEl.innerHTML = [...templates, ...suggestions].map(chip).join('');
    chipsEl.hidden = false;
  }

  async function applyTemplate(tpl) {
    if (splitMode) setSplitMode(false);
    await setType(tpl.type);
    if (allWallets.some((w) => w.id === tpl.walletId)) { walletSelect.value = tpl.walletId; refreshTargetWalletOptions(); }
    if (tpl.categoryId && categorySelect.querySelector(`option[value="${escapeHtml(tpl.categoryId)}"]`)) {
      categorySelect.value = tpl.categoryId;
      categoryTouchedByUser = true;
    }
    syncExceptionalFromCategory();
    form.elements.note.value = tpl.note || '';
    form.elements.amount.value = tpl.amount > 0 ? String(tpl.amount) : '';
    (tpl.amount > 0 ? form.querySelector('button[type="submit"]') : form.elements.amount).focus();
  }

  chipsEl.addEventListener('click', async (e) => {
    const removeBtn = e.target.closest('[data-chip-remove]');
    if (removeBtn) { await removeTemplate(removeBtn.dataset.chipRemove); await renderChips(); return; }
    const chipBtn = e.target.closest('[data-chip-id]');
    if (chipBtn && chipItems.has(chipBtn.dataset.chipId)) await applyTemplate(chipItems.get(chipBtn.dataset.chipId));
  });

  favoriteBtn.addEventListener('click', async () => {
    const amount = safeNumber(parseFloat(form.elements.amount.value));
    if (currentType === 'transfer' || splitMode) { showToast(tr('Un favori se crée à partir d\'une dépense ou d\'une recette simple.')); return; }
    if (!walletSelect.value) { showToast(tr('Créez au moins un portefeuille avant de saisir une transaction.')); return; }
    const note = form.elements.note.value.trim();
    const categoryName = (categorySelect.selectedOptions[0]?.textContent || '').replace(/^—\s*/, '').trim();
    if (!note && !categorySelect.value) { showToast(tr('Ajoutez un libellé ou une catégorie pour reconnaître ce favori.')); return; }
    const result = await addTemplate({ type: currentType, walletId: walletSelect.value, categoryId: categorySelect.value || null, amount, note, label: note || categoryName });
    if (!result) { showToast(tr('Vous avez déjà 12 favoris : retirez-en un (✕) pour en ajouter.')); return; }
    showToast(result.created ? tr('Favori enregistré.') : tr('Favori mis à jour.'));
    await renderChips();
  });

  /* ---------- Coller un SMS Mobile Money ---------- */
  smsBtn.addEventListener('click', () => { close(); openSmsImportModal(); });

  /* ---------- Dictée vocale ---------- */
  // Toujours visible à la création : un bouton qui disparaît selon le navigateur donne l'impression que la
  // fonction n'existe pas. Là où la dictée est impossible, il explique pourquoi au lieu de se cacher.
  voiceBtn.hidden = !!editTransaction;
  let voiceController = null;
  const voiceLabel = voiceBtn.querySelector('span');
  function stopVoiceUi() {
    voiceController = null;
    voiceBtn.classList.remove('is-listening');
    voiceLabel.textContent = tr('Dicter');
  }
  voiceBtn.addEventListener('click', async () => {
    if (voiceController) { voiceController.stop(); return; }
    if (!isVoiceSupported()) {
      showToast(tr("La dictée n'est pas disponible dans cette application ou ce navigateur (application Android/Windows, iPhone installé, Firefox). Utilisez Chrome ou Edge dans le navigateur, ou saisissez à la main."), { duration: 7000 });
      return;
    }
    if (!(await getSetting('voiceConsent', false))) {
      const ok = await confirmDialog(
        tr("La dictée utilise la reconnaissance vocale de votre navigateur (Google sur Chrome, Apple sur Safari) : l'audio peut être envoyé à ce service pour être transcrit. Djignan ne l'enregistre pas. Continuer ?"),
        { confirmText: tr('Continuer') },
      );
      if (!ok) return;
      await setSetting('voiceConsent', true);
    }
    const { promise, controller } = listenOnce({
      lang: getLanguage(),
      onInterim: (text) => { voiceStatusEl.textContent = `« ${text} »`; },
    });
    voiceController = controller;
    voiceBtn.classList.add('is-listening');
    voiceLabel.textContent = tr('Arrêter');
    voiceStatusEl.hidden = false;
    voiceStatusEl.textContent = tr('Je vous écoute… Dites par exemple : « 2 500 taxi ».');
    try {
      const heard = await promise;
      const parsed = parseSpokenEntry(heard, getLanguage());
      voiceStatusEl.textContent = `« ${heard} »`;
      if (parsed.amount == null) { showToast(tr("Montant non compris — répétez ou saisissez-le à la main.")); return; }
      if (splitMode) setSplitMode(false);
      if (currentType === 'transfer' || parsed.type !== currentType) await setType(parsed.type);
      form.elements.amount.value = String(parsed.amount);
      if (parsed.note) {
        form.elements.note.value = parsed.note;
        form.elements.note.dispatchEvent(new Event('input'));
      }
      showToast(tr('Dicté : {amount} — vérifiez avant d\'enregistrer.', { amount: parsed.amount }));
    } catch (err) {
      const messages = {
        'not-allowed': tr("Accès au micro refusé : autorisez-le dans les réglages du navigateur."),
        'service-not-allowed': tr("Accès au micro refusé : autorisez-le dans les réglages du navigateur."),
        'no-speech': tr("Je n'ai rien entendu. Réessayez."),
        'network': tr('La reconnaissance vocale a besoin de la connexion internet.'),
      };
      voiceStatusEl.hidden = true;
      showToast(messages[err.code] || tr("La dictée n'a pas fonctionné. Saisissez à la main."));
    } finally {
      stopVoiceUi();
    }
  });

  (async () => {
    await populateWallets();
    await setType(currentType);
    renderChips().catch((err) => console.warn('[Favoris]', err));
    form.elements.date.value = editTransaction?.date || todayISO();
    form.elements.amount.value = editTransaction?.amount ?? '';
    form.elements.note.value = editTransaction?.note || '';
    form.elements.tags.value = (editTransaction?.tags || []).join(', ');
    if (editTransaction) {
      walletSelect.value = editTransaction.walletId;
      refreshTargetWalletOptions();
      if (editTransaction.type === 'transfer') {
        // Un transfert existant entre devises différentes (saisi avant ce correctif, ou dont un
        // portefeuille a changé de devise depuis) doit rester éditable — on l'ajoute explicitement
        // à la liste au lieu de le masquer silencieusement, ce qui viderait la sélection.
        if (![...targetWalletSelect.options].some((o) => o.value === editTransaction.targetWalletId)) {
          const w = allWallets.find((x) => x.id === editTransaction.targetWalletId);
          if (w) targetWalletSelect.insertAdjacentHTML('beforeend', `<option value="${escapeHtml(w.id)}">${escapeHtml(w.name)} (${escapeHtml(w.currency)})</option>`);
        }
        targetWalletSelect.value = editTransaction.targetWalletId;
        refreshTargetAmountRow();
        if (!targetAmountRow.hidden && editTransaction.targetAmount > 0) { targetAmountInput.value = editTransaction.targetAmount; refreshRateHint(); }
      }
      else categorySelect.value = editTransaction.categoryId || '';
      // Choix explicite déjà enregistré → on le montre tel quel ; sinon la transaction suit sa catégorie.
      const explicitExceptional = typeof editTransaction.exceptional === 'boolean';
      exceptionalBox.checked = explicitExceptional ? editTransaction.exceptional : categoryIsExceptional(editTransaction.categoryId);
      exceptionalTouchedByUser = explicitExceptional;
      splitToggleRow.hidden = true;
    }
    if (lockedLink) {
      if (lockedLink === 'investment') movement = await movementOfTransaction(editTransaction);
      const explanation = movement
        ? tr("Cette transaction est liée à un investissement : le montant, la date et le portefeuille modifiés ici sont reportés dans son historique. Le type ne se change pas.")
        : tr('Cette transaction est liée à {kind} : le montant, la date, le portefeuille et le type ne se modifient que depuis son écran d\'origine.', { kind: tr(LINK_KIND_LABELS[lockedLink]) });
      form.insertAdjacentHTML('afterbegin', `<p class="alert alert-warn mb-12">${escapeHtml(explanation)}</p>`);
      if (movement) {
        // Seuls les portefeuilles dans la devise de l'investissement ont un sens.
        for (const option of [...walletSelect.options]) {
          const wallet = allWallets.find((w) => w.id === option.value);
          if (wallet && wallet.currency !== movement.investment.currency) option.remove();
        }
      } else {
        for (const el of [form.elements.amount, form.elements.date, walletSelect, targetWalletSelect]) if (el) el.disabled = true;
      }
      segButtons.forEach((b) => { b.disabled = true; });
    }
    // Favori sans montant fixe touché depuis le tableau de bord : formulaire pré-rempli, montant à saisir.
    refreshAmountHint();
    if (prefill && !editTransaction) await applyTemplate(prefill);
    else if (!editTransaction) form.elements.amount.focus();
    // Photo reçue via le partage entrant (Web Share Target, voir applyShareTarget() dans app.js) :
    // injectée dans le vrai <input type="file"> via DataTransfer plutôt que dans une variable à
    // part, pour réutiliser tel quel tout le circuit existant (aperçu, retrait, résolution du
    // receiptBlob à l'enregistrement) sans dupliquer sa logique. Le scan OCR est déclenché
    // automatiquement : partager une photo pour ça, c'est déjà l'intention explicite du geste.
    if (sharedReceiptBlob) {
      const dt = new DataTransfer();
      dt.items.add(new File([sharedReceiptBlob], 'receipt.jpg', { type: sharedReceiptBlob.type || 'image/jpeg' }));
      receiptInput.files = dt.files;
      receiptInput.dispatchEvent(new Event('change'));
      receiptScanBtn.click();
    }
  })();

  onceSubmit(form, async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    const type = currentType;
    const frozen = !!lockedLink && !movement; // montant, date et portefeuille repris tels quels
    const walletId = frozen ? editTransaction.walletId : fd.get('walletId');
    const targetWalletId = type === 'transfer' ? (lockedLink ? editTransaction.targetWalletId : fd.get('targetWalletId')) : null;

    if (!walletId) { showToast(tr('Créez au moins un portefeuille avant de saisir une transaction.')); return; }
    if (type === 'transfer' && walletId === targetWalletId) { showToast(tr('Choisissez deux portefeuilles différents.')); return; }
    // Virement entre deux devises : le montant reçu est obligatoire (sinon l'argent serait créé ou perdu). Verrouillé (lien vers un
    // objectif d'épargne, etc.) : on garde ce qui est enregistré.
    const crossTarget = lockedLink ? null : crossCurrencyTarget();
    const receivedAmount = crossTarget ? safeNumber(parseFloat(targetAmountInput.value)) : 0;
    if (crossTarget && !(receivedAmount > 0)) { showToast(tr('Saisissez le montant reçu (supérieur à 0).')); return; }

    // Une nouvelle photo est réduite avant stockage (compressImageBlob laisse un PDF tel quel) ; un justificatif déjà
    // enregistré est conservé tel quel.
    const receiptBlobs = [];
    for (const a of attachments) receiptBlobs.push(a.isNew ? await compressImageBlob(a.blob) : a.blob);
    // Marque les photos comme déjà réduites (Paramètres > « Réduire les photos » ne les reproposera pas).
    const receiptOptimized = receiptBlobs.length > 0 && (attachments.every((a) => a.isNew) || !!editTransaction?.receiptOptimized);

    if (splitMode && type !== 'transfer') {
      const rows = [...splitList.querySelectorAll('[data-split-row]')]
        .map((row) => ({
          categoryId: row.querySelector('.split-category').value,
          amount: safeNumber(parseFloat(row.querySelector('.split-amount').value)),
        }))
        .filter((r) => r.amount > 0);
      if (rows.length < 2) { showToast(tr('Ajoutez au moins deux lignes avec un montant.')); return; }

      const splitGroupId = uuid();
      const date = fd.get('date');
      const note = (fd.get('note') || '').trim().slice(0, 140);
      const tags = parseTags(fd.get('tags'));
      // Toutes les lignes dans UNE transaction IndexedDB : sinon une interruption au milieu laissait un achat
      // scindé à moitié enregistré (solde du portefeuille faux, lignes manquantes).
      const splitRecords = rows.map((r) => setReceipts({
        id: uuid(), type, walletId, targetWalletId: null,
        categoryId: r.categoryId || null, amount: r.amount, date, note, tags, receiptOptimized,
        reconciled: false, splitGroupId, createdAt: new Date().toISOString(),
      }, receiptBlobs));
      await dbWriteBatch(splitRecords.map((value) => ({ store: STORES.TRANSACTIONS, type: 'add', value })));
      for (const splitRecord of splitRecords) {
        await logAudit({ entityType: 'transaction', entityId: splitRecord.id, action: 'create', after: splitRecord, note: tr('Transaction scindée') });
      }
      close();
      showToast(tr('{count} transactions créées (scindées).', { count: rows.length }));
      notifyDataChanged('transactions');
      return;
    }

    const record = {
      // Tous les champs de l'enregistrement d'origine d'abord : ce record REMPLACE l'ancien (dbPut), donc
      // sans ça, modifier la note ou la date d'une transaction créée par un autre flux effaçait
      // silencieusement ses liens (debtId, investmentId/investmentEntryId/investmentMovementType,
      // debtPaymentId, sharedExpenseId, savingsGoalId…) — un remboursement de dette modifié se mettait
      // à compter comme une dépense ordinaire, et la suppression en cascade ne le retrouvait plus.
      ...(editTransaction || {}),
      id: editTransaction?.id || uuid(),
      type,
      walletId,
      targetWalletId,
      categoryId: type !== 'transfer' ? (fd.get('categoryId') || null) : null,
      amount: frozen ? editTransaction.amount : safeNumber(parseFloat(fd.get('amount'))),
      date: frozen ? editTransaction.date : fd.get('date'),
      note: (fd.get('note') || '').trim().slice(0, 140),
      tags: parseTags(fd.get('tags')),
      receiptOptimized,
      // Préserve le lien vers ses lignes sœurs : ce record remplace intégralement l'ancien
      // (dbPut), donc omettre splitGroupId ici détacherait silencieusement une ligne scindée de
      // son groupe dès qu'on modifie ne serait-ce que sa note ou sa date.
      splitGroupId: editTransaction?.splitGroupId || undefined,
      reconciled: editTransaction?.reconciled || false,
      createdAt: editTransaction?.createdAt || new Date().toISOString(),
    };
    setReceipts(record, receiptBlobs);
    // Dépense exceptionnelle : un choix EXPLICITE n'est mémorisé que si l'utilisateur a touché la case (ou en avait déjà
    // un à l'ouverture) ET qu'il diffère du défaut de la catégorie. Sinon la transaction suit sa catégorie — jamais un
    // `false` déduit d'une case restée décochée, qui annulait silencieusement une catégorie exceptionnelle.
    // delete (pas `= undefined`) : le record remplace l'ancien et reprend ses champs, y compris un ancien choix.
    // `targetAmount` n'existe que pour un virement entre deux devises : delete (le record reprend les champs de l'ancien) quand ce n'est plus le cas.
    if (!lockedLink) {
      if (crossTarget) record.targetAmount = receivedAmount;
      else delete record.targetAmount;
    }
    if (!lockedLink) {
      if (type === 'expense' && exceptionalTouchedByUser && exceptionalBox.checked !== categoryIsExceptional(record.categoryId)) record.exceptional = exceptionalBox.checked;
      else delete record.exceptional;
    }
    // min="0" sur le champ laisse passer 0 : une transaction à 0 ne veut rien dire et pollue la liste.
    if (!(record.amount > 0)) { showToast(tr('Saisissez un montant supérieur à 0.')); return; }
    // Saisie en double ? (double toucher, SMS déjà noté à la main) : on prévient avant d'enregistrer, sans jamais bloquer.
    // Seulement pour une NOUVELLE opération : modifier une note ou une date n'en crée pas de seconde.
    if (!editTransaction && await findSimilarSavedTransaction(record)) {
      const again = await confirmDialog(
        tr('Une opération identique existe déjà ce jour-là ({amount}). L\'enregistrer quand même ?', { amount: formatCurrency(record.amount, allWallets.find((w) => w.id === walletId)?.currency || 'XOF') }),
        { title: tr('Possible doublon'), confirmText: tr('Enregistrer quand même') },
      );
      if (!again) return;
    }
    const before = editTransaction ? { ...editTransaction } : null;
    if (movement) {
      try {
        await saveMovement(movement, { date: record.date, parts: [{ id: record.id, amount: record.amount, walletId }] }, { txRecord: record });
      } catch (err) {
        showToast(err.message);
        return;
      }
    } else {
      await dbPut(STORES.TRANSACTIONS, record);
      await logAudit({ entityType: 'transaction', entityId: record.id, action: editTransaction ? 'update' : 'create', before, after: record });
    }
    close();
    showToast(editTransaction ? tr('Transaction modifiée.') : tr('Transaction enregistrée.'));
    notifyDataChanged(movement ? 'all' : 'transactions');

    // Pas d'alerte « plus élevée que d'habitude » pour une dépense exceptionnelle : c'est justement l'exception.
    if (!lockedLink && record.type === 'expense' && record.categoryId && !(record.exceptional ?? categoryIsExceptional(record.categoryId))) {
      const warning = await checkUnusualExpense(record.categoryId, record.amount, record.walletId, record.id);
      if (warning) {
        const catName = (categorySelect.selectedOptions[0]?.textContent || '').replace(/^—\s*/, '').trim();
        const ratio = Math.round(warning.ratio * 10) / 10;
        const average = formatCurrency(warning.average, warning.currency);
        const message = catName
          ? tr('Dépense {ratio}x plus élevée que votre moyenne habituelle pour {catName} (~{average}).', { ratio, catName, average })
          : tr('Dépense {ratio}x plus élevée que votre moyenne habituelle (~{average}).', { ratio, average });
        showToast(message, { duration: 6000 });
      }
    }
  });
}

/* ==========================================================================
   Rapprochement bancaire assisté
   L'utilisateur saisit le solde de clôture de son relevé ; l'app compare ce
   solde au solde des transactions déjà pointées et met en évidence les
   transactions non pointées de la période pour aider à résorber l'écart,
   plutôt que de pointer une par une sans repère.
   ========================================================================== */
async function reconciledBalanceAsOf(walletId, cutoffDate) {
  const [wallets, allTx] = await Promise.all([dbGetAll(STORES.WALLETS), dbGetAll(STORES.TRANSACTIONS)]);
  const wallet = wallets.find((w) => w.id === walletId);
  let balance = wallet?.initialBalance || 0;
  for (const t of allTx) {
    if (!t.reconciled) continue;
    if (cutoffDate && t.date > cutoffDate) continue;
    const amt = Number(t.amount) || 0;
    if (t.walletId === walletId) {
      if (t.type === 'income') balance += amt;
      else if (t.type === 'expense' || t.type === 'transfer') balance -= amt;
    }
    if (t.type === 'transfer' && t.targetWalletId === walletId) balance += transferReceivedAmount(t);
  }
  return balance;
}

function reconTxRowHtml(t, currency, walletId) {
  const isTransfer = t.type === 'transfer';
  // Virement REÇU par ce portefeuille : le montant qu'il a reçu (autre devise possible), pas celui qui est parti de l'autre côté.
  const shownAmount = isTransfer && t.targetWalletId === walletId ? transferReceivedAmount(t) : t.amount;
  const title = isTransfer ? `${t.wallet?.name || '—'} → ${t.targetWallet?.name || '—'}` : (t.category?.name || tr('Sans catégorie'));
  const sign = t.type === 'income' ? '+' : t.type === 'expense' ? '−' : '';
  const cls = t.type === 'income' ? 'pos' : t.type === 'expense' ? 'neg' : '';
  return `
    <div class="tx-row" data-tx-id="${escapeHtml(t.id)}">
      <div class="tx-main">
        <div class="tx-title">${escapeHtml(title)}</div>
        <div class="tx-sub">${formatDate(t.date)}${t.note ? ' · ' + escapeHtml(t.note) : ''}</div>
      </div>
      <div class="tx-amount amount ${cls}">${sign}${formatCurrency(shownAmount, currency)}</div>
      <button type="button" class="btn btn-ghost" data-recon-tx="${escapeHtml(t.id)}" style="padding:4px 10px;font-size:13px;">${tr('Pointer')}</button>
    </div>`;
}

function openReconciliationModal() {
  const modal = openModal(`
    <div class="form-row">
      <label>${tr('Portefeuille')}</label>
      <select id="recon-wallet"></select>
    </div>
    <div class="form-row">
      <label>${tr('Date du relevé')}</label>
      <input type="date" id="recon-date" value="${todayISO()}">
    </div>
    <div class="form-row">
      <label>${tr('Solde de clôture du relevé')}</label>
      <input type="number" step="0.01" id="recon-balance" inputmode="decimal" placeholder="0.00">
    </div>
    <button type="button" class="btn btn-primary btn-block" id="recon-calc">${tr("Calculer l'écart")}</button>
    <div id="recon-result" class="mt-16"></div>
  `, { title: tr('Rapprochement bancaire') });

  const walletSelect = modal.el.querySelector('#recon-wallet');
  const dateInput = modal.el.querySelector('#recon-date');
  const balanceInput = modal.el.querySelector('#recon-balance');
  const resultEl = modal.el.querySelector('#recon-result');

  async function renderResult() {
    const walletId = walletSelect.value;
    const cutoff = dateInput.value;
    const statementBalance = parseFloat(balanceInput.value);
    if (!walletId || !cutoff || Number.isNaN(statementBalance)) { resultEl.innerHTML = ''; return; }

    const wallets = await dbGetAll(STORES.WALLETS);
    const wallet = wallets.find((w) => w.id === walletId);
    const reconciled = await reconciledBalanceAsOf(walletId, cutoff);
    const diff = Math.round((statementBalance - reconciled) * 100) / 100;
    const isBalanced = Math.abs(diff) < 0.005;
    const unreconciled = (await getEnrichedTransactions({ walletId })).filter((t) => !t.reconciled && t.date <= cutoff);

    resultEl.innerHTML = `
      <div class="panel mb-12">
        <div style="display:flex;justify-content:space-between;" class="fs-14 mb-4"><span>${tr('Solde pointé (app)')}</span><strong>${formatCurrency(reconciled, wallet.currency)}</strong></div>
        <div style="display:flex;justify-content:space-between;" class="fs-14 mb-4"><span>${tr('Solde du relevé')}</span><strong>${formatCurrency(statementBalance, wallet.currency)}</strong></div>
        <div style="display:flex;justify-content:space-between;font-size:15px;font-weight:700;color:${isBalanced ? 'var(--pos)' : 'var(--neg)'};"><span>${tr('Écart')}</span><strong>${formatCurrency(diff, wallet.currency)}</strong></div>
      </div>
      ${isBalanced
        ? `<p class="empty-state" style="padding:8px 0;">${svgIcon('check', 16)} ${tr('Rapprochement exact, aucun écart.')}</p>`
        : unreconciled.length
          ? `<p class="fs-13 c-muted mb-8">${tr('{count} transaction(s) non pointée(s) jusqu\'à cette date — pointez celles qui apparaissent sur le relevé pour résorber l\'écart :', { count: unreconciled.length })}</p>
             <div id="recon-tx-list">${unreconciled.map((t) => reconTxRowHtml(t, wallet.currency, wallet.id)).join('')}</div>`
          : `<p class="empty-state" style="padding:8px 0;">${tr("Aucune transaction non pointée sur cette période — l'écart provient peut-être d'une transaction manquante ou d'une date de relevé incorrecte.")}</p>`
      }`;

    resultEl.querySelectorAll('[data-recon-tx]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const txId = btn.dataset.reconTx;
        const all = await dbGetAll(STORES.TRANSACTIONS);
        const t = all.find((x) => x.id === txId);
        if (!t) return;
        const before = { ...t };
        t.reconciled = true;
        await dbPut(STORES.TRANSACTIONS, t);
        await logAudit({ entityType: 'transaction', entityId: t.id, action: 'update', before, after: t, note: tr('Pointée (rapprochement assisté)') });
        notifyDataChanged('transactions');
        renderResult();
      });
    });
  }

  (async () => {
    const wallets = (await dbGetAll(STORES.WALLETS)).filter((w) => !w.archived);
    walletSelect.innerHTML = wallets.map((w) => `<option value="${escapeHtml(w.id)}">${escapeHtml(w.name)} (${escapeHtml(w.currency)})</option>`).join('');
  })();

  modal.el.querySelector('#recon-calc').addEventListener('click', renderResult);
}

/* ==========================================================================
   Liste des transactions (vue complète, filtrable)
   ========================================================================== */
const filters = { monthKey: currentMonthKey(), walletId: '', categoryId: '', type: '', reconciled: '', tag: '', exceptional: '' };
/** Remet l'écran sur le mois en cours (app.js, quand le mois change alors que l'application est restée ouverte). */
export function resetTransactionsMonth() { filters.monthKey = currentMonthKey(); }
let bulkMode = false;
const selectedIds = new Set();
let visibleIds = [];

/** Pastille de la ligne : l'icône et la couleur de la catégorie quand elle en a une, sinon la flèche entrée/sortie/virement. */
function txIconHtml(t) {
  const look = t.type !== 'transfer' ? knownCategoryLook(t.category) : null;
  if (!look) return `<div class="tx-icon">${TX_ICONS[t.type] || ''}</div>`;
  const color = escapeHtml(look.color);
  return `<div class="tx-icon" style="color:${color};background:${color}22;">${svgIcon(look.icon, 18)}</div>`;
}

function txRowHtml(t) {
  const isTransfer = t.type === 'transfer';
  const title = isTransfer ? `${t.wallet?.name || '—'} → ${t.targetWallet?.name || '—'}` : (t.category?.name || tr('Sans catégorie'));
  const received = transferReceivedLabel(t);
  const sub = `${escapeHtml(t.wallet?.name || '')} · ${formatDate(t.date)}${received ? ' · ' + escapeHtml(received) : ''}${t.note ? ' · ' + escapeHtml(t.note) : ''}${t.splitGroupId ? ' · ' + tr('Scindée') : ''}`;
  const sign = t.type === 'income' ? '+' : t.type === 'expense' ? '−' : '';
  const cls = t.type === 'income' ? 'pos' : t.type === 'expense' ? 'neg' : '';
  const currency = t.wallet?.currency || 'EUR';
  // Badge « Exceptionnelle » : dépense hors suivi mensuel (voir ledger.js, markExceptionalTransactions).
  const badges = [
    ...(t.isExceptional ? [`<span class="badge badge-accent">${escapeHtml(tr('Exceptionnelle'))}</span>`] : []),
    // Saisie par l'aidant (code aidant, db.js) : le propriétaire la repère dans la liste.
    ...(t.enteredBy === 'helper' ? [`<span class="badge">${escapeHtml(tr('Saisi par l\'aidant'))}</span>`] : []),
    ...(t.tags || []).map((tag) => `<span class="badge">${escapeHtml(tag)}</span>`),
  ];
  const tagsHtml = badges.length ? `<div class="tx-tags">${badges.join('')}</div>` : '';
  const checkboxHtml = bulkMode
    ? `<input type="checkbox" class="tx-select" data-tx-select="${escapeHtml(t.id)}" ${selectedIds.has(t.id) ? 'checked' : ''} style="width:18px;height:18px;flex-shrink:0;">`
    : '';

  return `
    <div class="tx-row" data-tx-id="${escapeHtml(t.id)}">
      ${checkboxHtml}
      ${txIconHtml(t)}
      <div class="tx-main">
        <div class="tx-title">${escapeHtml(title)}</div>
        <div class="tx-sub">${sub}</div>
        ${tagsHtml}
      </div>
      <div class="tx-amount amount ${cls}" data-value="${t.amount}">${sign}${formatCurrency(t.amount, currency)}</div>
      <div class="card-actions">
        ${receiptsOf(t).length ? `<button type="button" class="icon-btn" data-action="view-receipt" aria-label="${tr('Voir le justificatif')}" title="${tr('Voir le justificatif')}">${RECEIPT_ICON}</button>` : ''}
        <button type="button" class="icon-btn" data-action="reconcile" aria-label="${t.reconciled ? tr('Pointée (cliquer pour annuler)') : tr('Marquer comme pointée')}" title="${t.reconciled ? tr('Pointée (cliquer pour annuler)') : tr('Marquer comme pointée')}" style="color:${t.reconciled ? 'var(--pos)' : 'var(--text-faint)'}">
          ${t.reconciled ? CHECK_CIRCLE : EMPTY_CIRCLE}
        </button>
        <button type="button" class="icon-btn" data-action="edit" aria-label="${tr('Modifier')}" title="${tr('Modifier')}">${EDIT_ICON}</button>
        <button type="button" class="icon-btn" data-action="delete" aria-label="${tr('Supprimer')}" title="${tr('Supprimer')}">${DELETE_ICON}</button>
      </div>
    </div>`;
}

async function renderList() {
  const container = document.getElementById('transactions-list');
  if (!container) return;
  let rows = await getEnrichedTransactions({
    monthKey: filters.monthKey,
    walletId: filters.walletId || null,
    categoryId: filters.categoryId || null,
    type: filters.type || null,
  });
  if (filters.tag) rows = rows.filter((r) => (r.tags || []).includes(filters.tag));
  if (filters.reconciled === 'yes') rows = rows.filter((r) => r.reconciled);
  if (filters.reconciled === 'no') rows = rows.filter((r) => !r.reconciled);
  // Dépenses exceptionnelles (hors suivi mensuel) : `isExceptional` est posé par ledger.js (case de la transaction, sinon sa catégorie).
  if (filters.exceptional === 'yes') rows = rows.filter((r) => r.isExceptional);
  if (filters.exceptional === 'no') rows = rows.filter((r) => !r.isExceptional);
  visibleIds = rows.map((r) => r.id);
  for (const id of [...selectedIds]) { if (!visibleIds.includes(id)) selectedIds.delete(id); }

  container.innerHTML = rows.length ? rows.map(txRowHtml).join('') : `<div class="tx-empty">${tr('Aucune transaction pour ces filtres.')}</div>`;

  if (bulkMode) {
    container.querySelectorAll('[data-tx-select]').forEach((cb) => {
      cb.addEventListener('change', () => {
        if (cb.checked) selectedIds.add(cb.dataset.txSelect);
        else selectedIds.delete(cb.dataset.txSelect);
        renderBulkBar();
      });
    });
  }
  renderBulkBar();
}

/* ---------- Sélection multiple / édition groupée ---------- */
function toggleBulkMode(on) {
  bulkMode = on;
  selectedIds.clear();
  document.getElementById('transaction-bulk-toggle-btn')?.classList.toggle('is-active', on);
  renderList();
}

async function openBulkCategorizeModal() {
  const categories = await dbGetAll(STORES.CATEGORIES);
  const roots = categories.filter((c) => !c.parentId);
  const optionsHtml = roots.map((r) => {
    const children = categories.filter((c) => c.parentId === r.id).map((ch) => `<option value="${escapeHtml(ch.id)}">— ${escapeHtml(ch.name)}</option>`).join('');
    return `<option value="${escapeHtml(r.id)}">${escapeHtml(r.name)}</option>${children}`;
  }).join('');
  const modal = openModal(`
    <div class="form-row"><label>${tr('Nouvelle catégorie pour {count} transaction(s)', { count: selectedIds.size })}</label><select id="bulk-category-select">${optionsHtml}</select></div>
    <button type="button" class="btn btn-primary btn-block" id="bulk-category-confirm">${tr('Appliquer')}</button>
  `, { title: tr('Changer la catégorie') });

  modal.el.querySelector('#bulk-category-confirm').addEventListener('click', async () => {
    const categoryId = modal.el.querySelector('#bulk-category-select').value;
    const all = await dbGetAll(STORES.TRANSACTIONS);
    for (const id of selectedIds) {
      const t = all.find((x) => x.id === id);
      if (!t) continue;
      const before = { ...t };
      t.categoryId = categoryId;
      await dbPut(STORES.TRANSACTIONS, t);
      await logAudit({ entityType: 'transaction', entityId: t.id, action: 'update', before, after: t, note: tr('Catégorisation groupée') });
    }
    modal.close();
    showToast(tr('{count} transaction(s) recatégorisée(s).', { count: selectedIds.size }));
    notifyDataChanged('transactions');
  });
}

async function bulkSetReconciled(reconciled) {
  const all = await dbGetAll(STORES.TRANSACTIONS);
  for (const id of selectedIds) {
    const t = all.find((x) => x.id === id);
    if (!t || t.reconciled === reconciled) continue;
    const before = { ...t };
    t.reconciled = reconciled;
    await dbPut(STORES.TRANSACTIONS, t);
    await logAudit({ entityType: 'transaction', entityId: t.id, action: 'update', before, after: t, note: reconciled ? tr('Pointée (groupé)') : tr('Dépointée (groupé)') });
  }
  showToast(tr('{count} transaction(s) mise(s) à jour.', { count: selectedIds.size }));
  notifyDataChanged('transactions');
}

async function bulkDelete() {
  const allTx = await dbGetAll(STORES.TRANSACTIONS);
  const linkedIds = new Set(allTx.filter((x) => selectedIds.has(x.id) && transactionLinkKind(x)).map((x) => x.id));
  if (linkedIds.size) {
    linkedIds.forEach((id) => selectedIds.delete(id));
    showToast(tr('{count} transaction(s) liée(s) à une dette, un investissement, une tontine ou une dépense partagée ne peuvent pas être supprimées ici : supprimez l\'élément d\'origine.', { count: linkedIds.size }));
    if (!selectedIds.size) { notifyDataChanged('transactions'); return; }
  }
  const count = selectedIds.size;
  const ok = await confirmDialog(tr('Supprimer {count} transaction(s) sélectionnée(s) ?', { count }), { danger: true, requirePin: true, confirmText: tr('Supprimer') });
  if (!ok) return;
  const all = await dbGetAll(STORES.TRANSACTIONS);
  const deleted = [];
  for (const id of selectedIds) {
    const t = all.find((x) => x.id === id);
    if (!t) continue;
    deleted.push(t);
    await dbDelete(STORES.TRANSACTIONS, id);
    await logAudit({ entityType: 'transaction', entityId: id, action: 'delete', before: t, note: tr('Suppression groupée') });
  }
  selectedIds.clear();
  notifyDataChanged('transactions');
  showToast(tr('{count} transaction(s) supprimée(s).', { count: deleted.length }), {
    actionLabel: tr('Annuler'),
    onAction: async () => {
      for (const t of deleted) {
        await dbAdd(STORES.TRANSACTIONS, t);
        await logAudit({ entityType: 'transaction', entityId: t.id, action: 'create', after: t, note: tr('Restaurée (annulation groupée)') });
      }
      showToast(tr('{count} transaction(s) restaurée(s).', { count: deleted.length }));
      notifyDataChanged('transactions');
    },
  });
}

async function renderBulkBar() {
  const bar = document.getElementById('transactions-bulk-bar');
  if (!bar) return;
  if (!bulkMode) { bar.hidden = true; bar.innerHTML = ''; return; }
  bar.hidden = false;
  const count = selectedIds.size;
  const allSelected = visibleIds.length > 0 && count === visibleIds.length;
  bar.innerHTML = `
    <div class="filters-bar" style="align-items:center;background:var(--surface-alt);border-radius:10px;padding:8px 12px;">
      <span class="fs-13 fw-700">${tr('{count} sélectionnée(s)', { count })}</span>
      <button type="button" class="btn btn-ghost" id="bulk-select-all">${allSelected ? tr('Tout désélectionner') : tr('Tout sélectionner')}</button>
      ${count ? `
        <button type="button" class="btn btn-ghost" id="bulk-categorize">${tr('Changer la catégorie')}</button>
        <button type="button" class="btn btn-ghost" id="bulk-reconcile">${tr('Marquer pointées')}</button>
        <button type="button" class="btn btn-ghost" id="bulk-unreconcile">${tr('Marquer non pointées')}</button>
        <button type="button" class="btn btn-danger" id="bulk-delete">${tr('Supprimer')}</button>
      ` : ''}
    </div>`;

  bar.querySelector('#bulk-select-all').addEventListener('click', () => {
    if (allSelected) selectedIds.clear();
    else visibleIds.forEach((id) => selectedIds.add(id));
    renderList();
  });
  bar.querySelector('#bulk-categorize')?.addEventListener('click', () => openBulkCategorizeModal());
  bar.querySelector('#bulk-reconcile')?.addEventListener('click', () => bulkSetReconciled(true));
  bar.querySelector('#bulk-unreconcile')?.addEventListener('click', () => bulkSetReconciled(false));
  bar.querySelector('#bulk-delete')?.addEventListener('click', () => bulkDelete());
}

async function renderFiltersBar() {
  const bar = document.getElementById('transactions-filters');
  if (!bar) return;
  const [wallets, categories, allTx] = await Promise.all([dbGetAll(STORES.WALLETS), dbGetAll(STORES.CATEGORIES), dbGetAll(STORES.TRANSACTIONS)]);
  const tagList = [...new Set(allTx.flatMap((x) => x.tags || []))].sort((a, b) => a.localeCompare(b));
  if (filters.tag && !tagList.includes(filters.tag)) filters.tag = '';

  bar.innerHTML = `
    <div style="display:flex;align-items:center;gap:4px;">
      <button type="button" class="icon-btn" id="tx-prev-month" aria-label="${tr('Mois précédent')}">‹</button>
      <strong style="min-width:130px;display:inline-block;" class="ta-center">${formatMonthLabel(filters.monthKey)}</strong>
      <button type="button" class="icon-btn" id="tx-next-month" aria-label="${tr('Mois suivant')}">›</button>
    </div>
    <select id="tx-filter-wallet" aria-label="${tr('Portefeuille')}"><option value="">${tr('Tous les portefeuilles')}</option>${wallets.map((w) => `<option value="${escapeHtml(w.id)}" ${filters.walletId === w.id ? 'selected' : ''}>${escapeHtml(w.name)}</option>`).join('')}</select>
    <select id="tx-filter-category" aria-label="${tr('Catégorie')}"><option value="">${tr('Toutes catégories')}</option>${categories.map((c) => `<option value="${escapeHtml(c.id)}" ${filters.categoryId === c.id ? 'selected' : ''}>${escapeHtml(c.name)}</option>`).join('')}</select>
    <select id="tx-filter-type" aria-label="${tr('Type')}">
      <option value="">${tr('Tous types')}</option>
      <option value="income" ${filters.type === 'income' ? 'selected' : ''}>${tr('Recettes')}</option>
      <option value="expense" ${filters.type === 'expense' ? 'selected' : ''}>${tr('Dépenses')}</option>
      <option value="transfer" ${filters.type === 'transfer' ? 'selected' : ''}>${tr('Transferts')}</option>
    </select>
    ${tagList.length ? `<select id="tx-filter-tag"><option value="">${tr('Toutes étiquettes')}</option>${tagList.map((tg) => `<option value="${escapeHtml(tg)}" ${filters.tag === tg ? 'selected' : ''}>${escapeHtml(tg)}</option>`).join('')}</select>` : ''}
    <select id="tx-filter-reconciled" aria-label="${tr('Rapprochement')}">
      <option value="">${tr('Rapprochement : toutes')}</option>
      <option value="yes" ${filters.reconciled === 'yes' ? 'selected' : ''}>${tr('Pointées')}</option>
      <option value="no" ${filters.reconciled === 'no' ? 'selected' : ''}>${tr('Non pointées')}</option>
    </select>
    <select id="tx-filter-exceptional" aria-label="${tr('Dépenses exceptionnelles')}">
      <option value="">${tr('Exceptionnelles : toutes')}</option>
      <option value="yes" ${filters.exceptional === 'yes' ? 'selected' : ''}>${tr('Exceptionnelles seulement')}</option>
      <option value="no" ${filters.exceptional === 'no' ? 'selected' : ''}>${tr('Sans les exceptionnelles')}</option>
    </select>`;

  bar.querySelector('#tx-prev-month').onclick = () => { filters.monthKey = monthKeyOffset(filters.monthKey, -1); renderTransactions(); };
  bar.querySelector('#tx-next-month').onclick = () => { filters.monthKey = monthKeyOffset(filters.monthKey, 1); renderTransactions(); };
  bar.querySelector('#tx-filter-wallet').onchange = (e) => { filters.walletId = e.target.value; renderList(); };
  bar.querySelector('#tx-filter-category').onchange = (e) => { filters.categoryId = e.target.value; renderList(); };
  bar.querySelector('#tx-filter-type').onchange = (e) => { filters.type = e.target.value; renderList(); };
  bar.querySelector('#tx-filter-reconciled').onchange = (e) => { filters.reconciled = e.target.value; renderList(); };
  bar.querySelector('#tx-filter-exceptional').onchange = (e) => { filters.exceptional = e.target.value; renderList(); };
  const tagSelect = bar.querySelector('#tx-filter-tag');
  if (tagSelect) tagSelect.onchange = (e) => { filters.tag = e.target.value; renderList(); };
}

/** Garde-fou : part des dépenses exceptionnelles de l'année dans les revenus de l'année. Si presque tout devenait
    « exceptionnel », la discipline mesurée (qui les écarte) ne voudrait plus rien dire. Affichée seulement s'il y en a. */
async function renderExceptionalStrip() {
  const strip = document.getElementById('transactions-exceptional-strip');
  if (!strip) return;
  const year = Number(filters.monthKey.slice(0, 4)) || new Date().getFullYear();
  const share = await computeExceptionalShare(year);
  if (!(share.exceptional > 0.005)) { strip.hidden = true; return; }
  const high = share.percent !== null && share.percent >= EXCEPTIONAL_SHARE_WARNING_PCT;
  const text = share.percent === null
    ? tr('Dépenses exceptionnelles de {year} : {amount} (aucun revenu enregistré cette année).', { year, amount: formatCurrency(share.exceptional, share.currency) })
    : tr('Dépenses exceptionnelles de {year} : {amount}, soit {pct} % de vos revenus.', { year, amount: formatCurrency(share.exceptional, share.currency), pct: Math.round(share.percent) });
  strip.className = `fs-13 mb-10 ${high ? 'c-neg' : 'c-muted'}`;
  strip.textContent = high ? `${text} ${tr('Vérifiez que tout est vraiment exceptionnel : au-delà, votre suivi mensuel ne dit plus grand-chose.')}` : text;
  strip.hidden = false;
}

export async function renderTransactions() {
  await renderFiltersBar();
  await renderList();
  await renderExceptionalStrip();
}

export function initTransactionsModule() {
  document.getElementById('transaction-add-btn')?.addEventListener('click', () => openQuickAdd());
  document.getElementById('transaction-reconcile-btn')?.addEventListener('click', () => openReconciliationModal());
  initSmsImport();
  document.getElementById('transaction-bulk-toggle-btn')?.addEventListener('click', () => toggleBulkMode(!bulkMode));

  document.getElementById('transactions-list')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const row = e.target.closest('[data-tx-id]');
    const txId = row?.dataset.txId;
    // Une seule ligne : lecture par identifiant (relire toute la table, photos comprises, à chaque clic coûtait ~100 ms avec 5 ans d'historique).
    const t = await dbGet(STORES.TRANSACTIONS, txId);
    if (!t) return;

    if (btn.dataset.action === 'view-receipt') {
      const receipts = receiptsOf(t);
      if (receipts.length) openReceiptViewer(receipts);
    } else if (btn.dataset.action === 'reconcile') {
      const before = { ...t };
      t.reconciled = !t.reconciled;
      await dbPut(STORES.TRANSACTIONS, t);
      await logAudit({ entityType: 'transaction', entityId: t.id, action: 'update', before, after: t, note: t.reconciled ? tr('Pointée') : tr('Dépointée') });
      renderList();
    } else if (btn.dataset.action === 'edit') {
      openQuickAdd({ editTransaction: t });
    } else if (btn.dataset.action === 'delete') {
      if (transactionLinkKind(t)) {
        showToast(tr('Cette transaction est liée à {kind} : supprimez l\'élément d\'origine (elle sera retirée avec lui).', { kind: tr(LINK_KIND_LABELS[transactionLinkKind(t)]) }));
        return;
      }
      const ok = await confirmDialog(tr('Supprimer cette transaction ?'), { danger: true, requirePin: true, confirmText: tr('Supprimer') });
      if (ok) {
        await dbDelete(STORES.TRANSACTIONS, txId);
        await logAudit({ entityType: 'transaction', entityId: txId, action: 'delete', before: t });
        notifyDataChanged('transactions');
        showToast(tr('Transaction supprimée.'), {
          actionLabel: tr('Annuler'),
          onAction: async () => {
            await dbAdd(STORES.TRANSACTIONS, t);
            await logAudit({ entityType: 'transaction', entityId: t.id, action: 'create', after: t, note: tr('Restaurée (annulation)') });
            showToast(tr('Transaction restaurée.'));
            notifyDataChanged('transactions');
          },
        });
      }
    }
  });
}
