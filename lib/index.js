// dsh-multi-window - Node half.
//
// Serves GET /api/multi-window.open?session=<id>&title=<text>: builds the
// Host's own authenticated URL, then spawns a separate Electron process that
// shows it in a native window. The window loads the real DSH frontend with no
// chrome removed or rewritten.
//
// The window runtime is not shipped in this package and needs no build step.
// DSH's Host runs as `ELECTRON_RUN_AS_NODE=1 <app exe>`, so dirname(process.execPath)
// already contains the whole Electron payload. The first window hard-links that
// payload into a temporary directory and writes a minimal main process into it;
// later windows reuse it.
import { spawn } from "node:child_process";
import { copyFileSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const OPEN_PATH = "/api/multi-window.open";
export const SEED_FILENAME = "dsh-window-seed.json";
export const name = "multi-window";
export const inject = ["connection"];

const MAX_SEED_ENTRIES = 2000;
const MAX_SEED_BYTES = 4 * 1024 * 1024;
const EXCLUDED_STORAGE_KEYS = new Set(["dsh.sessions.current"]);

const here = dirname(fileURLToPath(import.meta.url));

/** One runtime shared by every window and every Session of this machine. */
export const RUNTIME_DIR = join(tmpdir(), "dsh-multi-window-runtime");

/** Top-level files a bare Electron process needs next to its executable. */
const PAYLOAD = [
  "chrome_100_percent.pak",
  "chrome_200_percent.pak",
  "d3dcompiler_47.dll",
  "dxcompiler.dll",
  "dxil.dll",
  "ffmpeg.dll",
  "icudtl.dat",
  "resources.pak",
  "snapshot_blob.bin",
  "v8_context_snapshot.bin",
  "vk_swiftshader.dll",
  "vk_swiftshader_icd.json",
  "vulkan-1.dll",
  "version",
];

/** The sidecar's package manifest: Electron only looks for a CommonJS entry. */
const APP_MANIFEST = '{"name":"dsh-window","version":"0.1.0","private":true,"main":"main.js"}\n';

// sessionId -> pid of the window this Host already raised for it. The sidecar
// also takes a Chromium single-instance lock per --user-data-dir, so spawning it
// again for a live Session hands the new arguments to the existing window and
// the new process exits: that is a focus request, not a second window.
const running = new Map();

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Existence that does not follow links, so a dangling junction still counts. */
function exists(path) {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Place one payload file in the runtime, preferring a hard link.
 *
 * A hard link costs no disk and no copy time, which is what makes shipping no
 * binaries practical. Link creation is nevertheless privileged on Windows: a
 * process running under a restrictive token (an editor or AV holding the
 * directory, or a sandbox that only allows links between approved roots) gets
 * EPERM even though the file is readable. Falling back to a copy keeps the
 * window working there at the price of the payload's size on disk.
 * @returns "link", "copy" or "reused".
 */
function placeFile(from, to) {
  if (exists(to)) return "reused";
  try {
    linkSync(from, to);
    return "link";
  } catch {
    copyFileSync(from, to);
    return "copy";
  }
}

/**
 * Place the `locales` directory: a junction where the OS allows one, else a copy.
 *
 * A junction costs nothing, but Windows refuses it when the target sits on
 * another volume or the caller's token lacks the privilege. A copy is ~50 MB of
 * small catalogues, which is worth paying to keep the window's UI language.
 * @returns "junction", "copy" or "reused".
 */
function placeDirectory(from, to) {
  if (exists(to)) return "reused";
  try {
    symlinkSync(from, to, "junction");
    return "junction";
  } catch {
    cpSync(from, to, { recursive: true });
    return "copy";
  }
}

/** Replace a generated file only when missing or changed so a plugin upgrade also upgrades the window shell. */
function writeGenerated(path, content) {
  const next = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
  try {
    const current = readFileSync(path);
    if (current.equals(next)) return;
  } catch {
    // Missing or unreadable; write below.
  }
  writeFileSync(path, next);
}

function readTextIfExists(path) {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return undefined;
  }
}

/** Locate the Host's Electron executable: prefer process.execPath, then DSH_NODE_EXECUTABLE. */
function resolveHostExecutable() {
  const candidates = [process.execPath, process.env.DSH_NODE_EXECUTABLE].filter(
    (candidate) => typeof candidate === "string" && candidate !== "",
  );
  for (const candidate of candidates) {
    // `icudtl.dat` is the cheapest reliable marker that this is an Electron payload.
    if (exists(join(dirname(candidate), "icudtl.dat"))) return candidate;
  }
  return undefined;
}

function replaceFile(from, to) {
  if (exists(to)) unlinkSync(to);
  return placeFile(from, to);
}

/**
 * True when `to` already matches `from` (same size and mtime, or same inode).
 *
 * Checking every payload file rather than only `version` catches partial
 * in-place upgrades where an installer overwrites `version` or the exe in place
 * while replacing `.pak` / `.dat` / snapshot files with new inodes.
 */
function fileMatches(from, to) {
  try {
    const a = lstatSync(from);
    const b = lstatSync(to);
    if (a.size !== b.size) return false;
    if (a.ino !== 0 && b.ino !== 0 && a.dev === b.dev && a.ino === b.ino) return true;
    return Math.abs(a.mtimeMs - b.mtimeMs) < 1000;
  } catch {
    return false;
  }
}

function isRuntimeCurrent(runtimeDir, hostExecutable) {
  const source = dirname(hostExecutable);
  if (!fileMatches(hostExecutable, join(runtimeDir, "dsh-window.exe"))) return false;
  for (const entry of PAYLOAD) {
    const from = join(source, entry);
    if (!exists(from)) continue;
    if (!fileMatches(from, join(runtimeDir, entry))) return false;
  }
  return true;
}

function syncWindowShell(runtimeDir) {
  const appDir = join(runtimeDir, "resources", "app");
  mkdirSync(appDir, { recursive: true });
  writeGenerated(join(appDir, "main.js"), readFileSync(join(here, "window-main.js")));
  writeGenerated(join(appDir, "preload.js"), readFileSync(join(here, "window-preload.js")));
  writeGenerated(join(appDir, "package.json"), APP_MANIFEST);
}

function populateRuntime(runtimeDir, hostExecutable) {
  const source = dirname(hostExecutable);
  const executable = join(runtimeDir, "dsh-window.exe");

  mkdirSync(runtimeDir, { recursive: true });
  for (const entry of PAYLOAD) {
    const from = join(source, entry);
    // A build may legitimately omit an optional payload file; only the files
    // Electron refuses to start without are required.
    if (!exists(from)) continue;
    const to = join(runtimeDir, entry);
    if (!fileMatches(from, to)) replaceFile(from, to);
  }
  // Hard links have no canonical name, so the sidecar may be called anything.
  if (!fileMatches(hostExecutable, executable)) replaceFile(hostExecutable, executable);

  syncWindowShell(runtimeDir);

  // `locales` only decides the UI language of Chromium's own chrome and of the
  // file pickers; a failure here must not cost the window itself.
  try {
    placeDirectory(join(source, "locales"), join(runtimeDir, "locales"));
  } catch {
    // The window still loads; only native labels may fall back to English.
  }

  return executable;
}

/**
 * Materialise the window runtime from the Electron payload beside this Host.
 *
 * Idempotent: once every payload file and the sidecar executable match the
 * Host's Electron payload, they are reused and only the generated window shell
 * is kept in sync. When DSH upgrades Electron (even partially in-place), stale
 * files are refreshed automatically (falling back to a versioned directory if
 * an existing window locks the old exe).
 * @returns the sidecar executable inside the runtime directory.
 * @throws when the payload is not where the running executable lives; the
 *   message is user-facing and `hint` says what to do about it.
 */
export function ensureRuntime() {
  const hostExecutable = resolveHostExecutable();
  const hostVersion = hostExecutable === undefined ? undefined : readTextIfExists(join(dirname(hostExecutable), "version"));
  const defaultExe = join(RUNTIME_DIR, "dsh-window.exe");

  if (exists(defaultExe) && (hostExecutable === undefined || isRuntimeCurrent(RUNTIME_DIR, hostExecutable))) {
    try {
      syncWindowShell(RUNTIME_DIR);
    } catch {
      // Keep the existing window shell if the temp directory cannot be updated right now.
    }
    return defaultExe;
  }

  if (hostExecutable === undefined) {
    const error = new Error(`no Electron payload next to ${process.execPath}`);
    error.hint = "start a window from the DSH desktop app, or point DSH_MULTI_WINDOW_EXE at an Electron executable";
    throw error;
  }

  let executable;
  try {
    executable = populateRuntime(RUNTIME_DIR, hostExecutable);
  } catch {
    // An older window process may still hold a lock on RUNTIME_DIR/dsh-window.exe
    // after a DSH upgrade; isolate the refreshed payload in a versioned directory.
    if (hostVersion === undefined || hostVersion === "") throw new Error(`cannot refresh the window runtime in ${RUNTIME_DIR}`);
    const safeVersion = hostVersion.replace(/[^A-Za-z0-9_.-]/gu, "_").slice(0, 32);
    const versionedDir = join(tmpdir(), `dsh-multi-window-runtime-${safeVersion}`);
    const versionedExe = join(versionedDir, "dsh-window.exe");
    if (exists(versionedExe) && isRuntimeCurrent(versionedDir, hostExecutable)) {
      syncWindowShell(versionedDir);
      return versionedExe;
    }
    executable = populateRuntime(versionedDir, hostExecutable);
  }

  if (!exists(executable)) {
    const error = new Error(`cannot build the window runtime in ${RUNTIME_DIR}`);
    error.hint = "check that the temporary directory is writable and has room for the Electron payload";
    throw error;
  }
  return executable;
}

/**
 * The sidecar executable.
 *
 * `DSH_MULTI_WINDOW_EXE` wins so a developer can point at any Electron build;
 * otherwise the shared temporary runtime is bootstrapped on first use.
 * @returns the path to the executable.
 */
export function windowExecutable() {
  const configured = process.env.DSH_MULTI_WINDOW_EXE;
  if (configured !== undefined && configured !== "") return configured;
  return ensureRuntime();
}

/** One Chromium profile per window, so two windows never share a user-data dir. */
export function windowProfile(session) {
  const safe = session.replace(/[^A-Za-z0-9_.-]/gu, "_").slice(0, 64);
  return join(tmpdir(), "dsh-multi-window", safe === "" ? "shell" : safe);
}

export function spawnWindow(executable, url, profile, onExit) {
  mkdirSync(profile, { recursive: true });
  // The Host itself runs under ELECTRON_RUN_AS_NODE=1 (DSH uses one executable
  // for both roles). A child inherits it and would start as Node, fail to load
  // the app and exit silently, so the variable is removed for the sidecar.
  const environment = { ...process.env };
  delete environment.ELECTRON_RUN_AS_NODE;
  const child = spawn(executable, [`--user-data-dir=${profile}`, "--no-sandbox", url], {
    detached: true,
    stdio: "ignore",
    windowsHide: false,
    env: environment,
  });
  if (typeof onExit === "function") child.on("exit", onExit);
  child.unref();
  return child.pid;
}

/**
 * Resolve the authenticated entry URL for the Host's Web server.
 *
 * Older DSH builds exposed `connection.authenticatedUrl(origin)` directly.
 * DSH 0.3+ splits authentication into providers (such as
 * `@deepseek-ai/dsh-host-authentication-token`) that contribute entry URLs
 * through the `webserver/entry-url` Cordis event.
 */
export function resolveAuthenticatedUrl(ctx, webServer, connection) {
  const origin = webServer.getOrigin();
  if (typeof connection?.authenticatedUrl === "function") {
    return connection.authenticatedUrl(origin);
  }
  const entries = [];
  if (typeof ctx?.emit === "function") {
    ctx.emit(webServer, "webserver/entry-url", origin, entries);
  }
  const root = new URL(origin);
  const tokenEntry = entries.find((candidate) => {
    if (typeof candidate?.url !== "string") return false;
    try {
      const parsed = new URL(candidate.url);
      return (
        parsed.origin === root.origin &&
        parsed.pathname === root.pathname &&
        parsed.searchParams.getAll("token").length === 1 &&
        Boolean(parsed.searchParams.get("token"))
      );
    } catch {
      return false;
    }
  });
  if (tokenEntry !== undefined) return tokenEntry.url;
  const openEntry = entries.find(
    (candidate) => candidate?.open && typeof candidate.url === "string" && candidate.url !== "",
  );
  if (openEntry !== undefined) return openEntry.url;
  if (typeof entries[0]?.url === "string" && entries[0].url !== "") return entries[0].url;
  return origin;
}

export function sanitizeStorageSeed(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const storage = {};
  let count = 0;
  let totalBytes = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (count >= MAX_SEED_ENTRIES) break;
    if (typeof key !== "string" || typeof value !== "string") continue;
    if (EXCLUDED_STORAGE_KEYS.has(key)) continue;
    const entryBytes = Buffer.byteLength(key, "utf8") + Buffer.byteLength(value, "utf8");
    if (totalBytes + entryBytes > MAX_SEED_BYTES) continue;
    storage[key] = value;
    count += 1;
    totalBytes += entryBytes;
  }
  return count > 0 ? storage : undefined;
}

