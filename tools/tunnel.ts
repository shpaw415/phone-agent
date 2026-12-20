#!/usr/bin/env bun
/**
 * phone-agent — `ob-plugin-phone-agent-tunnel`
 * Self-healing public endpoint for the telephony webhooks.
 *
 * The phone provider (Twilio/SignalWire) must reach this desktop from the
 * internet. Two public paths, managed in this order:
 *
 *  1. PREFERRED — the dashboard's built-in public endpoint
 *     (`dashboard.pages.public`, e.g. https://host/hooks/<uid>/phone-agent).
 *     Stable URL, wakes the idle page server on every hit, no extra tool.
 *     When the endpoint is secured, the secret rides the webhook URLs as
 *     ?secret= (providers cannot send headers). The supervisor verifies it
 *     by fetching /api/status and requiring THIS plugin's id in the answer.
 *  2. FALLBACK — a managed cloudflared quick tunnel, for instances whose
 *     endpoint is unreachable from the public internet. Quick-tunnel URLs
 *     change on every (re)start; after each change the supervisor re-wires
 *     `public_base` (via `ob-plugin settings`) and the Twilio number
 *     webhooks (VoiceUrl + StatusCallback) through the REST API, with
 *     credentials read at runtime from the plugin config file — they are
 *     never printed, logged or stored in the state file.
 * A direct tunnel cannot wake an idle-stopped page server, so in tunnel
 * mode the supervisor also probes the port and revives the server with
 * `ob-plugin restart`.
 *
 * A manual public_base (neither a /hooks URL nor trycloudflare) wins: the
 * supervisor stands down (mode "manual") and never touches anything.
 *
 * Modes:
 *   run [--port N]   supervisor loop (spawned detached by the page server)
 *   status           print the tunnel state as JSON (secrets redacted)
 *   rewire           run one detect + wire pass now, then exit
 *   stop             stop the supervisor and kill the managed tunnel
 *
 * State: ~/.open-bot/pages-data/<id>/tunnel.json — webhook URLs may embed
 * the endpoint secret (desktop-local file); credentials never do.
 */
import { existsSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const RAW_ID = process.env.OPEN_BOT_PLUGIN_ID || "";
const ID = RAW_ID && RAW_ID !== "server" ? RAW_ID : "phone-agent";
const CFG_FILE = join(homedir(), ".config", "open-bot", `plugin-${ID}.json`);
const DATA_DIR = join(homedir(), ".open-bot", "pages-data", ID);
const STATE_FILE = join(DATA_DIR, "tunnel.json");
const CF_LOG = join(DATA_DIR, "tunnel-cloudflared.log");
const TICK_SEC = 10;
const CONFIG_GONE_GRACE_MS = 10 * 60 * 1000;

type TunnelState = {
  mode: "endpoint" | "tunnel" | "manual" | "off";
  url?: string;
  since?: string;
  port?: number;
  cloudflaredPid?: number;
  supervisorPid?: number;
  supervisorSince?: string;
  wiring?: {
    provider: string;
    at?: string;
    voiceUrl?: string;
    statusUrl?: string;
    numberTail?: string;
    ok?: boolean;
    skipped?: string;
    error?: string;
  };
  note?: string;
  updatedAt: string;
};

type Cfg = { settings?: Record<string, string>; vault?: Record<string, string> };

function log(...a: unknown[]) {
  console.log(`[phone-agent-tunnel]`, ...a);
}

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

function loadState(): TunnelState {
  const s = readJson<TunnelState>(STATE_FILE, { mode: "endpoint", updatedAt: new Date().toISOString() });
  // Migrate pre-beta-7 mode names.
  if ((s.mode as string) === "auto") s.mode = "tunnel";
  return s;
}

function saveState(patch: Partial<TunnelState>) {
  const next = { ...loadState(), ...patch, updatedAt: new Date().toISOString() };
  try {
    require("node:fs").mkdirSync(DATA_DIR, { recursive: true });
    require("node:fs").writeFileSync(STATE_FILE, JSON.stringify(next, null, 1));
  } catch {}
  return next;
}

function loadCfg(): Cfg {
  try {
    return JSON.parse(readFileSync(CFG_FILE, "utf8")) as Cfg;
  } catch {
    return {};
  }
}

const clean = (v: unknown) => String(v ?? "").replace(/\s+/g, "");

/** Active telephony credentials for the configured phone_provider. */
function telOf(cfg: Cfg) {
  const s = cfg.settings ?? {};
  const v = cfg.vault ?? {};
  const provider = (s.phone_provider || "twilio").trim() === "signalwire" ? "signalwire" : "twilio";
  if (provider === "signalwire") {
    const space = (s.signalwire_space || "").trim().replace(/^https?:\/\//i, "").replace(/\.signalwire\.com.*$/i, "").replace(/\/+$/, "");
    return {
      provider,
      sid: clean(s.signalwire_project) || clean(v["phone-agent-signalwire-project"]),
      token: clean(s.signalwire_token) || clean(v["phone-agent-signalwire-token"]),
      phone: (clean(s.signalwire_phone) || clean(v["phone-agent-signalwire-phone"])).replace(/\s+/g, ""),
      base: (s.signalwire_base || (space ? `https://${space}.signalwire.com/api/laml` : "")).trim().replace(/\/+$/, ""),
    };
  }
  return {
    provider,
    sid: clean(s.twilio_account_sid) || clean(v["phone-agent-twilio-sid"]),
    token: clean(s.twilio_auth_token) || clean(v["phone-agent-twilio-token"]),
    phone: (clean(s.twilio_phone) || clean(v["phone-agent-twilio-phone"])).replace(/\s+/g, ""),
    base: (s.twilio_base || "https://api.twilio.com").trim().replace(/\/+$/, ""),
  };
}

/* ---------------- process helpers ---------------- */

function pidAlive(pid?: number): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function cmdlineOf(pid: number): string {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
  } catch {
    return "";
  }
}

function isOurSupervisor(pid?: number): boolean {
  if (!pidAlive(pid)) return false;
  const cl = cmdlineOf(pid as number);
  return cl.includes(`${ID}-tunnel`) || cl.includes(`${ID}/tools/tunnel.ts`) || cl.includes(`phone-agent/tools/tunnel.ts`);
}

function isManagedCloudflared(pid?: number, port?: number): boolean {
  if (!pidAlive(pid)) return false;
  const cl = cmdlineOf(pid as number);
  return cl.includes("cloudflared") && (!port || cl.includes(`127.0.0.1:${port}`));
}

function killPid(pid?: number) {
  if (!pidAlive(pid)) return;
  try {
    process.kill(pid as number, "TERM");
  } catch {}
}

/** Every cloudflared process proxying OUR page-server port (tracked or not). */
function ourCloudflaredPids(port?: number): number[] {
  const out: number[] = [];
  try {
    for (const f of require("node:fs").readdirSync("/proc")) {
      if (!/^\d+$/.test(f)) continue;
      const pid = Number(f);
      if (pid === process.pid) continue;
      const cl = cmdlineOf(pid);
      if (cl.includes("cloudflared") && cl.includes("tunnel") && cl.includes("--url") && (!port || cl.includes(`127.0.0.1:${port}`)))
        out.push(pid);
    }
  } catch {}
  return out;
}

function killAllCloudflared(port?: number) {
  for (const pid of ourCloudflaredPids(port)) killPid(pid);
}

/** TERM, then make sure it is really gone (KILL fallback). */
async function killForGood(pid?: number) {
  if (!pidAlive(pid)) return;
  killPid(pid);
  for (let i = 0; i < 6 && pidAlive(pid); i++) await new Promise((r) => setTimeout(r, 500));
  if (pidAlive(pid)) {
    try {
      process.kill(pid as number, "SIGKILL");
    } catch {}
  }
}

/* ---------------- page server probe / wake ---------------- */

/** True only when the port answers AND identifies as THIS plugin (a bare 200
 *  from another plugin's server — healthz "ok" — must never count). The
 *  server gates /api/* behind the page token; we inherit it from the parent
 *  server process env. */
async function probePort(port: number): Promise<boolean> {
  try {
    const headers: Record<string, string> = {};
    const tk = (process.env.OPEN_BOT_PAGE_TOKEN || "").trim();
    if (tk && tk !== "dev-preview") headers["x-open-bot-page-token"] = tk;
    const res = await fetch(`http://127.0.0.1:${port}/api/status`, { headers, signal: AbortSignal.timeout(2500) });
    if (!res.ok) return false;
    const j: any = await res.json();
    return Boolean(j) && j.plugin === ID;
  } catch {
    return false;
  }
}

function portFromCli(): number | null {
  try {
    const r = Bun.spawnSync(["ob-plugin", "page", ID], { stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) return null;
    const j = JSON.parse(new TextDecoder().decode(r.stdout));
    return j?.running && j?.port ? Number(j.port) : null;
  } catch {
    return null;
  }
}

/* ---------------- built-in public endpoint (preferred path) ---------------- */

type EndpointInfo = { base: string; secured: boolean; secret: string };

const INTERNAL_HOSTS = /^(localhost|127\.|0\.0\.0\.0|\[::1\]|open-bot([:/]|$)|host\.docker\.internal|10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/i;

function isInternalUrl(u: URL): boolean {
  const h = u.hostname;
  return !h.includes(".") || INTERNAL_HOSTS.test(h);
}

/** Build the shareable public endpoint base from `ob-plugin endpoint`. When
 *  the CLI only reports the internal control URL, compose the public form
 *  with the `endpoint_origin` setting (e.g. https://open-bot.example.com). */
function candidateEndpoint(): EndpointInfo | null {
  try {
    const r = Bun.spawnSync(["ob-plugin", "endpoint", ID], { stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) return null;
    const j = JSON.parse(new TextDecoder().decode(r.stdout));
    if (!j?.enabled || !j?.url) return null;
    const u = new URL(j.url);
    let base: string;
    if (isInternalUrl(u)) {
      const origin = (loadCfg().settings?.endpoint_origin || "").trim().replace(/\/+$/, "");
      if (!origin || !/^https?:\/\//i.test(origin)) return null;
      base = origin + u.pathname.replace(/\/+$/, "");
    } else {
      base = u.origin + u.pathname.replace(/\/+$/, "");
    }
    return { base, secured: Boolean(j.secured), secret: String(j.secret || "") };
  } catch {
    return null;
  }
}

/** True only when the public endpoint answers AND identifies as THIS plugin. */
async function verifyEndpoint(ep: EndpointInfo): Promise<boolean> {
  try {
    const q = ep.secured && ep.secret ? `?secret=${encodeURIComponent(ep.secret)}` : "";
    const res = await fetch(`${ep.base}/api/status${q}`, { signal: AbortSignal.timeout(12_000) });
    if (!res.ok) return false;
    const j: any = await res.json();
    return Boolean(j) && j.plugin === ID;
  } catch {
    return false;
  }
}

let lastWakeAt = 0;
async function ensurePageServer(port: number, misses: number): Promise<{ port: number; up: boolean }> {
  if (await probePort(port)) return { port, up: true };
  if (misses < 2) return { port, up: false };
  // Wake through the control plane — a direct tunnel cannot boot the server.
  const now = Date.now();
  if (now - lastWakeAt > 45_000) {
    lastWakeAt = now;
    log("page server not answering on", port, "— waking via ob-plugin restart");
    try {
      Bun.spawnSync(["ob-plugin", "restart", ID], { stdout: "ignore", stderr: "ignore", timeout: 60_000 });
    } catch {}
  }
  const cliPort = portFromCli();
  if (cliPort && (await probePort(cliPort))) return { port: cliPort, up: true };
  return { port: cliPort || port, up: false };
}

/* ---------------- cloudflared ---------------- */

function cloudflaredBin(): string | null {
  return Bun.which("cloudflared");
}

function spawnCloudflared(port: number): number | null {
  const bin = cloudflaredBin();
  if (!bin) return null;
  try {
    require("node:fs").mkdirSync(DATA_DIR, { recursive: true });
    // Fresh log per spawn: any trycloudflare URL in it belongs to this child.
    const fd = openSync(CF_LOG, "w");
    const proc = Bun.spawn(
      ["setsid", bin, "tunnel", "--url", `http://127.0.0.1:${port}`, "--no-autoupdate"],
      { stdin: "ignore", stdout: fd, stderr: fd },
    );
    return proc.pid;
  } catch (e) {
    log("cloudflared spawn failed:", String(e).slice(0, 120));
    return null;
  }
}

function urlFromLog(): string | null {
  try {
    const text = readFileSync(CF_LOG, "utf8");
    const all = text.match(/https:\/\/[a-z0-9][a-z0-9-]*\.trycloudflare\.com/gi);
    return all ? all[all.length - 1] : null;
  } catch {
    return null;
  }
}

/* ---------------- wiring ---------------- */

async function obSetting(key: string, value: string): Promise<boolean> {
  try {
    const r = Bun.spawnSync(["ob-plugin", "settings", ID, `${key}=${value}`], { stdout: "pipe", stderr: "pipe" });
    return r.exitCode === 0;
  } catch {
    return false;
  }
}

const digits = (s: string) => s.replace(/\D+/g, "");

/** Re-wire the ACTIVE provider number to the fresh public URL. Twilio only —
 *  SignalWire numbers are wired in its console (the Settings tab shows the
 *  URLs); public_base still gets updated for both. `secret` (endpoint auth)
 *  rides the query — providers cannot send headers. */
async function wireProvider(url: string, secret = ""): Promise<TunnelState["wiring"]> {
  const tel = telOf(loadCfg());
  const q = secret ? `?secret=${encodeURIComponent(secret)}` : "";
  const voiceUrl = `${url}/${tel.provider}/voice${q}`;
  const statusUrl = `${url}/${tel.provider}/status${q}`;
  const base: TunnelState["wiring"] = { provider: tel.provider, at: new Date().toISOString(), voiceUrl, statusUrl };
  log("wiring", tel.provider, "→", url.split("?")[0] + "/" + tel.provider + "/voice");
  if (tel.provider !== "twilio") return { ...base, skipped: "signalwire-wiring-is-manual" };
  if (!tel.sid || !tel.token) return { ...base, skipped: "no-twilio-credentials" };
  if (!/^\+[1-9]\d{7,14}$/.test(tel.phone)) return { ...base, skipped: "no-valid-twilio-number" };
  try {
    const auth = "Basic " + Buffer.from(`${tel.sid}:${tel.token}`).toString("base64");
    const listUrl = `${tel.base}/2010-04-01/Accounts/${tel.sid}/IncomingPhoneNumbers.json?PhoneNumber=${encodeURIComponent(tel.phone)}&PageSize=50`;
    const res = await fetch(listUrl, { headers: { Authorization: auth }, signal: AbortSignal.timeout(20_000) });
    const text = await res.text();
    let j: any;
    try {
      j = JSON.parse(text);
    } catch {
      return { ...base, error: `provider list HTTP ${res.status}` };
    }
    const nums: any[] = j?.incoming_phone_numbers ?? [];
    const num = nums.find((n) => digits(String(n.phone_number || "")) === digits(tel.phone));
    if (!num?.sid) return { ...base, error: "number not found on the account" };
    const upd = await fetch(`${tel.base}/2010-04-01/Accounts/${tel.sid}/IncomingPhoneNumbers/${num.sid}.json`, {
      method: "POST",
      headers: { Authorization: auth, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        VoiceUrl: voiceUrl,
        VoiceMethod: "POST",
        StatusCallback: statusUrl,
        StatusCallbackMethod: "POST",
      }).toString(),
      signal: AbortSignal.timeout(20_000),
    });
    const upText = await upd.text();
    if (upd.status < 200 || upd.status >= 300) {
      let msg = `HTTP ${upd.status}`;
      try {
        msg = JSON.parse(upText)?.message || msg;
      } catch {}
      return { ...base, numberTail: num.sid.slice(-4), error: msg.slice(0, 200) };
    }
    log("wired", tel.provider, "number …" + tel.phone.slice(-4));
    return { ...base, numberTail: num.sid.slice(-4), ok: true };
  } catch (e) {
    return { ...base, error: String(e).slice(0, 200) };
  }
}

/** One detection + wiring pass. Returns the pass result. */
async function wirePass(preferredPort: number): Promise<{ port: number; up: boolean; url?: string }> {
  const st = loadState();
  let port = st.port ?? preferredPort;
  let misses = 0;
  while (!(await probePort(port)) && misses < 6) misses++;
  const srv = await ensurePageServer(port, misses);
  port = srv.port;
  if (!srv.up) {
    log("page server unreachable — tunnel kept, wiring postponed");
    return { port, up: false };
  }

  // Tunnel child: adopt a healthy managed one, else (re)spawn on this port.
  // Reap strays first: any cloudflared on our port that is not the tracked
  // child would double-tunnel and burn quota.
  for (const stray of ourCloudflaredPids(port)) {
    if (stray !== st.cloudflaredPid) await killForGood(stray);
  }
  let cfPid = st.cloudflaredPid;
  if (!isManagedCloudflared(cfPid, port)) {
    await killForGood(cfPid);
    cfPid = spawnCloudflared(port);
    if (!cfPid) {
      if (!cloudflaredBin()) saveState({ note: "cloudflared binary not found — install it (see CONFIG.md)" });
      log("cloudflared not available");
      return { port, up: true };
    }
    saveState({ cloudflaredPid: cfPid, port, note: undefined });
  }

  // Wait for the URL (fresh log per spawn — anything found is from this child).
  let url = urlFromLog();
  for (let i = 0; !url && i < 30; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    if (!pidAlive(cfPid)) {
      log("cloudflared exited early (network down?) — will retry");
      return { port, up: true };
    }
    url = urlFromLog();
  }
  if (!url) return { port, up: true };

  const cfg = loadCfg();
  const set = cfg.settings ?? {};
  const current = (set.public_base || "").trim().replace(/\/+$/, "");
  if (url === st.url && url === current) return { port, up: true, url };

  log("tunnel URL", st.url ? "changed" : "acquired", "→", url);
  saveState({ url, since: st.url === url ? st.since : new Date().toISOString() });
  if (!(await obSetting("public_base", url))) {
    log("could not persist public_base — retrying next pass");
    return { port, up: true, url };
  }
  const wiring = await wireProvider(url);
  saveState({ wiring });
  return { port, up: true, url };
}

/* ---------------- modes ---------------- */

function mode() {
  const argv = process.argv.slice(2);
  const m = argv[0] || "";
  const portFlag = (() => {
    const i = argv.indexOf("--port");
    return i >= 0 ? Number(argv[i + 1]) : NaN;
  })();
  return { m, portFlag };
}

/** One supervision pass in auto/tunnel mode: prefer the built-in public
 *  endpoint (stable URL, wakes the server itself), fall back to the managed
 *  quick tunnel when the endpoint is not reachable from the public internet. */
async function autoPass(preferredPort: number) {
  const set = loadCfg().settings ?? {};
  const pm = (set.public_mode || "auto").trim();
  let s = loadState();

  // ---- preferred: built-in public endpoint ----
  const ep = pm === "auto" ? candidateEndpoint() : null;
  let epOk = false;
  if (ep) {
    epOk = await verifyEndpoint(ep);
    epOkStreak = epOk ? epOkStreak + 1 : 0;
  } else {
    epOkStreak = 0;
  }
  if (ep && epOk && epOkStreak >= (s.mode === "endpoint" ? 1 : 2)) {
    epFailStreak = 0;
    if (s.mode !== "endpoint" || s.url !== ep.base) {
      for (const p of ourCloudflaredPids(s.port)) await killForGood(p);
      log("public endpoint verified — using", ep.base);
      saveState({
        mode: "endpoint",
        url: ep.base,
        since: new Date().toISOString(),
        cloudflaredPid: undefined,
        note: undefined,
      });
      if ((loadCfg().settings?.public_base || "").trim().replace(/\/+$/, "") !== ep.base) {
        if (!(await obSetting("public_base", ep.base))) log("could not persist public_base — retrying next pass");
      }
      const w = await wireProvider(ep.base, ep.secured ? ep.secret : "");
      saveState({ wiring: w });
    } else {
      // Steady state: re-wire only when missing/errored, and reap any stray
      // cloudflared left over from a tunnel episode.
      const strays = ourCloudflaredPids(s.port);
      for (const p of strays) await killForGood(p);
      if (!s.wiring || (!s.wiring.ok && !s.wiring.skipped)) {
        const w = await wireProvider(ep.base, ep.secured ? ep.secret : "");
        saveState({ wiring: w });
      }
    }
    return;
  }

  // ---- fallback: managed quick tunnel ----
  if (s.mode === "endpoint") {
    epFailStreak++;
    if (epFailStreak < 2) return; // tolerate one failed probe before flapping
    log("public endpoint no longer reachable — falling back to the quick tunnel");
    s = saveState({ mode: "tunnel", note: "endpoint unreachable — quick tunnel active", wiring: undefined });
  } else if (s.mode !== "tunnel") {
    s = saveState({ mode: "tunnel", note: undefined });
  }
  await wirePass(preferredPort);
}

let epOkStreak = 0;
let epFailStreak = 0;

async function cmdRun(preferredPort: number) {
  const st = loadState();
  if (isOurSupervisor(st.supervisorPid)) process.exit(0); // one supervisor only
  saveState({ supervisorPid: process.pid, supervisorSince: new Date().toISOString(), note: undefined });
  const stop = () => {
    const s = loadState();
    if (s.supervisorPid === process.pid) {
      for (const p of ourCloudflaredPids(s.port)) killPid(p);
      saveState({ supervisorPid: undefined });
    }
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  log("supervisor started (pid", process.pid + ")");

  let cfgMissingSince = 0;
  for (let tick = 0; ; tick++) {
    // Superseded? A newer supervisor owns the state file — leave quietly
    // (signal delivery is not reliable enough across runtimes to depend on).
    if (loadState().supervisorPid !== process.pid) {
      log("superseded — exiting");
      process.exit(0);
    }
    try {
      if (!existsSync(CFG_FILE)) {
        if (!cfgMissingSince) cfgMissingSince = Date.now();
        if (Date.now() - cfgMissingSince > CONFIG_GONE_GRACE_MS) {
          log("config gone for 10 min — plugin disabled? stopping");
          stop();
        }
      } else {
        cfgMissingSince = 0;
        const set = loadCfg().settings ?? {};
        const pm = (set.public_mode || "auto").trim();
        const pb = (set.public_base || "").trim().replace(/\/+$/, "");
        const manual = Boolean(pb) && !/\/hooks\//.test(pb) && !/trycloudflare\.com/i.test(pb);
        const s = loadState();
        if (pm === "off") {
          if (s.mode !== "off") {
            killAllCloudflared(s.port);
            saveState({ mode: "off", cloudflaredPid: undefined, url: undefined, wiring: undefined, note: undefined });
            log("public_mode off — nothing managed");
          }
        } else if (manual) {
          if (s.mode !== "manual" || s.url !== pb) {
            killAllCloudflared(s.port);
            log("manual public_base in place — supervisor standing down");
            saveState({ mode: "manual", url: pb, cloudflaredPid: undefined, wiring: undefined, note: undefined });
          }
        } else {
          await autoPass(preferredPort);
        }
      }
    } catch (e) {
      log("pass error:", String(e).slice(0, 160));
    }
    await new Promise((r) => setTimeout(r, TICK_SEC * 1000));
  }
}

function cmdStatus() {
  const st = loadState();
  const cfg = loadCfg();
  const set = cfg.settings ?? {};
  const out = {
    plugin: ID,
    mode: st.mode ?? "endpoint",
    url: st.url ?? null,
    publicBase: (set.public_base || "").trim() || null,
    publicMode: (set.public_mode || "auto").trim(),
    endpointOrigin: (set.endpoint_origin || "").trim() || null,
    supervisor: { running: isOurSupervisor(st.supervisorPid), pid: st.supervisorPid ?? null },
    cloudflared: {
      running: ourCloudflaredPids(st.port).length > 0,
      pid: st.cloudflaredPid ?? null,
      binary: Boolean(cloudflaredBin()),
    },
    pageServer: { port: st.port ?? null },
    wiring: st.wiring
      ? {
          ...st.wiring,
          voiceUrl: st.wiring.voiceUrl ? st.wiring.voiceUrl.split("?")[0] : undefined,
          statusUrl: st.wiring.statusUrl ? st.wiring.statusUrl.split("?")[0] : undefined,
        }
      : null,
    note: st.note ?? null,
    updatedAt: st.updatedAt,
  };
  console.log(JSON.stringify(out, null, 1));
}

/** State copy safe to print: wiring URLs carry the endpoint '?secret='
 *  credential — strip the queries exactly like cmdStatus does. */
function printableState() {
  const s = loadState();
  if (s.wiring) {
    s.wiring = {
      ...s.wiring,
      voiceUrl: s.wiring.voiceUrl ? s.wiring.voiceUrl.split("?")[0] : undefined,
      statusUrl: s.wiring.statusUrl ? s.wiring.statusUrl.split("?")[0] : undefined,
    };
  }
  return s;
}

async function cmdRewire(preferredPort: number) {
  saveState({ wiring: undefined }); // forced pass: re-wire even if last one was ok
  await autoPass(preferredPort);
  console.log(JSON.stringify({ ok: true, state: printableState() }, null, 1));
}

async function cmdStop() {
  const st = loadState();
  killAllCloudflared(st.port);
  if (st.supervisorPid !== process.pid) await killForGood(st.supervisorPid);
  saveState({ supervisorPid: undefined, cloudflaredPid: undefined, mode: "off", url: undefined, wiring: undefined });
  log("stopped");
}

const { m, portFlag } = mode();
const preferred = Number.isFinite(portFlag) && portFlag > 0 ? portFlag : 4740;
if (m === "status") cmdStatus();
else if (m === "stop") cmdStop();
else if (m === "rewire") await cmdRewire(preferred);
else if (m === "run") await cmdRun(preferred);
else {
  console.log(JSON.stringify({ ok: false, error: "usage", hint: "run [--port N] | status | rewire [--port N] | stop" }, null, 1));
  process.exit(1);
}
