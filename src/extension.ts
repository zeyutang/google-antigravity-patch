// Activation: keeps every Antigravity install in step with the settings, at
// startup, on a settings change, and when an Antigravity update lands, and
// offers the lightest refresh that brings a change into this window
// (refresh.ts): a window reload for a view container moved in a manifest, a
// restart of extensions for Antigravity's host code, and none for a chat
// setting whose hook already runs. The frame hold (frameHold.ts) and the API
// hook (apiHook.ts) take no setting and go in whenever this extension runs,
// so the restart that brings in the hold brings in the hook too, and a chat
// setting turned on after it applies at once.

import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import {
  ANTIGRAVITY_ID,
  Install,
  findInstalls,
  installComplete,
} from "./antigravity";
import { ChatPatch } from "./chat";
import { FrameHoldState } from "./frameHold";
import { diskFrameHoldState, diskHookState, reconcile } from "./install";
import { Refresh, lightest, offer } from "./refresh";
import { deleteScannerCaches, userDataDir } from "./scannerCache";
import { SideBarState, manifestState } from "./sideBar";

const SIDE_BAR = "antigravityPatch.secondarySideBar";
const SELECTION = "antigravityPatch.attachSelection";
const FOLLOW = "antigravityPatch.commentsFollowConversation";
const SETTINGS = [SIDE_BAR, SELECTION, FOLLOW];

// globalState key for the warnings shown once (per VS Code version, per
// Antigravity version) rather than at every startup.
const WARNED_KEY = "antigravityPatch.warned";

// A settings change runs the pass almost at once, folding a burst of events
// into one. A change in an extensions root waits for its events to settle,
// since a folder laid down file by file brings several, unless it is an
// install VS Code has finished, which lands whole (see rootChanged).
const SETTINGS_DELAY_MS = 100;
const INSTALL_DELAY_MS = 2000;

// VS Code shows a secondarySidebar view container from 1.106 on, the version
// Claude Code's own manifest switches to that contribution point at.
function supportsSecondarySideBar(version: string): boolean {
  const [major = 0, minor = 0] = version
    .split(".")
    .map((n) => parseInt(n, 10) || 0);
  return major > 1 || (major === 1 && minor >= 106);
}

function inSecondary(state: SideBarState): boolean {
  return state === "on" || state === "native";
}

function diskState(dir: string): SideBarState {
  try {
    return manifestState(
      JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")),
    );
  } catch {
    return "missing";
  }
}

// Roots that may hold Antigravity installs: the folder this window loaded it
// from (exact on any fork, remote host, or custom --extensions-dir), and the
// folder this extension sits in, which covers Antigravity installed but not
// loaded here. Other products' roots stay out, since this window never loads
// their copies. The same roots are read for any extension's update waiting.
function extensionRoots(context: vscode.ExtensionContext): string[] {
  const roots = new Set<string>();
  const loaded = vscode.extensions.getExtension(ANTIGRAVITY_ID);
  if (loaded) roots.add(path.dirname(loaded.extensionUri.fsPath));
  roots.add(path.dirname(context.extensionUri.fsPath));
  return [...roots].filter((root) => fs.existsSync(root));
}

// Calls back with the name of an Antigravity version folder that changed, or
// of the list of folders pending removal, which an update of any extension
// changes, so a restart offered before it gives way to a reload. A root that
// cannot be watched leaves updates to the next startup or settings change.
function watchRoot(
  root: string,
  onChange: (name: string) => void,
): vscode.Disposable {
  try {
    const watcher = fs.watch(root, (_event, name) => {
      const file = name?.toString();
      if (file?.startsWith(`${ANTIGRAVITY_ID}-`) || file === ".obsolete") {
        onChange(file);
      }
    });
    return { dispose: () => watcher.close() };
  } catch {
    return { dispose: () => undefined };
  }
}

