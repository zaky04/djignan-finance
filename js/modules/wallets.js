/* ==========================================================================
   Djignan Financial System — Module Portefeuilles & Devises
   ========================================================================== */

import { STORES, dbGetAll, dbPut, dbAdd, dbDelete, dbGetAllByIndex, logAudit, getSetting, setSetting } from '../db.js';
import { openSafeToSpendDetail } from './safe-to-spend-detail.js';
import { getAllWalletBalances, computeNetWorth, computeNetWorthHistory, computeNetWorthComposition, computeBudgetVsActual, computeSafeToSpend, computeEndOfMonthForecast, getEnrichedTransactions, computeSavingsAllocations, walletUsage, isDailyWallet, withdrawalLockedUntil, transferReceivedAmount } from '../ledger.js';
import { uuid, formatCurrency, formatDate, escapeHtml, todayISO, currentMonthKey, openModal, confirmDialog, showToast, currencySelectHtml, wireCurrencySelect, readCurrencyValue, safeNumber } from '../utils.js';
import { notifyDataChanged } from '../state.js';
import { renderExpensesByCategoryChart } from '../charts.js';
import { t } from '../i18n.js';
import { icon as svgIcon } from '../icons.js';

function setAmount(el, value, currency) {
  if (!el) return;
  el.dataset.value = value;
  el.textContent = formatCurrency(value, currency);
}

async function renderWealthHero() {
  const [{ total, currency }, netWorthHistory, budgetRows, forecast, composition] = await Promise.all([
    computeNetWorth(),
    computeNetWorthHistory(6),
    computeBudgetVsActual(currentMonthKey()),
    computeEndOfMonthForecast(),
    computeNetWorthComposition(),
  ]);

  const compositionRows = [
    { label: t('Liquidités'), value: composition.liquid },
    { label: t('Épargne'), value: composition.savings },
    { label: t('Bloqué'), value: composition.blocked },
    { label: t('Investissements'), value: composition.invested },
    { label: t('Créances'), value: composition.receivables },
    { label: t('Dettes'), value: composition.debts, neg: true },
  ].filter((r) => r.value > 0);
  renderExpensesByCategoryChart('chart-net-worth-composition', compositionRows, composition.currency);

  setAmount(document.getElementById('net-worth-value'), total, currency);
  const trendEl = document.getElementById('net-worth-trend');
  if (trendEl) {
    if (netWorthHistory.length >= 2) {
      const prev = netWorthHistory[netWorthHistory.length - 2].value;
      const diff = total - prev;
      const sign = diff >= 0 ? '+' : '';
      const pctLabel = prev !== 0 ? ` (${sign}${((diff / Math.abs(prev)) * 100).toFixed(1)}%)` : '';
      trendEl.textContent = t('{amount} vs mois dernier', { amount: `${sign}${formatCurrency(diff, currency)}${pctLabel}` });
    } else {
      trendEl.textContent = t("Pas encore assez d'historique");
    }
  }

  const { safeToSpend } = computeSafeToSpend(forecast, budgetRows);
  const detailBtn = document.getElementById('safe-detail-btn');
  if (detailBtn) detailBtn.onclick = () => openSafeToSpendDetail();
  setAmount(document.getElementById('safe-to-spend-value'), safeToSpend, forecast.currency);
  document.getElementById('hero-safe-to-spend')?.classList.toggle('is-negative', safeToSpend < 0);
  const safeTrendEl = document.getElementById('safe-to-spend-trend');
  if (safeTrendEl) {
    safeTrendEl.textContent = safeToSpend >= 0
      ? t('Après budgets réservés et échéances à venir')
      : t('Dépenses prévues supérieures aux liquidités disponibles');
  }
}

// Valeurs (label) traduites à l'usage via t(...) (voir walletFormHtml/walletCardHtml ci-dessous),
// jamais ici — mêmes conventions que ASSET_CLASSES (investments.js) : les clés sont les valeurs
// stockées en base (wallet.type), jamais traduites.
const WALLET_TYPES = {
  bank: { label: 'Compte bancaire', icon: svgIcon('bank', 20), color: '#1f5fa6' },
  mobile_money: { label: 'Mobile Money', icon: svgIcon('phone', 20), color: '#b9663a' },
  cash: { label: 'Espèces', icon: svgIcon('banknote', 20), color: '#4f8a3c' },
  investment: { label: "Portefeuille d'investissement", icon: svgIcon('chart', 20), color: '#6a5f9e' },
  savings: { label: 'Épargne spécifique', icon: svgIcon('jar', 20), color: '#2d8a7a' },
};

