/* ==========================================================================
   Djignan Financial System — « Mon budget du mois »
   Un seul écran pour répondre à « est-ce que je déborde ? » : total prévu et
   dépensé, détail par catégorie, plus grosses dépenses, score de discipline et
   conseils. Visible en mode simple comme en mode complet. Tous les calculs sont
   dans ledger.js (computeMonthBudgetReport).
   ========================================================================== */

import { computeMonthBudgetReport, DISCIPLINE_POINTS } from '../ledger.js';
import { formatCurrency, formatMonthLabel, currentMonthKey, monthKeyOffset, budgetProgressClass, escapeHtml } from '../utils.js';
import { t } from '../i18n.js';

let monthKey = currentMonthKey();

export function resetMonthBudgetPeriod() { monthKey = currentMonthKey(); }

function scoreTier(value) {
  if (value >= 80) return { color: 'var(--pos)', label: t('Bonne discipline') };
  if (value >= 50) return { color: 'var(--warn)', label: t('À surveiller') };
  return { color: 'var(--neg)', label: t('Budget souvent dépassé') };
}

/** La phrase d'un conseil. Les noms de catégorie restent bruts ici : la phrase entière est échappée à l'affichage. */
export function adviceText(a, currency) {
  const money = (amount) => formatCurrency(amount, currency);
  switch (a.type) {
    case 'over': return t('{name} : budget dépassé de {amount}. Évitez toute nouvelle dépense ici, ou prévoyez davantage le mois prochain.', { name: a.name, amount: money(a.amount) });
    case 'near': return t('{name} : il reste {amount} pour {days} jour(s), soit {daily} par jour au plus.', { name: a.name, amount: money(a.amount), days: a.days, daily: money(a.daily) });
    case 'pace': return t('Vous avez utilisé {used} % du budget alors que {time} % du mois est passé. Si vos grosses factures ne sont pas déjà payées, ralentissez.', { used: Math.round(a.used), time: Math.round(a.time) });
    case 'unbudgeted': return t('{name} : {amount} dépensés sans budget. Fixez-lui une limite.', { name: a.name, amount: money(a.amount) });
    case 'overIncome': return t('Vos budgets dépassent les revenus du mois de {amount} : réduisez-les.', { amount: money(a.amount) });
    case 'noBudget': return a.names.length
      ? t('Aucun budget pour ce mois. Commencez par vos plus grosses dépenses : {names}.', { names: a.names.join(', ') })
      : t('Aucun budget pour ce mois. Fixez une limite à vos principales catégories.');
    default: // onTrack
      if (a.past) return t('Tous les budgets ont été respectés ce mois-là. Bravo.');
      return a.daily > 0
        ? t('Vous respectez vos budgets. Gardez ce rythme : au plus {daily} par jour d’ici la fin du mois.', { daily: money(a.daily) })
        : t('Vous respectez vos budgets. Continuez ainsi.');
  }
}

function categoryRowHtml(row, report) {
  const money = (amount) => escapeHtml(formatCurrency(amount, report.currency));
  let status;
  if (row.over) status = `<span class="c-neg fw-700">${escapeHtml(t('Dépassé de {amount}', { amount: formatCurrency(-row.remaining, report.currency) }))}</span>`;
  else if (row.daily > 0) status = `<span>${escapeHtml(t('Reste {amount} · {daily} par jour', { amount: formatCurrency(row.remaining, report.currency), daily: formatCurrency(row.daily, report.currency) }))}</span>`;
  else status = `<span>${escapeHtml(t('Reste {amount}', { amount: formatCurrency(Math.max(0, row.remaining), report.currency) }))}</span>`;
  const carry = row.carryover
    ? `<div class="fs-12 c-faint">${escapeHtml(t('Dont report d’enveloppe : {amount}', { amount: formatCurrency(row.carryover, report.currency) }))}</div>`
    : '';
  return `
    <div class="month-budget-row" data-over="${row.over}">
      <div class="month-budget-line"><span class="fw-700">${escapeHtml(row.label)}</span><span><span class="amount">${money(row.actual)}</span> / <span class="amount">${money(row.budget)}</span></span></div>
      <div class="progress-track"><div class="progress-fill ${row.over ? 'is-danger' : budgetProgressClass(row.pct)}" style="width:${Math.min(row.pct, 100)}%"></div></div>
      <div class="month-budget-line fs-13 c-muted">${status}<span>${Math.round(row.pct)} %</span></div>
      ${carry}
      ${row.nested ? `<div class="fs-12 c-faint">${escapeHtml(t('Compris dans le budget « {name} »', { name: row.parentLabel }))}</div>` : ''}
    </div>`;
}

