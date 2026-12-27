/* ==========================================================================
   Djignan Financial System — Fonctions utilitaires partagées
   Formatage devises/dates, conversion multi-devises, helpers UI génériques.
   ========================================================================== */

// Aliasé en tr (pas t) : ce fichier utilise `t` comme nom de variable pour un timer dans debounce().
import { t as tr, getLanguage } from './i18n.js';
import { icon as svgIcon } from './icons.js';
import { appState } from './state.js';

export function uuid() {
  return crypto.randomUUID();
}

/** Locale Intl à utiliser pour les nombres/dates : dépend de la langue choisie (Paramètres), pas
    figée sur le français — un montant/une date doivent suivre la langue de l'interface, pas
    seulement les libellés autour. i18n.js ne réimporte rien de ce fichier (pas de cycle). */
export function intlLocale() {
  return getLanguage() === 'en' ? 'en-US' : 'fr-FR';
}

export const CURRENCIES = ['XOF', 'XAF', 'EUR', 'USD', 'GBP', 'CAD', 'CHF', 'MAD', 'NGN', 'GHS', 'CNY', 'JPY'];

/**
 * Sélecteur de devise fiable sur PC/Android/iOS. Un <input list="datalist">
 * a été utilisé initialement mais Safari iOS ignore largement <datalist>,
 * ce qui rendait le champ non modifiable dans les faits. Un <select> natif
 * fonctionne partout, avec une option "Autre" en repli pour un code libre.
 */
export function currencySelectHtml(selected = 'EUR', name = 'currency') {
  const codes = CURRENCIES.includes(selected) || !selected ? CURRENCIES : [selected, ...CURRENCIES];
  // escapeHtml() sur `c` : `selected` (donc potentiellement le code ajouté à `codes` ci-dessus) peut
  // venir d'une donnée stockée (wallet.currency, etc.) plutôt que de la saisie normale (bornée à 3
  // caractères par readCurrencyValue) — un import CSV/JSON ne passe PAS par cette contrainte et peut
  // injecter une valeur arbitraire dans currency. Sans échappement ici, cette valeur atterrirait telle
  // quelle dans un attribut HTML (value="...") la prochaine fois que ce portefeuille est modifié.
  return `
    <select name="${escapeHtml(name)}" data-currency-select>
      ${codes.map((c) => `<option value="${escapeHtml(c)}" ${c === selected ? 'selected' : ''}>${escapeHtml(c)}</option>`).join('')}
      <option value="__other__">${tr('Autre devise…')}</option>
    </select>
    <input type="text" name="${escapeHtml(name)}Other" maxlength="3" placeholder="${escapeHtml(tr('Code devise (ex: BRL)'))}" data-currency-other
      style="display:none;margin-top:8px;text-transform:uppercase;">`;
}

/** À appeler une fois le formulaire inséré dans le DOM pour activer le repli "Autre". */
export function wireCurrencySelect(root) {
  root.querySelectorAll('[data-currency-select]').forEach((select) => {
    const other = select.nextElementSibling;
    const sync = () => {
      const isOther = select.value === '__other__';
      other.style.display = isOther ? 'block' : 'none';
      other.required = isOther;
    };
    select.addEventListener('change', sync);
    sync();
  });
}

/** Lit la devise choisie dans un formulaire construit avec currencySelectHtml(). */
export function readCurrencyValue(form, name = 'currency') {
  const select = form.elements[name];
  if (select.value === '__other__') {
    return (form.elements[`${name}Other`]?.value || '').toUpperCase().slice(0, 3);
  }
  return select.value;
}

/** Convertit une Date en "YYYY-MM-DD" à partir de ses composantes LOCALES
 *  (jamais .toISOString(), qui convertit en UTC et peut faire dériver la
 *  date d'un jour selon le fuseau horaire de l'utilisateur). */
