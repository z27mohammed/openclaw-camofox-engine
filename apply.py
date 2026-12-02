#!/usr/bin/env python3
"""openclaw-mod camofox: adds a "camofox" browser engine to OpenClaw.

Patches the installed OpenClaw dist (hashed file names are found by content) and the
camofox-browser plugin server. Idempotent: re-run after every OpenClaw or camofox update.
  python3 apply.py           apply / re-apply
  python3 apply.py --check   report state only
  python3 apply.py --revert  restore the original files
  python3 apply.py --force   apply on an OpenClaw version not listed in TESTED
Env overrides: OPENCLAW_DIST (openclaw/dist dir), CAMOFOX_SERVER_JS (camofox-browser server.js).
Stop the gateway before applying; start it afterwards.
"""
import glob, os, re, shutil, sys

HOME = os.path.expanduser("~")
def _default_dist():
    try:
        import subprocess
        root = subprocess.run(["npm", "root", "-g"], capture_output=True, text=True, timeout=20).stdout.strip()
        if root and os.path.isdir(os.path.join(root, "openclaw/dist")):
            return os.path.join(root, "openclaw/dist")
    except Exception:
        pass
    return os.path.join(HOME, ".npm-global/lib/node_modules/openclaw/dist")


DIST = os.environ.get("OPENCLAW_DIST") or _default_dist()
CAMOFOX = os.environ.get("CAMOFOX_SERVER_JS") or os.path.join(HOME, ".openclaw/extensions/camofox-browser/server.js")
TESTED = {"2026.11.13"}  # OpenClaw versions this mod was verified against
MOD_DIR = os.path.dirname(os.path.abspath(__file__))
ADAPTER_PATH = os.path.join(MOD_DIR, "adapter.mjs")
ADAPTER = "file://" + ADAPTER_PATH
MARK = "openclaw-mod:camofox"
BAK = ".orig-camofoxmod"

ENGINE = (
    "/*" + MARK + "*/const camofoxEngine={descriptor:{id:`camofox`,label:`Camofox`,launchMode:`attach-only`,"
    "sessionScope:`browser`,screenshotFidelity:`rendered`},requiresDedicatedEndpoint:false,canReconnectForSafeReads:false,"
    "defaultSnapshotRefs:`aria`,supportsRequest:()=>true,capabilities(){return{mode:`camofox`,isRemote:false,"
    "browserFilesystemLocal:false,usesChromeMcp:false,usesPersistentPlaywright:false,supportsPerTabWs:false,supportsReset:false,"
    "supportsManagedTabLimit:false,supportsBatchActions:true,supportsDownloads:true,supportsPdf:true,supportsRequests:true,"
    "supportsErrors:true,supportsPageText:true,supportsEmulation:true,supportsScreenshots:true,supportsVisualActions:true,"
    "supportsUploads:true,supportsDialogs:true,supportsConsole:true,supportsNativeSnapshots:false,"
    "requiresCompleteTargetEnumeration:false}},resolveExternalProfile(n,r){const i=URL.parse(r.cdpUrl||`http://127.0.0.1:9377`);"
    "return{name:n,engine:`camofox`,cdpUrl:i.toString(),cdpHost:i.hostname,cdpPort:Number(i.port||80),"
    "cdpIsLoopback:isLoopbackHost(i.hostname),color:`#FF7A00`,driver:`openclaw`,headless:true,headlessSource:`default`,attachOnly:true}}};"
)

CAMOFOX_ROUTES_FILE = os.path.join(MOD_DIR, "camofox-routes.js")


def read(p):
    with open(p, encoding="utf-8") as f:
        return f.read()


def write(p, s):
    if not os.path.exists(p + BAK):
        shutil.copy2(p, p + BAK)
    with open(p, "w", encoding="utf-8") as f:
        f.write(s)


def pristine(p):
    if os.path.exists(p + BAK) and MARK not in read(p + BAK):
        return read(p + BAK)
    s = read(p)
    if MARK in s:
        sys.exit(f"FAIL: {os.path.basename(p)} is patched but has no pristine backup")
    return s


def find(needle, required=True):
    hits = [p for p in glob.glob(os.path.join(DIST, "*.mjs")) if needle in read(p)]
    if required and not hits:
        sys.exit(f"FAIL: no dist file contains {needle!r} - OpenClaw changed, the mod needs updating")
    return hits


def replace_once(s, old, new, what):
    if s.count(old) != 1:
        sys.exit(f"FAIL: anchor for {what} found {s.count(old)} times (expected 1) - OpenClaw changed, the mod needs updating")
    return s.replace(old, new)


def patch_registry():
    p = find("//!extensions/browser/src/browser/engines/registry.ts")[0]
    s = pristine(p)
    s = replace_once(s, "const engines={", ENGINE + "const engines={", "engine registry")
    s = replace_once(s, "kitesurf:kitesurfEngine};", "kitesurf:kitesurfEngine,camofox:camofoxEngine};", "engine map")
    if read(p) == s:
        return "registry: already patched"
    write(p, s)
    return f"registry: patched {os.path.basename(p)}"


