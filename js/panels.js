/* ==========================================================================
   Djignan Financial System — Rubriques en fenêtres, panneaux repliables et états vides actionnables
   1. Paramètres et Outils : l'écran est une grille de tuiles (icône + nom court) ; un clic sur une tuile ouvre la
      rubrique dans sa propre fenêtre (croix, fond, Échap ou Retour du téléphone pour fermer). La fenêtre EST le panneau,
      positionné par-dessus l'écran : rien n'est déplacé, les écouteurs et les redessins des modules continuent
      de fonctionner, et la fenêtre se rouvre seule quand la vue se redessine après un réglage.
   2. Des panneaux secondaires du tableau de bord sont repliables : un clic sur le titre déplie ou replie
      (repliés au départ sur écran étroit, état retenu le temps de la session). Deux de plus sous 400 px.
   3. Un message « Aucun… » sur un écran qui a un bouton « + Nouveau… » en tête reçoit ce même bouton : plus
      d'impasse devant un écran vide. Le bouton d'en-tête est déclenché tel quel, aucune logique dupliquée.
   Un observateur applique le tout aux vues au fur et à mesure qu'elles se redessinent.
   ========================================================================== */

import { icon } from './icons.js';
import { trackEscapableModal } from './utils.js';
import { t } from './i18n.js';

/** Vues dont chaque panneau s'ouvre dans une fenêtre (un panneau marqué `data-inline` reste tel quel). */
const WINDOWED = ['settings', 'tools'];
/** Vues dont les panneaux se replient ; `only` restreint à certains panneaux. */
const COLLAPSIBLE = [
  { view: 'dashboard', only: ['panel-forecast', 'panel-recap'] },
  // Petits téléphones : le tableau de bord faisait plus de six écrans de haut.
  { view: 'dashboard', only: ['panel-watch-categories', 'panel-upcoming-bills'], when: () => window.matchMedia('(max-width: 400px)').matches },
];
/** Écrans où un état vide propose l'action principale de l'en-tête. */
const EMPTY_ACTION_VIEWS = new Set(['wallets', 'transactions', 'savings', 'investments', 'debts', 'shared', 'keptAccounts', 'tontines']);

/** Tuile de chaque rubrique : [icône, nom court]. Clé = conteneur de la rubrique (Paramètres) ou id du panneau (Outils). */
const TILES = {
  'settings-profile': ['person', 'Profil'],
  'settings-uimode': ['sliders', 'Mode'],
  'settings-appearance': ['palette', 'Apparence'],
  'settings-easy': ['mic', 'Accueil facile'],
  'settings-assistant': ['message', 'Assistant'],
  'settings-security': ['lock', 'Sécurité'],
  'settings-helper': ['key', 'Code aidant'],
  'settings-notifications': ['bell', 'Notifications'],
  'settings-native-reminders': ['history', 'Rappels'],
  'settings-install': ['phone', 'Installation'],
  'settings-update': ['repeat', 'Mise à jour'],
  'settings-dashboard': ['dashboard', 'Tableau de bord'],
  'settings-features': ['bolt', 'Modules'],
  'settings-language': ['globe', 'Langue'],
  'settings-currency': ['banknote', 'Devise'],
  'settings-backup-check': ['checkCircle', 'Vérification'],
  'settings-backup': ['archive', 'Sauvegarde'],
  'settings-danger': ['trash', 'Zone dangereuse'],
  'settings-cloud-backup': ['cloud', 'Cloud'],
  'settings-developer': ['people', 'À propos'],
  'tool-wealth-trajectory': ['chart', 'Trajectoire'],
  'tool-inflation': ['arrowUp', 'Inflation'],
  'tool-emergency-fund': ['jar', "Fonds d'urgence"],
  'tool-purchase-impact': ['cart', 'Gros achat'],
  'tool-envelope': ['pie', 'Enveloppes'],
  'tool-subscriptions': ['repeat', 'Abonnements'],
  'tool-anomalies': ['search', 'Habitudes'],
  'tool-audit': ['history', 'Journal'],
};