// Rôle d'un portefeuille (voir walletUsage, ledger.js) — les clés sont stockées en base
// (wallet.usage), les libellés traduits à l'usage.
const WALLET_USAGES = { current: 'Courant', savings: 'Épargne', blocked: 'Bloqué' };

function walletFormHtml(wallet, defaultCurrency, presetUsage = null) {
  const isEdit = !!wallet;
  const usage = wallet ? walletUsage(wallet) : (presetUsage || 'current');
  return `
    <form id="wallet-form">
      <div class="form-row">
        <label>${t('Nom du portefeuille')}</label>
        <input type="text" name="name" required maxlength="60" value="${escapeHtml(wallet?.name || '')}" placeholder="${t('Ex: BNP Paribas, Orange Money…')}">
      </div>
      <div class="form-row">
        <label>${t('Type')}</label>
        <select name="type">
          ${Object.entries(WALLET_TYPES).map(([key, meta]) => `<option value="${key}" ${wallet?.type === key ? 'selected' : ''}>${t(meta.label)}</option>`).join('')}
        </select>
      </div>
      <div class="form-row">
        <label>${t('Usage du portefeuille')}</label>
        <select name="usage">
          ${Object.entries(WALLET_USAGES).map(([key, label]) => `<option value="${key}" ${usage === key ? 'selected' : ''}>${t(label)}</option>`).join('')}
        </select>
        <p style="margin:4px 0 0;" class="fs-12 c-muted">${t("Courant : utilisable au quotidien. Épargne ou Bloqué : absent de tous les écrans du quotidien — on y verse et on en retire uniquement depuis la fiche du portefeuille.")}</p>
      </div>
      <div class="form-row" data-field="unlockRow" ${usage === 'blocked' ? '' : 'hidden'}>
        <label>${t('Date de déblocage')}</label>
        <input type="date" name="unlockDate" value="${escapeHtml(wallet?.unlockDate || '')}">
        <p style="margin:4px 0 0;" class="fs-12 c-muted">${t("Aucun retrait n'est possible avant cette date.")}</p>
      </div>
      <div class="form-row">
        <label>${t('Devise')}</label>
        ${currencySelectHtml(wallet?.currency || defaultCurrency)}
      </div>
      <div class="form-row">
        <label>${isEdit ? t('Solde initial') : t('Solde de départ')}</label>
        <input type="number" step="0.01" name="initialBalance" value="${wallet?.initialBalance ?? 0}">
      </div>
      <div class="form-row">
        <label>${t("Seuil d'alerte de solde bas (optionnel)")}</label>
        <input type="number" min="0" step="0.01" name="lowBalanceThreshold" value="${wallet?.lowBalanceThreshold ?? ''}" placeholder="${t('Ex: 50')}">
      </div>
      <button type="submit" class="btn btn-primary btn-block">${isEdit ? t('Enregistrer') : t('Créer le portefeuille')}</button>
    </form>`;
}