export function writeWindowSeed(profile, storage) {
  const sanitized = sanitizeStorageSeed(storage);
  if (sanitized === undefined) return false;
  mkdirSync(profile, { recursive: true });
  const payload = {
    storage: sanitized,
    removeKeys: [...EXCLUDED_STORAGE_KEYS],
    updatedAt: Date.now(),
  };
  writeFileSync(join(profile, SEED_FILENAME), JSON.stringify(payload), "utf8");
  return true;
}

export async function openWindowResponse(ctx, request) {
  const url = new URL(request.url);
  let body;
  if (request.method === "POST") {
    try {
      const text = await request.text();
      if (text.trim() !== "") body = JSON.parse(text);
    } catch {
      return Response.json({ error: "invalid JSON request body" }, { status: 400 });
    }
    if (body !== undefined && (body === null || typeof body !== "object" || Array.isArray(body))) {
      return Response.json({ error: "request body must be a JSON object" }, { status: 400 });
    }
  }

  const sessions = url.searchParams.getAll("session");
  if (sessions.length > 1 || sessions[0] === "") {
    return Response.json({ error: "session must appear at most once" }, { status: 400 });
  }
  const titles = url.searchParams.getAll("title");
  if (titles.length > 1) return Response.json({ error: "title must appear once" }, { status: 400 });

  let session = sessions[0];
  if (body !== undefined && body.session !== undefined) {
    if (typeof body.session !== "string" || body.session === "") {
      return Response.json({ error: "session must be a non-empty string" }, { status: 400 });
    }
    session = body.session;
  }

  let title = titles[0];
  if (body !== undefined && body.title !== undefined) {
    if (typeof body.title !== "string") {
      return Response.json({ error: "title must be a string" }, { status: 400 });
    }
    title = body.title;
  }

  const storage = body?.storage;

  const webServer = ctx.get("webServer");
  const connection = ctx.get("connection");
  if (webServer === undefined || connection === undefined) {
    return Response.json({ error: "the Web host is unavailable" }, { status: 503 });
  }

  let executable;
  try {
    executable = windowExecutable();
  } catch (error) {
    return Response.json(
      { error: `the window runtime is unavailable: ${error.message}`, hint: error.hint ?? "see the plugin README" },
      { status: 503 },
    );
  }
  if (!existsSync(executable)) {
    return Response.json(
      { error: `the window executable is missing: ${executable}`, hint: "clear DSH_MULTI_WINDOW_EXE or reinstall the plugin" },
      { status: 503 },
    );
  }

  let target;
  try {
    target = new URL(resolveAuthenticatedUrl(ctx, webServer, connection));
  } catch (error) {
    return Response.json({ error: `cannot resolve authenticated URL: ${String(error)}` }, { status: 503 });
  }
  if (session !== undefined) {
    const anchor = new URLSearchParams({ "dsh-window": session });
    if (title !== undefined && title !== "") anchor.set("title", title);
    target.hash = anchor.toString();
  }

  const profile = windowProfile(session ?? "default");
  let pid;
  let focused = false;
  try {
    const known = session === undefined ? undefined : running.get(session);
    if (known !== undefined && alive(known)) {
      // The existing window keeps the record; this spawn only forwards focus, so
      // it gets no exit handler that could clear the live Session's entry.
      spawnWindow(executable, target.href, profile);
      focused = true;
      pid = known;
    } else {
      if (storage !== undefined) {
        try {
          writeWindowSeed(profile, storage);
        } catch {
          // Carrying over settings is best-effort and must not block opening the window.
        }
      }
      let started;
      const onExit =
        session === undefined
          ? undefined
          : () => {
              // Only clear this attempt: a Session may already have a newer window
              // and a late exit event must not delete that record.
              if (running.get(session) === started) running.delete(session);
            };
      started = spawnWindow(executable, target.href, profile, onExit);
      pid = started;
      if (session !== undefined && pid !== undefined) running.set(session, pid);
    }
  } catch (error) {
    return Response.json({ error: `cannot start the window: ${String(error)}` }, { status: 500 });
  }
  return Response.json({ url: target.href, session, pid, focused });
}

export function apply(ctx) {
  ctx.effect(
    () =>
      ctx.connection.fetch.register({
        path: OPEN_PATH,
        methods: ["GET", "POST"],
        requestBody: "buffered",
        fetch: (request) => openWindowResponse(ctx, request),
      }),
    "multi-window: open route",
  );
}
