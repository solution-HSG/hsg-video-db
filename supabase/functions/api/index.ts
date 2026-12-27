// HSG 영상 DB 서버 함수
// - 읽기는 직원용 비밀번호(x-view-key) 또는 관리자 비밀번호가 있어야 함 (직원용은 10번 틀리면 10분 잠금)
// - 쓰기·파일·시트 반영은 관리자 비밀번호(x-admin-key)가 있어야 함 (5번 틀리면 10분 잠금)
// - AI(Claude API)도 관리자만 (회사 API 키로 비용이 나감)
import { createClient } from "npm:@supabase/supabase-js@2";

const MODEL = "claude-sonnet-5-5";
const BUCKET = "files";
const sb = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, x-admin-key, x-view-key, authorization, apikey, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { ...CORS, "content-type": "application/json" } });
const fail = (code: string, message = "", status = 400) => json({ error: { code, message } }, status);

let kv: Record<string, string> | null = null;
let kvAt = 0;
async function conf() {
  if (!kv || Date.now() - kvAt > 60_000) {
    const { data } = await sb.from("app_secrets").select("name,value");
    kv = Object.fromEntries((data || []).map((r: { name: string; value: string }) => [r.name, r.value]));
    kvAt = Date.now();
  }
  return kv!;
}
function safeEq(a: string, b: string) {
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  let d = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) d |= (x[i] || 0) ^ (y[i] || 0);
  return d === 0;
}
// 관리자 확인 + 로그인 실패 잠금 (같은 IP에서 5번 틀리면 10분 잠금)
const MAX_FAILS = 5, LOCK_MIN = 10;
const clientIp = (req: Request) =>
  (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || req.headers.get("cf-connecting-ip") || "unknown";
type Auth = { ok: boolean; locked?: number; left?: number };
async function adminState(req: Request): Promise<Auth> {
  const k = req.headers.get("x-admin-key") || "";
  if (!k) return { ok: false };
  const ip = clientIp(req);
  const { data: row } = await sb.from("auth_fail").select("locked_until").eq("ip", ip).maybeSingle();
  const until = row?.locked_until ? new Date(row.locked_until).getTime() : 0;
  if (until > Date.now()) return { ok: false, locked: Math.ceil((until - Date.now()) / 60000) };
  const pw = Deno.env.get("ADMIN_PASSWORD");
  if (pw && safeEq(k, pw)) {
    if (row) await sb.from("auth_fail").delete().eq("ip", ip);
    return { ok: true };
  }
  const { data } = await sb.rpc("auth_fail_hit", { p_ip: ip, p_max: MAX_FAILS, p_minutes: LOCK_MIN });
  const r = Array.isArray(data) ? data[0] : data;
  await new Promise((res) => setTimeout(res, 600));
  if (r?.locked_until && new Date(r.locked_until).getTime() > Date.now()) return { ok: false, locked: LOCK_MIN };
  return { ok: false, left: Math.max(0, MAX_FAILS - (r?.fails || 0)) };
}
// 직원용 비밀번호 확인 (같은 IP에서 10번 틀리면 10분 잠금, 관리자 잠금과 따로 셈)
const VIEW_FAILS = 10, VIEW_LOCK_MIN = 10;
async function viewState(req: Request): Promise<Auth> {
  const k = (req.headers.get("x-view-key") || "").trim();
  if (!k) return { ok: false };
  const ip = "v:" + clientIp(req);
  const { data: row } = await sb.from("auth_fail").select("locked_until").eq("ip", ip).maybeSingle();
  const until = row?.locked_until ? new Date(row.locked_until).getTime() : 0;
  if (until > Date.now()) return { ok: false, locked: Math.ceil((until - Date.now()) / 60000) };
  const pw = Deno.env.get("VIEW_PASSWORD");
  if (pw && safeEq(k, pw)) {
    if (row) await sb.from("auth_fail").delete().eq("ip", ip);
    return { ok: true };
  }
  const { data } = await sb.rpc("auth_fail_hit", { p_ip: ip, p_max: VIEW_FAILS, p_minutes: VIEW_LOCK_MIN });
  const r = Array.isArray(data) ? data[0] : data;
  await new Promise((res) => setTimeout(res, 600));
  if (r?.locked_until && new Date(r.locked_until).getTime() > Date.now()) return { ok: false, locked: VIEW_LOCK_MIN };
  return { ok: false, left: Math.max(0, VIEW_FAILS - (r?.fails || 0)) };
}
// 읽기: 한 컬렉션 전체, 문서 하나, 또는 필드 값으로 거른 목록. col이 없으면 전체(백업용)
async function read(body: Record<string, any>) {
  if (body.col !== undefined && !okCol(body.col)) return fail("invalid_argument", "col");
  if (body.id !== undefined) {
    if (!okId(body.id)) return fail("invalid_argument", "id");
    const { data, error } = await sb.from("docs").select("id,data").eq("col", body.col).eq("id", body.id).maybeSingle();
    if (error) throw error;
    return json({ doc: data || null });
  }
  const out: unknown[] = [];
  for (let from = 0; ; from += 1000) {
    let q = sb.from("docs").select(body.col ? "id,data" : "col,id,data,updated_at");
    if (body.col) q = q.eq("col", body.col);
    for (const [f, v] of (Array.isArray(body.where) ? body.where : [])) {
      if (typeof f !== "string" || !/^[A-Za-z0-9_]{1,40}$/.test(f)) return fail("invalid_argument", "where");
      q = q.eq("data->>" + f, String(v));
    }
    const { data, error } = await q.order("col").order("id").range(from, from + 999);
    if (error) throw error;
    out.push(...data);
    if (data.length < 1000) break;
  }
  return json({ rows: out });
}
// 바뀐 게 있는지만 가볍게 확인: 컬렉션별 마지막 수정 시각과 문서 수
async function ver(body: Record<string, any>) {
  const cols = (Array.isArray(body.cols) ? body.cols : []).filter(okCol);
  const { data, error } = await sb.rpc("docs_ver", { p_cols: cols });
  if (error) throw error;
  return json({ ver: Object.fromEntries((data || []).map((r: any) => [r.col, r.ver])) });
}
const COLS = new Set(["videos", "modules", "mlinks", "instructors", "settings", "history"]);
const okCol = (c: unknown) => typeof c === "string" && COLS.has(c);
const okId = (i: unknown) => typeof i === "string" && /^[A-Za-z0-9_\-.~:@+]{1,200}$/.test(i);
const rid = () => Array.from(crypto.getRandomValues(new Uint8Array(15)), (b) => "abcdefghijklmnopqrstuvwxyz0123456789"[b % 36]).join("");

async function ai(body: { prompt?: string; maxTokens?: number; json?: boolean }) {
  const key = Deno.env.get("ANTHROPIC_API_KEY");
  if (!key) return fail("ai_not_configured", "ANTHROPIC_API_KEY가 없습니다", 503);
  const prompt = String(body.prompt || "");
  if (!prompt || prompt.length > 400_000) return fail("invalid_argument", "prompt");
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: Math.min(Number(body.maxTokens) || 16000, 32000),
      stream: true,
      ...(body.json === false ? {} : { system: "요청에 맞는 JSON 하나만 출력한다. 코드 블록이나 설명 문장 없이 JSON만 쓴다." }),
      messages: [{ role: "user", content: prompt }],
    }),
  });
  if (!r.ok || !r.body) {
    const t = await r.text().catch(() => "");
    return fail(r.status === 429 || r.status === 529 ? "rate_limited" : "ai_error", t.slice(0, 300), 502);
  }
  const dec = new TextDecoder(), enc = new TextEncoder();
  const reader = r.body.getReader();
  const stream = new ReadableStream({
    async start(ctl) {
      let buf = "";
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, i).trim();
            buf = buf.slice(i + 1);
            if (!line.startsWith("data:")) continue;
            try {
              const ev = JSON.parse(line.slice(5));
              if (ev.type === "content_block_delta" && ev.delta?.type === "text_delta") ctl.enqueue(enc.encode(ev.delta.text));
              if (ev.type === "error") ctl.enqueue(enc.encode("\u0000ERROR:" + (ev.error?.type || "ai_error")));
            } catch { /* 무시 */ }
          }
        }
      } catch {
        ctl.enqueue(enc.encode("\u0000ERROR:ai_error"));
      }
      ctl.close();
    },
  });
  return new Response(stream, { headers: { ...CORS, "content-type": "text/plain; charset=utf-8" } });
}