async function openWalletModal(wallet = null, { onDone = null, preset = null } = {}) {
  const defaultCurrency = wallet ? wallet.currency : (preset?.currency || await getSetting('baseCurrency', 'EUR'));
  const modal = openModal(walletFormHtml(wallet, defaultCurrency, preset?.usage), { title: wallet ? t('Modifier le portefeuille') : t('Nouveau portefeuille'), onClose: onDone });
  wireCurrencySelect(modal.el);
  const form = modal.el.querySelector('#wallet-form');
  const usageSelect = form.elements.usage;
  const unlockRow = form.querySelector('[data-field="unlockRow"]');
  const syncUnlockRow = () => {
    unlockRow.hidden = usageSelect.value !== 'blocked';
    form.elements.unlockDate.required = usageSelect.value === 'blocked';
  };
  usageSelect.addEventListener('change', syncUnlockRow);
  syncUnlockRow();

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const currency = readCurrencyValue(e.target);
    const before = wallet ? { ...wallet } : null;
    const usage = fd.get('usage');

    // Changer la devise d'un portefeuille qui a déjà des mouvements réinterpréterait tous ses montants
    // (100 EUR deviendraient 100 USD) et désynchroniserait dettes, objectifs et investissements liés.
    if (wallet && currency !== wallet.currency && (await walletTransactionCount(wallet.id))) {
      showToast(t('La devise ne peut plus changer : ce portefeuille a déjà des transactions. Créez un nouveau portefeuille dans cette devise.'));
      return;
    }
    const unlockDate = usage === 'blocked' ? (fd.get('unlockDate') || '') : '';
    if (usage === 'blocked' && !unlockDate) { showToast(t('Indiquez la date de déblocage.')); return; }

    // Un portefeuille lié à un objectif d'épargne actif doit rester Épargne/Bloqué : le repasser en
    // courant le ferait réapparaître dans les écrans du quotidien tout en comptant dans la
    // progression de l'objectif.
    if (wallet && usage === 'current' && walletUsage(wallet) !== 'current') {
      const goal = (await dbGetAll(STORES.SAVINGS_GOALS)).find((g) => !g.archived && (g.walletIds || []).includes(wallet.id));
      if (goal) {
        showToast(t('Ce portefeuille est lié à l\'objectif d\'épargne « {name} » : déliez-le d\'abord.', { name: goal.name }));
        return;
      }
    }

    // Un portefeuille qui cesse d'être courant disparaît des écrans du quotidien : une récurrence
    // active qui le débite/crédite continuerait sinon à le faire en silence, sans que l'utilisateur
    // puisse la voir ni la corriger depuis un sélecteur — on la lui fait d'abord changer.
    if (wallet && usage !== 'current' && walletUsage(wallet) === 'current') {
      const linked = (await dbGetAll(STORES.RECURRING)).filter((r) => r.active && (r.walletId === wallet.id || (r.splits || []).some((s) => s.walletId === wallet.id)));
      if (linked.length) {
        showToast(t('Ce portefeuille est utilisé par {count} récurrence(s) active(s) : changez-les ou désactivez-les d\'abord.', { count: linked.length }));
        return;
      }
    }

    const record = {
      id: wallet?.id || uuid(),
      name: fd.get('name').trim(),
      type: fd.get('type'),
      usage,
      unlockDate: unlockDate || null,
      currency,
      initialBalance: safeNumber(parseFloat(fd.get('initialBalance'))),
      lowBalanceThreshold: safeNumber(parseFloat(fd.get('lowBalanceThreshold'))),
      archived: wallet?.archived || false,
      createdAt: wallet?.createdAt || new Date().toISOString(),
    };
    await dbPut(STORES.WALLETS, record);
    await logAudit({ entityType: 'wallet', entityId: record.id, action: wallet ? 'update' : 'create', before, after: record });
    await ensureExchangeRateRow(currency);
    modal.close();
    showToast(wallet ? t('Portefeuille mis à jour.') : t('Portefeuille créé.'));
    notifyDataChanged('wallets');
  });
}

/** Nombre de transactions qui touchent ce portefeuille, VIREMENTS REÇUS compris (ils portent targetWalletId, pas walletId :
    l'index byWallet seul les ignore, et un portefeuille qui n'a fait que recevoir des virements passait pour vide — sa
    suppression faisait disparaître l'argent reçu du patrimoine et laissait des virements pointant vers rien). */
export async function walletTransactionCount(walletId) {
  const own = await dbGetAllByIndex(STORES.TRANSACTIONS, 'byWallet', walletId);
  if (own.length) return own.length;
  return (await dbGetAll(STORES.TRANSACTIONS)).filter((t) => t.targetWalletId === walletId).length;
}

async function ensureExchangeRateRow(currency) {
  const base = await getSetting('baseCurrency', 'EUR');
  if (currency === base) return;
  const existing = await dbGetAll(STORES.EXCHANGE_RATES);
  if (!existing.some((r) => r.code === currency)) {
    // confirmed:false tant que l'utilisateur n'a pas explicitement saisi/validé ce taux —
    // 1:1 est presque toujours faux (ex: 1 XOF ≠ 1 EUR) et fausserait silencieusement le
    // patrimoine net si on ne le signalait pas (voir renderRatesPanel + dashboard.js).
    await dbPut(STORES.EXCHANGE_RATES, { code: currency, rateToBase: 1, confirmed: false });
  }
}

const LOCK_ICON = svgIcon('lock', 13);

