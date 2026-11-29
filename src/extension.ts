// Activation: keeps every Antigravity install in step with the settings, at
// startup, on a settings change, and when an Antigravity update lands, and
// offers the window reload a change needs: VS Code reads view containers from
// the manifests it scans when a window starts, and Antigravity's host code
// runs as loaded then. The frame hold (frameHold.ts) takes no setting and
// goes in whenever this extension runs.

import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { ANTIGRAVITY_ID, Install, findInstalls } from "./antigravity";
import { ChatPatch } from "./chat";
import { FrameHoldState } from "./frameHold";
import { diskFrameHoldState, diskHookState, reconcile } from "./install";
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
// into one. An update extracts its version folder over several events, so a
// change in an extensions root waits for them to settle.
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
// their copies.
function extensionRoots(context: vscode.ExtensionContext): string[] {
  const roots = new Set<string>();
  const loaded = vscode.extensions.getExtension(ANTIGRAVITY_ID);
  if (loaded) roots.add(path.dirname(loaded.extensionUri.fsPath));
  roots.add(path.dirname(context.extensionUri.fsPath));
  return [...roots].filter((root) => fs.existsSync(root));
}

// Calls back on a change to an Antigravity version folder or to the list of
// folders pending removal. A root that cannot be watched leaves updates to
// the next startup or settings change.
function watchRoot(root: string, onChange: () => void): vscode.Disposable {
  try {
    const watcher = fs.watch(root, (_event, name) => {
      const file = name?.toString();
      if (file?.startsWith(`${ANTIGRAVITY_ID}-`) || file === ".obsolete") {
        onChange();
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
  // What the last reload offer named, so a pass that finds the same reload
  // pending does not ask again.
  private offered: string | undefined;
  private readonly errors = new Set<string>();
  private readonly chat: ChatPatch;
  // The frame hold in the host code this window's Antigravity runs: what the
  // disk held when this extension activated, before its first pass, since
  // Antigravity loads its code as it activates, at startup like this one.
  // Should it load after that pass, the offer asks for a reload it does not
  // need.
  private readonly holdLoaded: FrameHoldState | undefined;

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
        watchRoot(root, () => this.schedule(INSTALL_DELAY_MS)),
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
    for (const install of installs) {
      try {
        const pass = reconcile(
          install.dir,
          { sideBar: on, hook: selection || follow, frameHold: true },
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
    this.offerReload(installs);
  }

  // Offers a reload when the window runs Antigravity otherwise than its next
  // reload will: shown elsewhere, without the hook the chat settings need, or
  // without the frame hold. The window shows the manifest it scanned at
  // startup, which the extensions API returns as packageJSON. The reload
  // starts the loaded folder unless an update has replaced it (the old folder
  // then pending removal), and then the newest. A host restart after an
  // update reuses the manifest VS Code scanned while installing it, before
  // this patch ran, so the pass the restart brings finds the difference and
  // offers again. A hook the window runs but the disk no longer holds needs
  // no reload: with the setting off, nothing uses it.
  private offerReload(installs: Install[]): void {
    const loaded = vscode.extensions.getExtension(ANTIGRAVITY_ID);
    if (!loaded) return;
    const loadedDir = path.resolve(loaded.extensionUri.fsPath);
    const next =
      installs.find((install) => path.resolve(install.dir) === loadedDir) ??
      installs[0];
    if (!next) return;
    const changes: string[] = [];
    const now = inSecondary(manifestState(loaded.packageJSON));
    const after = inSecondary(diskState(next.dir));
    if (now !== after) {
      changes.push(
        after
          ? "moves to a tab in the secondary side bar"
          : "moves back to the primary side bar",
      );
    }
    if (this.chat.needsReload && diskHookState(next.dir) === "on") {
      const settings = vscode.workspace.getConfiguration();
      if (settings.get<boolean>(SELECTION, false)) {
        changes.push("takes the editor selection into its chat");
      }
      if (settings.get<boolean>(FOLLOW, false)) {
        changes.push("moves editor comments to the conversation on screen");
      }
    }
    if (this.holdLoaded === "off" && diskFrameHoldState(next.dir) === "on") {
      changes.push("stops flashing when you switch back to it");
    }
    const pending = changes.join(" and ");
    if (!pending) {
      this.offered = undefined;
      return;
    }
    if (this.offered === pending) return;
    this.offered = pending;
    const reload = "Reload Window";
    void vscode.window
      .showInformationMessage(
        `Google Antigravity Patch: Antigravity ${pending} after a window reload.`,
        reload,
      )
      .then((choice) => {
        if (choice === reload) {
          void vscode.commands.executeCommand("workbench.action.reloadWindow");
        }
      });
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
