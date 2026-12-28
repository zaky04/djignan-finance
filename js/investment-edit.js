/* ==========================================================================
   Djignan Financial System — Modification d'un mouvement d'investissement
   Achat (capital initial), apport, retrait, dividende, valorisation : depuis
   l'écran Investissements comme depuis Transactions, l'entrée d'historique, les
   transactions de portefeuille, les réinvestissements et le prêt restent d'accord,
   et sont écrits ensemble (tout ou rien).
   ========================================================================== */

import { STORES, dbGet, dbGetAll, dbWriteBatch, logAudit } from './db.js';
import { t } from './i18n.js';

const EPSILON = 0.005;
const round2 = (n) => Math.round(n * 100) / 100;

/* Un « mouvement » : son total, sa date, et d'où vient l'argent — des portefeuilles et des
   réinvestissements (`parts`), éventuellement un prêt (`loan`), le reste n'étant passé par
   aucun portefeuille (`unlinked`). */
async function buildMovement({ kind, entry = null, investment, total, date, txs, reinvested = [], debtId }) {
  const debt = debtId ? await dbGet(STORES.DEBTS, debtId) : null;
  let loan = null;
  if (debt) {
    const payments = (await dbGetAll(STORES.DEBT_PAYMENTS)).filter((p) => p.debtId === debt.id);
    loan = { debt, amount: debt.principal || 0, paid: payments.reduce((s, p) => s + (p.amount || 0), 0) };
  }
  const parts = [
    ...txs.map((tx) => ({ id: tx.id, kind: 'wallet', walletId: tx.walletId, amount: tx.amount, record: tx })),
    ...reinvested.map((en) => ({ id: en.id, kind: 'reinvest', investmentId: en.investmentId, amount: en.amount, record: en })),
  ];
  const linked = parts.reduce((s, p) => s + p.amount, 0) + (loan?.amount || 0);
  return { kind, entry, investment, total, date, parts, loan, unlinked: Math.max(0, round2(total - linked)) };
}

export async function loadEntryMovement(entryId) {
  const entries = await dbGetAll(STORES.INVESTMENT_ENTRIES);
  const entry = entries.find((e) => e.id === entryId);
  if (!entry) return null;
  const investment = await dbGet(STORES.INVESTMENTS, entry.investmentId);
  if (!investment) return null;
  return buildMovement({
    kind: 'entry', entry, investment, total: entry.amount, date: entry.date,
    txs: (await dbGetAll(STORES.TRANSACTIONS)).filter((tx) => tx.investmentEntryId === entryId),
    reinvested: entries.filter((e) => e.sourceEntryId === entryId),
    debtId: entry.loanDebtId,
  });
}

export async function loadPurchaseMovement(investment) {
  const txs = (await dbGetAll(STORES.TRANSACTIONS))
    .filter((tx) => tx.investmentId === investment.id && tx.investmentMovementType === 'purchase');
  return buildMovement({
    kind: 'purchase', investment, total: investment.capitalInvested || 0,
    date: txs[0]?.date || (investment.createdAt || '').slice(0, 10),
    txs, debtId: investment.loanDebtId,
  });
}

/** Le mouvement auquel appartient une transaction de portefeuille liée à un investissement, ou null. */
export async function movementOfTransaction(tx) {
  if (!tx?.investmentId) return null;
  let movement = null;
  if (tx.investmentEntryId) movement = await loadEntryMovement(tx.investmentEntryId);
  else if (tx.investmentMovementType === 'purchase') {
    const investment = await dbGet(STORES.INVESTMENTS, tx.investmentId);
    if (investment) movement = await loadPurchaseMovement(investment);
  }
  return movement?.parts.some((p) => p.id === tx.id) ? movement : null;
}

/** Applique une modification. `changes` : `date`, `note`, `parts` [{ id, amount, walletId }], `loanAmount`, `unlinked`,
    ou `total` pour un mouvement sans portefeuille ni prêt. Le total suit la différence de chaque part.
    `txRecord` : la transaction telle que l'écran Transactions l'a saisie (note, étiquettes, justificatif compris) ;
    `investmentRecord` : la fiche telle que le formulaire Investissement l'a saisie. */