async function sheet(body: { payload?: Record<string, unknown> }) {
  const c = await conf();
  if (!c.SHEET_HOOK_URL) return fail("sheet_not_configured", "시트 연결 주소가 아직 없습니다", 503);
  const r = await fetch(c.SHEET_HOOK_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...(body.payload || {}), key: c.SHEET_HOOK_KEY }),
    redirect: "follow",
  });
  const t = await r.text();
  try {
    return json(JSON.parse(t), r.ok ? 200 : 502);
  } catch {
    return fail("sheet_error", t.slice(0, 300), 502);
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return fail("method", "", 405);
  let body: Record<string, any>;
  try {
    body = await req.json();
  } catch {
    return fail("invalid_argument", "json");
  }
  const a = body.action;
  try {
    if (a === "ping") {
      const { count } = await sb.from("docs").select("*", { count: "exact", head: true });
      return json({ ok: true, docs: count });
    }
    const auth = await adminState(req);
    const view = auth.ok ? { ok: true } as Auth : await viewState(req);
    if (a === "check") {
      return json({ admin: auth.ok, locked: auth.locked || 0, left: auth.left ?? null,
        view: view.ok, vlocked: view.locked || 0, vleft: view.left ?? null });
    }
    if (a === "read" || a === "ver") {
      if (view.locked) return fail("view_locked", `비밀번호를 ${VIEW_FAILS}번 잘못 입력해 ${view.locked}분 동안 접속이 막혔습니다`, 429);
      if (!view.ok) return fail("need_view", "접속 비밀번호가 필요합니다", 401);
      return a === "read" ? await read(body) : await ver(body);
    }
    if (auth.locked) return fail("locked", `비밀번호를 ${MAX_FAILS}번 잘못 입력해 ${auth.locked}분 동안 로그인이 막혔습니다`, 429);
    if (!auth.ok) return fail("unauthorized", "관리자 비밀번호가 필요합니다", 401);
    // AI(Claude API) 호출도 관리자만: 서버에 있는 회사 API 키로 비용이 나가기 때문
    if (a === "ai") return await ai(body);

    if (a === "set") {
      if (!okCol(body.col) || !okId(body.id)) return fail("invalid_argument", "path");
      const { error } = await sb.from("docs").upsert({ col: body.col, id: body.id, data: body.data || {}, updated_at: new Date().toISOString() });
      if (error) throw error;
      return json({ ok: true });
    }
    if (a === "add") {
      if (!okCol(body.col)) return fail("invalid_argument", "path");
      const id = rid();
      const { error } = await sb.from("docs").insert({ col: body.col, id, data: body.data || {} });
      if (error) throw error;
      return json({ ok: true, id });
    }
    if (a === "update") {
      if (!okCol(body.col) || !okId(body.id)) return fail("invalid_argument", "path");
      const { data, error } = await sb.rpc("docs_merge", { p_col: body.col, p_id: body.id, p_patch: body.data || {} });
      if (error) throw error;
      if (!data) return fail("not_found", "문서가 없습니다", 404);
      return json({ ok: true });
    }
    if (a === "delete") {
      if (!okCol(body.col) || !okId(body.id)) return fail("invalid_argument", "path");
      const { error } = await sb.from("docs").delete().eq("col", body.col).eq("id", body.id);
      if (error) throw error;
      return json({ ok: true });
    }
    if (a === "bulk") {
      const rows = (body.docs || []).filter((d: any) => okCol(d.col) && okId(d.id))
        .map((d: any) => ({ col: d.col, id: d.id, data: d.data || {}, updated_at: new Date().toISOString() }));
      const { error } = await sb.from("docs").upsert(rows);
      if (error) throw error;
      return json({ ok: true, count: rows.length });
    }
    if (a === "upload") {
      const bytes = Uint8Array.from(atob(String(body.b64 || "")), (ch) => ch.charCodeAt(0));
      if (!bytes.length || bytes.length > 10 * 1024 * 1024) return fail("invalid_argument", "file");
      const type = String(body.type || "application/octet-stream");
      const ext = type === "image/png" ? "png" : type === "image/webp" ? "webp" : type.startsWith("image/") ? "jpg" : "bin";
      const path = (typeof body.name === "string" && /^t\/[A-Za-z0-9_\-]{1,80}\.(jpg|png|webp)$/.test(body.name))
        ? body.name : `t/${crypto.randomUUID()}.${ext}`;
      const { error } = await sb.storage.from(BUCKET).upload(path, bytes, { contentType: type, upsert: true });
      if (error) throw error;
      return json({ ok: true, id: path });
    }
    if (a === "unlink") {
      const p = String(body.id || "");
      if (!/^t\/[A-Za-z0-9_\-]{1,80}\.(jpg|png|webp)$/.test(p)) return fail("invalid_argument", "id");
      await sb.storage.from(BUCKET).remove([p]);
      return json({ ok: true });
    }
    if (a === "sheet") return await sheet(body);
    return fail("invalid_argument", "action");
  } catch (e) {
    return fail("server_error", String((e as Error)?.message || e).slice(0, 300), 500);
  }
});