function walletCardHtml(w) {
  const meta = WALLET_TYPES[w.type] || WALLET_TYPES.bank;
  const usage = walletUsage(w);
  const lockedUntil = withdrawalLockedUntil(w);
  const usageBadge = usage === 'current' ? '' : `<span class="badge badge-accent ml-6">${usage === 'blocked' ? LOCK_ICON + ' ' : ''}${escapeHtml(t(WALLET_USAGES[usage]))}</span>`;
  return `
    <div class="summary-card" data-wallet-id="${escapeHtml(w.id)}">
      <div class="card-title-row">
        <div style="display:flex;align-items:center;gap:10px;">
          <div class="tx-icon" style="color:${meta.color};background:${meta.color}22;">${meta.icon}</div>
          <div>
            <div class="summary-card-label">${escapeHtml(t(meta.label))} · ${escapeHtml(w.currency)}${usageBadge}</div>
            <div class="fw-700 fs-15">${escapeHtml(w.name)}</div>
          </div>
        </div>
        <div class="card-actions">
          <button type="button" class="icon-btn" data-action="edit" aria-label="${t('Modifier')}" title="${t('Modifier')}">
            ${svgIcon('edit', 16)}
          </button>
          <button type="button" class="icon-btn" data-action="archive" aria-label="${w.archived ? t('Désarchiver') : t('Archiver')}" title="${w.archived ? t('Désarchiver') : t('Archiver')}">
            ${svgIcon('archive', 16)}
          </button>
        </div>
      </div>
      <div class="summary-card-value amount" data-value="${w.balance}">${formatCurrency(w.balance, w.currency)}</div>
      ${usage === 'blocked' ? `<div class="tx-sub mt-4">${lockedUntil ? t('Bloqué jusqu\'au {date}', { date: formatDate(lockedUntil) }) : t('Déblocage atteint — retraits possibles')}</div>` : ''}
      ${usage !== 'current' ? `<button type="button" class="btn btn-ghost btn-block mt-10" data-action="open">${t('Ouvrir le portefeuille')}</button>` : ''}
    </div>`;
}

/* ---------- Fiche d'un portefeuille Épargne / Bloqué : verser, retirer, intérêts ---------- */
const INTEREST_CATEGORY_NAME_VARIANTS = ['Intérêts', 'Interest'];

/** Catégorie des intérêts/gains crédités directement sur un portefeuille d'épargne. Mêmes variantes
    FR/EN que ensureInvestmentCategoryId (investments.js) : une note créée en anglais ne doit pas
    faire naître une seconde catégorie à côté de celle déjà existante en français. */
async function ensureInterestCategoryId() {
  const categories = await dbGetAll(STORES.CATEGORIES);
  const existing = categories.find((c) => c.type === 'income' && INTEREST_CATEGORY_NAME_VARIANTS.includes(c.name));
  if (existing) return existing.id;
  const category = { id: uuid(), name: t('Intérêts'), type: 'income', parentId: null, createdAt: new Date().toISOString() };
  await dbAdd(STORES.CATEGORIES, category);
  return category.id;
}

/** Ouvre le formulaire de mouvement d'un portefeuille non courant. `mode` : 'deposit' (verser depuis
    un portefeuille courant), 'withdraw' (retirer vers un portefeuille courant — refusé avant la date
    de déblocage d'un portefeuille bloqué) ou 'interest' (intérêts/gain crédités directement).
    Exportée : l'objectif d'épargne lié à ce portefeuille l'utilise aussi (savings.js). */
