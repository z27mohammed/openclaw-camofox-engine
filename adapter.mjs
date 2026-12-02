// openclaw-mod: camofox engine adapter.
// The patched browser route dispatcher calls handleCamofox() for any request whose
// profile has engine "camofox". It translates OpenClaw browser-control routes
// (the ones the browser tool and the Control UI browser panel use) into calls to
// the camofox-browser server (Camoufox / Firefox) at the profile's cdpUrl.
// Each OpenClaw profile name becomes its own Camofox userId (isolated cookies/tabs).

const DEFAULT_BASE = "http://127.0.0.1:9377";
const focused = new Map(); // profileName -> targetId

class CfError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const str = (v) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const helpers = () => globalThis.__ocCamofoxHelpers ?? {};
function config() {
  try { return helpers().readRuntimeConfig?.() ?? {}; } catch { return {}; }
}

export function resolveCamofoxProfile(req) {
  const b = config().browser ?? {};
  const name = str(req.query?.profile) || str(req.body?.profile) || str(b.defaultProfile) || "openclaw";
  const p = b.profiles?.[name];
  if (!p || p.engine !== "camofox") return null;
  return { name, base: (str(p.cdpUrl) || DEFAULT_BASE).replace(/\/+$/, ""), userId: name, browserCfg: b };
}

async function cf(p, method, path, opts = {}) {
  const u = new URL(p.base + path);
  const q = { ...(opts.query || {}) };
  if (method !== "POST") q.userId = p.userId;
  for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
  const headers = {};
  const key = process.env.CAMOFOX_ACCESS_KEY;
  if (key) headers.authorization = `Bearer ${key}`;
  const init = { method, headers, signal: AbortSignal.timeout(opts.timeoutMs ?? 90_000) };
  if (method === "POST") {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify({ ...(opts.body || {}), userId: p.userId });
  }
  let r;
  try { r = await fetch(u, init); }
  catch (e) { throw new CfError(503, `Camofox server at ${p.base} is not reachable (${e?.cause?.code || e.message}). Is the camofox-browser plugin running?`); }
  if (opts.raw) {
    if (!r.ok) throw new CfError(r.status, await r.text());
    return Buffer.from(await r.arrayBuffer());
  }
  const text = await r.text();
  let j; try { j = text ? JSON.parse(text) : {}; } catch { j = { error: text }; }
  if (!r.ok) throw new CfError(r.status, j.error || j.message || text || `HTTP ${r.status}`);
  return j;
}

// --- navigation policy (Camofox bypasses OpenClaw's CDP SSRF guard, so re-check here) ---
function isPrivateHost(h) {
  h = h.replace(/^\[|\]$/g, "").toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".ts.net")) return true;
  if (h === "::1" || h === "::" || h.startsWith("fc") || h.startsWith("fd") || h.startsWith("fe80")) return true;
  const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}
function assertNavigationAllowed(p, url) {
  let u; try { u = new URL(url); } catch { throw new CfError(400, `invalid url: ${url}`); }
  if (u.protocol === "about:" ) return;
  if (!["http:", "https:"].includes(u.protocol)) throw new CfError(400, `Navigation to ${u.protocol} URLs is blocked`);
  const pol = p.browserCfg.ssrfPolicy ?? {};
  const host = u.hostname.toLowerCase();
  const matches = (list) => (list ?? []).some((pat) => {
    pat = String(pat).toLowerCase();
    return pat.startsWith("*.") ? host.endsWith(pat.slice(1)) || host === pat.slice(2) : host === pat;
  });
  if (matches(pol.blockedHostnames)) throw new CfError(403, `Navigation to ${host} is blocked by browser.ssrfPolicy`);
  if (pol.dangerouslyAllowPrivateNetwork || pol.allowPrivateNetwork || matches(pol.allowedHostnames)) return;
  if (isPrivateHost(host)) throw new CfError(403, `Navigation to private network host ${host} is blocked (set browser.ssrfPolicy to allow it)`);
}