export function localISODate(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function todayISO() {
  return localISODate();
}

export function currentMonthKey(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

export function monthKeyOffset(monthKey, offset) {
  const [y, m] = monthKey.split('-').map(Number);
  const d = new Date(y, m - 1 + offset, 1);
  return currentMonthKey(d);
}

const MONTHS_FR = ['Janvier', 'Février', 'Mars', 'Avril', 'Mai', 'Juin', 'Juillet', 'Août', 'Septembre', 'Octobre', 'Novembre', 'Décembre'];
const MONTHS_EN = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export function formatMonthLabel(monthKey) {
  const [y, m] = monthKey.split('-').map(Number);
  const months = getLanguage() === 'en' ? MONTHS_EN : MONTHS_FR;
  return `${months[m - 1]} ${y}`;
}

export function formatDate(dateStr, options = { day: '2-digit', month: 'short', year: 'numeric' }) {
  if (!dateStr) return '';
  let d;
  if (typeof dateStr === 'string') {
    // "YYYY-MM-DD" doit être lu comme une date locale, pas minuit UTC
    // (sinon Intl peut afficher la veille selon le fuseau de l'utilisateur).
    const m = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    d = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date(dateStr);
  } else {
    // Date, ou horodatage numérique (un réglage importé d'une autre version peut avoir un autre type : ne jamais planter l'écran pour ça)
    d = dateStr instanceof Date ? dateStr : new Date(dateStr);
  }
  if (isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat(intlLocale(), options).format(d);
}

// Devises sans sous-unité usuelle (XOF/XAF : pas de centime en usage courant, JPY : pas de sen) —
// sans forcer 0 décimale explicitement, un montant non entier (ex: conversion de devise, partage
// entre participants) s'affichait avec des décimales ("1 234,5 F CFA") au lieu de la convention
// habituelle ("1 235 F CFA"). maximumFractionDigits seul ne suffit pas : Intl choisit le nombre MINIMUM
// de décimales à partir des sous-unités propres à la devise, qui vaut déjà 0 pour XOF/XAF/JPY —
// le problème n'est donc pas le minimum par défaut mais le maximum fixé à 2 pour toutes les devises
// sans distinction, qui laisse passer jusqu'à 2 décimales même quand la devise n'en a normalement pas.
export const ZERO_DECIMAL_CURRENCIES = new Set(['XOF', 'XAF', 'JPY']);
const currencyFormatters = new Map();
export function formatCurrency(amount, currency = 'EUR') {
  const locale = intlLocale();
  const key = `${locale}:${currency}`; // la locale fait partie de la clé de cache, pas seulement la devise
  if (!currencyFormatters.has(key)) {
    const fractionDigits = ZERO_DECIMAL_CURRENCIES.has(currency) ? 0 : 2;
    try {
      currencyFormatters.set(key, new Intl.NumberFormat(locale, { style: 'currency', currency, minimumFractionDigits: fractionDigits, maximumFractionDigits: fractionDigits }));
    } catch {
      currencyFormatters.set(key, new Intl.NumberFormat(locale, { minimumFractionDigits: fractionDigits, maximumFractionDigits: fractionDigits }));
    }
  }
  const n = Number(amount) || 0;
  return currencyFormatters.get(key).format(n);
}

export function formatPercent(value, digits = 1) {
  const n = Number(value);
  if (!isFinite(n)) return '—';
  return `${n.toFixed(digits)}%`;
}

export function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

/** Convertit en nombre fini, sinon `fallback`. Contrairement à l'idiome `Number(x) || 0` utilisé
    ailleurs dans le code, ceci rejette aussi Infinity/-Infinity (qui sont "truthy" et passent donc
    au travers de `|| 0` sans y être ramenés à 0) — utile aux frontières d'entrée non fiables
    (import CSV/JSON) où une valeur comme la chaîne "Infinity" doit être neutralisée plutôt que de
    se propager dans les calculs de ledger.js. */
export function safeNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function percentage(part, total) {
  if (!total) return 0;
  return clamp((part / total) * 100, 0, 999);
}

/** Classe CSS de progression budgétaire selon seuils 70% / 90%. */
export function budgetProgressClass(pct) {
  if (pct >= 90) return 'is-danger';
  if (pct >= 70) return 'is-warn';
  return '';
}

/**
 * Convertit un montant d'une devise à une autre.
 * `rates` est un tableau de lignes { code, rateToBase } où rateToBase = valeur
 * d'une unité de `code` exprimée dans la devise de base (ex: base=EUR,
 * USD.rateToBase=0.92 signifie 1 USD = 0.92 EUR).
 */
export function convertAmount(amount, fromCode, toCode, rates, baseCode = 'EUR') {
  if (fromCode === toCode) return amount;
  const rateMap = Object.fromEntries((rates || []).map((r) => [r.code, r.rateToBase]));
  const toBase = fromCode === baseCode ? amount : amount * (rateMap[fromCode] ?? 1);
  if (toCode === baseCode) return toBase;
  const rate = rateMap[toCode] ?? 1;
  return rate ? toBase / rate : toBase;
}

export function debounce(fn, wait = 300) {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), wait);
  };
}

