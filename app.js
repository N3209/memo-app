'use strict';

// ===== 設定と保存（この端末の localStorage） =====
const API = 'https://api.github.com';
const DEFAULTS = { repo: 'N3209/memo-inbox', path: 'todo.md', token: '' };
const TABS = [
  { name: 'タスク', kind: 'todo' },
  { name: 'メモ', kind: 'memo' },
  // 就活：PC の tasks.md（正本）の写し。スマホではチェックだけできる
  { name: '就活', kind: 'todo', readonly: true },
];
const K = { cfg: 'memo.cfg', base: 'memo.base', ops: 'memo.ops', tab: 'memo.tab' };

const $ = (id) => document.getElementById(id);
function readJSON(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
}
const writeJSON = (key, v) => localStorage.setItem(key, JSON.stringify(v));

function loadCfg() {
  const c = { ...DEFAULTS, ...readJSON(K.cfg, {}) };
  if (c.path === 'inbox.md') c.path = DEFAULTS.path; // 最初の版からの移行
  return c;
}
const loadBase = () => readJSON(K.base, { text: '', sha: undefined });
const loadOps = () => readJSON(K.ops, []);

// ===== Markdown ⇔ データ =====
// # todo
//
// ## タスク
// - [ ] 紙コップ (期限 2026-12-25)
// - [ ] 面接 (期限 2027-01-05 15:00)
// - [x] 名刺入れ
//
// ## メモ
// - 思いつき
const DUE_RE = /\s+\(期限 (\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2})?)\)$/;

