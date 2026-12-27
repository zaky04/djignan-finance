/* ==========================================================================
   Djignan Financial System — Rappels planifiés (application Android)
   Le défaut des rappels actuels (notifications.js) : ils ne s'affichent que si l'appli a été ouverte
   — un loyer, une dette ou une tontine peut donc passer sans le moindre signal. Une PWA ne peut pas
   programmer de notification à une date donnée sans serveur ; l'APK, lui, le peut grâce au plugin
   natif @capacitor/local-notifications : le système Android déclenche la notification à l'heure
   prévue, appli fermée, sans serveur ni compte.

   Ce module ne fait RIEN en dehors de l'APK (plugin absent) : isNativeReminderSupported() renvoie false.
   Prérequis côté APK (hors dépôt, voir CLAUDE.md §9) : `npm install @capacitor/local-notifications`,
   `npx cap sync android`, puis reconstruire et signer l'APK.

   À chaque changement de données, la liste est recalculée en entier : tout ce que ce module avait
   programmé est annulé puis reprogrammé (aucun rappel orphelin après une suppression ou un report).
   Rappels : la veille et le jour même à 9 h, pour les prochains 45 jours — récurrences, échéances de
   dettes/créances, tours de tontine. Et, s'il est activé, le rappel du soir des 30 prochains jours
   (celui du jour est retiré dès qu'une opération est notée).
   ========================================================================== */

import { STORES, dbGetAll, getSetting, setSetting } from './db.js';
import { formatCurrency, formatDate, localISODate, ZERO_DECIMAL_CURRENCIES } from './utils.js';
import { unpaidInstallments } from './loan-schedule.js';
import { roundDate } from './modules/tontines.js';
import { getEveningReminder, eveningReminderText, hasNotedOn } from './notifications.js';
import { t } from './i18n.js';

const HORIZON_DAYS = 45;
const REMINDER_HOUR = 9;

function plugin() {
  return typeof window !== 'undefined' && window.Capacitor?.isNativePlatform?.() ? window.Capacitor.Plugins?.LocalNotifications || null : null;
}

export function isNativeReminderSupported() {
  return !!plugin();
}

/** Identifiant entier stable (le plugin exige un entier 32 bits) dérivé d'une clé de rappel. */
export function reminderId(key) {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) { h ^= key.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0) % 2147483000 + 1;
}

function atNineOn(isoDay, daysBefore = 0) {
  const [y, m, d] = isoDay.split('-').map(Number);
  return new Date(y, m - 1, d - daysBefore, REMINDER_HOUR, 0, 0, 0);
}

/** Liste pure des rappels à programmer : [{ key, at: Date, title, body }], triée par date, uniquement
    dans le futur et dans l'horizon. Aucun accès base : testable hors navigateur. */
export function buildReminderPlan({ recurring = [], debts = [], payments = [], tontines = [], wallets = [], now = new Date() }) {
  const horizon = new Date(now.getFullYear(), now.getMonth(), now.getDate() + HORIZON_DAYS);
  const today = localISODate(now); // « aujourd'hui » vu de `now` (et non de l'horloge réelle) : le plan reste cohérent avec la date donnée
  const walletCurrency = Object.fromEntries(wallets.map((w) => [w.id, w.currency]));
  const plan = [];
  const push = (key, isoDay, daysBefore, title, body) => {
    const at = atNineOn(isoDay, daysBefore);
    if (at > now && at <= horizon) plan.push({ key: `${key}:${daysBefore}`, at, title, body });
  };

  for (const r of recurring) {
    if (!r.active || !r.nextDate || r.investmentId) continue;
    const label = r.type === 'income' ? t('Recette prévue') : t('Facture à venir');
    const body = t('{name} — {amount} le {date}', { name: r.name, amount: formatCurrency(r.amount, walletCurrency[r.walletId] || 'XOF'), date: formatDate(r.nextDate) });
    push(`rec-${r.id}-${r.nextDate}`, r.nextDate, 1, label, body);
    push(`rec-${r.id}-${r.nextDate}`, r.nextDate, 0, label, body);
  }

  for (const d of debts) {
    const nextInstallment = unpaidInstallments(d, payments, today, ZERO_DECIMAL_CURRENCIES.has(d.currency) ? 0 : 2)[0];
    if (nextInstallment) {
      const label = nextInstallment.date < today ? t('Mensualité en retard') : (d.type === 'debt' ? t('Mensualité de prêt à venir') : t('Mensualité à encaisser'));
      const body = t('{name} — {amount} le {date}', { name: d.personName, amount: formatCurrency(nextInstallment.payment, d.currency), date: formatDate(nextInstallment.date) });
      push(`inst-${d.id}-${nextInstallment.date}`, nextInstallment.date < today ? today : nextInstallment.date, 1, label, body);
      push(`inst-${d.id}-${nextInstallment.date}`, nextInstallment.date < today ? today : nextInstallment.date, 0, label, body);
    }
    if (d.status === 'paid' || d.status === 'cancelled' || !d.dueDate) continue;
    const paid = payments.filter((p) => p.debtId === d.id).reduce((s, p) => s + p.amount, 0);
    const remaining = Math.max(0, (d.principal || 0) - paid);
    if (remaining <= 0.005) continue;
    const label = d.type === 'debt' ? t('Dette à échéance') : t('Créance à échéance');
    const body = t('{name} — {amount} restant le {date}', { name: d.personName, amount: formatCurrency(remaining, d.currency), date: formatDate(d.dueDate) });
    push(`debt-${d.id}-${d.dueDate}`, d.dueDate, 1, label, body);
    push(`debt-${d.id}-${d.dueDate}`, d.dueDate, 0, label, body);
  }

  for (const tn of tontines) {
    for (let i = 0; i < tn.members.length; i++) {
      const day = roundDate(tn, i);
      if (day < today) continue;
      const paidByMe = (tn.payments || []).some((p) => p.round === i && tn.members.find((m) => m.id === p.memberId)?.isMe);
      if (paidByMe) continue;
      const body = t('Tontine « {tontine} », tour {n} le {date} : cotisation {amount}.', { tontine: tn.name, n: i + 1, date: formatDate(day), amount: formatCurrency(tn.amount, tn.currency) });
      push(`tontine-${tn.id}-${i}`, day, 1, t('Tontine : cotisation à venir'), body);
      push(`tontine-${tn.id}-${i}`, day, 0, t('Tontine : cotisation à venir'), body);
      break; // le prochain tour non payé suffit ; les suivants seront programmés après
    }
  }

  return plan.sort((a, b) => a.at - b.at);
}

