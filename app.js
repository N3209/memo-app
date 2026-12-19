'use strict';

const $ = (id) => document.getElementById(id);
const API = 'https://api.github.com';
const KEY = { cfg: 'memo.cfg', queue: 'memo.queue' };
const DEFAULTS = { repo: 'N3209/memo-inbox', path: 'inbox.md', token: '' };

// ---- 保存（この端末の localStorage） ----
function readJSON(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
}
const loadCfg = () => ({ ...DEFAULTS, ...readJSON(KEY.cfg, {}) });
const saveCfg = (c) => localStorage.setItem(KEY.cfg, JSON.stringify(c));
const loadQueue = () => readJSON(KEY.queue, []);
const saveQueue = (q) => localStorage.setItem(KEY.queue, JSON.stringify(q));

// ---- 書式 ----
const pad = (n) => String(n).padStart(2, '0');
function stamp(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
// 1件 = 1行。例: - 2026-12-19 15:30 | todo | 期限 2026-12-25 | 本文
function toLine(item) {
  const body = item.body.trim().replace(/\s*\r?\n\s*/g, ' / ').replace(/\|/g, '｜');
  const parts = [item.at, item.kind];
  if (item.due) parts.push(`期限 ${item.due}`);
  parts.push(body);
  return '- ' + parts.join(' | ');
}

// ---- base64（UTF-8） ----
function b64encode(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}
function b64decode(b64) {
  const bin = atob(b64.replace(/\s/g, ''));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

// ---- GitHub Contents API ----
function contentsUrl(cfg) {
  const path = cfg.path.split('/').map(encodeURIComponent).join('/');
  return `${API}/repos/${cfg.repo}/contents/${path}`;
}
function headers(cfg) {
  return {
    Authorization: `Bearer ${cfg.token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
}
async function getFile(cfg) {
  const res = await fetch(contentsUrl(cfg), { headers: headers(cfg), cache: 'no-store' });
  if (res.status === 404) return { text: '', sha: undefined };
  if (!res.ok) throw new Error(`読み込み失敗（${res.status}）`);
  const json = await res.json();
  return { text: b64decode(json.content || ''), sha: json.sha };
}
async function appendLines(cfg, lines) {
  // 他の端末と同時に書いたとき（409）は読み直してやり直す
  for (let attempt = 0; attempt < 4; attempt++) {
    const cur = await getFile(cfg);
    let text = cur.text;
    if (text && !text.endsWith('\n')) text += '\n';
    text += lines.join('\n') + '\n';
    const res = await fetch(contentsUrl(cfg), {
      method: 'PUT',
      headers: headers(cfg),
      body: JSON.stringify({
        message: `memo: ${lines.length}件追加`,
        content: b64encode(text),
        ...(cur.sha ? { sha: cur.sha } : {}),
      }),
    });
    if (res.ok) return text;
    if (res.status !== 409) throw new Error(`書き込み失敗（${res.status}）`);
  }
  throw new Error('書き込みが混み合っています');
}

// ---- 画面 ----
function setStatus(msg, kind = '') {
  const el = $('status');
  el.textContent = msg;
  el.className = kind;
}

function renderPending() {
  const q = loadQueue();
  $('pendingBox').hidden = q.length === 0;
  $('pendingCount').textContent = q.length ? `${q.length}件` : '';
  const ul = $('pending');
  ul.replaceChildren(...q.map((item) => {
    const li = document.createElement('li');
    const span = document.createElement('span');
    span.textContent = toLine(item).slice(2);
    const del = document.createElement('button');
    del.type = 'button';
    del.textContent = '取消';
    del.addEventListener('click', () => {
      saveQueue(loadQueue().filter((x) => x.id !== item.id));
      renderPending();
    });
    li.append(span, del);
    return li;
  }));
}

function renderRecent(text) {
  const lines = text.split('\n').filter((l) => l.startsWith('- ')).slice(-20).reverse();
  $('recent').replaceChildren(...lines.map((l) => {
    const li = document.createElement('li');
    li.textContent = l.slice(2);
    return li;
  }));
}

let flushing = false;
async function flush() {
  const cfg = loadCfg();
  const q = loadQueue();
  if (flushing || q.length === 0) return;
  if (!cfg.token) { setStatus('トークン未設定', 'warn'); return; }
  if (!navigator.onLine) { setStatus('オフライン：あとで送ります', 'warn'); return; }
  flushing = true;
  setStatus('送信中…');
  try {
    const text = await appendLines(cfg, q.map(toLine));
    const sent = new Set(q.map((x) => x.id));
    saveQueue(loadQueue().filter((x) => !sent.has(x.id)));
    setStatus('送信済み', 'ok');
    renderRecent(text);
  } catch (e) {
    setStatus(`${e.message}：未送信に残しました`, 'warn');
  } finally {
    flushing = false;
    renderPending();
    if (loadQueue().length && navigator.onLine && $('status').className === 'ok') flush();
  }
}

async function loadRecent() {
  const cfg = loadCfg();
  if (!cfg.token || !navigator.onLine) return;
  try {
    renderRecent((await getFile(cfg)).text);
  } catch (e) {
    setStatus(e.message, 'warn');
  }
}

// ---- 入力 ----
$('form').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const body = $('body').value;
  if (!body.trim()) return;
  const item = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    at: stamp(new Date()),
    kind: document.querySelector('input[name="kind"]:checked').value,
    due: $('due').value || '',
    body,
  };
  saveQueue([...loadQueue(), item]);
  $('body').value = '';
  $('due').value = '';
  renderPending();
  flush();
});
$('clearDue').addEventListener('click', () => { $('due').value = ''; });
$('reload').addEventListener('click', () => { flush(); loadRecent(); });

// ---- 設定 ----
$('openSettings').addEventListener('click', () => {
  const cfg = loadCfg();
  $('repo').value = cfg.repo;
  $('path').value = cfg.path;
  $('token').value = cfg.token;
  $('settings').showModal();
});
$('closeSettings').addEventListener('click', () => $('settings').close());
$('saveSettings').addEventListener('click', () => {
  saveCfg({
    repo: $('repo').value.trim() || DEFAULTS.repo,
    path: $('path').value.trim() || DEFAULTS.path,
    token: $('token').value.trim(),
  });
  $('settings').close();
  setStatus('設定を保存しました', 'ok');
  flush();
  loadRecent();
});

// ---- 起動 ----
window.addEventListener('online', flush);
window.addEventListener('offline', () => setStatus('オフライン', 'warn'));
renderPending();
if (!loadCfg().token) setStatus('最初に「設定」でトークンを入れてください', 'warn');
flush();
loadRecent();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js');
}
