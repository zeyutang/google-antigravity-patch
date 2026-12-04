// Runs the compiled activation code (out/extension.js) through its scenarios
// outside VS Code: its require("vscode") gets vscode-shim.cjs, and it patches
// copies of an Antigravity install in a temporary extensions root, beside a
// temporary user data folder holding the manifest caches. The install itself
// is only read. The copies sit in made-up version folders (1.0.0, then an
// update to 1.1.0), whatever version the install is.
//
//   npm run smoke                       copies of the newest install under ~/.vscode/extensions
//   npm run smoke -- <install folder>   copies of any other

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import Module, { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const REPO = fileURLToPath(new URL("..", import.meta.url));

// From here on every require("vscode"), out/extension.js's included, gets
// the shim.
const SHIM = require.resolve("./vscode-shim.cjs");
const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  return request === "vscode"
    ? SHIM
    : resolveFilename.call(this, request, ...rest);
};
const {
  state: editor,
  TabInputCustom,
  TabInputText,
  TabInputWebview,
} = require(SHIM);
const extension = require("../out/extension.js");
const side = require("../out/sideBar.js");
const { API_SLOT, apiHookState, setApiHook } = require("../out/apiHook.js");
const { NATIVE, reconcile } = require("../out/install.js");
const { NOTE } = require("../out/chat.js");
const { findInstalls } = require("../out/antigravity.js");
const { frameHoldState, setFrameHold } = require("../out/frameHold.js");
const { updateWaits } = require("../out/refresh.js");

const SETTING = "antigravityPatch.secondarySideBar";
const SELECTION = "antigravityPatch.attachSelection";
const FOLLOW = "antigravityPatch.commentsFollowConversation";
const OWN_ID = "zeyutang.google-antigravity-patch";
const SUPPORTED = editor.version;

let failures = 0;
function check(ok, what) {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures++;
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const drain = () => editor.messages.splice(0);
const texts = (messages) => messages.map((m) => m.msg).join(" | ");

let env, root, userData, own, native, current;
const folder = (version) =>
  path.join(root, `google.google-antigravity-${version}`);

// Antigravity's own bytes, read back from a copy stripped of this patch, so
// an install that carries it (the setting is on in this editor) still
// yields them.
function nativeBytes(source) {
  const hostFile =
    JSON.parse(fs.readFileSync(path.join(source, "package.json"), "utf8"))
      .main ?? "extension.js";
  const dir = folder("1.0.0");
  for (const file of ["package.json", hostFile]) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.copyFileSync(path.join(source, file), path.join(dir, file));
  }
  const stripped = reconcile(dir, NATIVE).wrote;
  const host = fs.readFileSync(path.join(dir, hostFile));
  return {
    hostFile,
    stripped,
    manifest: fs.readFileSync(path.join(dir, "package.json")),
    host,
    // In the order a pass splices them.
    rest: Buffer.from(
      setFrameHold(setApiHook(host.toString("latin1"), true), true),
      "latin1",
    ),
  };
}

function layInstall(version, manifest = native.manifest) {
  const dir = folder(version);
  fs.mkdirSync(path.dirname(path.join(dir, native.hostFile)), {
    recursive: true,
  });
  fs.writeFileSync(path.join(dir, "package.json"), manifest);
  fs.writeFileSync(path.join(dir, native.hostFile), native.host);
}

// When this process started, which stands for the start of the extension
// host the compiled code runs in.
const HOST_START = Date.now() - process.uptime() * 1000;

// Any extension's version folder, its manifest carrying the time VS Code
// writes at the install (`installed`), or nothing of it when that is null,
// so that the file's own time counts, or no manifest at all when false.
// Returns the manifest's path.
function layFolder(dir, installed) {
  fs.mkdirSync(dir, { recursive: true });
  const manifest = path.join(dir, "package.json");
  if (installed === false) return manifest;
  fs.writeFileSync(
    manifest,
    JSON.stringify(
      installed === null
        ? {}
        : { __metadata: { installedTimestamp: installed } },
    ),
  );
  return manifest;
}

// A user cache under two profiles, in both of VS Code's names for it, and a
// built-in cache, which the patch must leave alone.
function layCaches() {
  const files = [
    ["__default__profile__", "extensions.user.en.cache"],
    ["__default__profile__", "extensions.builtin.en.cache"],
    ["work", "extensions.user.cache"],
  ];
  for (const [profile, name] of files) {
    const dir = path.join(userData, "CachedProfilesData", profile);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name), "{}");
  }
}
function caches() {
  const dir = path.join(userData, "CachedProfilesData");
  return fs
    .readdirSync(dir)
    .flatMap((profile) =>
      fs
        .readdirSync(path.join(dir, profile))
        .map((name) => `${profile}/${name}`),
    )
    .sort();
}

const manifestOf = (version) =>
  JSON.parse(
    fs.readFileSync(path.join(folder(version), "package.json"), "utf8"),
  );
const stateOf = (version) => side.manifestState(manifestOf(version));
const hostOf = (version) =>
  side.hostState(
    fs.readFileSync(path.join(folder(version), native.hostFile), "latin1"),
  );
const sameFiles = (version, host) =>
  fs
    .readFileSync(path.join(folder(version), "package.json"))
    .equals(native.manifest) &&
  fs.readFileSync(path.join(folder(version), native.hostFile)).equals(host);