/** Échappe le texte utilisateur avant insertion dans du innerHTML (protection XSS). */
export function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Montant pour un texte que le mode discret ne peut PAS masquer (le contenu d'un <option> est ignoré par privacy.js :
    on ne peut pas y glisser d'élément). En mode discret on écrit des points à la place du montant. */
export function amountForOption(amount, currency) {
  return document.body?.dataset?.privacy === 'hidden' ? '•••••' : formatCurrency(amount, currency);
}

/** Garde-fou contre la double soumission d'un formulaire (double tape sur mobile, Entrée + clic) : tant qu'un envoi est en
    cours, un second est ignoré. Sans lui, deux gestionnaires `submit` s'exécutaient en parallèle et enregistraient deux fois
    le même remboursement ou le même prêt (vérifié : deux paiements pour un seul formulaire). */
export function once(handler) {
  let busy = false;
  return async (e) => {
    if (busy) { e?.preventDefault?.(); return undefined; }
    busy = true;
    try { return await handler(e); } finally { busy = false; }
  };
}

/** `form.addEventListener('submit', once(handler))`, en plus lisible aux endroits où le gestionnaire est long. */
export function onceSubmit(form, handler) {
  form.addEventListener('submit', once(handler));
}

/** Toast simple, auto-disparaissant. */
/** Toast simple, ou avec une action (ex: "Annuler") si actionLabel/onAction sont fournis. */
export function showToast(message, { duration = 3000, actionLabel = null, onAction = null } = {}) {
  const container = document.getElementById('toast-container');
  if (!container) return;
  const el = document.createElement('div');
  el.className = 'toast';
  const textEl = document.createElement('span');
  textEl.textContent = message;
  el.appendChild(textEl);

  let timer;
  if (actionLabel && onAction) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-action';
    btn.textContent = actionLabel;
    btn.addEventListener('click', () => {
      clearTimeout(timer);
      el.remove();
      onAction();
    });
    el.appendChild(btn);
    duration = Math.max(duration, 5000);
  }
  container.appendChild(el);
  timer = setTimeout(() => el.remove(), duration);
}

/** Déclenche le téléchargement d'un fichier texte/JSON/CSV généré côté client. */
export function downloadFile(filename, content, mimeType = 'application/octet-stream') {
  const blob = content instanceof Blob ? content : new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/**
 * Réduit une photo (justificatif) : côté max `maxDim` px, JPEG qualité `quality`. Une photo
 * d'appareil fait 2 à 6 Mo ; un justificatif reste parfaitement lisible à ~150-300 Ko. Sans ça,
 * chaque photo gonfle la base ET toutes les sauvegardes (et jusqu'à 1,8× de plus à l'export, à
 * cause du double base64), jusqu'à bloquer la sauvegarde cloud.
 * Ne renvoie JAMAIS plus gros que l'original, et renvoie l'original tel quel au moindre doute
 * (pas une image, SVG, déjà petit, décodage ou canvas indisponible) — compresser ne doit jamais
 * faire perdre un justificatif.
 */
export async function compressImageBlob(blob, { maxDim = 1600, quality = 0.72, skipBelow = 250 * 1024 } = {}) {
  try {
    if (!(blob instanceof Blob) || !/^image\/(jpeg|png|webp|heic|heif)$/i.test(blob.type) || blob.size <= skipBelow) return blob;
    const bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
    const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff'; // JPEG n'a pas de transparence
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(bitmap, 0, 0, w, h);
    bitmap.close?.();
    const out = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
    canvas.width = canvas.height = 0; // libère la mémoire du canvas tout de suite
    return out && out.size > 0 && out.size < blob.size ? out : blob;
  } catch {
    return blob;
  }
}

/** Ouvre un champ photo. `camera` : l'appareil photo directement ; sinon, choix d'une image déjà enregistrée. L'attribut `capture`
    est posé au moment du clic : écrit en dur dans le HTML, il empêche sur téléphone de prendre une photo existante. */
export function pickPhoto(input, { camera = false, accept = 'image/*', multiple = false } = {}) {
  if (camera) input.setAttribute('capture', 'environment'); else input.removeAttribute('capture');
  input.accept = accept;
  input.multiple = multiple && !camera;
  input.click();
}

/** Lit un fichier <input type="file"> comme texte. */
export function readFileAsText(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsText(file);
  });
}

const CLOSE_SVG = svgIcon('close', 18);

