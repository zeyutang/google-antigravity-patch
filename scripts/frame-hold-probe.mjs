// Shows the frame hold at work in a real VS Code workbench, out of sight: VS
// Code for the Web, served from the installed VS Code's own build by its CLI
// (code-tunnel serve-web), runs in chrome-headless-shell with a scratch
// extension (frame-hold-probe-extension.cjs) whose webview copies
// Antigravity's page around a stand-in for its chat. In each side bar the
// probe switches away from that webview and back, without the hold and with
// it, and reads what the stand-in was told (its viewport sizes) and what the
// screen showed (a screencast). It checks that with the hold the chat keeps
// its size through every switch and comes back sooner, and that a real
// resize still reaches it, and reports what VS Code does to the hidden page.
// macOS only, as written. The first run of a VS Code version downloads its
// server, about 700 MB, which goes with the run folder unless PROBE_CLI_DIR
// keeps it.
//
//   npm run probe                       the newest install under ~/.vscode/extensions
//   npm run probe -- <install folder>   any other
//
// Options: --relayout=<ms> (what the stand-in spends on a resize, 300 by
// default, and under 100 the times to come back are reported, not compared),
// --rounds=<n> (switches per side bar and mode, 3), --scale=<n> (device
// scale factor, 2), and --keep (keep the run folder, with logs and frames).
// Environment: PROBE_SHELL (a chrome-headless-shell binary, by default the
// newest under ~/.cache/puppeteer), PROBE_VSCODE (the VS Code app, by default
// /Applications/Visual Studio Code.app), and PROBE_CLI_DIR (a folder to keep
// the downloaded server in between runs).

import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const { findInstalls } = require("../out/antigravity.js");
const { FRAME_TAG, setFrameHold } = require("../out/frameHold.js");

const WIDTH = 1400;
const HEIGHT = 860;
const SWITCH_MS = 1500; // between switches: the stand-in's relayout and then some
const LIMIT_MS = 15 * 60_000;
const COLLAPSED = (size) => {
  const [w, h] = size.split("x").map(Number);
  return Math.abs(w - 300) <= 1 && Math.abs(h - 150) <= 1;
};
// The stand-in's background, which nothing else on screen has.
const CHAT_RGB = [0x12, 0x34, 0x56];

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? Number(hit.split("=")[1]) : fallback;
};
const relayout = option("relayout", 300);
const rounds = option("rounds", 3);
const scale = option("scale", 2);
const keep = args.includes("--keep");
const sourceArg = args.find((a) => !a.startsWith("--"));

let failures = 0;
function check(ok, what) {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures++;
}
const info = (what) => console.log(`     ${what}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const median = (xs) => {
  const s = xs.filter((x) => x !== undefined).sort((a, b) => a - b);
  return s.length ? s[Math.floor((s.length - 1) / 2)] : undefined;
};

class Setup extends Error {}

// ---- What the probe runs against

function newestShell() {
  if (process.env.PROBE_SHELL) return process.env.PROBE_SHELL;
  const root = path.join(
    os.homedir(),
    ".cache/puppeteer/chrome-headless-shell",
  );
  const parts = (v) =>
    v
      .replace(/^[^-]*-/, "")
      .split(".")
      .map(Number);
  const versions = (fs.existsSync(root) ? fs.readdirSync(root) : []).sort(
    (a, b) => {
      const [pa, pb] = [parts(a), parts(b)];
      for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pb[i] ?? 0) - (pa[i] ?? 0);
      }
      return 0;
    },
  );
  for (const version of versions) {
    for (const platform of ["mac-arm64", "mac-x64"]) {
      const bin = path.join(
        root,
        version,
        `chrome-headless-shell-${platform}`,
        "chrome-headless-shell",
      );
      if (fs.existsSync(bin)) return bin;
    }
  }
  throw new Setup(
    `no chrome-headless-shell under ${root}: install one there or set PROBE_SHELL`,
  );
}

function vscodeBuild() {
  const app =
    process.env.PROBE_VSCODE ?? "/Applications/Visual Studio Code.app";
  const resources = path.join(app, "Contents", "Resources", "app");
  const tunnel = path.join(resources, "bin", "code-tunnel");
  if (!fs.existsSync(tunnel)) {
    throw new Setup(`no VS Code CLI at ${tunnel}: set PROBE_VSCODE to the app`);
  }
  const product = JSON.parse(
    fs.readFileSync(path.join(resources, "product.json"), "utf8"),
  );
  const { version } = JSON.parse(
    fs.readFileSync(path.join(resources, "package.json"), "utf8"),
  );
  return { tunnel, commit: product.commit, version };
}

// The chat frame's tag as the install's host code writes it, from its id to
// its closing tag, with __SRC__ in place of the substitution in its src.
function frameTag(dir) {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(dir, "package.json"), "utf8"),
  );
  const js = setFrameHold(
    fs.readFileSync(path.join(dir, manifest.main ?? "extension.js"), "latin1"),
    false,
  );
  const at = js.indexOf(FRAME_TAG);
  const end = js.indexOf("</iframe>", at);
  if (at < 0 || end < 0) throw new Setup(`no chat frame in ${dir}`);
  const tag = js
    .slice(at, end + "</iframe>".length)
    .replace(/src="\$\{[^}]*\}"/, 'src="__SRC__"');
  if (!tag.includes("__SRC__") || tag.includes("${")) {
    throw new Setup(`the chat frame's tag changed shape: ${tag}`);
  }
  return { tag, version: manifest.version };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