// Both files byte-identical to Antigravity's, as the uninstall hook leaves
// them.
const identical = (version) => sameFiles(version, native.host);
// Both files as this extension keeps them with every setting off: the
// manifest Antigravity's own, and the host code with only the API hook and
// the frame hold, which take no setting.
const atRest = (version) => sameFiles(version, native.rest);

// Activates the extension as a window starting would, after the previous
// activation's subscriptions (watchers and timers) are gone. globalState
// outlives windows, as it does in VS Code.
const globalState = {};
function start() {
  stop();
  current = {
    extensionUri: { fsPath: own },
    globalStorageUri: {
      fsPath: path.join(
        userData,
        "User",
        "globalStorage",
        "zeyutang.google-antigravity-patch",
      ),
    },
    globalState: {
      get: (key, fallback) =>
        key in globalState ? globalState[key] : fallback,
      update: (key, value) => {
        globalState[key] = value;
        return Promise.resolve();
      },
    },
    subscriptions: [],
  };
  const t0 = performance.now();
  extension.activate(current);
  return performance.now() - t0;
}
function stop() {
  for (const subscription of current?.subscriptions ?? []) {
    subscription.dispose();
  }
  current = undefined;
}

// What the window loaded: by default the manifest on disk at that moment.
function load(version, packageJSON = manifestOf(version)) {
  editor.loaded = { extensionUri: { fsPath: folder(version) }, packageJSON };
}

async function setSetting(value, key = SETTING) {
  editor.settings[key] = value;
  for (const listener of [...editor.configListeners]) {
    listener({ affectsConfiguration: (section) => key.startsWith(section) });
  }
  await sleep(300);
}

const hookOf = (version) =>
  apiHookState(
    fs.readFileSync(path.join(folder(version), native.hostFile), "latin1"),
  );

