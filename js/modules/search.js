/* ==========================================================================
   Djignan Financial System — Recherche globale
   Cherche en mémoire (jeu de données personnel, donc petit) parmi
   transactions, portefeuilles, dettes/créances, objectifs d'épargne,
   investissements, comptes gardés, dépenses partagées, projets collectifs,
   provisions et tontines, par mots ou par montant. Ouverture via l'icône loupe ou Ctrl/Cmd+K.
   ========================================================================== */

import { STORES, dbGetAll, getSetting } from '../db.js';
import { getEnrichedTransactions } from '../ledger.js';
import { formatCurrency, formatDate, formatMonthLabel, escapeHtml, debounce, trackEscapableModal } from '../utils.js';
// Aliasé en tr (pas t) : ce fichier utilise `t` comme nom de variable pour une transaction dans
// collectSearchIndex() — même piège documenté dans dashboard.js/transactions.js/debts.js/tools.js/
// reports-extras.js.
import { isQuestion, askLocally, normalizeText } from '../nl-query.js';
import { parseAmountToken } from '../mobile-money-parser.js';
import { t as tr } from '../i18n.js';
import { bus, EVENTS } from '../state.js';
// Un résultat s'ouvre directement dans le formulaire de modification de son module (la modale de
// recherche reste ouverte dessous et se rafraîchit après l'enregistrement).
import { openQuickAdd } from './transactions.js';
import { openWalletModal } from './wallets.js';
import { openDebtModal } from './debts.js';
import { openGoalModal } from './savings.js';
import { openInvestmentModal } from './investments.js';
import { openAccountModal } from './kept-accounts.js';
import { openTontineDetail, potAmount } from './tontines.js';
import { showBudgetsTab } from './budgets.js';
import { loadProvisions } from './provisions.js';
import { sanitizeProjects, projectTotals } from '../group-project.js';
import { icon as svgIcon } from '../icons.js';

/** Nombre de résultats affichés d'un coup ; le bouton « Afficher plus » ajoute la suite. */
const PAGE_SIZE = 40;

// Valeurs traduites à l'usage via tr(...) (voir resultRowHtml ci-dessous), jamais ici — mêmes
// conventions que ASSET_CLASSES (investments.js) : les clés sont des identifiants internes de type,
// jamais du texte d'interface.
const TYPE_LABELS = {
  transaction: 'Transaction',
  wallet: 'Portefeuille',
  debt: 'Dette',
  receivable: 'Créance',
  savings: 'Épargne',
  investment: 'Investissement',
  keptAccount: 'Compte gardé',
  sharedExpense: 'Dépense partagée',
  tontine: 'Tontine',
  groupProject: 'Projet collectif',
  provision: 'Provision',
};

function openScreenOf(item) {
  if (item.tab) showBudgetsTab(item.tab);
  document.querySelector(`[data-view-target="${item.view}"]`)?.click();
}

/* ---------- Correspondance (pure, testée) ---------- */

/** Texte comparable : minuscules, sans accents ni ligatures (« marche » trouve « Marché »), et milliers
    recollés (« 45 000 » = « 45000 »). Appliqué à la recherche ET à ce qui est cherché. */
export function foldText(value) {
  return normalizeText(value).replace(/œ/g, 'oe').replace(/æ/g, 'ae').replace(/(\d) (?=\d{3}(?!\d))/g, '$1');
}

/** Découpe la recherche en mots, tous exigés, dans n'importe quel ordre. La monnaie écrite autour
    d'un montant (« 45 000 F CFA », « 12 € ») est retirée. */
export function queryTerms(query) {
  return foldText(query)
    .replace(/(\d) ?(?:f ?cfa|cfa|f|€|\$)(?![a-z0-9])/g, '$1')
    .replace(/(^| )[€$] ?(?=\d)/g, '$1')
    .split(' ')
    .filter(Boolean);
}

/** Chaque mot doit se trouver dans le texte de l'élément, ou être exactement l'un de ses montants. */
function matchesTerms(item, terms) {
  const text = foldText(item.haystack);
  return terms.every((term) => {
    if (text.includes(term)) return true;
    const amount = parseAmountToken(term);
    return amount !== null && (item.amounts || []).some((a) => Math.abs(Math.abs(Number(a)) - amount) < 0.005);
  });
}