function parse(text) {
  const doc = { head: [], tabs: [] };
  let cur = null;
  for (const line of text.replace(/\r/g, '').split('\n')) {
    const h = line.match(/^##\s+(.+?)\s*$/);
    if (h) { cur = { name: h[1], items: [] }; doc.tabs.push(cur); continue; }
    if (!cur) { doc.head.push(line); continue; }
    if (!line.trim()) continue;
    let m = line.match(/^- \[( |x|X)\] (.*)$/);
    let item;
    if (m) item = { kind: 'todo', done: m[1] !== ' ', text: m[2] };
    else if ((m = line.match(/^- (.*)$/))) item = { kind: 'memo', done: false, text: m[1] };
    else { cur.items.push({ kind: 'raw', raw: line }); continue; }
    const d = item.text.match(DUE_RE);
    item.due = d ? d[1] : '';
    if (d) item.text = item.text.slice(0, d.index);
    cur.items.push(item);
  }
  while (doc.head.length && !doc.head[doc.head.length - 1].trim()) doc.head.pop();
  for (const t of TABS) if (!tabOf(doc, t.name)) doc.tabs.push({ name: t.name, items: [] });
  return doc;
}

function itemLine(it) {
  if (it.kind === 'raw') return it.raw;
  const due = it.due ? ` (期限 ${it.due})` : '';
  return (it.kind === 'todo' ? `- [${it.done ? 'x' : ' '}] ` : '- ') + it.text + due;
}

function serialize(doc) {
  const out = doc.head.length ? [...doc.head, ''] : ['# todo', ''];
  for (const t of doc.tabs) {
    out.push(`## ${t.name}`);
    for (const it of t.items) out.push(itemLine(it));
    out.push('');
  }
  return out.join('\n');
}

const tabOf = (doc, name) => doc.tabs.find((t) => t.name === name);
const clean = (s) => s.trim().replace(/\s*\r?\n\s*/g, ' / ');

// ===== 変更の記録 =====
// 変更は「操作」として貯め、同期のたびに GitHub の最新の内容に当て直す。
// こうすると、Claude が PC 側で同じファイルを直していても上書きしない。
function applyOp(doc, op) {
  let tab = tabOf(doc, op.tab);
  if (!tab) { tab = { name: op.tab, items: [] }; doc.tabs.push(tab); }
  const i = op.ref
    ? tab.items.findIndex((it) => it.kind !== 'raw' && it.kind === op.ref.kind && it.text === op.ref.text)
    : -1;
  switch (op.type) {
    case 'add': tab.items.push({ ...op.item }); break;
    case 'set': if (i >= 0) tab.items[i] = { ...tab.items[i], ...op.patch }; break;
    case 'del': if (i >= 0) tab.items.splice(i, 1); break;
    case 'clearDone': tab.items = tab.items.filter((it) => !(it.kind === 'todo' && it.done)); break;
  }
}

function currentDoc() {
  const doc = parse(loadBase().text);
  for (const op of loadOps()) applyOp(doc, op);
  return doc;
}

let syncTimer = null;
function pushOp(op) {
  op.id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  writeJSON(K.ops, [...loadOps(), op]);
  render();
  clearTimeout(syncTimer);
  syncTimer = setTimeout(sync, 800);
}

// ===== GitHub =====
function contentsUrl(cfg) {
  return `${API}/repos/${cfg.repo}/contents/${cfg.path.split('/').map(encodeURIComponent).join('/')}`;
}
function headers(cfg) {
  return {
    Authorization: `Bearer ${cfg.token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
}
function b64encode(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function b64decode(b64) {
  const bin = atob(b64.replace(/\s/g, ''));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}
async function getFile(cfg) {
  const res = await fetch(contentsUrl(cfg), { headers: headers(cfg), cache: 'no-store' });
  if (res.status === 404) return { text: '', sha: undefined };
  if (!res.ok) throw new Error(`読み込めません（${res.status}）`);
  const json = await res.json();
  return { text: b64decode(json.content || ''), sha: json.sha };
}
async function putFile(cfg, text, sha, n) {
  return fetch(contentsUrl(cfg), {
    method: 'PUT',
    headers: headers(cfg),
    body: JSON.stringify({ message: `スマホから ${n}件の変更`, content: b64encode(text), ...(sha ? { sha } : {}) }),
  });
}

function setStatus(msg, warn = false) {
  $('status').textContent = msg;
  $('status').className = warn ? 'warn' : '';
}

let syncing = false;
let again = false;
async function sync() {
  const cfg = loadCfg();
  if (!cfg.token) { setStatus('設定でトークンを入れてください', true); return; }
  if (!navigator.onLine) { setStatus('オフライン（あとで送ります）', true); return; }
  if (syncing) { again = true; return; }
  syncing = true;
  setStatus('同期中…');
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      const remote = await getFile(cfg);
      const ops = loadOps();
      if (!ops.length) { writeJSON(K.base, remote); break; }
      const doc = parse(remote.text);
      for (const op of ops) applyOp(doc, op);
      const text = serialize(doc);
      const res = await putFile(cfg, text, remote.sha, ops.length);
      if (res.status === 409) continue; // 同時に書かれた → 読み直す
      if (!res.ok) throw new Error(`保存できません（${res.status}）`);
      const json = await res.json();
      const sent = new Set(ops.map((o) => o.id));
      writeJSON(K.ops, loadOps().filter((o) => !sent.has(o.id)));
      writeJSON(K.base, { text, sha: json.content.sha });
      break;
    }
    const left = loadOps().length;
    setStatus(left ? `未送信 ${left}件` : '', left > 0);
  } catch (e) {
    setStatus(`${e.message}（未送信は端末に残しています）`, true);
  } finally {
    syncing = false;
    render();
    if (again) { again = false; sync(); }
  }
}

// ===== 画面 =====
let activeTab = readJSON(K.tab, TABS[0].name);
if (!TABS.some((t) => t.name === activeTab)) activeTab = TABS[0].name;
let editMode = false;
let query = '';
const tabDef = (tabName) => TABS.find((t) => t.name === tabName) || TABS[0];
const kindOf = (tabName) => tabDef(tabName).kind;
const isReadonly = (tabName) => !!tabDef(tabName).readonly;

function svgIcon(id) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  const use = document.createElementNS(ns, 'use');
  use.setAttribute('href', `#${id}`);
  svg.append(use);
  return svg;
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

const openCount = (tab) => tab.items.filter((it) => it.kind === 'memo' || (it.kind === 'todo' && !it.done)).length;

function nowStr() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
// 時刻つきなら今の時刻と、日付だけならその日が終わったかで比べる
const isLate = (due, now) => (due.length > 10 ? due < now : due < now.slice(0, 10));
function dueLabel(due) {
  const [date, time] = due.split(' ');
  return `期限 ${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}${time ? ` ${time}` : ''}`;
}

function render() {
  const doc = currentDoc();

  // タブ
  $('tabs').replaceChildren(...TABS.map(({ name }) => {
    const b = el('button', name === activeTab ? 'on' : '');
    b.type = 'button';
    b.append(name, el('span', 'n', String(openCount(tabOf(doc, name)))));
    b.addEventListener('click', () => { activeTab = name; writeJSON(K.tab, name); render(); });
    return b;
  }));

  // 一覧（検索中は両方のタブから）
  let rows;
  if (query) {
    const q = query.toLowerCase();
    rows = TABS.flatMap(({ name }) => tabOf(doc, name).items
      .filter((it) => it.kind !== 'raw' && it.text.toLowerCase().includes(q))
      .map((it) => ({ it, tab: name })));
  } else {
    const items = tabOf(doc, activeTab).items.filter((it) => it.kind !== 'raw');
    const sorted = [...items.filter((it) => !it.done), ...items.filter((it) => it.done)];
    rows = sorted.map((it) => ({ it, tab: activeTab }));
  }

  const now = nowStr();
  $('list').replaceChildren(...rows.map(({ it, tab }) => {
    const li = el('li', it.done ? 'done' : '');
    const ref = { kind: it.kind, text: it.text };
    if (it.kind === 'todo') {
      const c = el('button', 'check');
      c.type = 'button';
      c.setAttribute('aria-label', it.done ? '未完了に戻す' : '完了');
      c.append(svgIcon('i-check'));
      c.addEventListener('click', () => pushOp({ type: 'set', tab, ref, patch: { done: !it.done } }));
      li.append(c);
    } else {
      li.append(el('span', 'memoMark'));
    }
    const body = el('div', 'body');
    body.append(el('span', 'text', it.text));
    const subs = [];
    if (query) subs.push(tab);
    if (it.due) subs.push(dueLabel(it.due));
    if (subs.length) body.append(el('span', `sub${it.due && !it.done && isLate(it.due, now) ? ' late' : ''}`, subs.join('・')));
    if (!isReadonly(tab)) body.addEventListener('click', () => openItem(tab, it));
    li.append(body);
    if (editMode && !isReadonly(tab)) {
      const d = el('button', 'del');
      d.type = 'button';
      d.setAttribute('aria-label', '削除');
      d.append(svgIcon('i-x'));
      d.addEventListener('click', () => pushOp({ type: 'del', tab, ref }));
      li.append(d);
    }
    return li;
  }));
  $('empty').hidden = rows.length > 0;
  $('empty').textContent = query ? '見つかりません' : '何もありません';

  const doneCount = tabOf(doc, activeTab).items.filter((it) => it.kind === 'todo' && it.done).length;
  $('btnTrash').hidden = kindOf(activeTab) !== 'todo' || isReadonly(activeTab);
  $('btnAdd').hidden = isReadonly(activeTab);
  $('btnEdit').hidden = isReadonly(activeTab);
  $('readonlyNote').hidden = !isReadonly(activeTab) || !!query;
  $('btnTrash').disabled = doneCount === 0;
  $('btnEdit').classList.toggle('on', editMode);
}

// ===== 追加・編集 =====
let editing = null; // null なら追加

function openItem(tab, it) {
  editing = it ? { tab, ref: { kind: it.kind, text: it.text } } : null;
  const kind = it ? it.kind : kindOf(activeTab);
  $('itemText').value = it ? it.text : '';
  $('itemDue').value = it ? it.due.slice(0, 10) : '';
  $('itemTime').value = it ? it.due.slice(11) : '';
  $('dueRow').hidden = kind !== 'todo';
  $('itemDelete').hidden = !it;
  $('itemSave').textContent = it ? '保存' : '追加';
  $('itemDlg').showModal();
  $('itemText').focus();
}

function saveItem() {
  const text = clean($('itemText').value);
  if (!text) return;
  const date = $('dueRow').hidden ? '' : $('itemDue').value;
  const time = date ? $('itemTime').value : '';
  const due = date ? (time ? `${date} ${time}` : date) : '';
  if (editing) {
    pushOp({ type: 'set', tab: editing.tab, ref: editing.ref, patch: { text, due } });
    $('itemDlg').close();
  } else {
    const kind = kindOf(activeTab);
    pushOp({ type: 'add', tab: activeTab, item: { kind, done: false, text, due } });
    // 続けて書けるよう、閉じずに空にする
    $('itemText').value = '';
    $('itemDue').value = '';
    $('itemTime').value = '';
    $('itemText').focus();
  }
}

$('btnAdd').addEventListener('click', () => openItem(activeTab, null));
$('itemSave').addEventListener('click', saveItem);
$('itemClose').addEventListener('click', () => $('itemDlg').close());
$('clearDue').addEventListener('click', () => { $('itemDue').value = ''; $('itemTime').value = ''; });
$('itemDelete').addEventListener('click', () => {
  if (editing) pushOp({ type: 'del', tab: editing.tab, ref: editing.ref });
  $('itemDlg').close();
});

// ===== 確認 =====
function confirmBox(msg, onYes) {
  $('confirmMsg').textContent = msg;
  $('confirmYes').onclick = () => { $('confirmDlg').close(); onYes(); };
  $('confirmDlg').showModal();
}
$('confirmNo').addEventListener('click', () => $('confirmDlg').close());

function clearDone() {
  const n = tabOf(currentDoc(), 'タスク').items.filter((it) => it.kind === 'todo' && it.done).length;
  if (!n) return;
  confirmBox(`完了したタスク ${n}件を消しますか？`, () => pushOp({ type: 'clearDone', tab: 'タスク' }));
}
$('btnTrash').addEventListener('click', clearDone);

// ===== メニュー・編集・検索 =====
const openMenu = () => $('moreDlg').showModal();
$('btnMore').addEventListener('click', openMenu);
$('btnMenu').addEventListener('click', openMenu);
$('moreDlg').addEventListener('click', (ev) => {
  const act = ev.target.closest('button')?.dataset.act;
  if (!act) return;
  $('moreDlg').close();
  if (act === 'sync') sync();
  if (act === 'clearDone') clearDone();
});

$('btnEdit').addEventListener('click', () => { editMode = !editMode; render(); });

$('btnSearch').addEventListener('click', () => {
  const bar = $('searchBar');
  bar.hidden = !bar.hidden;
  if (bar.hidden) { query = ''; $('searchInput').value = ''; render(); } else $('searchInput').focus();
});
$('searchInput').addEventListener('input', (ev) => { query = ev.target.value.trim(); render(); });

// ===== 設定 =====
$('btnSettings').addEventListener('click', () => {
  const c = loadCfg();
  $('cfgRepo').value = c.repo;
  $('cfgPath').value = c.path;
  $('cfgToken').value = c.token;
  $('settingsDlg').showModal();
});
$('cfgClose').addEventListener('click', () => $('settingsDlg').close());
$('cfgSave').addEventListener('click', () => {
  const prev = loadCfg();
  const next = {
    repo: $('cfgRepo').value.trim() || DEFAULTS.repo,
    path: $('cfgPath').value.trim() || DEFAULTS.path,
    token: $('cfgToken').value.trim(),
  };
  writeJSON(K.cfg, next);
  if (prev.repo !== next.repo || prev.path !== next.path) writeJSON(K.base, { text: '', sha: undefined });
  $('settingsDlg').close();
  sync();
});

// 下の余白をタップしたら閉じる
for (const d of document.querySelectorAll('dialog')) {
  d.addEventListener('click', (ev) => {
    if (ev.target !== d) return;
    const r = d.getBoundingClientRect();
    if (ev.clientY < r.top || ev.clientY > r.bottom || ev.clientX < r.left || ev.clientX > r.right) d.close();
  });
}

// ===== 起動 =====
window.addEventListener('online', sync);
window.addEventListener('offline', () => setStatus('オフライン', true));
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') sync(); });
render();
sync();

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