function tileOf(panel, title) {
  // La zone dangereuse partage le conteneur de la sauvegarde : son titre rouge la distingue.
  const key = title.classList.contains('c-neg') ? 'settings-danger' : panel.id || panel.parentElement.id;
  const [name, label] = TILES[key] || ['tag', ''];
  return { name, label: label ? t(label) : title.textContent.trim() };
}

const memory = new Map(); // « vue:titre » -> replié ?
const narrow = () => window.matchMedia('(max-width: 900px)').matches;

function makeCollapsible(panel, viewName) {
  if (panel.dataset.collapsible) return;
  const header = panel.querySelector(':scope > .panel-header');
  const title = header?.querySelector('h3');
  if (!header || !title) return;
  panel.dataset.collapsible = '1';
  const key = `${viewName}:${title.textContent.trim()}`;
  const collapsed = memory.has(key) ? memory.get(key) : narrow();
  panel.dataset.collapsed = String(collapsed);

  const chevron = document.createElement('span');
  chevron.className = 'panel-chevron';
  chevron.innerHTML = icon('chevron', 18);
  header.append(chevron);
  header.tabIndex = 0;
  header.setAttribute('role', 'button');
  header.setAttribute('aria-expanded', String(!collapsed));

  const toggle = () => {
    const next = panel.dataset.collapsed !== 'true';
    panel.dataset.collapsed = String(next);
    header.setAttribute('aria-expanded', String(!next));
    memory.set(key, next);
  };
  header.addEventListener('click', (e) => { if (!e.target.closest('button, select, input, a, .segmented')) toggle(); });
  header.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target === header) { e.preventDefault(); toggle(); }
  });
}

/* ---------- Rubriques en fenêtres ---------- */
let openWindow = null; // { key, panel, backdrop, hole, scroll, untrack }
let orphanTimer = null;

function markClosed(panel) {
  const header = panel.querySelector(':scope > .panel-header');
  panel.dataset.window = 'closed';
  ['role', 'aria-modal', 'aria-label'].forEach((a) => panel.removeAttribute(a));
  header.tabIndex = 0;
  header.setAttribute('role', 'button');
  header.setAttribute('aria-haspopup', 'dialog');
}

function show(panel) {
  const header = panel.querySelector(':scope > .panel-header');
  openWindow.panel = panel;
  // La fenêtre quitte la grille : un vide garde sa place, pour que les tuiles derrière ne bougent pas.
  openWindow.hole?.remove();
  openWindow.hole = document.createElement('div');
  openWindow.hole.className = 'tile-hole';
  openWindow.hole.style.height = `${panel.offsetHeight}px`; // mesuré avant que la tuile ne devienne la fenêtre
  panel.before(openWindow.hole);
  panel.dataset.window = 'open';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'true');
  panel.setAttribute('aria-label', header.querySelector('h3').textContent.trim());
  ['role', 'tabindex', 'aria-haspopup'].forEach((a) => header.removeAttribute(a));
  panel.scrollTop = openWindow.scroll;
}

function openPanel(panel, key) {
  closePanelWindow();
  const backdrop = document.createElement('div');
  backdrop.className = 'window-backdrop';
  backdrop.addEventListener('click', () => closePanelWindow());
  panel.closest('.view').append(backdrop);
  // Le fond sert de repère à la pile d'Échap : lui reste en place quand le panneau est redessiné.
  openWindow = { key, panel, backdrop, scroll: 0, untrack: trackEscapableModal(backdrop, () => closePanelWindow(), () => openWindow?.panel) };
  show(panel);
  panel.querySelector(':scope > .panel-header .panel-close').focus({ preventScroll: true });
  document.dispatchEvent(new Event('djignan:modal-open')); // le Retour du téléphone doit fermer la fenêtre
}

/** Ferme la rubrique ouverte. Renvoie false s'il n'y en avait pas (bouton Retour, changement d'écran). */
export function closePanelWindow() {
  if (!openWindow) return false;
  const { panel, backdrop, hole, untrack } = openWindow;
  openWindow = null;
  hole?.remove();
  backdrop.remove();
  untrack();
  if (panel.isConnected) {
    markClosed(panel);
    panel.querySelector(':scope > .panel-header').focus({ preventScroll: true });
  }
  return true;
}