/** Les filtres avancés n'ont de sens que pour une transaction (portefeuille, catégorie, type, montant,
    date) : dès qu'un seul est actif, les autres résultats sont exclus, comme annoncé à l'écran
    (« S'applique aux transactions uniquement »). */
function passesFilters(item, f) {
  if (item.type !== 'transaction') return false;
  if (f.walletId && item.walletId !== f.walletId) return false;
  if (f.categoryId && item.categoryId !== f.categoryId) return false;
  if (f.txType && item.txType !== f.txType) return false;
  if (f.amountMin != null && item.amountValue < f.amountMin) return false;
  if (f.amountMax != null && item.amountValue > f.amountMax) return false;
  if (f.dateFrom && item.dateValue < f.dateFrom) return false;
  if (f.dateTo && item.dateValue > f.dateTo) return false;
  return true;
}

/** Résultats pour un texte et/ou des filtres ; `null` quand rien n'est demandé (on montre alors l'aide).
    Un filtre seul suffit : « Dépenses » sans aucun mot liste toutes les dépenses. */
export function searchItems(items, query, filters = {}) {
  const terms = queryTerms(query);
  const filtering = Object.values(filters).some((v) => v !== null && v !== undefined && v !== '');
  if (!terms.length && !filtering) return null;
  return items.filter((item) => matchesTerms(item, terms) && (!filtering || passesFilters(item, filters)));
}

/* ---------- Index ---------- */