/**
 * Ouvre une modale générique dans #modal-root. Retourne { el, close }.
 * Fermeture via clic sur le fond, bouton "×" ou touche Échap.
 */
/** Pile des fenêtres ouvertes par openModal (la dernière est celle du dessus). Échap ne ferme que celle du dessus :
    avant, chaque fenêtre avait son propre écouteur et une seule frappe fermait toute la pile (une confirmation ouverte
    par-dessus une fiche fermait les deux). Un seul écouteur partagé, posé à la première ouverture. */
const openModalStack = [];
let escapeListenerInstalled = false;

/** Inscrit une fenêtre sur la pile d'Échap et renvoie la fonction qui l'en retire (à appeler dans sa propre `close`). Sert à `openModal`, mais aussi aux
    fenêtres construites à la main (saisie express, recherche, rappel de sauvegarde) : sans ça, un Échap les fermait ET fermait en plus la fenêtre `openModal`
    posée dessous. Les entrées dont l'élément a disparu sans passer par `close()` (retiré par `.remove()`) sont refermées proprement à l'inscription suivante. */
export function trackEscapableModal(wrap, close, scope = () => wrap) {
  for (const stale of [...openModalStack]) if (!stale.wrap.isConnected) stale.close();
  const entry = { close, wrap, scope };
  openModalStack.push(entry);
  if (!escapeListenerInstalled) {
    escapeListenerInstalled = true;
    document.addEventListener('keydown', onEscapeCloseTopModal);
    document.addEventListener('keydown', keepTabInTopModal);
  }
  return () => { const i = openModalStack.indexOf(entry); if (i !== -1) openModalStack.splice(i, 1); };
}

function onEscapeCloseTopModal(e) {
  if (e.key !== 'Escape') return;
  // Une fenêtre retirée du document par un autre code (sans passer par close()) ne doit pas « manger » l'Échap :
  // on la referme proprement (onClose) et on passe à la suivante.
  while (openModalStack.length) {
    const top = openModalStack[openModalStack.length - 1];
    const visible = top.wrap.isConnected;
    top.close();
    if (visible) break;
  }
}

