/* ==========================================================================
   Djignan Financial System — Thèmes de couleur
   Le thème (ces palettes) est indépendant du mode clair / sombre / automatique : chaque palette a ses deux versions
   dans styles.css, section « Thèmes de couleur ». « djignan » est la palette d'origine (celle de :root) : aucun
   attribut n'est alors posé sur <body>.
   ========================================================================== */

export const DEFAULT_PALETTE = 'djignan';

/** Libellés en français = clés de traduction (i18n.js), traduits à l'affichage. */
export const PALETTES = [
  { id: 'djignan', label: 'Djignan', hint: "Bleu et crème, l'origine" },
  { id: 'lagune', label: 'Lagune', hint: 'Bleu-vert, frais' },
  { id: 'cafe', label: 'Café', hint: 'Brun chaud' },
  { id: 'aubergine', label: 'Aubergine', hint: 'Prune, élégant' },
  { id: 'ardoise', label: 'Ardoise', hint: 'Gris, discret' },
  { id: 'contraste', label: 'Contraste élevé', hint: 'Lisibilité maximale' },
  // « styled » : ces thèmes changent aussi les formes, les textures ou la lumière (groupe à part dans Paramètres).
  { id: 'aurore', label: 'Aurore', hint: 'Dégradés, formes douces', styled: true },
  { id: 'neon', label: 'Néon', hint: 'Traits lumineux', styled: true },
  { id: 'verre', label: 'Verre', hint: 'Transparence et halos', styled: true },
  { id: 'bogolan', label: 'Bogolan', hint: 'Motifs tissés', styled: true },
  { id: 'relief', label: 'Relief', hint: 'Traits épais, très net', styled: true },
];

export const isPalette = (id) => PALETTES.some((p) => p.id === id);

/** La barre d'état du téléphone prend la couleur du fond réellement affiché (thème + clair ou sombre). */
function syncThemeColor() {
  const bg = getComputedStyle(document.body).getPropertyValue('--bg').trim();
  if (!bg) return;
  document.querySelectorAll('meta[name="theme-color"]').forEach((meta) => meta.setAttribute('content', bg));
}

export function applyTheme(mode) {
  document.body.dataset.theme = mode;
  syncThemeColor();
}

export function applyPalette(id) {
  if (isPalette(id) && id !== DEFAULT_PALETTE) document.body.dataset.palette = id;
  else delete document.body.dataset.palette;
  syncThemeColor();
}

// En mode automatique, le système peut passer du clair au sombre pendant que l'appli est ouverte.
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', syncThemeColor);
