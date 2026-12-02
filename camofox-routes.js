// openclaw-mod:camofox BEGIN — extra page operations for OpenClaw's native browser tool/panel.
// Observes console, page errors, network, dialogs per page (same shapes OpenClaw uses for Chromium)
// and exposes POST /tabs/:tabId/openclaw-input and POST /tabs/:tabId/openclaw-op.
const __ocStates = new WeakMap();
const __ocTrunc = (s, n = 2000) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n) + '…' : s; };
function __ocObserve(page) {
  if (__ocStates.has(page)) return __ocStates.get(page);
  const st = { console: [], errors: [], requests: [], reqMap: new Map(), nextReq: 0, pendingDialogs: [], recentDialogs: [], nextDialog: 0, armed: null };
  __ocStates.set(page, st);
  page.on('console', (m) => {
    let loc = {}; try { loc = m.location() || {}; } catch {}
    st.console.push({ type: __ocTrunc(m.type()), text: __ocTrunc(m.text()), timestamp: new Date().toISOString(), location: { ...loc, url: __ocTrunc(loc.url) } });
    if (st.console.length > 500) st.console.shift();
  });
  page.on('pageerror', (e) => {
    st.errors.push({ message: __ocTrunc(e?.message || String(e)), name: e?.name ? __ocTrunc(e.name) : undefined, stack: e?.stack ? __ocTrunc(e.stack) : undefined, timestamp: new Date().toISOString() });
    if (st.errors.length > 200) st.errors.shift();
  });
  page.on('request', (r) => {
    const url = r.url(); if (url.startsWith('data:')) return;
    const rec = { id: `r${++st.nextReq}`, timestamp: new Date().toISOString(), method: r.method(), url: __ocTrunc(url, 2048), resourceType: r.resourceType() };
    st.reqMap.set(r, rec); st.requests.push(rec);
    if (st.requests.length > 500) st.requests.shift();
  });
  page.on('response', (res) => { const rec = st.reqMap.get(res.request()); if (rec) { rec.status = res.status(); rec.ok = res.ok(); } });
  page.on('requestfailed', (r) => { const rec = st.reqMap.get(r); if (rec) { rec.failureText = r.failure()?.errorText; rec.ok = false; } });
  page.on('dialog', (d) => {
    const rec = { id: `d${++st.nextDialog}`, type: d.type(), message: d.message(), openedAt: new Date().toISOString(), dialog: d, ...(d.type() === 'prompt' ? { defaultValue: d.defaultValue() } : {}) };
    const a = st.armed;
    if (a && Date.now() < a.expiresAt) { st.armed = null; __ocSettleDialog(st, rec, a.accept, a.promptText, 'armed'); return; }
    st.armed = null;
    st.pendingDialogs.push(rec);
  });
  return st;
}
async function __ocSettleDialog(st, rec, accept, promptText, closedBy) {
  st.pendingDialogs = st.pendingDialogs.filter((x) => x.id !== rec.id);
  try { if (accept) await rec.dialog.accept(promptText); else await rec.dialog.dismiss(); } catch {}
  st.recentDialogs.push({ ...rec, closedAt: new Date().toISOString(), closedBy, accepted: Boolean(accept) });
  if (st.recentDialogs.length > 20) st.recentDialogs.shift();
}
const __ocDialogView = ({ dialog, ...r }) => r;
async function __ocLocator(tabState, ref, selector) {
  if (selector) return tabState.page.locator(selector);
  if (!ref) throw new Error('ref or selector is required');
  let loc = refToLocator(tabState.page, ref, tabState.refs);
  if (!loc) { tabState.refs = await buildRefs(tabState.page); loc = refToLocator(tabState.page, ref, tabState.refs); }
  if (!loc) throw new Error(`Unknown ref "${ref}". Take a new snapshot.`);
  return loc;
}
function __ocUrlMatch(pattern, url) {
  if (!pattern) return true;
  if (!pattern.includes('*')) return url.includes(pattern);
  const re = new RegExp('^' + pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
  return re.test(url);
}
// Minimal multi-page PDF from JPEG slices (Firefox can't print to PDF through Playwright).
function __ocJpegPdf(pages) {
  const objs = []; const add = (s) => { objs.push(s); return objs.length; };
  const kids = [];
  const catalog = add(null); const pagesObj = add(null);
  for (const p of pages) {
    const img = add(Buffer.concat([Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${p.w} /Height ${p.h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${p.jpg.length} >>\nstream\n`), p.jpg, Buffer.from('\nendstream')]));
    const W = (p.w * 0.75).toFixed(2), H = (p.h * 0.75).toFixed(2);
    const content = `q ${W} 0 0 ${H} 0 0 cm /Im0 Do Q`;
    const c = add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    kids.push(add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /XObject << /Im0 ${img} 0 R >> >> /Contents ${c} 0 R >>`));
  }
  objs[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObj} 0 R >>`;
  objs[pagesObj - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`;
  const parts = [Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'binary')]; const offsets = []; let len = parts[0].length;
  objs.forEach((o, i) => { offsets.push(len); const b = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), Buffer.isBuffer(o) ? o : Buffer.from(o), Buffer.from('\nendobj\n')]); parts.push(b); len += b.length; });
  let xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  parts.push(Buffer.from(xref + `trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${len}\n%%EOF\n`));
  return Buffer.concat(parts);
}