export async function renderMonthBudget() {
  const container = document.getElementById('month-budget-content');
  if (!container) return;
  const key = monthKey;
  const report = await computeMonthBudgetReport(key);
  if (key !== monthKey) return; // un autre mois a été demandé entre-temps : son propre rendu s'en charge
  const { totals, score, currency } = report;
  const money = (amount) => escapeHtml(formatCurrency(amount, currency));
  const line = (label, value, cls = '') => `<div class="stat-row"><span class="stat-row-label">${escapeHtml(label)}</span><span class="amount ${cls}">${money(value)}</span></div>`;

  const overall = !report.rows.length
    ? ''
    : totals.remaining >= -0.005
      ? line(t('Reste sur les catégories prévues'), Math.max(0, totals.remaining), 'pos fw-700')
      : line(t('Dépassement sur les catégories prévues'), -totals.remaining, 'neg fw-700');

  const scoreHtml = score ? `
    <div class="panel mb-16" data-inline>
      <div class="panel-header"><h3>${escapeHtml(t('Score de discipline'))}</h3>${score.provisional ? `<span class="badge">${escapeHtml(t('Provisoire'))}</span>` : ''}</div>
      <div class="month-budget-score mb-14">
        <div class="month-budget-score-value" style="background:${scoreTier(score.value).color};">${score.value}</div>
        <div><div class="fw-700 fs-15">${escapeHtml(scoreTier(score.value).label)}</div><div class="fs-13 c-muted">${escapeHtml(t('Sur 100, d’après vos budgets du mois.'))}</div></div>
      </div>
      <div class="stat-row"><span class="stat-row-label">${escapeHtml(t('Budgets respectés ({count} sur {total})', { count: score.respectedCount, total: score.count }))}</span><span>${score.respected} / ${DISCIPLINE_POINTS.respected}</span></div>
      <div class="stat-row"><span class="stat-row-label">${escapeHtml(t('Dépassements limités'))}</span><span>${score.overrun} / ${DISCIPLINE_POINTS.overrun}</span></div>
      <div class="stat-row"><span class="stat-row-label">${escapeHtml(t('Dépenses prévues au budget'))}</span><span>${score.covered} / ${DISCIPLINE_POINTS.covered}</span></div>
    </div>` : '';

  container.innerHTML = `
    <div class="month-budget-nav mb-14">
      <button type="button" class="icon-btn" data-month-step="-1" aria-label="${escapeHtml(t('Mois précédent'))}">‹</button>
      <strong class="ta-center">${escapeHtml(formatMonthLabel(key))}</strong>
      <button type="button" class="icon-btn" data-month-step="1" aria-label="${escapeHtml(t('Mois suivant'))}">›</button>
    </div>

    <div class="panel mb-16" data-inline>
      <div class="panel-header"><h3>${escapeHtml(t('Prévu et dépensé'))}</h3></div>
      ${line(t('Total prévu'), totals.planned)}
      ${line(t('Dépensé sur les catégories prévues'), totals.spentBudgeted)}
      ${overall}
      ${totals.spentOutside > 0.005 ? line(t('Dépensé hors budget'), totals.spentOutside, 'neg') : ''}
      ${line(t('Total réellement dépensé'), totals.spentTotal, 'fw-700')}
      ${report.rows.length && totals.spentTotal > totals.planned + 0.005 ? `<div class="alert alert-danger mt-6" data-total-over>${escapeHtml(t('Au total, vous avez dépensé {amount} de plus que prévu.', { amount: formatCurrency(totals.spentTotal - totals.planned, currency) }))}</div>` : ''}
      ${report.exceptional > 0 ? `<div class="fs-12 c-faint mt-6">${escapeHtml(t('+ {amount} de dépenses exceptionnelles (hors suivi mensuel)', { amount: formatCurrency(report.exceptional, currency) }))}</div>` : ''}
    </div>

    ${scoreHtml}

    ${report.advice.length ? `
    <div class="panel mb-16" data-inline>
      <div class="panel-header"><h3>${escapeHtml(t('Conseils'))}</h3></div>
      <ul class="month-budget-advice">${report.advice.map((a) => `<li data-advice="${a.type}">${escapeHtml(adviceText(a, currency))}</li>`).join('')}</ul>
    </div>` : ''}

    <div class="panel mb-16" data-inline>
      <div class="panel-header"><h3>${escapeHtml(t('Catégorie par catégorie'))}</h3></div>
      ${report.rows.map((row) => categoryRowHtml(row, report)).join('') || `<div class="empty-state">${escapeHtml(t('Aucun budget défini pour ce mois.'))}</div>`}
    </div>

    <div class="panel mb-16" data-inline>
      <div class="panel-header"><h3>${escapeHtml(t('Là où part votre argent'))}</h3></div>
      ${report.top.map((s) => `<div class="stat-row"><span class="stat-row-label">${escapeHtml(s.label)}${s.budgeted ? '' : ` <span class="badge badge-warn">${escapeHtml(t('sans budget'))}</span>`}</span><span><span class="amount">${money(s.amount)}</span> · ${Math.round(s.share)} %</span></div>`).join('') || `<div class="empty-state">${escapeHtml(t('Aucune dépense ce mois-ci.'))}</div>`}
    </div>`;

  container.querySelectorAll('[data-month-step]').forEach((btn) => {
    btn.addEventListener('click', () => { monthKey = monthKeyOffset(monthKey, Number(btn.dataset.monthStep)); renderMonthBudget(); });
  });
}