export async function openWalletMoveModal(wallet, mode = 'deposit', { onDone = null, goal = null } = {}) {
  const allWallets = await dbGetAll(STORES.WALLETS);
  const dailyWallets = allWallets.filter((w) => isDailyWallet(w) && w.currency === wallet.currency && w.id !== wallet.id);
  let currentMode = mode;

  const modal = openModal(`
    <form id="wallet-move-form">
      <div class="segmented" data-field="move-mode">
        <button type="button" class="segmented-btn" data-value="deposit">${t('Verser')}</button>
        <button type="button" class="segmented-btn" data-value="withdraw">${t('Retirer des fonds')}</button>
        <button type="button" class="segmented-btn" data-value="interest">${t('Intérêts / gain')}</button>
      </div>
      <div class="form-row"><label>${t('Montant')} (${escapeHtml(wallet.currency)})</label><input type="number" step="0.01" min="0" name="amount" required></div>
      <div class="form-row" data-field="otherWalletRow">
        <label data-field="otherWalletLabel"></label>
        <select name="otherWalletId"></select>
      </div>
      <div class="form-row"><label>${t('Date')}</label><input type="date" name="date" value="${todayISO()}" required></div>
      <div class="form-row"><label>${t('Note (optionnel)')}</label><input type="text" name="note" maxlength="140"></div>
      <p id="wallet-move-hint" style="margin:0 0 12px;" class="fs-13 c-muted"></p>
      <button type="submit" class="btn btn-primary btn-block">${t('Enregistrer')}</button>
    </form>`, { title: goal ? t('{wallet} — objectif « {goal} »', { wallet: wallet.name, goal: goal.name }) : t('Portefeuille — {name}', { name: wallet.name }), onClose: onDone });

  const form = modal.el.querySelector('#wallet-move-form');
  const hintEl = modal.el.querySelector('#wallet-move-hint');
  const otherRow = modal.el.querySelector('[data-field="otherWalletRow"]');
  const otherLabel = modal.el.querySelector('[data-field="otherWalletLabel"]');

  function syncMode() {
    modal.el.querySelectorAll('.segmented-btn').forEach((b) => b.classList.toggle('is-active', b.dataset.value === currentMode));
    otherRow.hidden = currentMode === 'interest';
    form.elements.otherWalletId.required = currentMode !== 'interest';
    otherLabel.textContent = currentMode === 'deposit' ? t('Depuis le portefeuille') : t('Vers le portefeuille');
    form.elements.otherWalletId.innerHTML = dailyWallets.map((w) => `<option value="${escapeHtml(w.id)}">${escapeHtml(w.name)} (${escapeHtml(w.currency)})</option>`).join('')
      || `<option value="">${t('Aucun portefeuille courant dans cette devise')}</option>`;
    const lockedUntil = withdrawalLockedUntil(wallet);
    hintEl.textContent = currentMode === 'withdraw' && lockedUntil
      ? t('Portefeuille bloqué jusqu\'au {date} : retrait impossible.', { date: formatDate(lockedUntil) })
      : currentMode === 'interest' ? t("Crédite directement ce portefeuille (intérêts, gain) — compté comme revenu.") : '';
  }
  modal.el.querySelectorAll('.segmented-btn').forEach((b) => b.addEventListener('click', () => { currentMode = b.dataset.value; syncMode(); }));
  syncMode();

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    const amount = safeNumber(parseFloat(fd.get('amount')));
    if (!(amount > 0)) { showToast(t('Saisissez un montant supérieur à 0.')); return; }
    const date = fd.get('date') || todayISO();
    const note = (fd.get('note') || '').trim().slice(0, 140);
    const otherWalletId = fd.get('otherWalletId');
    if (currentMode !== 'interest' && !otherWalletId) { showToast(t('Aucun portefeuille courant disponible dans cette devise.')); return; }

    if (currentMode === 'withdraw') {
      const lockedUntil = withdrawalLockedUntil(wallet);
      if (lockedUntil) { showToast(t('Portefeuille bloqué jusqu\'au {date} : retrait impossible.', { date: formatDate(lockedUntil) })); return; }
      const balance = (await getAllWalletBalances()).find((w) => w.id === wallet.id)?.balance || 0;
      if (amount > balance + 0.005) { showToast(t('Solde insuffisant : {amount} disponible.', { amount: formatCurrency(balance, wallet.currency) })); return; }
      // Plusieurs objectifs partagent ce portefeuille : on ne peut retirer que SA part pour un objectif,
      // et seulement le montant LIBRE (non affecté) depuis la fiche du portefeuille — sinon on mangerait
      // l'argent d'un autre objectif sans le voir.
      const alloc = await computeSavingsAllocations();
      if (goal) {
        const mine = alloc.goals.get(goal.id)?.wallets.find((w) => w.id === wallet.id)?.allocated || 0;
        if (amount > mine + 0.005) { showToast(t("Cet objectif n'a que {amount} dans ce portefeuille.", { amount: formatCurrency(mine, wallet.currency) })); return; }
      } else {
        const free = alloc.wallets.get(wallet.id)?.free ?? balance;
        if (amount > free + 0.005) { showToast(t("Seulement {amount} est libre : le reste est affecté à des objectifs d'épargne.", { amount: formatCurrency(Math.max(0, free), wallet.currency) })); return; }
      }
    }

    const tx = {
      id: uuid(),
      type: currentMode === 'interest' ? 'income' : 'transfer',
      walletId: currentMode === 'deposit' ? otherWalletId : wallet.id,
      targetWalletId: currentMode === 'deposit' ? wallet.id : (currentMode === 'withdraw' ? otherWalletId : null),
      categoryId: currentMode === 'interest' ? await ensureInterestCategoryId() : null,
      amount,
      date,
      note: note || (currentMode === 'deposit' ? t('Versement — {name}', { name: wallet.name }) : currentMode === 'withdraw' ? t('Retrait — {name}', { name: wallet.name }) : t('Intérêts / gain')),
      tags: [],
      reconciled: false,
      // L'étiquette d'objectif ne concerne que les versements/retraits (pas les intérêts, qui restent
      // libres dans le portefeuille).
      savingsGoalId: currentMode === 'interest' ? null : (goal?.id || null),
      createdAt: new Date().toISOString(),
    };
    await dbAdd(STORES.TRANSACTIONS, tx);
    await logAudit({ entityType: 'transaction', entityId: tx.id, action: 'create', after: tx, note: t('Mouvement de portefeuille épargne/bloqué') });
    modal.close();
    showToast(t('Mouvement enregistré.'));
    notifyDataChanged('all');
  });
}