// Antigravity's chat as the API hook hands it over: the comment manager, with
// its editor threads and the host object, and the main view over a comment
// store that behaves as the chat's does. Comments sit per conversation (the
// route /c/<id>, or a draft for /), are added and deleted only in the
// conversation on screen, and leave with a message from it, which also
// closes every editor thread; the store is reported back to the host after
// each change.
function fakeChat(route) {
  const calls = [];
  const store = {};
  const listeners = { url: [], sent: [], views: [] };
  const on = (list) => (fn) => {
    list.push(fn);
    return {
      dispose() {
        const at = list.indexOf(fn);
        if (at >= 0) list.splice(at, 1);
      },
    };
  };
  const scope = () => (route === "/" ? "draft" : route.replace(/^\/c\//, ""));
  const report = () => {
    api.commentsStateJson = JSON.stringify({
      files: store,
      artifacts: {},
      diffs: {},
      drafts: {},
    });
  };
  const view = {
    type: "main",
    ready: Promise.resolve(),
    api: {
      addFileComment: async (request) => {
        calls.push(["add", request]);
        const byFile = (store[scope()] ??= {});
        (byFile[request.fileUri] ??= []).push({
          commentId: request.commentId,
          comment: request.comment,
          selection: request.selection,
        });
        report();
      },
      deleteFileComment: async (request) => {
        calls.push(["delete", request]);
        const list = store[scope()]?.[request.fileUri];
        const at = list?.findIndex((c) => c.commentId === request.commentId);
        if (at >= 0) list.splice(at, 1);
        if (list?.length === 0) delete store[scope()][request.fileUri];
        if (store[scope()] && !Object.keys(store[scope()]).length) {
          delete store[scope()];
        }
        report();
      },
      getUrl: async () => ({ path: route }),
      onDidChangeUrl: on(listeners.url),
      onDidSendChatMessage: on(listeners.sent),
    },
  };
  const api = {
    views: [view],
    commentsStateJson: "{}",
    onDidRegisterView: on(listeners.views),
    broadcastComments: async (request) => {
      calls.push(["broadcast", request]);
      api.commentsStateJson = request.commentsStateJson;
      const files = JSON.parse(request.commentsStateJson).files ?? {};
      for (const key of Object.keys(store)) delete store[key];
      Object.assign(store, files);
    },
  };
  const manager = {
    api,
    threads: new Set(),
    addCommentToView: async (target, thread, comment) => {
      await target.api.addFileComment({
        fileUri: thread.uri,
        commentId: comment.commentId,
        comment: comment.body,
        selection: thread.selection,
      });
    },
  };
  const go = (path) => {
    route = path;
    listeners.url.forEach((fn) => fn({ path }));
  };
  let made = 0;
  return {
    api,
    manager,
    take: () => calls.splice(0),
    go,
    // The comments pending in one conversation, ours or not.
    pending: (id) =>
      Object.values(store[id] ?? {})
        .flat()
        .map((c) => ({
          id: c.commentId,
          lines: c.selection
            ? [c.selection.startLine, c.selection.endLine]
            : [],
          content: c.selection?.content,
          comment: c.comment,
        })),
    // A message leaves with the pending comments of the conversation on
    // screen, a new one opening its own conversation first.
    send: (opened) => {
      delete store[scope()];
      report();
      manager.threads.clear();
      if (opened) go(opened);
      listeners.sent.forEach((fn) => fn({ cascadeId: scope() }));
    },
    // A comment left in the editor, which Antigravity sends to the
    // conversation on screen, its id made as Antigravity makes it.
    comment: async (body) => {
      const comment = { commentId: `${FILE}-${Date.now()}-${made++}`, body };
      const thread = {
        uri: FILE,
        selection: { content: "two", startLine: 1, endLine: 2 },
        comments: [comment],
      };
      manager.threads.add(thread);
      await manager.addCommentToView(view, thread, comment);
      return comment.commentId;
    },
    // The user deletes a comment in the chat, which leaves the editor alone.
    drop: (id) => {
      for (const byFile of Object.values(store)) {
        for (const [file, list] of Object.entries(byFile)) {
          byFile[file] = list.filter((c) => c.commentId !== id);
          if (!byFile[file].length) delete byFile[file];
        }
      }
      for (const key of Object.keys(store)) {
        if (!Object.keys(store[key]).length) delete store[key];
      }
      report();
    },
    // The conversations a comment sits in.
    where: (id) =>
      Object.entries(store)
        .filter(([, byFile]) =>
          Object.values(byFile).some((list) =>
            list.some((c) => c.commentId === id),
          ),
        )
        .map(([key]) => key)
        .sort(),
    // A comment of the user's own, left in a conversation.
    leave: (id, comment) => {
      ((store[id] ??= {})[FILE] ??= []).push(comment);
      report();
    },
  };
}

const FILE = "file:///work/a.ts";
const LINES = ["one", "two", "three", "four", "five", "six", "seven"];
const documentOf = (uri) => ({
  uri: {
    scheme: "file",
    toString: () => uri,
    with: () => {
      throw new Error("a file URI is sent as it is");
    },
  },
  lineAt: (line) => ({ text: LINES[line] }),
  getText: (range) =>
    LINES.slice(range.start.line, range.end.line + 1).join("\n"),
});
const doc = documentOf(FILE);

// Selects from (line, character) to (line, character) and reports it.
function select(fromLine, fromCharacter, toLine, toCharacter) {
  editor.editor = {
    document: doc,
    selection: {
      isEmpty: fromLine === toLine && fromCharacter === toCharacter,
      start: { line: fromLine, character: fromCharacter },
      end: { line: toLine, character: toCharacter },
    },
  };
  editor.selectionListeners.forEach((fn) => fn({}));
}

async function scenarios() {
  fs.mkdirSync(path.join(own, "out"), { recursive: true });
  layCaches();
  load("1.0.0");
  editor.running = [{ id: OWN_ID, extensionUri: { fsPath: own } }];

  console.log("-- off by default");
  editor.answer = "Restart Extensions";
  const ms = start();
  let messages = drain();
  check(
    atRest("1.0.0"),
    `activation with the settings off writes only the API hook and the frame hold (${ms.toFixed(1)} ms)`,
  );
  check(
    messages.length === 1 &&
      /stops flashing when you switch back to it after extensions restart/.test(
        messages[0].msg,
      ) &&
      messages[0].items[0] === "Restart Extensions",
    `one offer to restart extensions, as the window runs Antigravity without the hold: ${texts(messages)}`,
  );
  await sleep(10);
  check(
    editor.commands.includes("workbench.action.restartExtensionHost"),
    "Restart Extensions runs workbench.action.restartExtensionHost",
  );
  editor.answer = undefined;
  editor.commands.length = 0;
  load("1.0.0");
  start(); // the window after that restart
  check(
    drain().length === 0 && atRest("1.0.0"),
    "a window that loaded them writes and offers nothing",
  );
  {
    // That restart had Antigravity build its comment manager with the hook.
    const chat = fakeChat("/c/A");
    globalThis[Symbol.for(API_SLOT)] = chat.manager;
    try {
      start();
      await setSetting(true, SELECTION);
      select(2, 0, 3, 0);
      await sleep(400);
      const lines = JSON.stringify(chat.pending("A").map((c) => c.lines));
      check(
        drain().length === 0 && lines === "[[2,3]]",
        `then turning on attachSelection applies at once, with no refresh: ${lines}`,
      );
      await setSetting(false, SELECTION);
      await sleep(900); // the chat reports the delete first
      check(
        chat.pending("A").length === 0 &&
          drain().length === 0 &&
          atRest("1.0.0"),
        "and turning it off takes its comment out and leaves the hook on disk",
      );
    } finally {
      delete globalThis[Symbol.for(API_SLOT)];
      editor.editor = undefined;
    }
  }

  console.log("-- turning it on");
  editor.answer = "Reload Window";
  await setSetting(true);
  check(
    stateOf("1.0.0") === "on" && hostOf("1.0.0") === "on",
    "manifest and host code patched",
  );
  check(
    caches().join() === "__default__profile__/extensions.builtin.en.cache",
    `user caches gone in every profile, built-in kept: ${caches().join(", ")}`,
  );
  messages = drain();
  check(
    messages.length === 1 &&
      messages[0].kind === "info" &&
      /to a tab in the secondary side bar/.test(messages[0].msg) &&
      messages[0].items[0] === "Reload Window",
    `one reload offer: ${texts(messages)}`,
  );
  await sleep(10);
  check(
    editor.commands.includes("workbench.action.reloadWindow"),
    "Reload Window runs workbench.action.reloadWindow",
  );
  editor.answer = undefined;
  editor.commands.length = 0;
  await setSetting(true);
  check(drain().length === 0, "a repeated settings event does not offer again");

  console.log("-- the window after that reload");
  layCaches();
  load("1.0.0");
  const mtime = () =>
    fs.statSync(path.join(folder("1.0.0"), "package.json")).mtimeMs;
  const before = mtime();
  start();
  await sleep(50);
  check(
    drain().length === 0 && mtime() === before,
    "writes and offers nothing",
  );
  check(caches().length === 3, "and leaves the caches alone");

  console.log("-- turning it off");
  await setSetting(false);
  check(
    atRest("1.0.0"),
    "the manifest is Antigravity's again, the host code its own with the API hook and the frame hold",
  );
  messages = drain();
  check(
    messages.length === 1 &&
      /back to the primary side bar/.test(messages[0].msg),
    `one offer to move back: ${texts(messages)}`,
  );

  console.log("-- a VS Code without secondarySidebar containers");
  load("1.0.0");
  editor.version = "1.99.3";
  editor.settings[SETTING] = true;
  start();
  messages = drain();
  check(
    atRest("1.0.0") &&
      messages.length === 1 &&
      messages[0].kind === "warn" &&
      /1\.106/.test(messages[0].msg),
    `no change, one warning: ${texts(messages)}`,
  );
  start();
  check(
    drain().length === 0,
    "the warning is not repeated at the next startup",
  );
  editor.version = SUPPORTED;

  console.log("-- an update landing while the setting is on");
  start(); // patches 1.0.0
  load("1.0.0");
  start(); // the window after the reload that follows
  drain();
  layInstall("1.1.0");
  fs.writeFileSync(
    path.join(root, ".obsolete"),
    JSON.stringify({ "google.google-antigravity-1.0.0": true }),
  );
  await sleep(2600); // past the watcher's settle delay
  check(
    stateOf("1.1.0") === "on" && hostOf("1.1.0") === "on",
    "the watcher patched the new version folder",
  );
  check(
    drain().length === 0,
    "no offer while the window still shows the old version in the secondary side bar",
  );
  await setSetting(true, SELECTION);
  messages = drain();
  check(
    hookOf("1.1.0") === "on" &&
      messages.length === 1 &&
      /takes the editor selection into its chat after a window reload/.test(
        messages[0].msg,
      ) &&
      messages[0].items[0] === "Reload Window",
    `with the update waiting, the hook offers a window reload, since a restart would start 1.0.0 again: ${texts(messages)}`,
  );
  await setSetting(false, SELECTION);
  drain();
  // The restart VS Code offers for the update starts 1.1.0 with the manifest
  // it scanned while installing it.
  load("1.1.0", JSON.parse(native.manifest.toString("utf8")));
  start();
  messages = drain();
  check(
    messages.length === 1 &&
      /to a tab in the secondary side bar after a window reload/.test(
        messages[0].msg,
      ),
    `VS Code's restart for the update, on the install-time manifest, brings an offer: ${texts(messages)}`,
  );

  console.log("-- a write that fails");
  if (process.platform === "win32" || process.getuid?.() === 0) {
    console.log(
      "skipped: a read-only folder blocks writes only for a non-root POSIX user",
    );
  } else {
    load("1.1.0");
    editor.settings[SETTING] = false;
    fs.chmodSync(folder("1.1.0"), 0o555);
    try {
      start();
      messages = drain();
      check(
        messages.some(
          (m) =>
            m.kind === "error" &&
            /could not patch Antigravity v1\.1\.0/.test(m.msg),
        ),
        `an error message: ${texts(messages)}`,
      );
      check(
        fs
          .readdirSync(folder("1.1.0"))
          .every((name) => !name.includes("gap-tmp")),
        "no temporary file left behind",
      );
    } finally {
      fs.chmodSync(folder("1.1.0"), 0o755);
    }
  }

  console.log("-- a manifest with no container to move");
  const reshaped = JSON.parse(native.manifest.toString("utf8"));
  delete reshaped.contributes.views;
  layInstall("1.2.0", JSON.stringify(reshaped, null, "\t"));
  editor.settings[SETTING] = true;
  start();
  messages = drain().filter((m) => m.kind === "warn");
  check(
    messages.length === 1 &&
      /v1\.2\.0 has no view container/.test(messages[0].msg),
    `one warning: ${texts(messages)}`,
  );
  check(hostOf("1.2.0") === "off", "and its host code gets no side bar seed");
  stop();
  fs.rmSync(folder("1.2.0"), { recursive: true });

  console.log("-- an update landing as VS Code lays it");
  // VS Code extracts an install into a hidden folder beside the others,
  // writes the time of the install into its package.json, and then renames
  // the folder into place (stamped). A folder laid down by other means, file
  // by file in place, carries no such time.
  const land = (version, stamped) => {
    const manifest = JSON.parse(native.manifest.toString("utf8"));
    delete manifest.__metadata;
    if (stamped) manifest.__metadata = { installedTimestamp: Date.now() };
    const dir = stamped
      ? path.join(root, `.${version}-extracting`)
      : folder(version);
    fs.mkdirSync(path.dirname(path.join(dir, native.hostFile)), {
      recursive: true,
    });
    fs.writeFileSync(path.join(dir, native.hostFile), native.host);
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify(manifest, null, "\t"),
    );
    if (stamped) fs.renameSync(dir, folder(version));
    return manifest;
  };
  const holdOf = (version) =>
    frameHoldState(
      fs.readFileSync(path.join(folder(version), native.hostFile), "latin1"),
    );
  // Every part of the patch on disk, the side bar's included, or none.
  const patched = (version) =>
    stateOf(version) === "on" &&
    hostOf(version) === "on" &&
    hookOf(version) === "on" &&
    holdOf(version) === "on";
  const pristine = (version) =>
    stateOf(version) === "off" &&
    hostOf(version) === "off" &&
    hookOf(version) === "off" &&
    holdOf(version) === "off";
  // How long until `ok` holds, polled, or undefined past `limit` ms.
  const until = async (ok, limit) => {
    const t0 = performance.now();
    while (performance.now() - t0 < limit) {
      if (ok()) return performance.now() - t0;
      await sleep(10);
    }
    return undefined;
  };
  load("1.1.0");
  editor.settings[SETTING] = true;
  start();
  await sleep(2600); // past the settle delay of the folder removed above
  drain();
  const scanned = land("1.3.0", true);
  // VS Code then rewrites the list of folders pending removal, here with
  // the same names, so that 1.1.0 stays installed for what follows.
  const pending = path.join(root, ".obsolete");
  fs.writeFileSync(pending, fs.readFileSync(pending));
  const took = await until(() => holdOf("1.3.0") === "on", 1500);
  check(
    took !== undefined && patched("1.3.0"),
    `a finished install is patched as it lands, not after the settle delay: ${took === undefined ? "not within 1500" : took.toFixed(0)} ms`,
  );
  // The restart VS Code offers for the update, clicked right away, starts
  // the new folder with the manifest it scanned at the install.
  load("1.3.0", scanned);
  start();
  messages = drain();
  check(
    messages.length === 1 &&
      /^Google Antigravity Patch: Antigravity moves to a tab in the secondary side bar after a window reload\.$/.test(
        messages[0].msg,
      ),
    `so that restart starts it with the frame hold and the hook, and only the side bar takes a reload after it: ${texts(messages)}`,
  );
  land("1.4.0", false);
  await sleep(1000);
  check(
    pristine("1.4.0"),
    "a folder laid down in place, with no stamp, waits for the settle delay",
  );
  await sleep(1600);
  check(patched("1.4.0"), "and is patched once its events settle");
  // A reinstall over a folder this window has patched: VS Code renames the
  // old folder aside and deletes it, then lands the new one.
  const aside = `${folder("1.3.0")}.5f3a.vsctmp`;
  fs.renameSync(folder("1.3.0"), aside);
  fs.rmSync(aside, { recursive: true });
  land("1.3.0", true);
  await sleep(1000);
  check(
    pristine("1.3.0"),
    "a reinstall over a folder this window already patched waits for the settle delay",
  );
  await sleep(1600);
  check(patched("1.3.0"), "and is patched after it");
  stop();
  fs.rmSync(folder("1.3.0"), { recursive: true });
  fs.rmSync(folder("1.4.0"), { recursive: true });
  drain();

  console.log("-- attaching the selection, before a restart");
  load("1.1.0");
  editor.settings[SETTING] = true;
  start();
  await sleep(2600); // past the settle delay of the folder removed above
  drain();
  check(
    hookOf("1.1.0") === "on",
    "the API hook is on disk with both chat settings off",
  );
  await setSetting(true, SELECTION);
  await sleep(50);
  messages = drain();
  check(
    messages.length === 1 &&
      /takes the editor selection into its chat after extensions restart/.test(
        messages[0].msg,
      ) &&
      messages[0].items[0] === "Restart Extensions",
    `one offer to restart extensions, as this window's Antigravity started before the hook was written: ${texts(messages)}`,
  );
  await setSetting(true, FOLLOW);
  messages = drain();
  check(
    messages.length === 1 &&
      /takes the editor selection into its chat and moves editor comments to the conversation on screen after extensions restart/.test(
        messages[0].msg,
      ),
    `turning following on too names both: ${texts(messages)}`,
  );
  const offerWith = async (tabs) => {
    editor.tabs = tabs;
    await setSetting(true, FOLLOW); // a pass, with nothing else changed
    return drain();
  };
  check(
    (await offerWith([new TabInputText(FILE)])).length === 0,
    "a text editor's tab changes nothing",
  );
  messages = await offerWith([
    new TabInputText(FILE),
    new TabInputWebview("mainThreadWebview-markdown.preview"),
  ]);
  check(
    messages.length === 1 &&
      /moves editor comments to the conversation on screen after a window reload/.test(
        messages[0].msg,
      ) &&
      messages[0].items[0] === "Reload Window",
    `a webview panel in an editor tab, which a restart would leave stale, makes it a window reload: ${texts(messages)}`,
  );
  messages = await offerWith([]);
  check(
    messages.length === 1 && messages[0].items[0] === "Restart Extensions",
    `once the tab is closed, a restart again: ${texts(messages)}`,
  );
  messages = await offerWith([
    new TabInputCustom(FILE, "antigravity.artifactEditor"),
  ]);
  check(
    messages.length === 1 && messages[0].items[0] === "Reload Window",
    `so does a custom editor, such as Antigravity's artifact viewer: ${texts(messages)}`,
  );

  console.log("-- reading an extensions root for an update waiting");
  {
    // Lays the folders of one root afresh (see layFolder), lists the ones
    // pending removal, and asks with this host running the folders given by
    // id.
    const scratch = path.join(env, "scratch-root");
    const waits = (folders, { obsolete = [], running = {} } = {}) => {
      fs.rmSync(scratch, { recursive: true, force: true });
      fs.mkdirSync(scratch);
      for (const [name, installed] of Object.entries(folders)) {
        layFolder(path.join(scratch, name), installed);
      }
      fs.writeFileSync(
        path.join(scratch, ".obsolete"),
        JSON.stringify(
          Object.fromEntries(obsolete.map((name) => [name, true])),
        ),
      );
      const saved = editor.running;
      editor.running = Object.entries(running).map(([id, name]) => ({
        id,
        extensionUri: { fsPath: path.join(scratch, name) },
      }));
      try {
        return updateWaits([scratch]);
      } finally {
        editor.running = saved;
      }
    };
    const before = HOST_START - 60_000;
    const since = Date.now();
    check(
      !waits({ "pub.ext-1.0.0": since }),
      "a first install, with no other folder beside it, is no update",
    );
    check(
      !waits(
        { "pub.ext-1.0.0": before },
        {
          obsolete: ["pub.ext-1.0.0"],
          running: { "Pub.ext": "pub.ext-1.0.0" },
        },
      ),
      "nor is an uninstall",
    );
    check(
      waits(
        { "pub.ext-1.9.0": before, "pub.ext-1.13.0": before },
        { running: { "Pub.ext": "pub.ext-1.9.0" } },
      ) &&
        !waits(
          { "pub.ext-1.9.0": before, "pub.ext-1.13.0": before },
          { running: { "Pub.ext": "pub.ext-1.13.0" } },
        ),
      "in this host, an extension waits while it runs a folder older than its newest, by number (1.13.0 over 1.9.0), its id in any case",
    );
    check(
      waits(
        { "pub.ext-2.0.0": before, "pub.ext-1.0.0": before },
        {
          obsolete: ["pub.ext-2.0.0"],
          running: { "Pub.ext": "pub.ext-2.0.0" },
        },
      ),
      "a downgrade waits too: the newer folder pending removal is not the newest",
    );
    check(
      !waits(
        { "pub.ext-1.0.0": before, "pub.ext-2.0.0": since },
        { obsolete: ["pub.ext-2.0.0"] },
      ),
      "in another host, an update taken back leaves the folder from before as the newest, installed before this host started",
    );
    check(
      !waits(
        { "pub.ext-1.0.0": before, "pub.ext-2.0.0": false },
        { running: { "pub.ext": "pub.ext-1.0.0" } },
      ),
      "a version folder with no manifest is never the newest",
    );
    check(
      waits({
        "astral-sh.ty-2026.128.0-darwin-arm64": before,
        "astral-sh.ty-2026.129.0-darwin-arm64": since,
      }),
      "a dashed id with a platform suffix reads as one extension",
    );
    check(
      !waits({ "pub.ext-1.0.0": since, "pub.ext-tools-1.1.0": since }),
      "an id that only starts with another's is another extension",
    );
    fs.rmSync(scratch, { recursive: true, force: true });
  }

  console.log("-- an extension update waiting");
  // Another extension's folders beside Antigravity's, as an update leaves
  // them: the one it replaced, and the new one.
  const other = (version) =>
    path.join(root, `anthropic.claude-code-${version}-darwin-arm64`);
  const reloadOffer = (list) =>
    list.length === 1 &&
    /moves editor comments to the conversation on screen after a window reload/.test(
      list[0].msg,
    ) &&
    list[0].items[0] === "Reload Window";
  const restartOffer = (list) =>
    list.length === 1 &&
    /moves editor comments to the conversation on screen after extensions restart/.test(
      list[0].msg,
    ) &&
    list[0].items[0] === "Restart Extensions";
  messages = await offerWith([]);
  check(
    restartOffer(messages),
    `with no tab open and nothing waiting, a restart: ${texts(messages)}`,
  );
  layFolder(other("2.1.335"), HOST_START - 86_400_000);
  layFolder(other("2.1.336"), Date.now());
  messages = await offerWith([]);
  check(
    reloadOffer(messages),
    `another host's extension updated since this host started makes it a window reload, which loads the update a restart would leave waiting: ${texts(messages)}`,
  );
  layFolder(other("2.1.336"), HOST_START - 60_000);
  messages = await offerWith([]);
  check(
    restartOffer(messages),
    `updated before this host started, it reads as loaded, a restart (the miss: an update an earlier restart left waiting): ${texts(messages)}`,
  );
  const bare = layFolder(other("2.1.336"), null);
  messages = await offerWith([]);
  check(
    reloadOffer(messages),
    `with no install time in its manifest, the file's own time counts, written since this host started: ${texts(messages)}`,
  );
  const long = new Date(HOST_START - 60_000);
  fs.utimesSync(bare, long, long);
  messages = await offerWith([]);
  check(restartOffer(messages), `and written before: ${texts(messages)}`);
  // This extension updated in turn, its new folder installed even before
  // this host started.
  const ownNext = path.join(root, `${OWN_ID}-0.0.1`);
  layFolder(ownNext, HOST_START - 60_000);
  messages = await offerWith([]);
  check(
    reloadOffer(messages),
    `this host's own extension running an older folder than installed makes it a window reload, whenever the update landed: ${texts(messages)}`,
  );
  editor.running = [{ id: OWN_ID, extensionUri: { fsPath: ownNext } }];
  layFolder(ownNext, Date.now());
  messages = await offerWith([]);
  check(
    restartOffer(messages),
    `swapped in at once, as VS Code does for an extension not yet started, it runs its newest folder: a restart, though installed since this host started: ${texts(messages)}`,
  );
  editor.running = [{ id: OWN_ID, extensionUri: { fsPath: own } }];
  fs.rmSync(ownNext, { recursive: true });

  console.log("-- a click on a restart that no longer serves");
  await offerWith([new TabInputWebview("mainThreadWebview-markdown.preview")]);
  let click;
  editor.answer = new Promise((resolve) => (click = resolve));
  messages = await offerWith([]); // a restart again, its click held back
  editor.answer = "Reload Window";
  check(restartOffer(messages), `a restart offered: ${texts(messages)}`);
  layFolder(other("2.1.336"), Date.now());
  click("Restart Extensions");
  await sleep(50);
  messages = drain();
  check(
    !editor.commands.includes("workbench.action.restartExtensionHost") &&
      reloadOffer(messages),
    `an update landing before the click: the click restarts nothing and offers a window reload afresh: ${texts(messages)}`,
  );
  check(
    editor.commands.includes("workbench.action.reloadWindow"),
    "whose button reloads the window",
  );
  editor.answer = undefined;
  editor.commands.length = 0;
  check(
    (await offerWith([])).length === 0,
    "and the pass after it does not offer it again",
  );
  fs.rmSync(other("2.1.335"), { recursive: true });
  fs.rmSync(other("2.1.336"), { recursive: true });
  editor.answer = new Promise((resolve) => (click = resolve));
  messages = await offerWith([]);
  editor.answer = undefined;
  check(
    restartOffer(messages),
    `with nothing waiting, a restart offered again: ${texts(messages)}`,
  );
  editor.tabs = [new TabInputCustom(FILE, "antigravity.artifactEditor")];
  click("Restart Extensions");
  await sleep(50);
  messages = drain();
  check(
    !editor.commands.includes("workbench.action.restartExtensionHost") &&
      reloadOffer(messages),
    `a webview tab opening before the click does the same: ${texts(messages)}`,
  );
  editor.answer = new Promise((resolve) => (click = resolve));
  messages = await offerWith([]);
  editor.answer = undefined;
  click("Restart Extensions");
  await sleep(50);
  check(
    restartOffer(messages) &&
      editor.commands.includes("workbench.action.restartExtensionHost"),
    `with nothing changed by the click, the click restarts: ${texts(messages)}`,
  );
  editor.commands.length = 0;

  editor.tabs = [];
  await setSetting(false); // the side bar, back to the primary side bar
  messages = drain();
  check(
    messages.length === 1 &&
      /moves back to the primary side bar and takes the editor selection into its chat and moves editor comments to the conversation on screen after a window reload/.test(
        messages[0].msg,
      ) &&
      messages[0].items[0] === "Reload Window",
    `with the side bar pending too, one window reload covers every change: ${texts(messages)}`,
  );
  await setSetting(true);
  drain();
  editor.settings[FOLLOW] = false;

  console.log("-- attaching the selection, after the restart");
  const chat = fakeChat("/c/A");
  const ours = (id) =>
    chat.pending(id).filter((c) => c.id.startsWith("antigravity-patch-"));
  const show = (id) => JSON.stringify(ours(id).map((c) => c.lines));
  globalThis[Symbol.for(API_SLOT)] = chat.manager;
  try {
    start();
    await sleep(50);
    check(drain().length === 0, "no offer once the hook runs");
    select(2, 3, 4, 1);
    await sleep(400);
    const [first] = ours("A");
    check(
      ours("A").length === 1 &&
        first.content === "three\nfour\nfive" &&
        first.lines.join() === "2,5" &&
        first.comment === NOTE,
      `a selection is pending in the conversation on screen, whole lines: ${show("A")}`,
    );
    select(5, 0, 6, 0);
    await sleep(400);
    check(
      show("A") === "[[5,6]]",
      `a new selection replaces it, a line ending at column 0 left out: ${show("A")}`,
    );
    chat.take();
    select(5, 0, 6, 0);
    await sleep(700);
    check(chat.take().length === 0, "the same lines again change nothing");

    chat.send();
    await sleep(400);
    check(
      show("A") === "[[5,6]]" && ours("A")[0].id !== first.id,
      `after a message took it, the lines still selected are pending again: ${show("A")}`,
    );

    chat.go("/c/B");
    await sleep(50);
    check(
      show("B") === "[[5,6]]",
      `another conversation gets them: ${show("B")}`,
    );
    chat.take();
    chat.go("/c/A");
    await sleep(50);
    check(chat.take().length === 0, "back in the first, its comment holds");
    select(0, 0, 0, 3);
    await sleep(400);
    check(
      show("A") === "[[0,1]]" && show("B") === "[[5,6]]",
      `a new selection replaces the comment on screen only: A ${show("A")}, B ${show("B")}`,
    );
    chat.go("/c/B");
    await sleep(50);
    check(
      show("B") === "[[0,1]]",
      `entering the other conversation brings it up to date: ${show("B")}`,
    );
    select(1, 2, 1, 2);
    await sleep(400);
    check(
      show("B") === "[]" && show("A") === "[[0,1]]",
      `an empty selection takes the comment out: B ${show("B")}, A ${show("A")}`,
    );

    console.log("-- a new conversation");
    chat.go("/");
    select(3, 0, 4, 4);
    await sleep(400);
    check(
      show("draft") === "[[3,5]]",
      `pending in the draft: ${show("draft")}`,
    );
    chat.send("/c/N");
    await sleep(900);
    check(
      show("draft") === "[]" && show("N") === "[[3,5]]",
      `once sent, the new conversation holds it once: draft ${show("draft")}, N ${show("N")}`,
    );

    console.log("-- comments left in the editor, natively");
    select(1, 2, 1, 2); // no selection from here on
    chat.go("/c/A");
    await sleep(700);
    chat.take();
    const kept = await chat.comment("look here");
    chat.go("/c/B");
    await sleep(700);
    check(
      chat.where(kept).join() === "A",
      `a comment stays with the conversation it was left in: ${chat.where(kept)}`,
    );

    console.log("-- comments following the conversation");
    await setSetting(true, FOLLOW);
    await sleep(700);
    check(
      chat.where(kept).join() === "B",
      `turning it on moves the comment to the conversation on screen: ${chat.where(kept)}`,
    );
    check(drain().length === 0, "with no refresh, the hook already running");
    chat.go("/c/A");
    await sleep(700);
    check(
      chat.where(kept).join() === "A",
      `it moves along: ${chat.where(kept)}`,
    );
    chat.go("/");
    await sleep(700);
    check(
      chat.where(kept).join() === "draft",
      `into a new conversation too: ${chat.where(kept)}`,
    );
    const second = await chat.comment("and here");
    chat.go("/c/B");
    await sleep(700);
    check(
      chat.where(kept).join() === "B" && chat.where(second).join() === "B",
      `every comment left in the editor moves: ${chat.where(kept)}, ${chat.where(second)}`,
    );
    chat.take();
    chat.go("/c/B");
    await sleep(700);
    check(
      chat.take().length === 0,
      "entering the conversation they sit in changes nothing",
    );
    chat.drop(second);
    chat.go("/c/A");
    await sleep(700);
    check(
      chat.where(second).length === 0 && chat.where(kept).join() === "A",
      `one deleted in the chat stays out: ${chat.where(second)}, ${chat.where(kept)}`,
    );
    chat.send();
    await sleep(700);
    check(
      chat.where(kept).length === 0,
      `a message takes them: ${chat.where(kept)}`,
    );

    console.log("-- a comment left behind before following");
    await setSetting(false, FOLLOW);
    await sleep(100);
    const behind = await chat.comment("left behind");
    chat.go("/c/B");
    await sleep(700);
    chat.send(); // from B: the editor threads close, the copy in A stays
    await sleep(400);
    check(
      chat.where(behind).join() === "A",
      `natively, its copy outlives the thread: ${chat.where(behind)}`,
    );
    await setSetting(true, FOLLOW);
    await sleep(700);
    check(
      chat.where(behind).length === 0,
      `following drops the copy whose thread is gone: ${chat.where(behind)}`,
    );

    console.log("-- turning both off");
    select(0, 0, 0, 3);
    await sleep(400);
    const theirs = { commentId: "user-comment", comment: "keep me" };
    chat.leave("A", theirs);
    const mine = await chat.comment("mine");
    await setSetting(false, SELECTION);
    await sleep(900); // the chat reports the delete on screen first
    check(
      ["A", "B", "N", "draft"].every((id) => ours(id).length === 0),
      `the selection's comments leave every conversation: A ${show("A")}, N ${show("N")}`,
    );
    check(
      chat.pending("A").some((c) => c.id === "user-comment") &&
        chat.where(mine).join() === "B",
      `the user's own comments stay: ${JSON.stringify(chat.pending("A").map((c) => c.id))}, ${chat.where(mine)}`,
    );
    await setSetting(false, FOLLOW);
    await sleep(100);
    check(hookOf("1.1.0") === "on", "the API hook stays on disk, inert");
    check(drain().length === 0, "and nothing asks for a refresh");
    chat.take();
    select(4, 0, 5, 2);
    chat.go("/c/A");
    await sleep(700);
    check(
      chat.take().length === 0,
      "a selection or a route change then changes nothing",
    );
  } finally {
    delete globalThis[Symbol.for(API_SLOT)];
    editor.editor = undefined;
  }

  console.log("-- the uninstall hook");
  start();
  check(
    hookOf("1.1.0") === "on" &&
      frameHoldState(
        fs.readFileSync(path.join(folder("1.1.0"), native.hostFile), "latin1"),
      ) === "on",
    "1.1.0 carries the API hook and the frame hold, both chat settings off, before the uninstall hook runs",
  );
  stop();
  check(stateOf("1.1.0") === "on", "1.1.0 carries the patch before the hook");
  for (const file of fs.readdirSync(path.join(REPO, "out"))) {
    fs.copyFileSync(path.join(REPO, "out", file), path.join(own, "out", file));
  }
  execFileSync(process.execPath, [
    path.join(own, "out", "uninstall.js"),
    "--type=extension-post-uninstall",
  ]);
  check(identical("1.1.0"), "the hook restored 1.1.0 byte for byte");
  check(stateOf("1.0.0") === "on", "and left 1.0.0, pending removal, alone");
}

const source =
  process.argv[2] ??
  findInstalls([path.join(os.homedir(), ".vscode", "extensions")])[0]?.dir;
if (!source) {
  console.error("No Antigravity install found: pass its folder.");
  process.exitCode = 2;
} else {
  env = fs.mkdtempSync(path.join(os.tmpdir(), "gap-smoke-"));
  root = path.join(env, "extensions");
  userData = path.join(env, "user-data");
  own = path.join(root, `${OWN_ID}-0.0.0`);
  try {
    native = nativeBytes(path.resolve(source));
    console.log(
      `${path.basename(path.resolve(source))}${native.stripped ? ", stripped of the patch it carries" : ""}`,
    );
    await scenarios();
  } catch (err) {
    check(false, `threw: ${err?.stack ?? err}`);
  } finally {
    stop();
    fs.rmSync(env, { recursive: true, force: true });
  }
  console.log(failures ? `${failures} FAILED` : "all passed");
  process.exitCode = failures ? 1 : 0;
}