app.post('/tabs/:tabId/openclaw-input', async (req, res) => {
  try {
    const { userId, action, x, y, text, key, button = 'left', clickCount = 1, deltaX = 0, deltaY = 0 } = req.body || {};
    if (!userId) return res.status(400).json({ error: 'userId required' });
    const session = sessions.get(normalizeUserId(userId));
    const found = session && findTab(session, req.params.tabId);
    if (!found) return tabNotFoundResponse(res, req.params.tabId);
    session.lastAccess = Date.now();
    const page = found.tabState.page;
    await withTabLock(req.params.tabId, async () => {
      switch (action) {
        case 'click': await page.mouse.click(Number(x), Number(y), { button, clickCount: Number(clickCount) || 1 }); break;
        case 'move': await page.mouse.move(Number(x), Number(y)); break;
        case 'wheel': await page.mouse.wheel(Number(deltaX), Number(deltaY)); break;
        case 'insertText': await page.keyboard.insertText(String(text ?? '')); break;
        case 'press': await page.keyboard.press(String(key)); break;
        default: throw new Error('unknown input action');
      }
    });
    res.json({ ok: true, url: page.url() });
  } catch (err) {
    log('error', 'openclaw input failed', { reqId: req.reqId, error: err.message });
    handleRouteError(err, req, res);
  }
});