/** Fiche d'un portefeuille Épargne/Bloqué : solde, verrou éventuel, objectif lié, actions et
    historique complet de ses mouvements. */
export async function openWalletDetailModal(wallet) {
  const [balances, alloc, rows] = await Promise.all([getAllWalletBalances(), computeSavingsAllocations(), getEnrichedTransactions({ walletId: wallet.id })]);
  const balance = balances.find((w) => w.id === wallet.id)?.balance || 0;
  const walletAlloc = alloc.wallets.get(wallet.id) || { allocated: 0, free: balance, goals: [] };
  const lockedUntil = withdrawalLockedUntil(wallet);
  const usage = walletUsage(wallet);

  const rowHtml = (tx) => {
    const isIn = tx.type === 'income' || (tx.type === 'transfer' && tx.targetWalletId === wallet.id);
    const label = tx.type === 'transfer'
      ? (isIn ? t('Versement depuis {name}', { name: tx.wallet?.name || '—' }) : t('Retrait vers {name}', { name: tx.targetWallet?.name || '—' }))
      : (tx.category?.name || t('Intérêts / gain'));
    return `
      <div class="tx-row">
        <div class="tx-main"><div class="tx-title">${escapeHtml(label)}</div><div class="tx-sub">${formatDate(tx.date)}${tx.note ? ' · ' + escapeHtml(tx.note) : ''}</div></div>
        <div class="tx-amount amount ${isIn ? 'pos' : 'neg'}">${isIn ? '+' : '−'}${formatCurrency(tx.type === 'transfer' && tx.targetWalletId === wallet.id ? transferReceivedAmount(tx) : tx.amount, wallet.currency)}</div>
      </div>`;
  };

  const modal = openModal(`
    <div class="stat-row"><span class="stat-row-label">${t('Solde actuel')}</span><strong class="amount">${formatCurrency(balance, wallet.currency)}</strong></div>
    <div class="stat-row"><span class="stat-row-label">${t('Usage du portefeuille')}</span><span>${escapeHtml(t(WALLET_USAGES[usage]))}</span></div>
    ${usage === 'blocked' ? `<div class="stat-row"><span class="stat-row-label">${t('Date de déblocage')}</span><span>${wallet.unlockDate ? formatDate(wallet.unlockDate) : '—'}${lockedUntil ? '' : ' ' + svgIcon('check', 14)}</span></div>` : ''}
    ${walletAlloc.goals.map((g) => `<div class="stat-row"><span class="stat-row-label">${t('Objectif « {name} »', { name: escapeHtml(g.name) })}</span><span>${formatCurrency(g.amount, wallet.currency)}</span></div>`).join('')}
    ${walletAlloc.goals.length ? `<div class="stat-row"><span class="stat-row-label">${t('Libre (non affecté)')}</span><span>${formatCurrency(Math.max(0, walletAlloc.free), wallet.currency)}</span></div>` : ''}
    <div class="proof-actions" style="margin:14px 0;">
      <button type="button" class="btn btn-primary" data-move="deposit">${t('Verser')}</button>
      <button type="button" class="btn btn-ghost" data-move="withdraw" ${lockedUntil ? 'disabled' : ''}>${t('Retirer des fonds')}</button>
      <button type="button" class="btn btn-ghost" data-move="interest">${t('Intérêts / gain')}</button>
    </div>
    ${lockedUntil ? `<p style="margin:-6px 0 12px;" class="fs-13 c-muted">${t('Portefeuille bloqué jusqu\'au {date} : retrait impossible.', { date: formatDate(lockedUntil) })}</p>` : ''}
    <div>${rows.length ? rows.map(rowHtml).join('') : `<div class="empty-state">${t('Aucun mouvement pour le moment.')}</div>`}</div>`, { title: wallet.name });

  modal.el.querySelectorAll('[data-move]').forEach((btn) => {
    btn.addEventListener('click', () => { modal.close(); openWalletMoveModal(wallet, btn.dataset.move); });
  });
}

/** Récupère les taux du jour depuis un service public gratuit, sans clé d'API (open.er-api.com).
    Renvoie { code: unités de `code` pour 1 unité de `base` } — c'est l'inverse de notre
    convention rateToBase (voir convertAmount() dans utils.js), à inverser à l'usage. Best-effort :
    l'app doit rester 100% utilisable sans ça, donc tout échec (hors-ligne, service indisponible,
    devise absente de la réponse) se dégrade en simple message, jamais en blocage. */