// Every process under pid, the pid itself included, collected before any is
// stopped, since a parent that dies hands its children to launchd.
function tree(pid) {
  const children = new Map();
  for (const line of execFileSync("ps", ["-A", "-o", "pid=,ppid="], {
    encoding: "utf8",
  }).split("\n")) {
    const [child, parent] = line.trim().split(/\s+/).map(Number);
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(child);
  }
  const out = [];
  const walk = (p) => {
    out.push(p);
    for (const c of children.get(p) ?? []) walk(c);
  };
  walk(pid);
  return out;
}
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function stopTree(pids) {
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // gone already
    }
  }
  for (let i = 0; i < 50 && pids.some(alive); i++) await sleep(100);
  for (const pid of pids.filter(alive)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // gone already
    }
  }
}

// ---- The screen

function decodePng(buf) {
  let pos = 8;
  let width, colorType;
  const data = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    const body = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      colorType = body[9];
      if (body[8] !== 8 || body[12] !== 0) throw new Error("unexpected PNG");
    } else if (type === "IDAT") data.push(body);
    pos += 12 + len;
  }
  const bpp = colorType === 6 ? 4 : 3;
  const raw = zlib.inflateSync(Buffer.concat(data));
  const stride = width * bpp;
  const rows = raw.length / (stride + 1);
  const px = Buffer.alloc(rows * stride);
  for (let y = 0; y < rows; y++) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const v = raw[y * (stride + 1) + 1 + x];
      const a = x >= bpp ? px[y * stride + x - bpp] : 0;
      const b = y > 0 ? px[(y - 1) * stride + x] : 0;
      const c = x >= bpp && y > 0 ? px[(y - 1) * stride + x - bpp] : 0;
      let add = 0;
      if (filter === 1) add = a;
      else if (filter === 2) add = b;
      else if (filter === 3) add = (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const [pa, pb, pc] = [
          Math.abs(p - a),
          Math.abs(p - b),
          Math.abs(p - c),
        ];
        add = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      px[y * stride + x] = (v + add) & 255;
    }
  }
  return { width, bpp, px };
}

// The share of the view's body that shows the stand-in: all of it once the
// chat is back, a corner of it while a 300 by 150 picture shows.
function chatShare(png, rect) {
  const { width, bpp, px } = decodePng(png);
  let hit = 0;
  let total = 0;
  for (let y = rect.y + 4; y < rect.y + rect.h - 4; y += 4) {
    for (let x = rect.x + 4; x < rect.x + rect.w - 4; x += 4) {
      const i = (Math.round(y) * width + Math.round(x)) * bpp;
      const d =
        Math.abs(px[i] - CHAT_RGB[0]) +
        Math.abs(px[i + 1] - CHAT_RGB[1]) +
        Math.abs(px[i + 2] - CHAT_RGB[2]);
      if (d < 24) hit++;
      total++;
    }
  }
  return total ? hit / total : 0;
}

