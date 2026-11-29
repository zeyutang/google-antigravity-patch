// One pass over one Antigravity install: its manifest and its host code
// brought in line with the settings, each file written only when it changes.
//
// No vscode import, so the uninstall hook can use it from plain Node.

import * as fs from "fs";
import * as path from "path";
import { HookState, apiHookState, setApiHook } from "./apiHook";
import { FrameHoldState, frameHoldState, setFrameHold } from "./frameHold";
import {
  HostState,
  SideBarState,
  hostState,
  manifestState,
  setHost,
  setManifest,
} from "./sideBar";

export interface Wanted {
  sideBar: boolean; // antigravityPatch.secondarySideBar
  hook: boolean; // attachSelection or commentsFollowConversation, see chat.ts
  frameHold: boolean; // on while this extension is installed, see frameHold.ts
}

export const NATIVE: Wanted = { sideBar: false, hook: false, frameHold: false };

export interface Pass {
  state: SideBarState; // the manifest's, after the pass
  host: HostState; // the side bar seed in the host code, after the pass
  hook: HookState; // the API hook in the host code, after the pass
  frameHold: FrameHoldState; // the frame hold in the host code, after the pass
  wrote: boolean; // whether either file was rewritten
}

type Json = Record<string, unknown>;

// VS Code writes an installed manifest as JSON.stringify(manifest, null, "\t")
// with no final newline (updateManifestMetadata, when it records __metadata),
// so writing it back the same way reproduces the installed file byte for
// byte. A manifest in another layout keeps its indent and final newline.
function serialize(manifest: unknown, raw: string): string {
  const indent = /\n([ \t]+)"/.exec(raw)?.[1] ?? "\t";
  return (
    JSON.stringify(manifest, null, indent) + (raw.endsWith("\n") ? "\n" : "")
  );
}

// Through a temporary file and a rename, so a window scanning the folder
// meanwhile never reads half a file.
function writeAtomic(
  file: string,
  content: string,
  encoding: BufferEncoding,
): void {
  const tmp = `${file}.${process.pid}.gap-tmp`;
  try {
    fs.writeFileSync(tmp, content, encoding);
    fs.renameSync(tmp, file);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // nothing left to clean
    }
    throw err;
  }
}

// The host code file the manifest names, or extension.js.
export function hostFile(dir: string, manifest: unknown): string {
  const main =
    typeof manifest === "object" && manifest !== null
      ? (manifest as Json).main
      : undefined;
  return path.join(dir, typeof main === "string" ? main : "extension.js");
}

// The host code on disk, or undefined when it cannot be read.
function diskHost(dir: string): string | undefined {
  try {
    const manifest: unknown = JSON.parse(
      fs.readFileSync(path.join(dir, "package.json"), "utf8"),
    );
    return fs.readFileSync(hostFile(dir, manifest), "latin1");
  } catch {
    return undefined;
  }
}

// The API hook as the host code on disk holds it, or "missing" when that
// code cannot be read.
export function diskHookState(dir: string): HookState {
  const js = diskHost(dir);
  return js === undefined ? "missing" : apiHookState(js);
}

// The frame hold as the host code on disk holds it, likewise.
export function diskFrameHoldState(dir: string): FrameHoldState {
  const js = diskHost(dir);
  return js === undefined ? "missing" : frameHoldState(js);
}

// Brings one install in line with `wanted`. onManifestWrite runs just before
// and just after the manifest is rewritten (for VS Code's manifest cache, see
// scannerCache.ts).
export function reconcile(
  dir: string,
  wanted: Wanted,
  onManifestWrite: () => void = () => undefined,
): Pass {
  const manifestPath = path.join(dir, "package.json");
  const raw = fs.readFileSync(manifestPath, "utf8");
  const manifest: unknown = JSON.parse(raw);
  const moved = setManifest(manifest, wanted.sideBar);
  const state = manifestState(manifest);

  // The side bar seed follows the container, seeded exactly while this patch
  // holds it in the secondary side bar, the API hook follows the settings
  // that use it, and the frame hold follows wanted.frameHold.
  // The code is spliced as latin1, one char per byte, so every byte the
  // splices do not touch is written back as it was.
  const hostPath = hostFile(dir, manifest);
  let host: HostState = "missing";
  let hook: HookState = "missing";
  let frameHold: FrameHoldState = "missing";
  let spliced = false;
  if (fs.existsSync(hostPath)) {
    const js = fs.readFileSync(hostPath, "latin1");
    const next = setFrameHold(
      setApiHook(setHost(js, state === "on"), wanted.hook),
      wanted.frameHold,
    );
    if (next !== js) {
      writeAtomic(hostPath, next, "latin1");
      spliced = true;
    }
    host = hostState(next);
    hook = apiHookState(next);
    frameHold = frameHoldState(next);
  }

  // The manifest goes last: it decides the state the next pass reads, so a
  // pass cut short is simply redone.
  if (moved) {
    onManifestWrite();
    writeAtomic(manifestPath, serialize(manifest, raw), "utf8");
    onManifestWrite();
  }
  return { state, host, hook, frameHold, wrote: moved || spliced };
}