class Patch implements vscode.Disposable {
  private readonly subscriptions: vscode.Disposable[];
  private timer: ReturnType<typeof setTimeout> | undefined;
  // What the last offer named and the refresh it offered, so a pass that
  // finds the same changes pending does not ask again.
  private offered: string | undefined;
  private readonly errors = new Set<string>();
  private readonly chat: ChatPatch;
  // The frame hold in the host code this window's Antigravity runs: what the
  // disk held when this extension activated, before its first pass, since
  // Antigravity loads its code as it activates, at startup like this one.
  // Should it load after that pass, the offer asks for a refresh it does not
  // need.
  private readonly holdLoaded: FrameHoldState | undefined;
  // The installs the last pass found, which tells a version folder that
  // lands anew from one this window already patched being replaced.
  private found = new Set<string>();

  constructor(private readonly context: vscode.ExtensionContext) {
    // Settles once Antigravity has activated, and then tells whether this
    // window runs its host code without the hook.
    this.chat = new ChatPatch(() => this.schedule(0));
    this.subscriptions = [
      this.chat,
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (SETTINGS.some((setting) => e.affectsConfiguration(setting))) {
          this.schedule(SETTINGS_DELAY_MS);
        }
      }),
      vscode.extensions.onDidChange(() => this.schedule(INSTALL_DELAY_MS)),
      ...extensionRoots(context).map((root) =>
        watchRoot(root, (name) => this.rootChanged(path.resolve(root, name))),
      ),
    ];
    const loaded = vscode.extensions.getExtension(ANTIGRAVITY_ID);
    this.holdLoaded = loaded
      ? diskFrameHoldState(loaded.extensionUri.fsPath)
      : undefined;
    this.run();
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    for (const subscription of this.subscriptions) subscription.dispose();
  }

  // A change in an extensions root. An install VS Code has finished lands
  // whole (see installComplete), so a version folder that lands anew holding
  // one is patched at once, and the restart VS Code offers for the update
  // starts it patched, where a pass after the settle delay lost the race to
  // a restart clicked sooner. The pass runs here rather than on a timer,
  // which the list of folders pending removal, rewritten right after, would
  // push back. Anything else waits for its events to settle, a folder this
  // window already patched included, since a reinstall replaces it.
  private rootChanged(dir: string): void {
    if (!this.found.has(dir) && installComplete(dir)) this.run();
    else this.schedule(INSTALL_DELAY_MS);
  }

  private schedule(delay: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.run();
    }, delay);
  }

  private run(): void {
    const settings = vscode.workspace.getConfiguration();
    const sideBar = settings.get<boolean>(SIDE_BAR, false);
    const selection = settings.get<boolean>(SELECTION, false);
    const follow = settings.get<boolean>(FOLLOW, false);
    const supported = supportsSecondarySideBar(vscode.version);
    if (sideBar && !supported) {
      this.warnOnce(
        `unsupported:${vscode.version}`,
        `the secondary side bar takes VS Code 1.106 or later, and this is ${vscode.version}.`,
      );
    }
    const on = sideBar && supported;
    const userData = userDataDir(this.context.globalStorageUri.fsPath);
    const dropCache = () => {
      if (userData) deleteScannerCaches(userData);
    };
    const installs = findInstalls(extensionRoots(this.context));
    this.found = new Set(installs.map((install) => install.dir));
    for (const install of installs) {
      try {
        const pass = reconcile(
          install.dir,
          { sideBar: on, hook: true, frameHold: true },
          dropCache,
        );
        if (on && pass.state === "missing") {
          this.warnOnce(
            `missing:${install.version}`,
            `Antigravity v${install.version} has no view container this patch can move.`,
          );
        }
        if ((selection || follow) && pass.hook === "missing") {
          this.warnOnce(
            `missing-hook:${install.version}`,
            `Antigravity v${install.version} has no comment manager this patch can reach, so attachSelection and commentsFollowConversation do nothing there.`,
          );
        }
      } catch (err) {
        this.errorOnce(
          `could not patch Antigravity v${install.version}: ${(err as Error).message}`,
        );
      }
    }
    this.chat.update({ selection, follow });
    this.offerRefresh(installs);
  }

  // Offers a refresh when the window runs Antigravity otherwise than its next
  // start will: shown elsewhere, which takes a window reload, or without the
  // hook the chat settings need or the frame hold, both in its host code,
  // which takes a restart of extensions. The window shows the manifest it
  // scanned at startup, which the extensions API returns as packageJSON. Its
  // next start uses the loaded folder unless an update has replaced it (the
  // old folder then pending removal), and then the newest, which a window
  // reload starts but a restart of extensions does not (see refresh.ts). The
  // restart VS Code itself offers for an update does start the newest, with
  // the manifest it scanned while installing it, before this patch ran, so
  // the pass that restart brings finds the difference and offers a reload. A
  // reload replaces the restart too while any extension's update waits, which
  // the restart would leave waiting (see refresh.ts). The hook is named only
  // while a chat setting is on: without one, nothing uses it, and it comes in
  // with the next start of Antigravity.
  private offerRefresh(installs: Install[]): void {
    const loaded = vscode.extensions.getExtension(ANTIGRAVITY_ID);
    if (!loaded) return;
    const loadedDir = path.resolve(loaded.extensionUri.fsPath);
    const next =
      installs.find((install) => path.resolve(install.dir) === loadedDir) ??
      installs[0];
    if (!next) return;
    const changes: { text: string; needs: Refresh }[] = [];
    const now = inSecondary(manifestState(loaded.packageJSON));
    const after = inSecondary(diskState(next.dir));
    if (now !== after) {
      changes.push({
        text: after
          ? "moves to a tab in the secondary side bar"
          : "moves back to the primary side bar",
        needs: "window",
      });
    }
    if (this.chat.needsRefresh && diskHookState(next.dir) === "on") {
      const settings = vscode.workspace.getConfiguration();
      if (settings.get<boolean>(SELECTION, false)) {
        changes.push({
          text: "takes the editor selection into its chat",
          needs: "extensions",
        });
      }
      if (settings.get<boolean>(FOLLOW, false)) {
        changes.push({
          text: "moves editor comments to the conversation on screen",
          needs: "extensions",
        });
      }
    }
    if (this.holdLoaded === "off" && diskFrameHoldState(next.dir) === "on") {
      changes.push({
        text: "stops flashing when you switch back to it",
        needs: "extensions",
      });
    }
    if (changes.length === 0) {
      this.offered = undefined;
      return;
    }
    const pending = changes.map((change) => change.text).join(" and ");
    const needs = changes.map((change) => change.needs);
    const reaches = path.resolve(next.dir) === loadedDir;
    const decide = () => lightest(needs, reaches, extensionRoots(this.context));
    const refresh = decide();
    const key = `${refresh} ${pending}`;
    if (this.offered === key) return;
    this.offered = key;
    // A restart clicked once it no longer serves (see offer) brings a pass at
    // once, which offers the reload for whatever is pending by then, even
    // where it offered the same before.
    offer(
      `Google Antigravity Patch: Antigravity ${pending}`,
      refresh,
      decide,
      () => {
        this.offered = undefined;
        this.schedule(0);
      },
    );
  }

  private warnOnce(key: string, text: string): void {
    const warned = this.context.globalState.get<string[]>(WARNED_KEY, []);
    if (warned.includes(key)) return;
    void this.context.globalState.update(WARNED_KEY, [...warned, key]);
    void vscode.window.showWarningMessage(`Google Antigravity Patch: ${text}`);
  }

  private errorOnce(text: string): void {
    if (this.errors.has(text)) return;
    this.errors.add(text);
    void vscode.window.showErrorMessage(`Google Antigravity Patch: ${text}`);
  }
}

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(new Patch(context));
}

export function deactivate(): void {
  // The Patch is disposed with the context's subscriptions.
}