// ---- The run

const run = fs.mkdtempSync(path.join(os.tmpdir(), "gap-probe-"));
const cliDir = process.env.PROBE_CLI_DIR ?? path.join(run, "cli");
const extDir = path.join(
  run,
  "srv",
  "extensions",
  "probe.frame-hold-probe-0.0.1",
);
const profile = path.join(run, "profile");
let server, browser, ws;
let serverPids = [];
let browserPids = [];

async function cleanup() {
  try {
    ws?.close();
  } catch {
    // closed already
  }
  if (browser) browserPids = tree(browser.pid);
  if (server) serverPids = tree(server.pid);
  await stopTree([...browserPids, ...serverPids]);
  const left = [...browserPids, ...serverPids].filter(alive);
  if (left.length) console.log(`still running: ${left.join(" ")}`);
  if (keep) {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
    console.log(`kept ${run}`);
  } else {
    fs.rmSync(run, { recursive: true, force: true, maxRetries: 5 });
  }
}

let cleaned;
const finish = () => (cleaned ??= cleanup());
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => finish().then(() => process.exit(130)));
}
const limit = setTimeout(() => {
  console.log(`stopped after ${LIMIT_MS / 60_000} minutes`);
  finish().then(() => process.exit(2));
}, LIMIT_MS);

let nextId = 1;
const pending = new Map();
const listeners = new Map();
function cdp(method, params = {}, ms = 30_000) {
  const id = nextId++;
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${method} timed out`));
    }, ms);
    pending.set(id, (msg) => {
      clearTimeout(timer);
      if (msg.error) reject(new Error(`${method}: ${msg.error.message}`));
      else resolve(msg.result);
    });
  });
}

async function get(url, ms = 15_000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(ms) });
  if (!res.ok) throw new Error(`${url}: ${res.status} ${await res.text()}`);
  return res.headers.get("content-type")?.includes("json")
    ? res.json()
    : res.text();
}

async function startServer(build) {
  const port = await freePort();
  fs.mkdirSync(path.join(run, "home"), { recursive: true });
  const log = fs.openSync(path.join(run, "serve-web.log"), "w");
  server = spawn(
    build.tunnel,
    [
      "serve-web",
      ...["--host", "127.0.0.1", "--port", String(port)],
      "--without-connection-token",
      "--accept-server-license-terms",
      "--disable-telemetry",
      ...["--commit-id", build.commit],
      ...["--server-data-dir", path.join(run, "srv")],
      ...["--cli-data-dir", cliDir],
    ],
    {
      cwd: run,
      env: {
        HOME: path.join(run, "home"),
        PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      },
      stdio: ["ignore", log, log],
    },
  );
  const url = `http://127.0.0.1:${port}`;
  let told = false;
  for (const until = Date.now() + 10 * 60_000; Date.now() < until;) {
    if (server.exitCode !== null) throw new Setup("the VS Code server exited");
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (res.status === 200) return url;
      if (res.status === 202 && !told) {
        console.log(`downloading the VS Code server into ${cliDir}`);
        told = true;
      }
    } catch {
      // not listening yet
    }
    await sleep(1000);
  }
  throw new Setup("the VS Code server did not come up within 10 minutes");
}

async function startBrowser(shell) {
  browser = spawn(
    shell,
    [
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      // The stand-in, on localhost, sits in a page served from a public site.
      "--disable-features=LocalNetworkAccessChecks,PrivateNetworkAccessSendPreflights,PrivateNetworkAccessRespectPreflightResults,BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessForNavigations",
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  const portFile = path.join(profile, "DevToolsActivePort");
  for (let i = 0; i < 100 && !fs.existsSync(portFile); i++) await sleep(100);
  const port = fs.readFileSync(portFile, "utf8").split("\n")[0];
  const target = await (
    await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, {
      method: "PUT",
    })
  ).json();
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    } else listeners.get(msg.method)?.(msg.params);
  };
  await cdp("Page.enable");
  await cdp("Runtime.enable");
}