app.post('/tabs/:tabId/openclaw-op', async (req, res) => {
  const b = req.body || {};
  try {
    if (!b.userId) return res.status(400).json({ error: 'userId required' });
    const session = sessions.get(normalizeUserId(b.userId));
    const found = session && findTab(session, req.params.tabId);
    if (!found) return tabNotFoundResponse(res, req.params.tabId);
    session.lastAccess = Date.now();
    const { tabState } = found; const page = tabState.page; const ctx = page.context();
    const st = __ocObserve(page);
    const timeout = Math.min(Number(b.timeoutMs) || 20000, 300000);
    const run = async () => {
      switch (b.op) {
        case 'console': {
          const pri = (t) => (t === 'error' ? 3 : t === 'warn' || t === 'warning' ? 2 : t === 'debug' ? 0 : 1);
          return { messages: b.level ? st.console.filter((m) => pri(m.type) >= pri(b.level)) : [...st.console] };
        }
        case 'errors': { const errors = [...st.errors]; if (b.clear) st.errors = []; return { errors }; }
        case 'requests': {
          let list = st.requests.map((r) => ({ ...r }));
          if (b.clear) st.requests = [];
          if (b.filter) list = list.filter((r) => r.url.includes(b.filter) || r.resourceType?.includes(b.filter));
          return { requests: list };
        }
        case 'dialogs': return { browserState: { dialogs: { pending: st.pendingDialogs.map(__ocDialogView), recent: st.recentDialogs.map(__ocDialogView) } } };
        case 'dialog': {
          const pending = b.dialogId ? st.pendingDialogs.find((d) => d.id === b.dialogId) : st.pendingDialogs[0];
          if (pending) { await __ocSettleDialog(st, pending, b.accept, b.promptText, 'agent'); return { handled: __ocDialogView(pending) }; }
          if (b.dialogId) throw new Error(`dialog ${b.dialogId} is not pending`);
          st.armed = { accept: Boolean(b.accept), promptText: b.promptText, expiresAt: Date.now() + (Number(b.timeoutMs) || 120000) };
          return { armed: true };
        }
        case 'text': {
          let loc = page.locator(b.selector || 'body').first();
          if (!b.selector) for (const s of ['article', 'main']) { const l = page.locator(s).first(); if (await l.count()) { loc = l; break; } }
          const text = await loc.innerText({ timeout });
          const max = Number(b.maxChars) || 40000;
          return { text: text.length > max ? text.slice(0, max) : text, ...(text.length > max ? { truncated: true } : {}) };
        }
        case 'highlight': await (await __ocLocator(tabState, b.ref)).highlight(); return {};
        case 'drag': {
          const from = await __ocLocator(tabState, b.startRef, b.startSelector);
          const to = await __ocLocator(tabState, b.endRef, b.endSelector);
          await from.dragTo(to, { timeout }); return {};
        }
        case 'elementScreenshot': {
          const loc = await __ocLocator(tabState, b.ref, b.element);
          return { png: (await loc.screenshot({ type: 'png', timeout })).toString('base64') };
        }
        case 'pdf': {
          const vp = page.viewportSize() || { width: 1280, height: 720 };
          const total = await page.evaluate(() => Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0));
          const sliceH = Math.round(vp.width * 1.4142);
          const pages = [];
          for (let y = 0; y < Math.min(total, 60 * sliceH); y += sliceH) {
            const h = Math.min(sliceH, total - y);
            const jpg = await page.screenshot({ type: 'jpeg', quality: 85, fullPage: true, clip: { x: 0, y, width: vp.width, height: h } });
            pages.push({ jpg, w: vp.width, h });
          }
          return { pdf: __ocJpegPdf(pages).toString('base64'), pages: pages.length };
        }
        case 'upload': {
          const paths = Array.isArray(b.paths) ? b.paths : [];
          if (b.inputRef || b.element) { await (await __ocLocator(tabState, b.inputRef, b.element)).setInputFiles(paths, { timeout }); return {}; }
          if (b.ref) {
            const [fc] = await Promise.all([page.waitForEvent('filechooser', { timeout }), (await __ocLocator(tabState, b.ref)).click({ timeout })]);
            await fc.setFiles(paths); return {};
          }
          page.waitForEvent('filechooser', { timeout: Math.max(timeout, 120000) }).then((fc) => fc.setFiles(paths)).catch(() => {});
          return { armed: true };
        }
        case 'download':
        case 'waitDownload': {
          const wait = page.waitForEvent('download', { timeout });
          if (b.op === 'download') await (await __ocLocator(tabState, b.ref)).click({ timeout });
          const d = await wait;
          const suggestedFilename = d.suggestedFilename() || 'download.bin';
          const fs = await import('node:fs'); const path = await import('node:path');
          fs.mkdirSync(b.dir, { recursive: true });
          const out = b.path ? path.join(b.dir, path.basename(b.path)) : path.join(b.dir, `${Date.now()}-${path.basename(suggestedFilename)}`);
          await d.saveAs(out);
          return { download: { url: d.url(), suggestedFilename, path: out } };
        }
        case 'responseBody': {
          const max = Math.max(1, Math.min(5e6, Number(b.maxChars) || 2e5));
          const r = await page.waitForResponse((r) => __ocUrlMatch(b.url, r.url()), { timeout });
          const buf = await r.body(); const text = buf.toString('utf8');
          return { response: { url: r.url(), status: r.status(), headers: r.headers(), body: text.slice(0, max), ...(text.length > max ? { truncated: true } : {}) } };
        }
        case 'cookies': return { cookies: await ctx.cookies() };
        case 'cookiesSet': { const list = b.cookies || [b.cookie]; await ctx.addCookies(list.map((c) => (c.url || c.domain ? c : { ...c, url: page.url() }))); return { added: list.length }; }
        case 'cookiesClear': await ctx.clearCookies(); return {};
        case 'storage': {
          const kind = b.kind === 'session' ? 'sessionStorage' : 'localStorage';
          if (b.action === 'set') { await page.evaluate(([k, key, v]) => window[k].setItem(key, v), [kind, b.key, String(b.value ?? '')]); return {}; }
          if (b.action === 'clear') { await page.evaluate((k) => window[k].clear(), kind); return {}; }
          const values = await page.evaluate(([k, key]) => { const s = window[k]; if (key) return { [key]: s.getItem(key) }; const o = {}; for (let i = 0; i < s.length; i++) { const n = s.key(i); o[n] = s.getItem(n); } return o; }, [kind, b.key || null]);
          return { values };
        }
        case 'offline': await ctx.setOffline(Boolean(b.offline)); return {};
        case 'headers': await ctx.setExtraHTTPHeaders(b.headers || {}); return {};
        case 'credentials': await ctx.setHTTPCredentials(b.clear ? null : { username: b.username || '', password: b.password || '' }); return {};
        case 'geolocation':
          if (b.clear) { await ctx.setGeolocation(null); return {}; }
          await ctx.grantPermissions(['geolocation']).catch(() => {});
          await ctx.setGeolocation({ latitude: Number(b.latitude), longitude: Number(b.longitude), accuracy: Number(b.accuracy) || 50 }); return {};
        case 'media': await page.emulateMedia({ colorScheme: b.colorScheme === 'none' ? null : b.colorScheme }); return {};
        case 'traceStart': await ctx.tracing.start({ screenshots: b.screenshots !== false, snapshots: b.snapshots !== false, sources: Boolean(b.sources) }); return {};
        case 'traceStop': await ctx.tracing.stop({ path: b.path }); return { path: b.path };
        default: throw new Error(`unknown op ${b.op}`);
      }
    };
    // Ops that interact with the page take the tab lock; waits/observers must not, or a
    // "wait for download" followed by a click would deadlock.
    const LOCKED = new Set(['text', 'highlight', 'drag', 'elementScreenshot', 'pdf', 'download', 'storage', 'media']);
    const result = LOCKED.has(b.op) || (b.op === 'upload' && (b.ref || b.inputRef || b.element)) ? await withTabLock(req.params.tabId, run) : await run();
    res.json({ ok: true, url: page.url(), ...result });
  } catch (err) {
    log('error', 'openclaw op failed', { reqId: req.reqId, op: b.op, error: err.message });
    res.status(err?.name === 'TimeoutError' ? 408 : 500).json({ error: err.message });
  }
});
// openclaw-mod:camofox END

