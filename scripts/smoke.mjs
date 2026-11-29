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
const { state: editor } = require(SHIM);
const extension = require("../out/extension.js");
const side = require("../out/sideBar.js");
const { findInstalls } = require("../out/antigravity.js");

const SETTING = "googleAntigravityPatch.secondarySideBar";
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
  const stripped = side.reconcile(dir, false).wrote;
  return {
    hostFile,
    stripped,
    manifest: fs.readFileSync(path.join(dir, "package.json")),
    host: fs.readFileSync(path.join(dir, hostFile)),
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
const identical = (version) =>
  fs
    .readFileSync(path.join(folder(version), "package.json"))
    .equals(native.manifest) &&
  fs
    .readFileSync(path.join(folder(version), native.hostFile))
    .equals(native.host);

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

async function setSetting(value) {
  editor.settings[SETTING] = value;
  for (const listener of [...editor.configListeners]) {
    listener({ affectsConfiguration: (key) => SETTING.startsWith(key) });
  }
  await sleep(300);
}

async function scenarios() {
  fs.mkdirSync(path.join(own, "out"), { recursive: true });
  layCaches();
  load("1.0.0");

  console.log("-- off by default");
  const ms = start();
  check(
    identical("1.0.0") && drain().length === 0,
    `activation with the setting off writes and says nothing (${ms.toFixed(1)} ms)`,
  );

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
  let messages = drain();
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
    identical("1.0.0"),
    "both files are byte-identical to Antigravity's again",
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
    identical("1.0.0") &&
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
  // A host restart reuses the manifest VS Code scanned while installing.
  load("1.1.0", JSON.parse(native.manifest.toString("utf8")));
  start();
  messages = drain();
  check(
    messages.length === 1 &&
      /to a tab in the secondary side bar/.test(messages[0].msg),
    `a host restart on the install-time manifest brings an offer: ${texts(messages)}`,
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
  check(hostOf("1.2.0") === "off", "and its host code stays native");
  stop();
  fs.rmSync(folder("1.2.0"), { recursive: true });

  console.log("-- the uninstall hook");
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
  own = path.join(root, "zeyutang.google-antigravity-patch-0.0.0");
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