const metrics = (height) =>
  cdp("Emulation.setDeviceMetricsOverride", {
    width: WIDTH,
    height,
    deviceScaleFactor: scale,
    mobile: false,
  });

// The body of the part holding a side bar's views, in CSS pixels.
async function partBody(bar) {
  const id =
    bar === "secondary"
      ? "workbench.parts.auxiliarybar"
      : "workbench.parts.sidebar";
  const { result } = await cdp("Runtime.evaluate", {
    returnByValue: true,
    expression: `(() => {
      const part = document.getElementById(${JSON.stringify(id)});
      const r = (part?.querySelector(".content") ?? part)?.getBoundingClientRect();
      return r && { x: r.x, y: r.y, w: r.width, h: r.height };
    })()`,
  });
  if (!result.value) throw new Error(`no ${id} in the workbench`);
  return result.value;
}

// The size changes a page of one view saw in one mode ("page" for the
// webview's page, "chat" for the stand-in), in time order, between two
// times, each against the size it logged last before.
function sizeChanges(logs, view, src, mode, from, to) {
  let last;
  const changes = [];
  for (const entry of logs
    .filter(
      (l) => l.src === src && l.view === view && l.mode === mode && l.size,
    )
    .sort((a, b) => a.t - b.t)) {
    if (
      last !== undefined &&
      entry.size !== last &&
      entry.t >= from &&
      entry.t <= to
    ) {
      changes.push({ t: entry.t, from: last, to: entry.size });
    }
    last = entry.size;
  }
  return changes;
}

async function waitForChat(probe, view, mode, since) {
  for (let i = 0; i < 150; i++) {
    const logs = await get(`${probe}/log`);
    const init = logs.find(
      (l) =>
        l.src === "chat" &&
        l.view === view &&
        l.mode === mode &&
        l.ev === "init" &&
        l.t >= since,
    );
    if (init) return init.size;
    await sleep(200);
  }
  throw new Error(`the stand-in of ${view} never loaded (${mode})`);
}

// Switches one side bar away from the chat and back, rounds times, and
// reads what the chat was told and what the screen showed.
async function switches(probe, bar, mode, rect, framesDir) {
  const chat = `probe.chat.${bar}`;
  const bars = { secondary: "Secondary", primary: "Primary" };
  const toChat = `workbench.view.extension.probeChat${bars[bar]}`;
  const toOther = `workbench.view.extension.probeOther${bars[bar]}`;
  const set = await get(
    `${probe}/mode?view=${chat}&mode=${mode}&relayout=${relayout}`,
  );
  const size = await waitForChat(probe, chat, mode, set.t);
  await sleep(1500);
  const frames = [];
  listeners.set("Page.screencastFrame", (p) => {
    frames.push({ t: p.metadata.timestamp * 1000, data: p.data });
    cdp("Page.screencastFrameAck", { sessionId: p.sessionId }).catch(() => {});
  });
  await cdp("Page.startScreencast", {
    format: "png",
    maxWidth: WIDTH,
    maxHeight: HEIGHT,
    everyNthFrame: 1,
  });
  await sleep(300);
  const hides = [];
  const shows = [];
  for (let i = 0; i < rounds; i++) {
    hides.push((await get(`${probe}/run?command=${toOther}`)).t0);
    await sleep(SWITCH_MS);
    shows.push((await get(`${probe}/run?command=${toChat}`)).t0);
    await sleep(SWITCH_MS);
  }
  await cdp("Page.stopScreencast");
  await sleep(300);
  const logs = await get(`${probe}/log`);

  const pageShrank = hides.filter((hide, i) =>
    sizeChanges(logs, chat, "page", mode, hide, shows[i]).some((c) =>
      COLLAPSED(c.to),
    ),
  ).length;
  const chatChanges = sizeChanges(
    logs,
    chat,
    "chat",
    mode,
    hides[0] - 50,
    Date.now(),
  );
  const back = shows.map((show, i) => {
    let squeezed = false;
    for (const frame of frames.filter(
      (f) => f.t >= show - 20 && f.t <= show + 1200,
    )) {
      const share = chatShare(Buffer.from(frame.data, "base64"), rect);
      if (framesDir) {
        fs.writeFileSync(
          path.join(
            framesDir,
            `${bar}-${mode}-${i}-${String(Math.round(frame.t - show)).padStart(4, "0")}ms.png`,
          ),
          Buffer.from(frame.data, "base64"),
        );
      }
      if (share >= 0.6) return { ms: frame.t - show, squeezed };
      if (share >= 0.05) squeezed = true;
    }
    return { ms: undefined, squeezed };
  });
  return { size, hides, shows, pageShrank, chatChanges, back };
}