export async function collectSearchIndex() {
  const [keptAccountsEnabled, tontinesEnabled] = await Promise.all([
    getSetting('keptAccountsEnabled', false),
    getSetting('tontinesEnabled', false),
  ]);
  const [transactions, wallets, debts, savingsGoals, investments, sharedExpenses, participants, keptAccounts, tontines] = await Promise.all([
    // Pas de limit : un plafond silencieux (500 auparavant) rendait les transactions plus
    // anciennes introuvables sans que rien ne le signale — un utilisateur de plusieurs années
    // (des milliers de transactions, voir le jeu de test de performance dans CLAUDE.md §6, 14 août)
    // ne pouvait tout simplement pas retrouver une note ancienne par la recherche.
    getEnrichedTransactions(),
    dbGetAll(STORES.WALLETS),
    dbGetAll(STORES.DEBTS),
    dbGetAll(STORES.SAVINGS_GOALS),
    dbGetAll(STORES.INVESTMENTS),
    dbGetAll(STORES.SHARED_EXPENSES),
    dbGetAll(STORES.PARTICIPANTS),
    keptAccountsEnabled ? dbGetAll(STORES.KEPT_ACCOUNTS) : Promise.resolve([]),
    tontinesEnabled ? dbGetAll(STORES.TONTINES) : Promise.resolve([]),
  ]);

  const [groupProjects, provisions, baseCurrency] = await Promise.all([
    getSetting('groupProjects', []).then(sanitizeProjects),
    loadProvisions(),
    getSetting('baseCurrency', 'EUR'),
  ]);

  const items = [];

  // Les transactions sont ajoutées EN DERNIER : elles sont des milliers, et le nom d'un portefeuille
  // figure dans chacune — placées en tête, elles repoussaient le portefeuille hors des premiers résultats.
  for (const w of wallets.filter((w) => !w.archived)) {
    items.push({
      type: 'wallet', store: STORES.WALLETS, id: w.id,
      haystack: w.name,
      title: w.name,
      sub: w.currency,
      view: 'wallets',
    });
  }
  for (const d of debts) {
    items.push({
      type: d.type === 'debt' ? 'debt' : 'receivable', store: STORES.DEBTS, id: d.id,
      haystack: `${d.personName} ${d.note || ''}`,
      title: d.personName,
      sub: formatCurrency(d.principal, d.currency),
      amounts: [d.principal],
      view: 'debts',
    });
  }
  for (const g of savingsGoals.filter((g) => !g.archived)) {
    items.push({
      type: 'savings', store: STORES.SAVINGS_GOALS, id: g.id,
      haystack: g.name,
      title: g.name,
      sub: `${formatCurrency(g.currentAmount, g.currency)} / ${formatCurrency(g.targetAmount, g.currency)}`,
      amounts: [g.currentAmount, g.targetAmount],
      view: 'savings',
    });
  }
  for (const inv of investments) {
    items.push({
      type: 'investment', store: STORES.INVESTMENTS, id: inv.id,
      haystack: inv.name,
      title: inv.name,
      sub: formatCurrency(inv.capitalInvested, inv.currency),
      amounts: [inv.capitalInvested],
      view: 'investments',
    });
  }
  for (const acc of keptAccounts.filter((a) => !a.archived)) {
    items.push({
      type: 'keptAccount', store: STORES.KEPT_ACCOUNTS, id: acc.id,
      haystack: `${acc.ownerName} ${acc.note || ''}`,
      title: acc.ownerName,
      sub: acc.currency,
      view: 'keptAccounts',
    });
  }
  for (const exp of sharedExpenses) {
    const payer = participants.find((p) => p.id === exp.paidBy);
    items.push({
      type: 'sharedExpense', store: STORES.SHARED_EXPENSES, id: exp.id,
      haystack: `${exp.description} ${payer?.name || ''}`,
      title: exp.description,
      sub: tr('Payé par {payer} · {date}', { payer: payer?.name || '?', date: formatDate(exp.date) }),
      amount: formatCurrency(exp.amount, exp.currency),
      amounts: [exp.amount],
      view: 'shared',
    });
  }
  for (const project of groupProjects) {
    const totals = projectTotals(project);
    const contributions = project.contributions || [];
    items.push({
      type: 'groupProject', store: STORES.SETTINGS, id: project.id,
      haystack: `${project.name} ${contributions.map((c) => `${c.who || ''} ${c.note || ''}`).join(' ')}`,
      title: project.name,
      sub: tr('Collecté : {amount}', { amount: formatCurrency(totals.collected, project.currency) }),
      amount: formatCurrency(totals.target, project.currency),
      amounts: [totals.target, totals.collected, ...contributions.map((c) => c.amount)],
      view: 'shared',
    });
  }
  for (const prov of provisions) {
    items.push({
      type: 'provision', store: STORES.SETTINGS, id: prov.id,
      haystack: prov.name,
      title: prov.name,
      sub: prov.eventMonthKey ? tr('Provision pour {month}', { month: formatMonthLabel(prov.eventMonthKey) }) : '',
      amount: formatCurrency(prov.targetAmount, baseCurrency),
      amounts: [prov.targetAmount],
      view: 'budgets',
      tab: 'provisions', // l'écran Budgets s'ouvre sur cet onglet
    });
  }
  for (const tontine of tontines) {
    const members = tontine.members || [];
    items.push({
      type: 'tontine', store: STORES.TONTINES, id: tontine.id,
      haystack: `${tontine.name} tontine ${members.filter((m) => !m.isMe).map((m) => m.name).join(' ')}`,
      title: tontine.name,
      sub: tr('{n} membres', { n: members.length }),
      amount: formatCurrency(tontine.amount, tontine.currency),
      amounts: members.length ? [tontine.amount, potAmount(tontine)] : [tontine.amount], // cotisation et pot
      view: 'tontines',
    });
  }
  for (const t of transactions) {
    items.push({
      type: 'transaction', store: STORES.TRANSACTIONS, id: t.id,
      haystack: `${t.note || ''} ${t.category?.name || ''} ${t.wallet?.name || ''} ${(t.tags || []).join(' ')}`,
      title: t.category?.name || t.note || tr('Transaction'),
      sub: `${t.wallet?.name || ''} · ${formatDate(t.date)}${t.note ? ' · ' + t.note : ''}${t.tags?.length ? ' · #' + t.tags.join(' #') : ''}`,
      amount: formatCurrency(t.amount, t.wallet?.currency || 'EUR'),
      amounts: [t.amount, t.targetAmount].filter((a) => a != null), // envoyé, et reçu pour un virement entre devises
      amountValue: Number(t.amount) || 0,
      dateValue: t.date || '',
      walletId: t.walletId || null,
      categoryId: t.categoryId || null,
      txType: t.type,
      view: 'transactions',
    });
  }

  return items;
}

