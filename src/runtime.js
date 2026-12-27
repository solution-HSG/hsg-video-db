/* HSG 영상 DB 런타임: 서버 함수(읽기·쓰기·AI·시트)를 사이트 코드가 쓰던 방식 그대로 제공
   읽기도 서버를 거친다: 직원용 비밀번호(x-view-key) 또는 관리자 비밀번호가 있어야 함 */
(() => {
const CFG = {
  url: 'https://kpxhljkpvicffkxcvkeh.supabase.co',
  key: 'sb_publishable_0pBJQyG8r6z_5MFC6X1CdA_Ym5t578m',
};
const MODE = window.HSG_MODE === 'admin' ? 'admin' : 'staff';
const FN = CFG.url + '/functions/v1/api';
const LS = 'hsg_admin_key';
const LV = 'hsg_view_key';
// 관리자 비밀번호는 기기(localStorage)에 남기지 않는다
try { localStorage.removeItem('hsg_admin_key'); } catch {}
// 탭(창)을 닫기 전까지만 기억: 새로고침해도 유지, 창을 닫으면 사라짐
const lsGet = k => { try { return sessionStorage.getItem(k) || ''; } catch { return ''; } };
const lsSet = (k, v) => { try { v ? sessionStorage.setItem(k, v) : sessionStorage.removeItem(k); } catch {} };

const HSG = window.HSG = {
  mode: MODE,
  admin: false,
  storage: CFG.url + '/storage/v1/object/public/files/',
  thumbUrl: p => p && /^t\//.test(p) ? CFG.url + '/storage/v1/object/public/files/' + p : '',
};

async function call(action, body = {}, opts = {}) {
  const headers = { 'content-type': 'application/json', apikey: CFG.key, authorization: 'Bearer ' + CFG.key };
  const k = lsGet(LS);
  if (k) headers['x-admin-key'] = k;
  const vk = lsGet(LV);
  if (vk) headers['x-view-key'] = vk;
  let r;
  try {
    r = await fetch(FN, { method: 'POST', headers, body: JSON.stringify({ action, ...body }), signal: opts.signal });
  } catch (e) {
    if (e?.name === 'AbortError') throw { code: 'cancelled' };
    throw { code: 'network', message: '서버에 연결하지 못했습니다' };
  }
  if (opts.raw) return r;
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) {
    const code = j.error?.code || 'server_error';
    if (code === 'need_view' || code === 'view_locked') { lsSet(LV, ''); readyReset(); window.dispatchEvent(new Event('hsg-need-view')); }
    if (code === 'locked') { HSG.admin = false; lsSet(LS, ''); window.dispatchEvent(new Event('hsg-auth')); }
    if (code === 'unauthorized') { HSG.admin = false; window.dispatchEvent(new Event('hsg-auth')); throw { code: 'invalid_argument', message: j.error.message }; }
    throw { code, message: j.error?.message || '' };
  }
  return j;
}
HSG.call = call;

// 읽기 준비: 직원용 비밀번호 또는 관리자 로그인이 확인되면 열림
let readyOpen, readyP;
function readyReset() { if (!readyP || readyP.done) { readyP = new Promise(r => { readyOpen = () => { readyP.done = true; r(); }; }); } }
readyReset();
HSG.ready = () => readyP;
HSG.markReady = () => readyOpen && readyOpen();
// 직원용 비밀번호 확인 → {ok, locked(분), left(남은 기회)}
HSG.viewLogin = async pw => {
  lsSet(LV, String(pw || '').trim());
  const j = await call('check').catch(e => ({ view: false, error: e }));
  if (j.error) { lsSet(LV, ''); return { ok: false, network: true }; }
  if (j.view) { HSG.markReady(); return { ok: true }; }
  lsSet(LV, '');
  return { ok: false, locked: j.vlocked || 0, left: j.vleft ?? null };
};
HSG.checkView = async () => {
  if (!lsGet(LV)) return false;
  const j = await call('check').catch(() => ({ view: false }));
  if (j.view) { HSG.markReady(); return true; }
  lsSet(LV, ''); return false;
};

HSG.login = async pw => {
  lsSet(LS, pw);
  const j = await call('check').catch(() => ({ admin: false }));
  HSG.loginInfo = { locked: j.locked || 0, left: j.left ?? null };   // 잠금 남은 분, 남은 기회
  HSG.admin = !!j.admin;
  if (!HSG.admin) lsSet(LS, ''); else HSG.markReady();
  return HSG.admin;
};
HSG.logout = () => { lsSet(LS, ''); HSG.admin = false; };
HSG.checkStored = async () => {
  if (!lsGet(LS)) return false;
  const j = await call('check').catch(() => ({ admin: false }));
  HSG.admin = !!j.admin;
  if (!HSG.admin) lsSet(LS, ''); else HSG.markReady();
  return HSG.admin;
};

/* ---------- db: 기존 claude.use('db')와 같은 모양 ---------- */
const snap = rows => ({ docs: rows.map(r => ({ id: r.id, data: () => r.data })) });
const subs = {};   // col -> Set({emit, refetch})
const cache = {};  // col -> Map(id -> data)  (마지막으로 받은 목록)
function emitLocal(col) {
  const m = cache[col]; if (!m) return;
  const rows = [...m].map(([id, data]) => ({ id, data }));
  (subs[col] || new Set()).forEach(s => s.emit(rows));
}
// 저장 직후 화면에 바로 반영(낙관적 갱신)한 뒤, 서버 목록을 다시 받아 맞춤
function local(col, fn) {
  if (cache[col]) { fn(cache[col]); emitLocal(col); }
  (subs[col] || new Set()).forEach(s => s.refetch());
}
async function readCall(body) {
  for (;;) {
    await HSG.ready();
    try { return await call('read', body); }
    catch (e) { if (e.code !== 'need_view' && e.code !== 'view_locked') throw e; }   // 비밀번호 확인 후 다시 시도
  }
}
async function fetchCol(col) { return (await readCall({ col })).rows; }
// 다른 사람이 고친 내용 확인: 화면이 보일 때 60초마다, 다시 볼 때 즉시
const watched = {};   // col -> {ver, subs:Set}
let pollTimer = null;
async function poll() {
  clearTimeout(pollTimer);
  const cols = Object.keys(watched).filter(c => watched[c].subs.size);
  if (cols.length && document.visibilityState === 'visible') {
    try {
      await HSG.ready();
      const { ver } = await call('ver', { cols });
      for (const c of cols) {
        const v = ver[c] || '';
        if (watched[c].ver !== undefined && watched[c].ver !== v) watched[c].subs.forEach(s => s.refetch());
        watched[c].ver = v;
      }
    } catch {}
  }
  pollTimer = setTimeout(poll, 60000);
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') poll(); });
function collection(col, filters = []) {
  return {
    limit() { return collection(col, filters); },
    where(f, op, v) { return collection(col, [...filters, [f, op, v]]); },
    async get() {
      const { rows } = await readCall({ col, where: filters.map(([f, , v]) => [f, v]) });
      return snap(rows);
    },
    async add(data) { const j = await call('add', { col, data }); local(col, m => m.set(j.id, data)); return { id: j.id }; },
    onSnapshot(cb, err) {
      let timer = null, alive = true;
      const load = async () => {
        try {
          const rows = await fetchCol(col);
          cache[col] = new Map(rows.map(r => [r.id, r.data]));
          if (alive) cb(snap(rows));
        } catch (e) { if (alive && err) err(e); }
      };
      const sub = { emit: rows => alive && cb(snap(rows)), refetch: () => { clearTimeout(timer); timer = setTimeout(load, 400); } };
      (subs[col] ||= new Set()).add(sub);
      load();
      const w = (watched[col] ||= { ver: undefined, subs: new Set() });
      w.subs.add(sub);
      if (!pollTimer) pollTimer = setTimeout(poll, 60000);
      return () => { alive = false; subs[col].delete(sub); w.subs.delete(sub); };
    },
  };
}
function doc(path) {
  const [col, id] = path.split('/');
  return {
    async get() {
      const { doc: d } = await readCall({ col, id });
      return { exists: !!d, id, data: () => d ? d.data : undefined };
    },
    async set(data) { await call('set', { col, id, data }); local(col, m => m.set(id, JSON.parse(JSON.stringify(data)))); },
    async update(data) { await call('update', { col, id, data }); local(col, m => { if (m.has(id)) m.set(id, { ...m.get(id), ...JSON.parse(JSON.stringify(data)) }); }); },
    async delete() { await call('delete', { col, id }); local(col, m => m.delete(id)); },
  };
}
const db = { doc, collection: c => collection(c) };

/* ---------- AI: 기존 sample.json과 같은 모양 ---------- */
function parseJson(t) {
  t = String(t || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  try { return JSON.parse(t); } catch {}
  const a = Math.min(...['{', '['].map(c => { const i = t.indexOf(c); return i < 0 ? Infinity : i; }));
  const b = Math.max(t.lastIndexOf('}'), t.lastIndexOf(']'));
  if (a < Infinity && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch {} }
  throw { code: 'invalid_json' };
}
async function aiText(prompt, opts = {}) {
  const r = await call('ai', { prompt, maxTokens: opts.maxTokens || 16000, json: opts.json !== false }, { raw: true, signal: opts.signal });
  if (!r.ok) {
    const j = await r.json().catch(() => ({}));
    throw { code: j.error?.code || 'ai_error', message: j.error?.message || '' };
  }
  const reader = r.body.getReader(), dec = new TextDecoder();
  let text = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      text += dec.decode(value, { stream: true });
      if (opts.onText) { try { opts.onText({ text }); } catch {} }
    }
  } catch (e) {
    if (opts.signal?.aborted) throw { code: 'cancelled' };
    throw { code: 'ai_error' };
  }
  const k = text.indexOf('\u0000ERROR:');
  if (k >= 0) throw { code: /overloaded|rate/.test(text.slice(k)) ? 'rate_limited' : 'ai_error' };
  if (!text.trim()) throw { code: 'empty_completion' };
  return text;
}
// sample(prompt) → {text}  (영상 등록 화면의 내용 요약 초안)
// sample.json(prompt) → 객체 (카달로그, 요약 다시 쓰기)
const sample = async (prompt, opts = {}) => ({ text: await aiText(prompt, { ...opts, json: false }) });
sample.json = async (prompt, opts = {}) => parseJson(await aiText(prompt, opts));

/* ---------- 파일(썸네일) ---------- */
const toB64 = blob => new Promise((ok, no) => { const fr = new FileReader(); fr.onload = () => ok(String(fr.result).split(',')[1]); fr.onerror = no; fr.readAsDataURL(blob); });
const assets = {
  async upload(blob, o = {}) { const j = await call('upload', { b64: await toB64(blob), type: o.type || blob.type }); return { id: j.id }; },
  async delete(id) { if (/^t\//.test(id || '')) await call('unlink', { id }); },
};

/* ---------- 내려받기 ---------- */
const downloads = {
  async save({ filename, data }) {
    const blob = data instanceof Blob ? data : new Blob([data], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  },
};

const user = {
  async id() { return HSG.admin ? 'admin' : 'staff'; },
  async can() { return HSG.admin; },
  async me() { return { name: HSG.admin ? '관리자' : '' }; },
  async profiles() { return {}; },
};

window.claude = {
  async use(name) {
    if (name === 'db') return db;
    if (name === 'sample') return sample;
    if (name === 'assets') return assets;
    if (name === 'downloads') return downloads;
    if (name === 'user') return user;
    return null;
  },
};
})();