async function fetchLiveRates(base) {
  const res = await fetch(`https://open.er-api.com/v6/latest/${encodeURIComponent(base)}`);
  if (!res.ok) throw new Error(t('Requête réseau échouée'));
  const data = await res.json();
  if (data.result !== 'success' || !data.rates) throw new Error(t('Réponse inattendue du service'));
  return data.rates;
}

async function renderRatesPanel() {
  const panel = document.getElementById('wallets-rates-panel');
  if (!panel) return;
  const base = await getSetting('baseCurrency', 'EUR');
  const rates = await dbGetAll(STORES.EXCHANGE_RATES);
  if (!rates.length) {
    panel.innerHTML = `<div class="panel"><h3 class="mb-6">${t('Taux de change')}</h3><p class="empty-state" style="padding:12px 0;">${t('Aucune devise étrangère utilisée. Devise de base : <strong>{base}</strong>.', { base: escapeHtml(base) })}</p></div>`;
    return;
  }
  const unconfirmedCount = rates.filter((r) => r.confirmed === false).length;
  panel.innerHTML = `
    <div class="panel">
      <div class="panel-header">
        <h3>${t('Taux de change (devise de base : {base})', { base: escapeHtml(base) })}</h3>
        <button type="button" class="btn btn-ghost" id="rates-fetch-live-btn">${t('Actualiser via internet')}</button>
      </div>
      ${unconfirmedCount ? `<p class="alert alert-warn mb-10">${unconfirmedCount > 1 ? t('{count} taux ne sont pas encore confirmés (valeur 1:1 par défaut, presque certainement fausse). Corrigez-les ci-dessous pour un patrimoine net exact.', { count: unconfirmedCount }) : t("Un taux n'est pas encore confirmé (valeur 1:1 par défaut, presque certainement fausse). Corrigez-le ci-dessous pour un patrimoine net exact.")}</p>` : ''}
      <div class="filters-bar" style="flex-direction:column;align-items:stretch;gap:10px;">
        ${rates.map((r) => `
          <div style="display:flex;align-items:center;gap:10px;">
            <span class="badge ${r.confirmed === false ? 'badge-neg' : 'badge-accent'}" style="min-width:56px;justify-content:center;">${escapeHtml(r.code)}</span>
            <span class="fs-13 c-muted">1 ${escapeHtml(r.code)} =</span>
            <input type="number" step="0.0001" min="0" data-rate-code="${escapeHtml(r.code)}" value="${r.rateToBase}" style="width:110px;padding:7px 9px;border-radius:8px;border:1px solid ${r.confirmed === false ? 'var(--neg)' : 'var(--border)'};background:var(--surface);">
            <span class="fs-13 c-muted">${escapeHtml(base)}</span>
            ${r.confirmed === false ? `<span class="fs-12 c-neg">${t('non confirmé')}</span>` : ''}
          </div>`).join('')}
      </div>
    </div>`;

  panel.querySelector('#rates-fetch-live-btn').addEventListener('click', async () => {
    const btn = panel.querySelector('#rates-fetch-live-btn');
    const originalLabel = btn.textContent;
    btn.disabled = true;
    btn.textContent = t('Récupération…');
    try {
      const live = await fetchLiveRates(base);
      let updated = 0;
      const missing = [];
      for (const r of rates) {
        const unitsPerBase = Number(live[r.code]);
        if (!isFinite(unitsPerBase) || unitsPerBase <= 0) { missing.push(r.code); continue; }
        const rateToBase = 1 / unitsPerBase;
        await dbPut(STORES.EXCHANGE_RATES, { code: r.code, rateToBase, confirmed: true });
        await dbAdd(STORES.EXCHANGE_RATE_HISTORY, { id: uuid(), code: r.code, date: todayISO(), rateToBase });
        updated++;
      }
      const message = updated
        ? t('{count} taux mis à jour.', { count: updated }) + (missing.length ? ' ' + t('Introuvables : {codes} (à saisir manuellement).', { codes: missing.join(', ') }) : '')
        : t('Aucun taux trouvé pour vos devises ({codes}) — saisissez-les manuellement.', { codes: missing.join(', ') });
      showToast(message);
      notifyDataChanged('rates');
    } catch {
      showToast(t('Récupération impossible (hors-ligne ou service indisponible). Vous pouvez toujours saisir les taux manuellement.'));
      btn.disabled = false;
      btn.textContent = originalLabel;
    }
  });

  panel.querySelectorAll('[data-rate-code]').forEach((input) => {
    input.addEventListener('change', async () => {
      const code = input.dataset.rateCode;
      // safeNumber, pas juste `|| 0` : un taux Infinity/NaN ici corromprait TOUTE conversion de
      // cette devise dans toute l'app (net worth, budgets, tout ce qui passe par convertAmount).
      const value = safeNumber(parseFloat(input.value));
      await dbPut(STORES.EXCHANGE_RATES, { code, rateToBase: value, confirmed: true });
      // On archive le taux du jour dans l'historique AVANT d'appliquer le nouveau,
      // pour que les calculs de patrimoine passés restent basés sur le taux qui
      // était réellement en vigueur à chaque date (voir ledger.js ratesAsOf()).
      await dbAdd(STORES.EXCHANGE_RATE_HISTORY, { id: uuid(), code, date: todayISO(), rateToBase: value });
      showToast(t('Taux de {code} mis à jour.', { code }));
      notifyDataChanged('rates');
    });
  });
}