/** Au clavier, Tab et Maj+Tab tournent dans la fenêtre du dessus au lieu de continuer sur la page cachée derrière. */
function keepTabInTopModal(e) {
  if (e.key !== 'Tab') return;
  const top = [...openModalStack].reverse().find((m) => m.wrap.isConnected);
  const scope = top?.scope();
  if (!scope?.isConnected) return;
  const items = [...scope.querySelectorAll('a[href], button, input, select, textarea, summary, [tabindex]')]
    .filter((el) => !el.disabled && el.tabIndex >= 0 && el.type !== 'hidden' && el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden');
  const edge = e.shiftKey ? items[0] : items[items.length - 1];
  const enter = e.shiftKey ? items[items.length - 1] : items[0];
  if (scope.contains(document.activeElement) && document.activeElement !== edge) return;
  e.preventDefault();
  enter?.focus();
}

export function openModal(bodyHtml, { title = '', onClose = null } = {}) {
  const root = document.getElementById('modal-root');
  const wrap = document.createElement('div');
  wrap.className = 'modal-backdrop';
  wrap.innerHTML = `
    <div class="modal-card" role="dialog" aria-modal="true">
      ${title ? `<div class="modal-header"><h3>${escapeHtml(title)}</h3><button type="button" class="icon-btn modal-close" aria-label="Fermer">${CLOSE_SVG}</button></div>` : ''}
      <div class="modal-body">${bodyHtml}</div>
    </div>`;
  root.appendChild(wrap);
  // Prévient app.js (bouton Retour du téléphone, back-navigation.js) : une fenêtre vient de s'ouvrir, le retour doit la fermer.
  document.dispatchEvent(new Event('djignan:modal-open'));

  let closed = false;
  let untrack = () => {};
  function close() {
    if (closed) return;
    closed = true;
    wrap.remove();
    untrack();
    onClose?.();
  }
  wrap.addEventListener('click', (e) => { if (e.target === wrap) close(); });
  wrap.querySelector('.modal-close')?.addEventListener('click', close);
  untrack = trackEscapableModal(wrap, close);

  return { el: wrap, close };
}

/** Boîte de confirmation. Options de sécurité (suppressions) :
    - requirePin : demande le code PIN de l'appareil avant de valider (ignoré si aucun PIN n'est configuré) ;
    - typeToConfirm : texte affiché en clair que l'utilisateur doit recopier (réinitialisation complète).
    Le PIN est vérifié avec le même blocage anti-brute-force que l'écran de verrouillage. */
export async function confirmDialog(message, { title, confirmText, cancelText, danger = false, requirePin = false, typeToConfirm = null } = {}) {
  // Un aidant n'a pas le droit de supprimer, vider ni réinitialiser (db.js) : on le lui dit tout de suite au lieu de lui
  // demander un code PIN qu'il n'a pas.
  if ((requirePin || typeToConfirm) && appState.role === 'helper') {
    showToast(tr('Action réservée au propriétaire.'));
    return false;
  }
  title = title ?? tr('Confirmation');
  confirmText = confirmText ?? tr('Confirmer');
  // Pas de tr('Annuler') ici : ce mot français sert déjà de clé pour le bouton "Annuler" des toasts
  // d'annulation (i18n.js), qui se traduit par 'Undo' — un sens différent de "Cancel" attendu ici.
  // Voir le commentaire sur la clé 'Annuler' dans i18n.js. Contournement direct par langue plutôt
  // que par une clé dictionnaire, même pattern que intlLocale() ci-dessus dans ce fichier.
  cancelText = cancelText ?? (getLanguage() === 'en' ? 'Cancel' : 'Annuler');

  let needPin = false;
  if (requirePin) {
    // En cas d'échec de lecture on exige quand même le PIN (on échoue du côté sûr).
    try { needPin = await (await import('./auth.js')).isPinConfigured(); } catch { needPin = true; }
  }
  // L'empreinte (déjà enregistrée dans Paramètres) peut remplacer la saisie du PIN : même preuve de
  // présence que le déverrouillage de l'appli.
  let canBio = false;
  if (needPin) {
    try {
      const a = await import('./auth.js');
      canBio = (await a.isBiometricAvailable()) && (await a.isBiometricUsable());
    } catch { canBio = false; }
  }
  const secure = needPin || !!typeToConfirm;
  const normalize = (s) => String(s).trim().replace(/\s+/g, ' ').toLowerCase();

  return new Promise((resolve) => {
    let decided = false;
    const modal = openModal(`
      <p class="mb-16">${escapeHtml(message)}</p>
      ${secure ? `<div class="confirm-secure">
        ${typeToConfirm ? `<div class="form-row">
          <label for="cd-phrase">${escapeHtml(tr('Pour confirmer, recopiez exactement ce texte :'))}</label>
          <p class="confirm-phrase">${escapeHtml(typeToConfirm)}</p>
          <input type="text" id="cd-phrase" data-secure="phrase" autocomplete="off" autocapitalize="off" spellcheck="false">
        </div>` : ''}
        ${needPin ? `<div class="form-row">
          <label for="cd-pin">${escapeHtml(tr('Code PIN'))}</label>
          <input type="password" id="cd-pin" data-secure="pin" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="off" placeholder="${escapeHtml(tr('Saisissez votre code PIN pour confirmer.'))}">
        </div>` : ''}
        ${canBio ? `<button type="button" class="btn btn-ghost btn-block mb-16" data-act="biometric">${svgIcon('fingerprint', 18)} ${escapeHtml(tr("Utiliser l'empreinte digitale"))}</button>` : ''}
        <p class="confirm-error c-neg" role="alert" hidden></p>
      </div>` : ''}
      <div class="modal-actions">
        <button type="button" class="btn btn-ghost" data-act="cancel">${escapeHtml(cancelText)}</button>
        <button type="button" class="btn ${danger ? 'btn-danger' : 'btn-primary'}" data-act="confirm">${escapeHtml(confirmText)}</button>
      </div>
    `, { title, onClose: () => { if (!decided) { decided = true; resolve(false); } } });

    const confirmBtn = modal.el.querySelector('[data-act="confirm"]');
    const phraseEl = modal.el.querySelector('[data-secure="phrase"]');
    const pinEl = modal.el.querySelector('[data-secure="pin"]');
    const errorEl = modal.el.querySelector('.confirm-error');
    const showError = (msg) => { if (errorEl) { errorEl.textContent = msg; errorEl.hidden = false; } };

    modal.el.querySelector('[data-act="cancel"]').addEventListener('click', () => { decided = true; resolve(false); modal.close(); });

    let checking = false;
    confirmBtn.addEventListener('click', async () => {
      if (checking) return;
      if (errorEl) errorEl.hidden = true;
      if (phraseEl && normalize(phraseEl.value) !== normalize(typeToConfirm)) {
        showError(tr('Le texte saisi ne correspond pas.'));
        phraseEl.focus();
        return;
      }
      if (pinEl) {
        if (!/^\d{4,6}$/.test(pinEl.value)) {
          showError(tr('Code PIN incorrect.'));
          pinEl.value = '';
          pinEl.focus();
          return;
        }
        checking = true;
        confirmBtn.disabled = true;
        try {
          const { ok, waitSeconds } = await (await import('./auth.js')).verifyPinForAction(pinEl.value);
          if (!ok) {
            showError(waitSeconds > 0 ? tr('Trop de tentatives. Réessayez dans {s}s.', { s: waitSeconds }) : tr('Code PIN incorrect.'));
            pinEl.value = '';
            pinEl.focus();
            return;
          }
        } catch (err) {
          console.error('[confirmDialog] vérification du PIN impossible :', err);
          showError(tr('Vérification impossible. Réessayez.'));
          return;
        } finally {
          checking = false;
          confirmBtn.disabled = false;
        }
      }
      decided = true;
      resolve(true);
      modal.close();
    });
    // Empreinte digitale à la place du PIN (le texte à recopier, lui, reste exigé s'il y en a un).
    modal.el.querySelector('[data-act="biometric"]')?.addEventListener('click', async () => {
      if (checking) return;
      if (errorEl) errorEl.hidden = true;
      if (phraseEl && normalize(phraseEl.value) !== normalize(typeToConfirm)) {
        showError(tr('Le texte saisi ne correspond pas.'));
        phraseEl.focus();
        return;
      }
      checking = true;
      confirmBtn.disabled = true;
      try {
        const ok = await (await import('./auth.js')).verifyBiometric();
        if (!ok) { showError(tr('Échec de la vérification biométrique.')); return; }
      } catch (err) {
        console.error('[confirmDialog] vérification biométrique impossible :', err);
        showError(tr('Échec de la vérification biométrique.'));
        return;
      } finally {
        checking = false;
        confirmBtn.disabled = false;
      }
      decided = true;
      resolve(true);
      modal.close();
    });
    // Entrée dans un champ valide la confirmation.
    modal.el.querySelectorAll('[data-secure]').forEach((el) => el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); confirmBtn.click(); }
    }));
    if (secure) setTimeout(() => (phraseEl || pinEl)?.focus(), 50);
  });
}