function makeWindow(panel, viewName) {
  if (panel.dataset.inline !== undefined || panel.parentElement.closest('.panel')) return;
  const header = panel.querySelector(':scope > .panel-header');
  const title = header?.querySelector('h3');
  if (!header || !title || header.dataset.windowReady) return;
  header.dataset.windowReady = '1';
  const key = `${viewName}:${title.textContent.trim()}`;

  const chevron = document.createElement('span');
  chevron.className = 'panel-chevron';
  chevron.innerHTML = icon('chevron', 18);
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'icon-btn panel-close';
  close.setAttribute('aria-label', t('Fermer'));
  close.innerHTML = icon('close', 18);
  close.addEventListener('click', (e) => { e.stopPropagation(); closePanelWindow(); });
  header.append(chevron, close);

  const tile = tileOf(panel, title);
  const tileIcon = document.createElement('span');
  tileIcon.className = 'tile-icon';
  tileIcon.innerHTML = icon(tile.name, 24);
  const tileLabel = document.createElement('span');
  tileLabel.className = 'tile-label';
  tileLabel.textContent = tile.label;
  header.prepend(tileIcon, tileLabel);

  header.addEventListener('click', () => { if (panel.dataset.window === 'closed') openPanel(panel, key); });
  header.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target === header && panel.dataset.window === 'closed') { e.preventDefault(); openPanel(panel, key); }
  });
  panel.addEventListener('scroll', () => { if (openWindow?.panel === panel) openWindow.scroll = panel.scrollTop; }, { passive: true });
  markClosed(panel);
  if (openWindow?.key === key) show(panel); // la vue vient d'être redessinée : la rubrique reste ouverte
}

/** La rubrique ouverte a disparu au redessin et n'est pas revenue : on ne laisse pas le fond gris tout seul. */
function watchOrphan() {
  if (!openWindow || openWindow.panel.isConnected) return;
  clearTimeout(orphanTimer);
  orphanTimer = setTimeout(() => { if (openWindow && !openWindow.panel.isConnected) closePanelWindow(); }, 4000);
}

function addEmptyAction(el) {
  if (el.dataset.actionReady || el.closest('.panel, .modal-card, .chart-card')) return;
  const view = el.closest('.view');
  if (!view || !EMPTY_ACTION_VIEWS.has(view.dataset.view)) return;
  if (!/^\s*(Aucun|Aucune|No )/.test(el.textContent)) return;
  const source = view.querySelector('.view-header .btn-primary');
  if (!source) return;
  el.dataset.actionReady = '1';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn btn-primary empty-action';
  button.textContent = source.textContent.replace(/^\s*\+\s*/, '').trim();
  button.addEventListener('click', () => source.click());
  el.append(document.createElement('br'), button);
}

function scan(root) {
  if (root.nodeType !== 1) return;
  for (const { view, only, when } of COLLAPSIBLE) {
    if (when && !when()) continue;
    const host = document.getElementById(`view-${view}`);
    if (!host || !(host.contains(root) || root.contains(host))) continue;
    const panels = [...host.querySelectorAll('.panel')].filter((p) => !only || only.includes(p.id));
    panels.forEach((p) => makeCollapsible(p, view));
  }
  for (const view of WINDOWED) {
    const host = document.getElementById(`view-${view}`);
    if (!host || !(host.contains(root) || root.contains(host))) continue;
    host.querySelectorAll('.panel').forEach((p) => makeWindow(p, view));
  }
  const empties = root.matches?.('.empty-state, .tx-empty') ? [root] : [];
  root.querySelectorAll?.('.empty-state, .tx-empty').forEach((e) => empties.push(e));
  empties.forEach(addEmptyAction);
}

export function initPanels() {
  const host = document.getElementById('view-root') || document.body;
  scan(host);
  new MutationObserver((mutations) => {
    for (const m of mutations) m.addedNodes.forEach(scan);
    watchOrphan();
  }).observe(host, { childList: true, subtree: true });
}