export async function saveMovement(movement, changes = {}, { txRecord = null, investmentRecord = null } = {}) {
  const { entry, investment, loan } = movement;
  const date = changes.date || movement.date;
  const edited = new Map((changes.parts || []).map((p) => [p.id, p]));
  const parts = movement.parts.map((p) => ({
    ...p,
    amount: edited.get(p.id)?.amount ?? p.amount,
    walletId: p.kind === 'wallet' ? (edited.get(p.id)?.walletId || p.walletId) : undefined,
    previous: p,
  }));
  if (!parts.every((p) => p.amount > 0)) throw new Error(t('Saisissez un montant supérieur à 0.'));
  for (const p of parts) {
    if (p.kind !== 'wallet' || p.walletId === p.previous.walletId) continue;
    const wallet = await dbGet(STORES.WALLETS, p.walletId);
    if (wallet?.currency !== investment.currency) throw new Error(t('Choisissez un portefeuille en {currency}.', { currency: investment.currency }));
  }

  const loanAmount = loan ? (changes.loanAmount ?? loan.amount) : 0;
  if (loan && !(loanAmount > 0)) throw new Error(t('Indiquez le montant financé par le prêt.'));
  if (loan && loanAmount < loan.paid - EPSILON) {
    throw new Error(t('Le prêt ne peut pas être inférieur à ce qui est déjà remboursé ({amount}).', { amount: loan.paid.toFixed(2) }));
  }
  const unlinked = changes.unlinked ?? movement.unlinked;
  if (unlinked < 0) throw new Error(t('Saisissez un montant supérieur à 0.'));

  const total = !movement.parts.length && !loan
    ? (changes.total ?? movement.total)
    : round2(movement.total
      + parts.reduce((s, p) => s + p.amount - p.previous.amount, 0)
      + (loanAmount - (loan?.amount || 0))
      + (unlinked - movement.unlinked));
  // Une valorisation à 0 (perte totale) et un capital initial à 0 sont légitimes, pas un apport ou un dividende.
  const zeroAllowed = movement.kind === 'purchase' || entry?.type === 'valuation';
  if (zeroAllowed ? total < 0 : !(total > 0)) throw new Error(t('Saisissez un montant supérieur à 0.'));

  const operations = [];
  const audits = [];
  const put = (store, entityType, before, after, note) => {
    operations.push({ store, type: 'put', value: after });
    audits.push({ entityType, entityId: after.id, action: 'update', before, after, note });
  };

  for (const p of parts) {
    const before = p.previous.record;
    if (p.kind === 'reinvest') {
      if (p.amount !== before.amount || date !== before.date) put(STORES.INVESTMENT_ENTRIES, 'investmentEntry', before, { ...before, amount: p.amount, date });
    } else if (txRecord?.id === p.id) {
      put(STORES.TRANSACTIONS, 'transaction', before, txRecord);
    } else if (p.amount !== before.amount || p.walletId !== before.walletId || date !== before.date) {
      put(STORES.TRANSACTIONS, 'transaction', before, { ...before, amount: p.amount, walletId: p.walletId, date }, t('Mouvement d\'investissement modifié'));
    }
  }

  if (loan) {
    const { debt } = loan;
    const startDate = debt.startDate === movement.date ? date : debt.startDate;
    if (loanAmount !== loan.amount || startDate !== debt.startDate) {
      const after = { ...debt, principal: loanAmount, startDate };
      if (debt.status === 'cancelled') after.cancelledAmount = Math.max(0, loanAmount - loan.paid);
      else after.status = loanAmount - loan.paid <= EPSILON ? 'paid' : 'active';
      put(STORES.DEBTS, 'debt', debt, after, t('Mouvement d\'investissement modifié'));
    }
  }

  const singleWalletId = parts.length === 1 && parts[0].kind === 'wallet' ? parts[0].walletId : null;
  if (movement.kind === 'entry') {
    put(STORES.INVESTMENT_ENTRIES, 'investmentEntry', entry, {
      ...entry, amount: total, date, note: changes.note ?? entry.note,
      walletId: parts.length ? singleWalletId : (entry.walletId ?? null),
    });
  } else {
    put(STORES.INVESTMENTS, 'investment', investment, {
      ...(investmentRecord || investment),
      capitalInvested: total,
      walletId: parts.length ? singleWalletId : (investment.walletId || null),
      // La date de création est la date d'achat (voir investmentValueAsOf) ; midi UTC garde le même jour partout.
      createdAt: date === movement.date ? investment.createdAt : `${date}T12:00:00.000Z`,
    });
  }

  await dbWriteBatch(operations);
  for (const audit of audits) await logAudit(audit);
  return { total };
}