/** Ouvre une adresse web hors de l'appli (WhatsApp, etc.) : navigateur du système pour l'exécutable
    Windows (Tauri) et l'APK (Capacitor, onglet Chrome), nouvel onglet pour la PWA. Seules les adresses
    https:// sont acceptées. */
export function openExternalUrl(url) {
  if (typeof url !== 'string' || !/^https:\/\//i.test(url)) return;
  if (typeof window !== 'undefined' && window.__TAURI__?.core?.invoke) {
    window.__TAURI__.core.invoke('open_external', { url }).catch(() => {});
    return;
  }
  const browser = typeof window !== 'undefined' && window.Capacitor?.isNativePlatform?.() && window.Capacitor.Plugins?.Browser;
  if (browser) { browser.open({ url }).catch(() => {}); return; }
  window.open(url, '_blank', 'noopener');
}

/** L'envoi de SMS n'a de sens que sur un téléphone (PWA mobile ou APK) : sur Windows (EXE Tauri) ou un
    ordinateur, le lien « sms: » n'ouvre rien d'utile — on propose alors seulement WhatsApp / copier. */
export function canSendSms() {
  if (typeof window === 'undefined' || window.__TAURI__) return false;
  if (window.Capacitor?.isNativePlatform?.()) return true;
  return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '');
}

/** Ouvre l'application SMS du téléphone avec le message prêt (lien « sms: » uniquement). */
export function openSmsUrl(url) {
  if (typeof url !== 'string' || !/^sms:/i.test(url)) return;
  window.location.href = url;
}

/** Dernier verrou avant d'écraser TOUTES les données de l'appareil (import ou restauration cloud en mode
    « Remplacer tout ») : PIN (ou empreinte) obligatoire. Fermer la première boîte (Échap, ✕) équivaut à
    « Remplacer tout » dans ces flux — ce verrou évite qu'un simple geste détruise les données. */
export function confirmReplaceAllData() {
  return confirmDialog(
    tr('Remplacer TOUTES vos données actuelles par celles de la sauvegarde ? Elles seront définitivement perdues. Exportez une sauvegarde avant si besoin.'),
    { danger: true, requirePin: true, confirmText: tr('Remplacer tout') },
  );
}