async function main() {
  const shell = newestShell();
  const build = vscodeBuild();
  const source =
    sourceArg ??
    findInstalls([path.join(os.homedir(), ".vscode", "extensions")])[0]?.dir;
  if (!source) throw new Setup("no Antigravity install found: pass its folder");
  const frame = frameTag(path.resolve(source));
  console.log(
    `VS Code ${build.version} for the Web, ${path.basename(path.dirname(path.dirname(shell)))}, Antigravity ${frame.version}'s chat frame, stand-in relayout ${relayout} ms, scale ${scale}`,
  );
  console.log(`run folder ${run}`);

  fs.mkdirSync(extDir, { recursive: true });
  fs.mkdirSync(path.join(run, "ws"), { recursive: true });
  fs.copyFileSync(
    path.join(HERE, "frame-hold-probe-extension.cjs"),
    path.join(extDir, "extension.js"),
  );
  fs.copyFileSync(
    path.join(HERE, "..", "out", "frameHold.js"),
    path.join(extDir, "frameHold.js"),
  );
  fs.writeFileSync(path.join(extDir, "frame-tag.html"), frame.tag);
  fs.writeFileSync(
    path.join(extDir, "icon.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><circle cx="8" cy="8" r="6"/></svg>',
  );
  const container = (id, title) => ({ id, title, icon: "icon.svg" });
  const view = (id, name) => [{ type: "webview", id, name }];
  fs.writeFileSync(
    path.join(extDir, "package.json"),
    JSON.stringify(
      {
        name: "frame-hold-probe",
        publisher: "probe",
        version: "0.0.1",
        engines: { vscode: "^1.100.0" },
        main: "./extension.js",
        activationEvents: ["onStartupFinished"],
        capabilities: {
          untrustedWorkspaces: { supported: true },
          virtualWorkspaces: true,
        },
        contributes: {
          viewsContainers: {
            secondarySidebar: [
              container("probeChatSecondary", "Probe Chat"),
              container("probeOtherSecondary", "Probe Other"),
            ],
            activitybar: [
              container("probeChatPrimary", "Probe Chat"),
              container("probeOtherPrimary", "Probe Other"),
            ],
          },
          views: {
            probeChatSecondary: view("probe.chat.secondary", "Probe Chat"),
            probeOtherSecondary: view("probe.other.secondary", "Probe Other"),
            probeChatPrimary: view("probe.chat.primary", "Probe Chat"),
            probeOtherPrimary: view("probe.other.primary", "Probe Other"),
          },
        },
      },
      null,
      2,
    ),
  );

  const web = await startServer(build);
  await startBrowser(shell);
  await metrics(HEIGHT);
  await cdp("Page.navigate", {
    url: `${web}/?folder=${encodeURIComponent(path.join(run, "ws"))}`,
  });
  const portFile = path.join(extDir, "port.json");
  for (let i = 0; i < 600 && !fs.existsSync(portFile); i++) await sleep(200);
  if (!fs.existsSync(portFile))
    throw new Setup("the probe extension never started");
  const probe = `http://127.0.0.1:${JSON.parse(fs.readFileSync(portFile, "utf8")).port}`;
  await get(`${probe}/ping`);

  const framesDir = keep ? path.join(run, "frames") : undefined;
  if (framesDir) fs.mkdirSync(framesDir);
  for (const bar of ["secondary", "primary"]) {
    const name = bar === "secondary" ? "Secondary" : "Primary";
    console.log(`-- the ${bar} side bar`);
    await get(`${probe}/run?command=workbench.view.extension.probeChat${name}`);
    await waitForChat(probe, `probe.chat.${bar}`, "native", 0);
    const rect = await partBody(bar);
    const native = await switches(probe, bar, "native", rect, framesDir);
    const hold = await switches(probe, bar, "hold", rect, framesDir);

    const shrank = native.pageShrank + hold.pageShrank;
    info(
      `VS Code shrank the hidden page to 300x150 at ${shrank} of ${2 * rounds} hides${shrank ? "" : ": the hold has nothing to do on this version"}`,
    );
    for (const [label, r] of [
      ["without the hold", native],
      ["with the hold", hold],
    ]) {
      const ms = r.back.map((b) => b.ms);
      info(
        `${label}: the chat (${r.size}) was resized ${r.chatChanges.length} times (${[...new Set(r.chatChanges.map((c) => c.to))].join(", ") || "never"}), came back after ${ms.map((m) => (m === undefined ? "never" : `${Math.round(m)} ms`)).join(", ")}, through a squeezed picture ${r.back.filter((b) => b.squeezed).length} times`,
      );
    }
    check(
      hold.chatChanges.length === 0,
      `${bar}: with the hold, the chat keeps its size through every switch`,
    );
    const [nativeMs, holdMs] = [native, hold].map((r) =>
      median(r.back.map((b) => b.ms)),
    );
    // Sooner only by the stand-in's relayout, which must outlast a frame or
    // two to tell.
    const sooner = `${bar}: with the hold, the chat comes back sooner (median ${holdMs === undefined ? "never" : Math.round(holdMs)} ms, ${nativeMs === undefined ? "never" : Math.round(nativeMs)} ms without)`;
    if (relayout >= 100) {
      check(
        holdMs !== undefined && (nativeMs === undefined || holdMs < nativeMs),
        sooner,
      );
    } else info(sooner);

    if (bar === "secondary") {
      const chat = "probe.chat.secondary";
      const t0 = Date.now();
      await metrics(HEIGHT - 160);
      await sleep(SWITCH_MS);
      const shown = sizeChanges(
        await get(`${probe}/log`),
        chat,
        "chat",
        "hold",
        t0,
        Date.now(),
      );
      check(
        shown.length === 1 && shown[0].to !== hold.size,
        `a resize while the chat shows reaches it (${shown.map((c) => `${c.from} to ${c.to}`).join(", ") || "no change"})`,
      );
      const hide = (
        await get(
          `${probe}/run?command=workbench.view.extension.probeOtherSecondary`,
        )
      ).t0;
      await sleep(800);
      await metrics(HEIGHT);
      await sleep(800);
      const show = (
        await get(
          `${probe}/run?command=workbench.view.extension.probeChatSecondary`,
        )
      ).t0;
      await sleep(SWITCH_MS);
      const logs = await get(`${probe}/log`);
      const hidden = sizeChanges(logs, chat, "chat", "hold", hide, show);
      const after = sizeChanges(logs, chat, "chat", "hold", show, Date.now());
      check(
        hidden.length === 0 && after.length === 1 && after[0].to === hold.size,
        `a resize made while the chat is hidden reaches it once, on show (${[...hidden, ...after].map((c) => `${c.from} to ${c.to}`).join(", ") || "no change"})`,
      );
    }
  }
}

try {
  await main();
} catch (err) {
  if (err instanceof Setup) {
    console.error(err.message);
    process.exitCode = 2;
  } else {
    check(false, `threw: ${err?.stack ?? err}`);
  }
} finally {
  clearTimeout(limit);
  await finish();
}
if (process.exitCode !== 2) {
  console.log(failures ? `${failures} FAILED` : "all passed");
  process.exitCode = failures ? 1 : 0;
}
