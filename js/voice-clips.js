/* ==========================================================================
   Djignan Financial System — Consignes dans la langue de l'utilisateur
   La voix de synthèse ne parle pas les langues locales. Ici, l'utilisateur (ou
   un proche) enregistre lui-même quelques phrases fixes ; la saisie guidée les
   fait entendre à la place. Les montants ne peuvent pas être recomposés.
   Les enregistrements restent sur cet appareil (ni sauvegarde ni envoi).
   ========================================================================== */

import { getSetting, setSetting } from './db.js';
import { openModal, showToast, escapeHtml } from './utils.js';
import { t } from './i18n.js';

export const MAX_CLIP_SECONDS = 15;

export const VOICE_PROMPTS = [
  { key: 'wallet', text: 'Sur quel portefeuille ?' },
  { key: 'amount-expense', text: 'Combien avez-vous dépensé ?' },
  { key: 'amount-income', text: 'Combien avez-vous reçu ?' },
  { key: 'target', text: "Vers quel portefeuille va l'argent ?" },
  { key: 'amount-transfer', text: 'Combien voulez-vous déplacer ?' },
  { key: 'category-expense', text: 'Pour quoi ?' },
  { key: 'category-income', text: "D'où vient cet argent ?" },
  { key: 'confirm', text: "C'est bon ?" },
  { key: 'saved', text: "C'est enregistré." },
];

/** La consigne à faire entendre sur un écran de la saisie guidée (ou null). Pure. */
export function promptKeyFor(step, type) {
  if (step === 'wallet' || step === 'target' || step === 'confirm') return step;
  if (step === 'amount') return `amount-${type}`;
  if (step === 'category' || step === 'splitcat') return `category-${type}`;
  return null;
}

export const isRecordingSupported = () => !!(navigator.mediaDevices?.getUserMedia && window.MediaRecorder);

export async function getVoiceClips() {
  const stored = await getSetting('voiceClips', {});
  return Object.fromEntries(VOICE_PROMPTS.map((p) => [p.key, stored?.[p.key]]).filter(([, blob]) => blob instanceof Blob));
}

export async function setVoiceClip(key, blob) {
  const clips = await getVoiceClips();
  if (blob) clips[key] = blob; else delete clips[key];
  await setSetting('voiceClips', clips);
}

let playing = null; // { audio, url, done }

export function stopVoiceClip() {
  if (!playing) return;
  const { audio, url, done } = playing;
  playing = null;
  audio.pause();
  URL.revokeObjectURL(url);
  done();
}

/** Fait entendre un enregistrement. Se résout à la fin (ou à l'arrêt) ; `false` s'il n'y en a pas. */
export function playVoiceClip(key, clips) {
  stopVoiceClip();
  const blob = clips?.[key];
  if (!blob) return Promise.resolve(false);
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    playing = { audio, url, done: () => resolve(true) };
    const finish = () => { if (playing?.audio === audio) stopVoiceClip(); };
    audio.addEventListener('ended', finish);
    audio.addEventListener('error', finish);
    audio.play().catch(finish); // lecture automatique refusée par le navigateur : le texte reste affiché
  });
}

/** Fenêtre d'enregistrement des consignes (Paramètres → Accueil facile). */
export function openVoiceRecorder({ onClose } = {}) {
  let recording = null; // { key, recorder, stream, timer, discard }
  let pending = false;
  let closed = false;

  const stopRecording = ({ discard = false } = {}) => {
    if (!recording) return;
    recording.discard = discard;
    clearTimeout(recording.timer);
    if (recording.recorder.state !== 'inactive') recording.recorder.stop();
  };

  const modal = openModal('<div id="voice-clips"></div>', {
    title: t('Consignes dans votre langue'),
    onClose: () => { closed = true; stopRecording({ discard: true }); stopVoiceClip(); onClose?.(); },
  });
  const root = modal.el.querySelector('#voice-clips');

  async function render() {
    const clips = await getVoiceClips();
    if (closed) return;
    root.innerHTML = `
      <p class="fs-13 c-muted mb-12">${escapeHtml(t("Lisez chaque phrase dans votre langue, avec vos mots. La saisie guidée fera entendre votre voix. Les montants ne sont pas lus dans cette langue. Les enregistrements restent sur cet appareil : ils ne partent pas avec les sauvegardes."))}</p>
      ${VOICE_PROMPTS.map((p) => {
    const isOn = recording?.key === p.key;
    return `<div class="voice-clip">
          <p class="fw-600">« ${escapeHtml(t(p.text))} »${clips[p.key] ? ` <span class="badge">${escapeHtml(t('Enregistré'))}</span>` : ''}</p>
          <div class="voice-clip-actions">
            <button type="button" class="btn ${isOn ? 'btn-primary' : 'btn-ghost'}" data-record="${p.key}">${escapeHtml(isOn ? t('Arrêter') : t('Parler'))}</button>
            ${clips[p.key] && !isOn ? `<button type="button" class="btn btn-ghost" data-play="${p.key}">${escapeHtml(t('Écouter'))}</button>
            <button type="button" class="link-btn fs-12 c-neg" data-delete="${p.key}">${escapeHtml(t('Supprimer'))}</button>` : ''}
          </div>
        </div>`;
  }).join('')}`;
  }

  async function startRecording(key) {
    if (pending) return;
    pending = true;
    stopVoiceClip();
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (closed) { stream.getTracks().forEach((track) => track.stop()); return; }
      const recorder = new MediaRecorder(stream);
      const chunks = [];
      const current = { key, recorder, stream, discard: false };
      recorder.addEventListener('dataavailable', (e) => { if (e.data.size) chunks.push(e.data); });
      recorder.addEventListener('stop', async () => {
        stream.getTracks().forEach((track) => track.stop());
        if (recording === current) recording = null;
        if (!current.discard && chunks.length) await setVoiceClip(key, new Blob(chunks, { type: recorder.mimeType || 'audio/webm' }));
        render();
      });
      current.timer = setTimeout(() => stopRecording(), MAX_CLIP_SECONDS * 1000);
      recording = current;
      recorder.start();
      render();
    } catch {
      stream?.getTracks().forEach((track) => track.stop());
      showToast(t("Impossible d'utiliser le micro : autorisez-le, puis réessayez."));
    } finally {
      pending = false;
    }
  }

  root.addEventListener('click', async (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    if (btn.dataset.record) {
      if (recording) stopRecording(); // « Arrêter », ou passage à une autre phrase : ce qui est dit est gardé
      else await startRecording(btn.dataset.record);
    } else if (btn.dataset.play) {
      playVoiceClip(btn.dataset.play, await getVoiceClips());
    } else if (btn.dataset.delete) {
      await setVoiceClip(btn.dataset.delete, null);
      render();
    }
  });

  render();
  return modal;
}
