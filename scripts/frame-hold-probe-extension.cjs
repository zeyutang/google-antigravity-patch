// The VS Code extension that frame-hold-probe.mjs installs in a scratch VS
// Code for the Web. In each side bar it contributes a webview view laid out
// as Antigravity's (a page around one cross-site frame, whose tag the probe
// reads from the installed Antigravity) and a plain webview to switch to. The
// frame shows a stand-in for Antigravity's chat, which logs every viewport
// size it is given and spends a set time on each resize, as the chat's own
// relayout does. A local HTTP server serves the stand-in, keeps the logs, and
// runs the probe's commands.
//
// The probe copies this file into the scratch extension as extension.js,
// beside frameHold.js (the compiled splice) and frame-tag.html (the tag, with
// __SRC__ for its source).

"use strict";

const fs = require("fs");
const http = require("http");
const path = require("path");
const vscode = require("vscode");
const { setFrameHold } = require("./frameHold.js");

const FRAME_TAG = fs.readFileSync(
  path.join(__dirname, "frame-tag.html"),
  "utf8",
);
const PORT_FILE = path.join(__dirname, "port.json");

let port = 0;
let relayoutMs = 300;
const logs = [];
const chats = new Map(); // view id -> { view, mode }

// Runs in both pages: logs the viewport at every change, seen by a timer that
// runs even while the page draws nothing, and the frames it draws per 100 ms.
// Each page defines log(event, extra) and onResize() around it.
const WATCH = `
const T = () => performance.timeOrigin + performance.now();
const size = () => innerWidth + "x" + innerHeight;
let lastSize = size(), frames = 0, lastFrames = -1;
addEventListener("resize", () => onResize());
setInterval(() => { if (size() !== lastSize) { log("size", { from: lastSize }); lastSize = size(); } }, 5);
(function tick() { frames++; requestAnimationFrame(tick); })();
setInterval(() => { if (frames !== lastFrames) log("frames", { n: frames }); lastFrames = frames; frames = 0; }, 100);
log("init");
`;

