// Checks the secondary side bar patch against an Antigravity install, on a
// copy in a temporary folder, so the install itself is never touched: the
// patch applies, a second pass changes nothing, the patched host code still
// compiles and its naming object reads "auxiliarybar", and turning the patch
// off gives back the bytes of both files it started from.
//
//   npm run check                       the newest install under ~/.vscode/extensions
//   npm run check -- <install folder>   any other, such as a freshly downloaded one

import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

const require = createRequire(import.meta.url);
const { findInstalls } = require("../out/antigravity.js");
const side = require("../out/sideBar.js");

let failures = 0;
function check(ok, what) {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures++;
}

// The naming object literal on its own, evaluated: it holds only string
// literals, so running it runs nothing of Antigravity's.
function naming(js) {
  const at = js.indexOf(`viewId:"${side.VIEW_ID}"`);
  if (at < 0) return undefined;
  const open = js.lastIndexOf("{", at);
  const close = js.indexOf("}", at);
  return vm.runInNewContext(`(${js.slice(open, close + 1)})`);
}

function main(source) {
  const manifestFile = "package.json";
  const hostFile =
    JSON.parse(fs.readFileSync(path.join(source, manifestFile), "utf8")).main ??
    "extension.js";

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gap-check-"));
  try {
    for (const file of [manifestFile, hostFile]) {
      fs.mkdirSync(path.dirname(path.join(tmp, file)), { recursive: true });
      fs.copyFileSync(path.join(source, file), path.join(tmp, file));
    }
    const read = (file) => fs.readFileSync(path.join(tmp, file));
    const manifest = () => JSON.parse(read(manifestFile).toString("utf8"));
    const host = () => read(hostFile).toString("latin1");

    // An install that carries the patch (the setting is on in this editor) is
    // checked from its stripped form, which is Antigravity's own bytes only
    // if restore is exact: pass an unpatched copy for an independent check.
    const stripped = side.reconcile(tmp, false).wrote;
    const original = {
      [manifestFile]: read(manifestFile),
      [hostFile]: read(hostFile),
    };
    console.log(
      `${path.basename(source)} (${hostFile}, ${original[hostFile].length} bytes${stripped ? ", stripped of the patch it carries" : ""})`,
    );

    const before = side.manifestState(manifest());
    if (before === "native") {
      console.log(
        "Antigravity puts its container in the secondary side bar itself: nothing to patch.",
      );
      return;
    }
    check(before === "off", `native manifest reads off (${before})`);
    check(
      side.hostState(host()) === "off",
      `native host code reads off (${side.hostState(host())})`,
    );

    const t0 = performance.now();
    const on = side.reconcile(tmp, true);
    const ms = (performance.now() - t0).toFixed(1);
    check(
      on.state === "on" && on.host === "on" && on.wrote,
      `apply: manifest ${on.state}, host code ${on.host} (${ms} ms)`,
    );

    const m = manifest();
    const moved = m.contributes.viewsContainers[side.SECONDARY] ?? [];
    check(
      moved.length === 1 && moved[0][side.MARK] !== undefined,
      "the container entry sits in secondarySidebar with its record",
    );
    const native = JSON.parse(original[manifestFile].toString("utf8"));
    check(
      JSON.stringify(m.contributes.views) ===
        JSON.stringify(native.contributes.views),
      "contributes.views is untouched",
    );
    try {
      new vm.Script(host(), { filename: hostFile });
      check(true, "patched host code compiles");
    } catch (err) {
      check(false, `patched host code compiles: ${err.message}`);
    }
    const patchedNaming = naming(host());
    const nativeNaming = naming(original[hostFile].toString("latin1"));
    check(
      patchedNaming?.viewLocation === "auxiliarybar" &&
        nativeNaming?.viewLocation === "sidebar",
      `naming object reads ${patchedNaming?.viewLocation} patched and ${nativeNaming?.viewLocation} native`,
    );
    check(
      JSON.stringify({ ...patchedNaming, viewLocation: "sidebar" }) ===
        JSON.stringify(nativeNaming),
      "the rest of the naming object is unchanged",
    );

    check(!side.reconcile(tmp, true).wrote, "a second apply changes nothing");

    const off = side.reconcile(tmp, false);
    check(
      off.state === "off" && off.host === "off",
      `restore: manifest ${off.state}, host code ${off.host}`,
    );
    for (const [file, bytes] of Object.entries(original)) {
      check(
        read(file).equals(bytes),
        `${file} is byte-identical to the original`,
      );
    }
    check(
      fs.readdirSync(tmp).every((name) => !name.includes(".gap-tmp")),
      "no temporary files are left",
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const source =
  process.argv[2] ??
  findInstalls([path.join(os.homedir(), ".vscode", "extensions")])[0]?.dir;
if (!source) {
  console.error("No Antigravity install found: pass its folder.");
  process.exitCode = 2;
} else {
  main(path.resolve(source));
  if (failures) process.exitCode = 1;
}