export async function renderWallets() {
  const grid = document.getElementById('wallets-grid');
  if (!grid) return;
  await renderWealthHero();
  const wallets = await getAllWalletBalances();
  const active = wallets.filter((w) => !w.archived);
  const archived = wallets.filter((w) => w.archived);

  if (!active.length && !archived.length) {
    grid.innerHTML = `<div class="empty-state">${t('Aucun portefeuille pour le moment. Créez votre premier compte bancaire, mobile money ou espèces.')}</div>`;
  } else {
    grid.innerHTML = active.map(walletCardHtml).join('') +
      (archived.length ? `<div style="grid-column:1/-1;" class="fs-13 c-faint fw-700 mt-8">${t('ARCHIVÉS')}</div>${archived.map(walletCardHtml).join('')}` : '');
  }

  if (!document.getElementById('wallets-rates-panel')) {
    const panel = document.createElement('div');
    panel.id = 'wallets-rates-panel';
    grid.after(panel);
  }
  await renderRatesPanel();
}

export function initWalletsModule() {
  document.getElementById('wallet-add-btn')?.addEventListener('click', () => openWalletModal());

  document.getElementById('wallets-grid')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const card = e.target.closest('[data-wallet-id]');
    const walletId = card?.dataset.walletId;
    const wallets = await dbGetAll(STORES.WALLETS);
    const wallet = wallets.find((w) => w.id === walletId);
    if (!wallet) return;

    if (btn.dataset.action === 'edit') {
      openWalletModal(wallet);
    } else if (btn.dataset.action === 'open') {
      openWalletDetailModal(wallet);
    } else if (btn.dataset.action === 'archive') {
      // Archiver ou supprimer un portefeuille le retire de tous les sélecteurs : une récurrence active
      // qui le débite continuerait à le faire en silence, sans qu'on puisse la voir ni la corriger.
      if (!wallet.archived) {
        const linkedGoal = (await dbGetAll(STORES.SAVINGS_GOALS)).find((g) => !g.archived && (g.walletIds || []).includes(walletId));
        if (linkedGoal) {
          showToast(t("Ce portefeuille est lié à l'objectif d'épargne « {name} » : déliez-le d'abord.", { name: linkedGoal.name }));
          return;
        }
        const linkedRec = (await dbGetAll(STORES.RECURRING)).filter((r) => r.active && (r.walletId === walletId || (r.splits || []).some((s) => s.walletId === walletId)));
        if (linkedRec.length) {
          showToast(t('Ce portefeuille est utilisé par {count} récurrence(s) active(s) : changez-les ou désactivez-les d\'abord.', { count: linkedRec.length }));
          return;
        }
      }
      const txCount = await walletTransactionCount(walletId);
      if (!wallet.archived && txCount === 0) {
        const ok = await confirmDialog(t('Supprimer définitivement "{name}" ? Ce portefeuille n\'a aucune transaction, la suppression est possible.', { name: wallet.name }), { danger: true, requirePin: true, confirmText: t('Supprimer') });
        if (ok) {
          await dbDelete(STORES.WALLETS, walletId);
          await logAudit({ entityType: 'wallet', entityId: walletId, action: 'delete', before: wallet });
          showToast(t('Portefeuille supprimé.'));
          notifyDataChanged('wallets');
        }
        return;
      }
      const before = { ...wallet };
      wallet.archived = !wallet.archived;
      await dbPut(STORES.WALLETS, wallet);
      await logAudit({ entityType: 'wallet', entityId: walletId, action: 'update', before, after: wallet, note: wallet.archived ? t('Archivé') : t('Désarchivé') });
      showToast(wallet.archived ? t('Portefeuille archivé.') : t('Portefeuille désarchivé.'));
      notifyDataChanged('wallets');
    }
  });
}

export { WALLET_TYPES, openWalletModal };