// --- tabs ---
async function listTabs(p) {
  const r = await cf(p, "GET", "/tabs");
  return (r.tabs ?? []).map((t) => ({ targetId: t.targetId || t.tabId, title: t.title ?? "", url: t.url ?? "", type: "page" }));
}
async function openTab(p, url) {
  assertNavigationAllowed(p, url);
  const r = await cf(p, "POST", "/tabs/open", { body: { url } });
  const tab = { targetId: r.targetId || r.tabId, title: r.title ?? "", url: r.url ?? url, type: "page" };
  focused.set(p.name, tab.targetId);
  return tab;
}
async function resolveTab(p, targetId, { create = false } = {}) {
  const tabs = await listTabs(p);
  const want = str(targetId);
  if (want) {
    const t = tabs.find((x) => x.targetId === want);
    if (!t) throw new CfError(404, `tab not found: ${want}`);
    return t;
  }
  const f = focused.get(p.name);
  const t = tabs.find((x) => x.targetId === f) ?? tabs[tabs.length - 1];
  if (t) return t;
  if (create) return openTab(p, "about:blank");
  throw new CfError(404, "No open Camofox tab. Open one first (action: open).");
}

// --- input / page ops (routes added to camofox server by this mod) ---
const input = (p, tab, body) => cf(p, "POST", `/tabs/${encodeURIComponent(tab.targetId)}/openclaw-input`, { body });
const op = (p, tab, name, extra = {}, timeoutMs) => {
  const { ok, url, ...rest } = extra;
  return cf(p, "POST", `/tabs/${encodeURIComponent(tab.targetId)}/openclaw-op`, { body: { ...rest, op: name }, timeoutMs: (Number(timeoutMs) || 20_000) + 30_000 });
};
const strip = ({ ok, url, ...rest }) => rest;
const bool = (v) => v === true || v === "true" || v === "1";

// Paths the agent gives must stay inside OpenClaw's own output folders.
async function safeOutPath(dir, requested, fallbackName) {
  const path = await import("node:path");
  const name = path.basename(String(requested || fallbackName));
  if (!name || name === "." || name === "..") throw new CfError(400, "invalid path");
  return { dir, path: path.join(dir, name) };
}
const evaluate = async (p, tab, expression) =>
  (await cf(p, "POST", `/tabs/${encodeURIComponent(tab.targetId)}/evaluate`, { body: { expression } })).result;