/** Ouvre le formulaire de modification de l'élément (relu en base, donc toujours à jour).
    Les dépenses partagées n'ont pas de formulaire de modification : on ouvre leur écran.
    Renvoie false si l'élément n'existe plus (supprimé depuis l'ouverture de la recherche). */
const EDITORS = {
  transaction: (rec) => openQuickAdd({ editTransaction: rec }),
  wallet: (rec) => openWalletModal(rec),
  debt: (rec) => openDebtModal(rec),
  receivable: (rec) => openDebtModal(rec),
  savings: (rec) => openGoalModal(rec),
  investment: (rec) => openInvestmentModal(rec),
  keptAccount: (rec) => openAccountModal(rec),
  tontine: (rec) => openTontineDetail(rec.id), // la fiche du tour en cours, comme sa carte
};

function resultRowHtml(item, i) {
  return `
    <div class="search-result-row">
      <button type="button" class="search-result" data-index="${i}" title="${escapeHtml(tr(item.type === 'tontine' ? 'Ouvrir la fiche' : EDITORS[item.type] ? 'Modifier' : 'Ouvrir dans son écran'))}">
        <span class="badge badge-accent search-result-badge">${tr(TYPE_LABELS[item.type])}</span>
        <span class="search-result-body">
          <span class="search-result-title">${escapeHtml(item.title)}</span>
          <span class="search-result-sub">${escapeHtml(item.sub)}</span>
        </span>
        ${item.amount ? `<span class="search-result-amount">${escapeHtml(item.amount)}</span>` : ''}
      </button>
      ${EDITORS[item.type] ? `<button type="button" class="icon-btn search-result-go" data-go-index="${i}" aria-label="${tr('Ouvrir dans son écran')}" title="${tr('Ouvrir dans son écran')}">
        ${svgIcon('external', 16)}
      </button>` : ''}
    </div>`;
}

/** Aide affichée tant que rien n'est tapé : ce qu'on peut chercher ET des questions prêtes à toucher
    (la réponse en langage naturel, voir nl-query.js, resterait sinon une fonction que personne ne trouve). */
const EXAMPLE_QUESTIONS = ['Combien ai-je dépensé ce mois ?', 'Qui me doit de l\'argent ?', 'Quel est mon solde ?', 'Ma plus grosse dépense ce mois ?'];
function searchHelpHtml() {
  return `<div class="empty-state">
    <p style="margin:0 0 10px;">${tr("Tapez un mot ou un montant pour rechercher parmi vos transactions, portefeuilles, dettes, objectifs d'épargne, investissements, comptes gardés, dépenses partagées, projets collectifs, provisions et tontines.")}</p>
    <p style="margin:0 0 8px;" class="fw-600">${tr('Ou posez une question :')}</p>
    <div class="qa-chips" style="justify-content:center;">${EXAMPLE_QUESTIONS.map((q) => `<button type="button" class="qa-chip search-example">${escapeHtml(tr(q))}</button>`).join('')}</div>
  </div>`;
}