// The stand-in for the chat, on its own site (localhost, where the workbench
// is on 127.0.0.1 and the page on vscode-cdn.net), as the chat is on agy's.
// Its background is a color nothing else on screen has, for the probe's
// screencast to find.
function chatPage(view, mode, relayout) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
html,body{margin:0;height:100%;overflow:hidden;background:#123456;color:#e8e8e8;font:13px system-ui}
#bar{height:40px;display:flex;align-items:center;gap:10px;padding:0 12px;background:#0e2a45}
#bar span:first-child{flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#text{position:absolute;top:40px;bottom:96px;left:0;right:0;overflow:hidden;padding:8px 12px;line-height:1.5}
#box{position:absolute;left:12px;right:12px;bottom:12px;height:70px;border:2px solid #3794ff;border-radius:8px;padding:8px;box-sizing:border-box}
#size{position:absolute;right:16px;top:52px;font:bold 28px monospace;color:#f5c542}
</style></head><body>
<div id="bar"><span>A conversation with a title long enough to be cut short</span><span>+</span></div>
<div id="text">${"The conversation's text, wrapped to the width it is given. ".repeat(40)}</div>
<div id="size"></div>
<div id="box">Ask anything</div>
<script>
const queue = [];
function log(ev, extra) {
  queue.push({ src: "chat", view: ${JSON.stringify(view)}, mode: ${JSON.stringify(mode)}, t: T(), ev, size: size(), ...extra });
}
setInterval(() => { if (queue.length) fetch("/log", { method: "POST", body: JSON.stringify(queue.splice(0)) }); }, 100);
function onResize() {
  document.getElementById("size").textContent = size();
  const end = performance.now() + ${relayout};
  while (performance.now() < end) {}
}
${WATCH}
document.getElementById("size").textContent = size();
</script></body></html>`;
}

// The page around the frame, as Antigravity's template writes it where it
// matters here: html and body filling the view, the frame's own tag, and the
// frame faded in once loaded. With the hold, the splice the patch makes.
function page(view, mode) {
  const src = `http://localhost:${port}/chat.html?view=${encodeURIComponent(view)}&mode=${mode}&relayout=${relayoutMs}&r=${Date.now()}`;
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src http://localhost:${port}; script-src 'unsafe-inline'; style-src 'unsafe-inline';">
<style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background-color:var(--vscode-sideBar-background)}</style>
</head><body>
${FRAME_TAG.replace("__SRC__", () => src)}
<script>
const host = acquireVsCodeApi();
function log(ev, extra) {
  host.postMessage({ src: "page", view: ${JSON.stringify(view)}, mode: ${JSON.stringify(mode)}, t: T(), ev, size: size(), ...extra });
}
function onResize() {}
${WATCH}
const frame = document.getElementById("jetski-frame");
frame.addEventListener("load", () => { frame.style.opacity = "1"; });
</script></body></html>`;
  return mode === "hold" ? setFrameHold(html, true) : html;
}

function render(id) {
  const chat = chats.get(id);
  if (chat) chat.view.webview.html = page(id, chat.mode);
}

function handle(req, res) {
  const url = new URL(req.url, "http://localhost");
  const send = (code, body, type = "text/plain") => {
    res.writeHead(code, { "content-type": type, "cache-control": "no-store" });
    res.end(body);
  };
  const json = (body) => send(200, JSON.stringify(body), "application/json");
  switch (url.pathname) {
    case "/chat.html":
      return send(
        200,
        chatPage(
          url.searchParams.get("view") ?? "",
          url.searchParams.get("mode") ?? "",
          Number(url.searchParams.get("relayout")) || 0,
        ),
        "text/html",
      );
    case "/log":
      if (req.method === "POST") {
        let body = "";
        req.on("data", (chunk) => (body += chunk));
        req.on("end", () => {
          try {
            logs.push(...JSON.parse(body));
          } catch {
            // a batch cut short by a reload
          }
          send(204, "");
        });
        return;
      }
      return json(logs);
    case "/ping":
      return send(200, "pong");
    case "/run": {
      const t0 = Date.now();
      vscode.commands.executeCommand(url.searchParams.get("command")).then(
        () => json({ t0, t1: Date.now() }),
        (err) => send(500, String(err)),
      );
      return;
    }
    case "/mode": {
      const id = url.searchParams.get("view");
      const chat = chats.get(id);
      if (!chat) return send(404, `no view ${id} yet`);
      chat.mode = url.searchParams.get("mode") === "hold" ? "hold" : "native";
      relayoutMs = Number(url.searchParams.get("relayout")) || relayoutMs;
      const t = Date.now();
      render(id);
      return json({ t, mode: chat.mode });
    }
    default:
      return send(404, "not found");
  }
}

exports.activate = (context) => {
  // Port 0, since a browser session that ends leaves its extension host
  // running for hours, holding whatever port it took; localhost serves on
  // both loopback addresses.
  const v4 = http.createServer(handle);
  v4.listen(0, "127.0.0.1", () => {
    port = v4.address().port;
    const v6 = http.createServer(handle);
    v6.on("error", () => undefined);
    v6.listen(port, "::1", () =>
      fs.writeFileSync(PORT_FILE, JSON.stringify({ port })),
    );
    context.subscriptions.push({ dispose: () => v6.close() });
  });
  context.subscriptions.push({ dispose: () => v4.close() });

  const options = { webviewOptions: { retainContextWhenHidden: true } };
  for (const bar of ["secondary", "primary"]) {
    const chatId = `probe.chat.${bar}`;
    context.subscriptions.push(
      vscode.window.registerWebviewViewProvider(
        chatId,
        {
          resolveWebviewView(view) {
            view.webview.options = { enableScripts: true };
            view.webview.onDidReceiveMessage((entry) => logs.push(entry));
            view.onDidChangeVisibility(() =>
              logs.push({
                src: "host",
                view: chatId,
                t: Date.now(),
                ev: view.visible ? "shown" : "hidden",
              }),
            );
            chats.set(chatId, { view, mode: "native" });
            render(chatId);
          },
        },
        options,
      ),
      vscode.window.registerWebviewViewProvider(
        `probe.other.${bar}`,
        {
          resolveWebviewView(view) {
            view.webview.html =
              '<!DOCTYPE html><html><body style="font:20px system-ui">Another view, to switch to</body></html>';
          },
        },
        options,
      ),
    );
  }
};

exports.deactivate = () => undefined;