function fnExpression(fn) {
  const s = String(fn).trim();
  return /^(async\s*)?(\(|function\b|[A-Za-z_$][\w$]*\s*=>)/.test(s) ? `(${s})()` : s;
}

async function act(p, body) {
  const kind = str(body.kind);
  if (kind === "batch") {
    const results = [];
    for (const a of Array.isArray(body.actions) ? body.actions : []) {
      results.push(await act(p, { targetId: body.targetId, ...a }));
      if (body.stopOnError !== false && results.at(-1)?.ok === false) break;
    }
    return { ok: true, results };
  }
  const tab = await resolveTab(p, body.targetId);
  const t = tab.targetId;
  const doAct = (extra) => cf(p, "POST", "/act", { body: { targetId: t, ...extra } });
  switch (kind) {
    case "click":
      if (!body.ref && !body.selector) throw new CfError(400, "ref or selector is required");
      await doAct({ kind: "click", ref: body.ref, selector: body.selector, doubleClick: Boolean(body.doubleClick) });
      break;
    case "type":
      if (body.ref || body.selector)
        await doAct({ kind: "type", ref: body.ref, selector: body.selector, text: String(body.text ?? ""), submit: Boolean(body.submit), mode: body.slowly ? "keyboard" : "fill" });
      else {
        await input(p, tab, { action: "insertText", text: String(body.text ?? "") });
        if (body.submit) await input(p, tab, { action: "press", key: "Enter" });
      }
      break;
    case "fill":
      for (const f of Array.isArray(body.fields) ? body.fields : []) {
        if (f.type === "checkbox" || f.type === "radio") {
          const want = f.value === true || f.value === "true";
          // Camofox refs aren't DOM attributes, so the current state can't be read; click to turn on.
          if (want) await doAct({ kind: "click", ref: f.ref });
        } else await doAct({ kind: "type", ref: f.ref, text: String(f.value ?? ""), mode: "fill" });
      }
      break;
    case "press":
      if (!str(body.key)) throw new CfError(400, "key is required");
      await doAct({ kind: "press", key: body.key });
      break;
    case "hover":
    case "scrollIntoView":
      await doAct({ kind, ref: body.ref, selector: body.selector });
      break;
    case "select": {
      const values = Array.isArray(body.values) ? body.values : [body.value].filter((v) => v != null);
      await cf(p, "POST", `/tabs/${encodeURIComponent(t)}/select`, { body: { ref: body.ref, selector: body.selector, option: values[0] } });
      break;
    }
    case "wait": {
      const deadline = Date.now() + Math.min(Number(body.timeoutMs) || 20_000, 120_000);
      if (body.timeMs) await new Promise((r) => setTimeout(r, Math.min(Number(body.timeMs), 60_000)));
      const checks = [];
      if (str(body.text)) checks.push(`document.body && document.body.innerText.includes(${JSON.stringify(body.text)})`);
      if (str(body.textGone)) checks.push(`!(document.body && document.body.innerText.includes(${JSON.stringify(body.textGone)}))`);
      if (str(body.selector)) checks.push(`!!document.querySelector(${JSON.stringify(body.selector)})`);
      if (str(body.url)) checks.push(`location.href.includes(${JSON.stringify(String(body.url).replace(/\*+/g, ""))})`);
      if (str(body.loadState)) checks.push(`document.readyState === "complete"`);
      if (str(body.fn)) {
        if (p.browserCfg.evaluateEnabled === false) throw new CfError(403, "evaluate is disabled (browser.evaluateEnabled=false)");
        checks.push(`!!(${fnExpression(body.fn)})`);
      }
      if (checks.length) {
        const expr = checks.map((c) => `(${c})`).join(" && ");
        for (;;) {
          if (await evaluate(p, tab, expr).catch(() => false)) break;
          if (Date.now() > deadline) throw new CfError(408, "wait timed out");
          await new Promise((r) => setTimeout(r, 400));
        }
      }
      break;
    }
    case "evaluate": {
      if (p.browserCfg.evaluateEnabled === false) throw new CfError(403, "evaluate is disabled (browser.evaluateEnabled=false)");
      if (!str(body.fn)) throw new CfError(400, "fn is required");
      const result = await evaluate(p, tab, fnExpression(body.fn));
      return { ok: true, targetId: t, url: tab.url, result };
    }
    case "resize":
      await cf(p, "POST", `/tabs/${encodeURIComponent(t)}/viewport`, { body: { width: Number(body.width), height: Number(body.height) } });
      break;
    case "clickCoords":
      await input(p, tab, { action: "click", x: Number(body.x), y: Number(body.y), button: body.button || "left", clickCount: body.doubleClick ? 2 : 1 });
      break;
    case "insertText":
      await input(p, tab, { action: "insertText", text: String(body.text ?? "") });
      break;
    case "drag":
      await op(p, tab, "drag", { startRef: body.startRef, endRef: body.endRef, startSelector: body.startSelector, endSelector: body.endSelector, timeoutMs: body.timeoutMs }, body.timeoutMs);
      break;
    case "close":
      await cf(p, "DELETE", `/tabs/${encodeURIComponent(t)}`);
      if (focused.get(p.name) === t) focused.delete(p.name);
      return { ok: true, targetId: t };
    default:
      throw new CfError(501, `act kind "${kind}" is not supported by the Camofox profile`);
  }
  const after = (await listTabs(p).catch(() => [])).find((x) => x.targetId === t);
  return { ok: true, targetId: t, url: after?.url ?? tab.url };
}

// interactive: only lines that carry a ref (plus their /url); compact: drop unnamed structural
// wrappers; depth: drop lines nested deeper than N levels.
const STRUCTURAL = /^-\s+(generic|group|list|rowgroup|none|presentation|paragraph|section|div)\s*:?\s*$/;
function filterSnapshot(text, { interactive, compact, depth }) {
  const maxDepth = depth === undefined || depth === null || depth === "" ? Infinity : Number(depth);
  if (!interactive && !compact && !Number.isFinite(maxDepth)) return text;
  const lines = text.split("\n");
  const out = [];
  let keepUrlAt = -1;
  for (const line of lines) {
    const indent = line.match(/^\s*/)[0].length;
    const body = line.trimStart();
    if (indent / 2 > maxDepth) continue;
    const hasRef = /\[e\d+\]/.test(body);
    if (interactive) {
      if (hasRef) { out.push(line); keepUrlAt = indent + 2; continue; }
      if (indent === keepUrlAt && body.startsWith("- /url:")) { out.push(line); continue; }
      keepUrlAt = -1;
      continue;
    }
    if (compact && !hasRef && STRUCTURAL.test(body)) continue;
    out.push(line);
  }
  return out.join("\n");
}

async function status(p) {
  let health = null;
  try { health = await cf(p, "GET", "/health", { timeoutMs: 5000 }); } catch {}
  const running = Boolean(health);
  return {
    enabled: p.browserCfg.enabled !== false, profile: p.name, driver: "openclaw", engine: "camofox",
    sessionScope: "browser", screenshotFidelity: "rendered", transport: "camofox-http",
    running, cdpReady: running, cdpHttp: running, pageReady: running, pid: null, cdpPort: null,
    cdpUrl: p.base, chosenBrowser: "camoufox", detectedBrowser: "camoufox", detectedExecutablePath: null,
    detectError: running ? null : `Camofox server at ${p.base} is not reachable`, userDataDir: null,
    color: "#FF7A00", headless: true, headlessSource: "default", noSandbox: false, executablePath: null,
    attachOnly: true, camofox: health,
  };
}

const unsupported = (what) => ({ status: 501, body: { error: `${what} is not supported by the Camofox profile`, code: "CAMOFOX_UNSUPPORTED" } });

export async function handleCamofox(req, p) {
  const path = req.path;
  const q = req.query ?? {};
  const b = (req.body && typeof req.body === "object") ? req.body : {};
  try {
    switch (`${req.method} ${path}`) {
      case "GET /":
      case "GET /doctor":
        return { status: 200, body: await status(p) };
      case "POST /start":
        await cf(p, "POST", "/start");
        return { status: 200, body: { ok: true, profile: p.name } };
      case "POST /stop":
        await cf(p, "DELETE", `/sessions/${encodeURIComponent(p.userId)}`).catch(() => {});
        focused.delete(p.name);
        return { status: 200, body: { ok: true, stopped: true, profile: p.name } };
      case "GET /tabs":
        return { status: 200, body: { running: true, tabs: await listTabs(p) } };
      case "POST /tabs/open": {
        if (!str(b.url)) return { status: 400, body: { error: "url is required" } };
        return { status: 200, body: { ...(await openTab(p, b.url)), resolvedProfile: p.name } };
      }
      case "POST /tabs/focus": {
        const tab = await resolveTab(p, b.targetId);
        focused.set(p.name, tab.targetId);
        return { status: 200, body: { ok: true, targetId: tab.targetId } };
      }
      case "POST /tabs/action": {
        const action = str(b.action);
        const tabs = await listTabs(p);
        if (action === "list") return { status: 200, body: { ok: true, tabs } };
        if (action === "new") return { status: 200, body: { ok: true, tab: await openTab(p, "about:blank") } };
        if (action === "select" || action === "close") {
          const idx = b.index === undefined ? undefined : Number(b.index);
          const tab = idx === undefined ? await resolveTab(p) : tabs[idx];
          if (!tab) return { status: 404, body: { error: `no tab at index ${idx}` } };
          if (action === "select") { focused.set(p.name, tab.targetId); return { status: 200, body: { ok: true, tab } }; }
          await cf(p, "DELETE", `/tabs/${encodeURIComponent(tab.targetId)}`);
          return { status: 200, body: { ok: true, closed: tab.targetId } };
        }
        return unsupported(`tab action "${action}"`);
      }
      case "POST /navigate": {
        if (!str(b.url)) return { status: 400, body: { error: "url is required" } };
        assertNavigationAllowed(p, b.url);
        const tabs = await listTabs(p);
        if (!str(b.targetId) && !tabs.length) {
          const tab = await openTab(p, b.url);
          return { status: 200, body: { ok: true, targetId: tab.targetId, url: tab.url, title: tab.title } };
        }
        const tab = await resolveTab(p, b.targetId);
        const r = await cf(p, "POST", "/navigate", { body: { targetId: tab.targetId, url: b.url } });
        focused.set(p.name, tab.targetId);
        return { status: 200, body: { ok: true, targetId: tab.targetId, url: r.url ?? b.url, title: r.title } };
      }
      case "GET /snapshot": {
        const tab = await resolveTab(p, q.targetId);
        // per-tab route: the legacy /snapshot route gives every same role+name element the same ref
        const r = await cf(p, "GET", `/tabs/${encodeURIComponent(tab.targetId)}/snapshot`, { query: { offset: q.offset } });
        let snapshot = filterSnapshot(String(r.snapshot ?? ""), { interactive: bool(q.interactive), compact: bool(q.compact), depth: q.depth });
        const maxChars = Number(q.maxChars) || 0;
        let truncated = Boolean(r.truncated);
        if (maxChars > 0 && snapshot.length > maxChars) { snapshot = snapshot.slice(0, maxChars) + "\n…[truncated]"; truncated = true; }
        const more = r.hasMore ? `\n[Camofox: more content available — snapshot again with offset=${r.nextOffset}]` : "";
        return { status: 200, body: { ok: true, format: q.format === "aria" ? "aria" : "ai", targetId: tab.targetId, url: r.url ?? tab.url, snapshot: snapshot + more, truncated, stats: { refs: r.refsCount ?? 0, chars: r.totalChars ?? snapshot.length } } };
      }
      case "POST /act":
        return { status: 200, body: await act(p, b) };
      case "POST /screenshot": {
        const tab = await resolveTab(p, b.targetId);
        const buffer = (b.ref || b.element)
          ? Buffer.from((await op(p, tab, "elementScreenshot", { ref: b.ref, element: b.element })).png, "base64")
          : await cf(p, "GET", `/tabs/${encodeURIComponent(tab.targetId)}/screenshot`, { raw: true, query: { fullPage: b.fullPage ? "true" : undefined } });
        const save = helpers().saveBrowserScreenshot;
        if (!save) return { status: 500, body: { error: "camofox mod: saveBrowserScreenshot helper missing (re-run apply.sh)" } };
        const { imagePath, imageType, ...rest } = await save({ buffer }, b.type === "jpeg" ? "jpeg" : "png");
        return { status: 200, body: { ok: true, path: imagePath, targetId: tab.targetId, url: tab.url, imageType, ...rest } };
      }
      // --- inspection ---
      case "GET /console":
      case "GET /errors":
      case "GET /requests":
      case "GET /text":
      case "GET /dialogs": {
        const tab = await resolveTab(p, q.targetId);
        const name = path.slice(1);
        const r = await op(p, tab, name, { level: str(q.level), clear: bool(q.clear), filter: str(q.filter), selector: str(q.selector), maxChars: q.maxChars });
        return { status: 200, body: { ok: true, targetId: tab.targetId, url: r.url ?? tab.url, ...strip(r) } };
      }
      case "POST /highlight": {
        const tab = await resolveTab(p, b.targetId);
        if (!str(b.ref)) return { status: 400, body: { error: "ref is required" } };
        await op(p, tab, "highlight", { ref: b.ref });
        return { status: 200, body: { ok: true, targetId: tab.targetId } };
      }
      case "POST /response/body": {
        const tab = await resolveTab(p, b.targetId);
        if (!str(b.url)) return { status: 400, body: { error: "url is required" } };
        const r = await op(p, tab, "responseBody", { url: b.url, timeoutMs: b.timeoutMs, maxChars: b.maxChars }, b.timeoutMs);
        return { status: 200, body: { ok: true, targetId: tab.targetId, response: r.response } };
      }
      case "POST /pdf": {
        const tab = await resolveTab(p, b.targetId);
        const r = await op(p, tab, "pdf", {}, 120_000);
        const buf = Buffer.from(r.pdf, "base64");
        const save = helpers().saveBrowserMedia;
        if (!save) return { status: 500, body: { error: "camofox mod: saveBrowserMedia helper missing (re-run apply.py)" } };
        const saved = await save(buf, "application/pdf", buf.byteLength);
        return { status: 200, body: { ok: true, path: saved, targetId: tab.targetId, url: tab.url, pages: r.pages, note: "Camofox PDF: rendered page images (text not selectable)" } };
      }
      // --- hooks: dialogs, uploads, downloads ---
      case "POST /hooks/dialog": {
        if (b.accept === undefined) return { status: 400, body: { error: "accept is required" } };
        const tab = await resolveTab(p, b.targetId);
        const r = await op(p, tab, "dialog", { accept: bool(b.accept), promptText: typeof b.promptText === "string" ? b.promptText : undefined, dialogId: str(b.dialogId), timeoutMs: b.timeoutMs });
        return { status: 200, body: { ok: true, ...strip(r) } };
      }
      case "POST /hooks/file-chooser": {
        const paths = Array.isArray(b.paths) ? b.paths.filter((x) => typeof x === "string") : [];
        if (!paths.length) return { status: 400, body: { error: "paths are required" } };
        const check = helpers().resolveExistingUploadPaths;
        if (!check) return { status: 500, body: { error: "camofox mod: upload path helper missing (re-run apply.py)" } };
        const res = await check({ requestedPaths: paths });
        if (!res.ok) return { status: 400, body: { error: res.error } };
        if (str(b.ref) && (str(b.inputRef) || str(b.element))) return { status: 400, body: { error: "ref cannot be combined with inputRef/element" } };
        const tab = await resolveTab(p, b.targetId);
        await op(p, tab, "upload", { paths: res.paths, ref: str(b.ref), inputRef: str(b.inputRef), element: str(b.element), timeoutMs: b.timeoutMs }, b.timeoutMs);
        return { status: 200, body: { ok: true } };
      }
      case "POST /download":
      case "POST /wait/download": {
        const wait = path === "/wait/download";
        if (b.currentDocument === true) return unsupported("currentDocument downloads");
        if (!wait && !str(b.ref)) return { status: 400, body: { error: "ref is required" } };
        if (!wait && !str(b.path)) return { status: 400, body: { error: "path is required" } };
        const dir = helpers().DEFAULT_DOWNLOAD_DIR;
        if (!dir) return { status: 500, body: { error: "camofox mod: download dir helper missing (re-run apply.py)" } };
        const out = str(b.path) ? await safeOutPath(dir, b.path) : { dir };
        const tab = await resolveTab(p, b.targetId);
        const r = await op(p, tab, wait ? "waitDownload" : "download", { ref: str(b.ref), dir: out.dir, path: out.path, timeoutMs: b.timeoutMs ?? 120_000 }, b.timeoutMs ?? 120_000);
        return { status: 200, body: { ok: true, targetId: tab.targetId, download: r.download } };
      }
      // --- state: cookies, emulation, tracing ---
      case "GET /cookies": {
        const tab = await resolveTab(p, q.targetId, { create: true });
        return { status: 200, body: { ok: true, targetId: tab.targetId, ...strip(await op(p, tab, "cookies")) } };
      }
      case "POST /cookies/set":
      case "POST /cookies/set-many": {
        const tab = await resolveTab(p, b.targetId, { create: true });
        const cookies = path.endsWith("set-many") ? b.cookies : [b.cookie];
        if (!Array.isArray(cookies) || !cookies.length || !cookies.every((c) => c && typeof c === "object")) return { status: 400, body: { error: "cookie(s) required" } };
        const r = await op(p, tab, "cookiesSet", { cookies });
        return { status: 200, body: { ok: true, targetId: tab.targetId, ...(path.endsWith("set-many") ? { added: r.added } : {}) } };
      }
      case "POST /cookies/clear": {
        const tab = await resolveTab(p, b.targetId, { create: true });
        await op(p, tab, "cookiesClear");
        return { status: 200, body: { ok: true, targetId: tab.targetId } };
      }
      case "POST /set/offline":
      case "POST /set/headers":
      case "POST /set/credentials":
      case "POST /set/geolocation":
      case "POST /set/media": {
        const tab = await resolveTab(p, b.targetId, { create: true });
        const name = path.slice(5);
        if (name === "offline" && b.offline === undefined) return { status: 400, body: { error: "offline is required" } };
        await op(p, tab, name, { ...b, offline: bool(b.offline), clear: bool(b.clear) });
        return { status: 200, body: { ok: true, targetId: tab.targetId } };
      }
      case "POST /set/timezone":
      case "POST /set/locale":
      case "POST /set/device":
        return { status: 501, body: { error: "Camofox sets timezone, locale and device per session as part of its anti-detection fingerprint; they can't be changed on a live tab.", code: "CAMOFOX_FINGERPRINT" } };
      case "POST /trace/start": {
        const tab = await resolveTab(p, b.targetId, { create: true });
        await op(p, tab, "traceStart", { screenshots: b.screenshots !== false, snapshots: b.snapshots !== false, sources: bool(b.sources) });
        return { status: 200, body: { ok: true, targetId: tab.targetId } };
      }
      case "POST /trace/stop": {
        const dir = helpers().DEFAULT_TRACE_DIR;
        if (!dir) return { status: 500, body: { error: "camofox mod: trace dir helper missing (re-run apply.py)" } };
        const fs = await import("node:fs");
        fs.mkdirSync(dir, { recursive: true });
        const out = await safeOutPath(dir, b.path, `browser-trace-${Date.now()}.zip`);
        const tab = await resolveTab(p, b.targetId);
        const r = await op(p, tab, "traceStop", { path: out.path }, 60_000);
        return { status: 200, body: { ok: true, targetId: tab.targetId, path: r.path } };
      }
      case "POST /screencast":
        return { status: 501, body: { error: "Live screencast is not available for Camofox; using screenshots.", code: "SCREENCAST_UNSUPPORTED", reason: "camofox" } };
      case "POST /operator/input":
        return { status: 501, body: { error: "Operator input stream is not available for Camofox", code: "SCREENCAST_UNSUPPORTED", reason: "camofox" } };
      default: {
        const sm = path.match(/^\/storage\/(local|session)(?:\/(set|clear))?$/);
        if (sm && (req.method === "GET") === !sm[2]) {
          const src = req.method === "GET" ? q : b;
          if (sm[2] === "set" && !str(src.key)) return { status: 400, body: { error: "key is required" } };
          const tab = await resolveTab(p, src.targetId);
          const r = await op(p, tab, "storage", { kind: sm[1], action: sm[2] || "get", key: str(src.key), value: typeof src.value === "string" ? src.value : "" });
          return { status: 200, body: { ok: true, targetId: tab.targetId, ...strip(r) } };
        }
      }
        if (req.method === "DELETE" && path.startsWith("/tabs/")) {
          const id = decodeURIComponent(path.slice(6));
          await cf(p, "DELETE", `/tabs/${encodeURIComponent(id)}`);
          if (focused.get(p.name) === id) focused.delete(p.name);
          return { status: 200, body: { ok: true } };
        }
        return unsupported(`${req.method} ${path}`);
    }
  } catch (e) {
    const status = e instanceof CfError ? e.status : 500;
    return { status, body: { error: String(e?.message ?? e) } };
  }
}

// Routes that are about OpenClaw's own state rather than one profile's browser.
const PASSTHROUGH = new Set(["/profiles", "/control", "/system-profiles", "/system-profile-import/status", "/system-profile-import/dismiss", "/permissions/grant", "/profiles/create", "/profiles/import"]);

export async function maybeHandleCamofox(req, normalizedPath, original) {
  if (PASSTHROUGH.has(normalizedPath) || normalizedPath.startsWith("/profiles/")) {
    const res = await original(req);
    if (req.method === "GET" && normalizedPath === "/profiles" && Array.isArray(res?.body?.profiles)) {
      const b = config().browser ?? {};
      await Promise.all(res.body.profiles.map(async (entry) => {
        const pc = b.profiles?.[entry?.name];
        if (pc?.engine !== "camofox") return;
        const p = { name: entry.name, base: (str(pc.cdpUrl) || DEFAULT_BASE).replace(/\/+$/, ""), userId: entry.name, browserCfg: b };
        const st = await status(p);
        entry.running = st.running;
        entry.engine = "camofox";
        try { entry.tabCount = (await listTabs(p)).length; } catch {}
      }));
    }
    return res;
  }
  const p = resolveCamofoxProfile(req);
  if (!p) return original(req);
  return handleCamofox({ ...req, path: normalizedPath }, p);
}