export function openGlobalSearch() {
  document.querySelectorAll('.modal-backdrop[data-modal="search"]').forEach((el) => el.remove());

  const root = document.getElementById('modal-root');
  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  backdrop.dataset.modal = 'search';
  backdrop.innerHTML = `
    <div class="modal-card search-modal" role="dialog" aria-modal="true" aria-label="${tr('Rechercher')}">
      <div class="search-input-row">
        ${svgIcon('search', 18)}
        <input type="text" id="search-input" placeholder="${tr('Rechercher, ou poser une question (ex : combien ai-je dépensé ce mois ?)')}" autocomplete="off">
        <button type="button" class="icon-btn" id="search-filters-toggle" aria-label="${tr('Filtres avancés')}" title="${tr('Filtres avancés (montant, dates)')}">
          ${svgIcon('filter', 18)}
        </button>
        <button type="button" class="icon-btn modal-close" aria-label="${tr('Fermer')}">
          ${svgIcon('close', 18)}
        </button>
      </div>
      <div id="search-advanced-filters" class="filters-bar" hidden style="padding:10px 20px;border-bottom:1px solid var(--border);">
        <select id="search-filter-wallet"><option value="">${tr('Tous les portefeuilles')}</option></select>
        <select id="search-filter-category"><option value="">${tr('Toutes catégories')}</option></select>
        <select id="search-filter-type">
          <option value="">${tr('Tous types')}</option>
          <option value="income">${tr('Recettes')}</option>
          <option value="expense">${tr('Dépenses')}</option>
          <option value="transfer">${tr('Transferts')}</option>
        </select>
        <input type="number" step="0.01" id="search-amount-min" placeholder="${tr('Montant min')}">
        <input type="number" step="0.01" id="search-amount-max" placeholder="${tr('Montant max')}">
        <input type="date" id="search-date-from" title="${tr('Du')}">
        <input type="date" id="search-date-to" title="${tr('Au')}">
        <span class="fs-12 c-faint">${tr("S'applique aux transactions uniquement")}</span>
      </div>
      <div id="search-answer" class="search-answer" aria-live="polite" hidden></div>
      <div id="search-results" class="search-results">${searchHelpHtml()}</div>
    </div>`;
  root.appendChild(backdrop);

  let offDataChanged = () => {};
  let untrackEscape = () => {};
  function close() {
    backdrop.remove();
    untrackEscape();
    offDataChanged();
  }
  backdrop.addEventListener('click', (e) => { if (e.target === backdrop) close(); });
  backdrop.querySelector('.modal-close').addEventListener('click', close);
  untrackEscape = trackEscapableModal(backdrop, close); // Échap ne ferme que la fenêtre du dessus (pile partagée avec openModal)

  const input = backdrop.querySelector('#search-input');
  const resultsEl = backdrop.querySelector('#search-results');
  const filtersBar = backdrop.querySelector('#search-advanced-filters');
  const walletEl = backdrop.querySelector('#search-filter-wallet');
  const categoryEl = backdrop.querySelector('#search-filter-category');
  const typeEl = backdrop.querySelector('#search-filter-type');
  const amountMinEl = backdrop.querySelector('#search-amount-min');
  const amountMaxEl = backdrop.querySelector('#search-amount-max');
  const dateFromEl = backdrop.querySelector('#search-date-from');
  const dateToEl = backdrop.querySelector('#search-date-to');
  let index = null;
  let shown = []; // résultats actuellement affichés (l'attribut data-index y renvoie)
  let limit = PAGE_SIZE;

  backdrop.querySelector('#search-filters-toggle').addEventListener('click', () => {
    filtersBar.hidden = !filtersBar.hidden;
  });

  Promise.all([dbGetAll(STORES.WALLETS), dbGetAll(STORES.CATEGORIES)]).then(([wallets, categories]) => {
    walletEl.innerHTML = `<option value="">${tr('Tous les portefeuilles')}</option>`
      + wallets.filter((w) => !w.archived).map((w) => `<option value="${escapeHtml(w.id)}">${escapeHtml(w.name)}</option>`).join('');
    categoryEl.innerHTML = `<option value="">${tr('Toutes catégories')}</option>`
      + categories.map((c) => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)}</option>`).join('');
  });

  const currentFilters = () => ({
    walletId: walletEl.value || null,
    categoryId: categoryEl.value || null,
    txType: typeEl.value || null,
    amountMin: amountMinEl.value !== '' ? parseFloat(amountMinEl.value) : null,
    amountMax: amountMaxEl.value !== '' ? parseFloat(amountMaxEl.value) : null,
    dateFrom: dateFromEl.value || null,
    dateTo: dateToEl.value || null,
  });

  // Question en langage naturel (« combien j'ai dépensé en taxi en septembre ? ») : réponse calculée en
  // local au-dessus des résultats de recherche. Silencieuse si la question n'est pas comprise.
  const answerEl = backdrop.querySelector('#search-answer');
  let answerSeq = 0;
  async function showAnswer() {
    const seq = ++answerSeq;
    const text = input.value;
    let answer = null;
    if (isQuestion(text)) { try { answer = await askLocally(text); } catch (err) { console.warn('[Question]', err); } }
    if (seq !== answerSeq) return; // une frappe plus récente a déjà relancé le calcul
    if (!answer) { answerEl.hidden = true; answerEl.innerHTML = ''; return; }
    answerEl.hidden = false;
    answerEl.innerHTML = `<div class="search-answer-text">${escapeHtml(answer.text)}</div>`
      + (answer.lines?.length ? `<ul class="search-answer-lines">${answer.lines.map((l) => `<li>${escapeHtml(l)}</li>`).join('')}</ul>` : '');
  }

  function renderResults() {
    // L'index (collectSearchIndex(), plusieurs lectures IndexedDB) peut encore être en cours de
    // chargement si l'utilisateur tape très vite juste après l'ouverture (Ctrl/Cmd+K) : le .then() qui
    // peuple index relance runSearch() une fois prêt, donc la requête déjà tapée n'est pas perdue.
    const matches = searchItems(index || [], input.value, currentFilters());
    if (matches === null) {
      shown = [];
      resultsEl.innerHTML = searchHelpHtml();
      return;
    }
    if (!index) return;
    shown = matches.slice(0, limit);
    // Jamais de liste coupée sans le dire : le bouton annonce combien il en reste.
    const more = matches.length > shown.length
      ? `<button type="button" class="btn btn-ghost btn-block search-more">${tr('Afficher plus ({shown} sur {total} résultats)', { shown: shown.length, total: matches.length })}</button>`
      : '';
    resultsEl.innerHTML = shown.length
      ? shown.map(resultRowHtml).join('') + more
      : `<div class="empty-state">${tr('Aucun résultat.')}</div>`;
  }

  const runSearch = debounce(() => {
    showAnswer();
    renderResults();
  }, 120);

  // Une recherche ou un filtre différent repart du début de la liste (une simple mise à jour des
  // données, elle, garde les résultats déjà dépliés).
  const onCriteriaChange = () => { limit = PAGE_SIZE; runSearch(); };
  input.addEventListener('input', onCriteriaChange);
  [walletEl, categoryEl, typeEl].forEach((el) => el.addEventListener('change', onCriteriaChange));
  [amountMinEl, amountMaxEl, dateFromEl, dateToEl].forEach((el) => el.addEventListener('input', onCriteriaChange));
  resultsEl.addEventListener('click', async (e) => {
    if (e.target.closest('.search-more')) { limit += PAGE_SIZE; renderResults(); return; }
    const example = e.target.closest('.search-example');
    if (example) { input.value = example.textContent; input.dispatchEvent(new Event('input')); input.focus(); return; }
    const go = e.target.closest('.search-result-go');
    if (go) {
      const item = shown[Number(go.dataset.goIndex)];
      if (!item) return;
      close();
      openScreenOf(item);
      return;
    }
    const btn = e.target.closest('.search-result');
    if (!btn) return;
    const item = shown[Number(btn.dataset.index)];
    if (!item) return;
    const edit = EDITORS[item.type];
    if (!edit) { close(); openScreenOf(item); return; }
    const record = (await dbGetAll(item.store)).find((r) => r.id === item.id);
    if (!record) {
      // Supprimé entre-temps : on rafraîchit la liste plutôt que d'ouvrir un formulaire vide.
      index = await collectSearchIndex();
      runSearch();
      return;
    }
    edit(record);
  });

  // Après une modification (ou suppression) faite depuis un résultat, la liste se met à jour toute seule.
  let refreshSeq = 0;
  offDataChanged = bus.on(EVENTS.DATA_CHANGED, async () => {
    // La modale peut avoir été retirée sans passer par close() (Ctrl+K pressé à nouveau).
    if (!backdrop.isConnected) { offDataChanged(); return; }
    const seq = ++refreshSeq;
    const items = await collectSearchIndex();
    if (seq !== refreshSeq || !backdrop.isConnected) return;
    index = items;
    runSearch();
  });

  collectSearchIndex().then((items) => { index = items; runSearch(); });

  setTimeout(() => input.focus(), 50);
}

export function initSearchModule() {
  document.getElementById('search-btn')?.addEventListener('click', () => openGlobalSearch());
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      openGlobalSearch();
    }
  });
}