def patch_schemas():
    out = []
    olds = ["`chromium`,`lightpanda`,`kitesurf`", '"chromium","lightpanda","kitesurf"', "'chromium','lightpanda','kitesurf'"]
    files = set()
    for o in olds:
        files.update(find(o, required=False))
    if not files and not find("`kitesurf`,`camofox`", required=False):
        sys.exit("FAIL: engine enum not found in config schema")
    for p in sorted(files):
        s0 = s = read(p)
        for o in olds:
            q = o[0]
            new = o + f",{q}camofox{q}"
            if new not in s:
                s = s.replace(o, new)
        if s != s0:
            write(p, s)
            out.append(f"schema: patched {os.path.basename(p)}")
    return "\n".join(out) or "schema: already patched"


def patch_dispatcher():
    p = find("//!extensions/browser/src/browser/routes/dispatcher.ts")[0]
    s = pristine(p)
    s = replace_once(s, "return{dispatch:async e=>{", "/*" + MARK + "*/const __ocDispatch=async e=>{", "dispatcher start")
    s = replace_once(
        s,
        "return{status:o,body:s}}}}export{",
        "return{status:o,body:s}};return{dispatch:async e=>{const n=normalizeBrowserRequestPath(e.path)||`/`;"
        # cache-bust by mtime so adapter.mjs edits go live without a gateway restart
        f"const __m=(await import(`node:fs`)).statSync({ADAPTER_PATH!r}).mtimeMs;"
        f"return(await import({ADAPTER!r}+`?m=`+__m)).maybeHandleCamofox(e,n,__ocDispatch)}}}}}}export{{",
        "dispatcher end",
    )
    if read(p) == s:
        return "dispatcher: already patched"
    write(p, s)
    return f"dispatcher: patched {os.path.basename(p)}"


def patch_routes():
    hits = [p for p in find("async function saveBrowserScreenshot") if "function registerBrowserRoutes" in read(p)]
    if not hits:
        sys.exit("FAIL: browser routes module not found")
    p = hits[0]
    s = read(p + BAK) if os.path.exists(p + BAK) and MARK not in read(p + BAK) else read(p)
    if MARK in s:
        s = re.sub(r"/\*" + MARK + r"\*/globalThis\.__ocCamofoxHelpers=\{[^}]*\};", "", s)
    i = s.rfind("export{")
    s = s[:i] + "/*" + MARK + "*/globalThis.__ocCamofoxHelpers={saveBrowserScreenshot,saveBrowserMedia,readRuntimeConfig,resolveExistingUploadPaths,DEFAULT_DOWNLOAD_DIR,DEFAULT_TRACE_DIR};" + s[i:]
    if read(p) == s:
        return "routes: already patched"
    write(p, s)
    return f"routes: patched {os.path.basename(p)}"


def patch_camofox():
    if not os.path.exists(CAMOFOX):
        return "camofox server: not installed (skipped)"
    # always rebuild from the pristine file so route changes in this mod get picked up
    if os.path.exists(CAMOFOX + BAK) and MARK not in read(CAMOFOX + BAK):
        s = read(CAMOFOX + BAK)
    else:
        s = read(CAMOFOX)
        if MARK in s:
            sys.exit("FAIL: camofox server is patched but has no pristine backup; reinstall the plugin")
    s = replace_once(s, "// OpenClaw-compatible endpoint aliases", read(CAMOFOX_ROUTES_FILE) + "// OpenClaw-compatible endpoint aliases", "camofox routes")
    s = replace_once(s, "function createTabState(page) {\n", "function createTabState(page) {\n  __ocObserve(page); // " + MARK + "\n", "camofox createTabState")
    if os.path.exists(CAMOFOX) and read(CAMOFOX) == s:
        return "camofox server: already patched"
    write(CAMOFOX, s)
    return "camofox server: patched (restart camofox.service)"


def all_targets():
    files = glob.glob(os.path.join(DIST, "*.mjs" + BAK)) + glob.glob(CAMOFOX + BAK)
    return [f[: -len(BAK)] for f in files]


def main():
    if "--revert" in sys.argv:
        for p in all_targets():
            shutil.move(p + BAK, p)
            print("restored", os.path.basename(p))
        return
    unknown = [a for a in sys.argv[1:] if a not in ("--check", "--revert", "--force")]
    if unknown:
        print(__doc__)
        sys.exit(f"unknown option(s): {' '.join(unknown)}")
    if "--check" in sys.argv:
        for name, needle in [("registry", "engines/registry.ts"), ("dispatcher", "routes/dispatcher.ts")]:
            p = find(needle)[0]
            print(name, "patched" if MARK in read(p) else "NOT patched")
        print("camofox server", "patched" if os.path.exists(CAMOFOX) and MARK in read(CAMOFOX) else "NOT patched")
        return
    import json
    try:
        ver = json.load(open(os.path.join(os.path.dirname(DIST), "package.json")))["version"]
    except Exception:
        ver = "unknown"
    if ver not in TESTED and "--force" not in sys.argv:
        sys.exit(f"FAIL: OpenClaw {ver} is not a tested version ({', '.join(sorted(TESTED))}). Re-run with --force to try anyway.")
    # stale backups from an older OpenClaw version are useless; drop them
    for p in all_targets():
        if MARK not in read(p):
            os.remove(p + BAK)
    for step in (patch_registry, patch_schemas, patch_dispatcher, patch_routes, patch_camofox):
        print(step())
    print("OK")


if __name__ == "__main__":
    main()
