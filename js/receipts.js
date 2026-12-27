/* ==========================================================================
   Djignan Financial System — Justificatifs d'une opération (photos et factures PDF)
   `receiptBlob` reste le PREMIER justificatif (anciennes versions, anciennes
   sauvegardes) ; les suivants sont dans `receiptExtras`.
   ========================================================================== */

import { escapeHtml, openModal } from './utils.js';
import { t } from './i18n.js';

export const MAX_RECEIPTS = 5;
export const MAX_RECEIPT_PHOTO_BYTES = 15 * 1024 * 1024;
export const MAX_RECEIPT_PDF_BYTES = 5 * 1024 * 1024;

export const isPdf = (blob) => blob?.type === 'application/pdf';

/** Tous les justificatifs d'une opération, dans l'ordre. */
export function receiptsOf(tx) {
  const extras = Array.isArray(tx?.receiptExtras) ? tx.receiptExtras : [];
  return [tx?.receiptBlob, ...extras].filter((b) => b instanceof Blob);
}

/** Écrit la liste sur l'enregistrement (modifié et renvoyé). */
export function setReceipts(record, blobs) {
  record.receiptBlob = blobs[0] || null;
  if (blobs.length > 1) record.receiptExtras = blobs.slice(1);
  else delete record.receiptExtras; // le record reprend les champs de l'ancien : rien ne doit rester
  return record;
}

/** Pourquoi ce fichier ne peut pas être joint, ou null s'il convient. */
export function receiptProblem(file) {
  if (isPdf(file)) return file.size > MAX_RECEIPT_PDF_BYTES ? t('Ce PDF est trop lourd (5 Mo au plus).') : null;
  if (!String(file.type).startsWith('image/')) return t("Ce fichier n'est ni une photo ni un PDF.");
  return file.size > MAX_RECEIPT_PHOTO_BYTES ? t('Cette photo est trop lourde (15 Mo au plus).') : null;
}

export const receiptSizeLabel = (blob) => t('{size} Ko', { size: Math.max(1, Math.round(blob.size / 1024)) });

/** Affiche les justificatifs en grand. Une page ne peut pas dessiner un PDF elle-même : on propose de l'ouvrir ou de le
    télécharger, ce que l'application Android ne sait pas faire (le fichier y reste conservé). */
export function openReceiptViewer(blobs, { title = t('Justificatif') } = {}) {
  const urls = blobs.map((b) => URL.createObjectURL(b));
  const android = !!window.Capacitor?.isNativePlatform?.();
  const items = blobs.map((blob, i) => (isPdf(blob)
    ? `<div class="receipt-pdf">
        <p class="fw-600">${t('Facture PDF')} · ${escapeHtml(receiptSizeLabel(blob))}</p>
        ${android ? `<p class="fs-13 c-muted">${t("L'application Android ne sait pas encore ouvrir un PDF. Il est bien conservé, et part avec vos sauvegardes.")}</p>`
    : `<a class="btn btn-ghost" href="${urls[i]}" target="_blank" rel="noopener">${t('Ouvrir le PDF')}</a>
           <a class="btn btn-ghost" href="${urls[i]}" download="justificatif-${i + 1}.pdf">${t('Télécharger')}</a>`}
      </div>`
    : `<img src="${urls[i]}" alt="${escapeHtml(t('Justificatif'))}">`)).join('');
  return openModal(`<div class="receipt-viewer">${items}</div>`, { title, onClose: () => urls.forEach((u) => URL.revokeObjectURL(u)) });
}