const EVENING_DAYS = 30;

/** Liste pure des rappels du soir à programmer : un par jour à `hour`, sauf aujourd'hui si quelque chose est déjà noté. */
export function buildEveningPlan({ hour, notedToday = false, now = new Date(), days = EVENING_DAYS }) {
  const plan = [];
  for (let i = 0; i < days; i++) {
    const at = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i, hour);
    if (at <= now || (i === 0 && notedToday)) continue;
    plan.push({ key: `evening-${localISODate(at)}`, at, ...eveningReminderText() });
  }
  return plan;
}

/** Une entrée du plan sous la forme attendue par le plugin. `isExactNotification: false` est indispensable : sans lui, le plugin
    réclame une « alarme exacte » et, faute de cette autorisation (refusée d'office depuis Android 14), ouvre un écran des réglages
    à chaque recalcul sans rien programmer. Un rappel de ce genre supporte d'arriver avec un peu de retard. Pure, testée. */
export function toNotification(entry) {
  return {
    id: reminderId(entry.key),
    title: entry.title,
    body: entry.body,
    isExactNotification: false,
    schedule: { at: entry.at, allowWhileIdle: true },
  };
}

let queue = Promise.resolve(0);

/** Recalcule et reprogramme tous les rappels. Renvoie le nombre programmé (0 si non supporté ou
    désactivé). Ne lève jamais : un échec de programmation ne doit pas gêner l'appli. */
export function syncNativeReminders() {
  queue = queue.then(runSync); // un recalcul à la fois ; chaque demande lit les dernières données à son tour
  return queue;
}

async function runSync() {
  try {
    const lib = plugin();
    if (!lib) return 0;
    const [enabled, evening, previous] = await Promise.all([
      getSetting('nativeRemindersEnabled', false), getEveningReminder(), getSetting('nativeReminderIds', []),
    ]);
    if (!enabled && !evening.enabled && !previous.length) return 0;
    const perm = await lib.checkPermissions();
    if (perm.display !== 'granted') return 0;

    const plan = [];
    if (enabled) {
      const [recurring, debts, payments, tontines, wallets] = await Promise.all([
        dbGetAll(STORES.RECURRING), dbGetAll(STORES.DEBTS), dbGetAll(STORES.DEBT_PAYMENTS), dbGetAll(STORES.TONTINES), dbGetAll(STORES.WALLETS),
      ]);
      plan.push(...buildReminderPlan({ recurring, debts, payments, tontines, wallets }));
    }
    if (evening.enabled) {
      const notedToday = hasNotedOn(await dbGetAll(STORES.TRANSACTIONS), localISODate(new Date()));
      plan.push(...buildEveningPlan({ hour: evening.hour, notedToday }));
    }

    // Annule tout ce que ce module avait programmé (identifiants mémorisés), puis reprogramme.
    if (previous.length) await lib.cancel({ notifications: previous.map((id) => ({ id })) });
    const notifications = plan.map(toNotification);
    if (notifications.length) await lib.schedule({ notifications });
    await setSetting('nativeReminderIds', notifications.map((n) => n.id));
    return notifications.length;
  } catch (err) {
    console.warn('[Rappels planifiés]', err);
    return 0;
  }
}

/** Active les rappels planifiés : demande l'autorisation Android (13+), puis programme. */
export async function enableNativeReminders() {
  const lib = plugin();
  if (!lib) throw new Error(t("Disponible uniquement dans l'application Android."));
  const perm = await lib.requestPermissions();
  if (perm.display !== 'granted') throw new Error(t('Autorisation refusée : activez les notifications pour Djignan dans les réglages Android.'));
  await setSetting('nativeRemindersEnabled', true);
  return syncNativeReminders();
}

export async function disableNativeReminders() {
  const lib = plugin();
  await setSetting('nativeRemindersEnabled', false);
  const previous = await getSetting('nativeReminderIds', []);
  if (lib && previous.length) await lib.cancel({ notifications: previous.map((id) => ({ id })) }).catch(() => {});
  await setSetting('nativeReminderIds', []);
  await syncNativeReminders(); // le rappel du soir, réglé à part, reste programmé
}

/** Demande l'autorisation Android sans toucher au réglage des rappels d'échéances (pour le rappel du soir). */
export async function requestNativeReminderPermission() {
  const lib = plugin();
  if (!lib) return false;
  return (await lib.requestPermissions()).display === 'granted';
}
