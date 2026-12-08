// Lance les pages de tests dans un Chrome sans fenêtre et rend un code de sortie.
//
//   node test/run-tests.mjs
//
// Aucune dépendance à installer : Node 22 ou plus, et Chrome (ou Edge) déjà présent.
// CHROME_PATH permet de désigner un autre navigateur.
import { createServer } from 'node:http';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, extname, normalize, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const PAGES = ['test/ledger.test.html', 'test/features.test.html'];
const PAGE_TIMEOUT_MS = 5 * 60 * 1000;
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.wasm': 'application/wasm', '.woff2': 'font/woff2', '.gz': 'application/gzip',
};

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function startServer() {
  const server = createServer(async (req, res) => {
    try {
      const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      const body = await readFile(join(ROOT, normalize(path)));
      res.writeHead(200, { 'Content-Type': TYPES[extname(path)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function findBrowser() {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  ];
  const found = candidates.find((path) => path && existsSync(path));
  if (!found) throw new Error('Chrome introuvable : indiquez son chemin dans CHROME_PATH.');
  return found;
}

/** Démarre le navigateur et renvoie l'adresse de son protocole de pilotage. */
function launchBrowser(profileDir) {
  const args = [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profileDir}`, '--lang=fr-FR',
    '--no-first-run', '--no-default-browser-check',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
  ];
  // Les machines de GitHub n'autorisent pas toujours le bac à sable de Chrome ; seules nos pages locales sont ouvertes.
  if (process.env.CI && process.platform === 'linux') args.push('--no-sandbox');
  const child = spawn(findBrowser(), [...args, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const endpoint = new Promise((resolve, reject) => {
    let log = '';
    child.stderr.on('data', (chunk) => {
      log += chunk;
      const match = log.match(/DevTools listening on (ws:\/\/\S+)/);
      if (match) resolve(match[1]);
    });
    child.on('error', reject);
    child.on('exit', (code) => reject(new Error(`Le navigateur s'est arrêté (code ${code}).\n${log}`)));
    setTimeout(() => reject(new Error(`Le navigateur ne répond pas.\n${log}`)), 30000).unref();
  });
  return { child, endpoint };
}

async function connect(url) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error('Connexion au navigateur impossible.'));
  });
  const pending = new Map();
  const listeners = new Set();
  let nextId = 0;
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (!message.id) { listeners.forEach((listener) => listener(message)); return; }
    const { resolve, reject } = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) reject(new Error(message.error.message));
    else resolve(message.result);
  };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    nextId += 1;
    pending.set(nextId, { resolve, reject });
    socket.send(JSON.stringify({ id: nextId, method, params, sessionId }));
  });
  return { send, listeners, close: () => socket.close() };
}

// Lu dans la page : elle a fini quand #summary porte la classe « pass » ou « fail ».
const READ_PAGE = `(() => {
  const summary = document.getElementById('summary');
  return {
    state: summary?.className || '',
    text: summary?.textContent || '',
    total: document.querySelectorAll('#results li').length,
    failures: [...document.querySelectorAll('#results li.fail')].map((li) => li.textContent),
  };
})()`;

async function runPage(browser, baseUrl, page) {
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
  const errors = [];
  const listener = (message) => {
    if (message.sessionId !== sessionId || message.method !== 'Runtime.exceptionThrown') return;
    const details = message.params.exceptionDetails;
    errors.push(details.exception?.description || details.text);
  };
  browser.listeners.add(listener);
  await browser.send('Runtime.enable', {}, sessionId);
  await browser.send('Page.navigate', { url: `${baseUrl}/${page}` }, sessionId);

  const deadline = Date.now() + PAGE_TIMEOUT_MS;
  let report = null;
  while (Date.now() < deadline) {
    await wait(500);
    const { result } = await browser.send('Runtime.evaluate', { expression: READ_PAGE, returnByValue: true }, sessionId);
    if (result.value?.state === 'pass' || result.value?.state === 'fail') { report = result.value; break; }
  }
  browser.listeners.delete(listener);
  await browser.send('Target.closeTarget', { targetId });

  // Une page qui n'a lancé aucun test compte comme un échec.
  const ok = report?.state === 'pass' && report.total > 0;
  console.log(`${ok ? '✓' : '✗'} ${page} : ${report ? report.text : 'aucun résultat dans le délai'}`);
  if (!ok) {
    report?.failures.forEach((line) => console.log(`    ${line}`));
    errors.forEach((line) => console.log(`    Erreur non rattrapée : ${line}`));
  }
  return ok;
}

const server = await startServer();
const profileDir = await mkdtemp(join(tmpdir(), 'djignan-tests-'));
const { child, endpoint } = launchBrowser(profileDir);
let success = false;
try {
  const browser = await connect(await endpoint);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const results = [];
  for (const page of PAGES) results.push(await runPage(browser, baseUrl, page));
  success = results.every(Boolean);
  const exited = new Promise((resolve) => child.once('exit', resolve));
  await browser.send('Browser.close').catch(() => {});
  await Promise.race([exited, wait(5000)]);
  browser.close();
} catch (error) {
  console.error(error.message);
} finally {
  child.kill();
  server.closeAllConnections();
  server.close();
  // Windows libère parfois les fichiers du profil avec un léger retard.
  await rm(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => {});
}
process.exitCode = success ? 0 : 1;
