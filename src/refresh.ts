// The refreshes that bring a change into the window it was made in, and the
// lightest one a set of changes takes.
//
// VS Code reads view containers from the manifests it scans as a window
// starts, and only a window reload scans them again. Antigravity's host code
// runs as Antigravity read it when it activated, and a restart of extensions
// reads it again: every extension host stops and starts anew with the
// extensions as this window last resolved them, from the same folders, and
// the views of the side bars and the panel are made again by the code read
// then. The restart is the lighter refresh, which keeps editors, terminals
// and the layout, but it makes no webview open in an editor tab again: a
// custom editor, such as Antigravity's artifact viewer, or a webview panel,
// such as a Markdown preview, keeps its old page with nothing behind it,
// while a window reload has its extension make it again or closes it.
//
// Nor does the restart load an update that waits in the window. VS Code puts
// an update into a new folder beside the old one, and an extension that has
// already started keeps running from the old folder until a window reload,
// or the restart VS Code itself offers for its updates, which no command
// runs. A restart of extensions then would end every extension's work and
// still leave the update waiting, so it is offered only while none waits.

import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { compareVersions, readObsolete } from "./antigravity";

export type Refresh = "extensions" | "window";

// The labels are those VS Code puts on its own buttons for the two.
const OFFERS: Record<
  Refresh,
  { label: string; command: string; after: string }
> = {
  extensions: {
    label: "Restart Extensions",
    command: "workbench.action.restartExtensionHost",
    after: "after extensions restart",
  },
  window: {
    label: "Reload Window",
    command: "workbench.action.reloadWindow",
    after: "after a window reload",
  },
};

// Whether an editor tab holds a custom editor or a webview panel, whichever
// extension it belongs to.
function webviewTabOpen(): boolean {
  return vscode.window.tabGroups.all.some((group) =>
    group.tabs.some(
      (tab) =>
        tab.input instanceof vscode.TabInputCustom ||
        tab.input instanceof vscode.TabInputWebview,
    ),
  );
}

// An extension folder's id and version by VS Code's naming: the id, a dash
// and the version, then a dash and the target platform where the install has
// one (anthropic.claude-code-2.1.336-darwin-arm64).
const VERSION_FOLDER_RE = /^(.+?)-(\d+(?:\.\d+)+)(?:-[a-z][\w-]*)?$/i;

// When VS Code finished installing a folder: the time it writes into the
// package.json there, else that file's own time.
function installedAt(dir: string): number {
  const manifest = path.join(dir, "package.json");
  try {
    const stamp = (
      JSON.parse(fs.readFileSync(manifest, "utf8")) as {
        __metadata?: { installedTimestamp?: unknown };
      }
    ).__metadata?.installedTimestamp;
    return typeof stamp === "number" ? stamp : fs.statSync(manifest).mtimeMs;
  } catch {
    return 0;
  }
}

// Whether an update of any extension waits in this window, read from the
// extensions roots, where only an extension with another folder beside its
// newest can have one. For an extension this host runs, the answer is exact:
// the folder it runs from against its newest install, leaving out the
// folders pending removal. The extensions API does not see another host's
// extensions, so there the newest install counts as waiting when it was
// installed after this host started, which no host running now can have
// loaded, since whatever loads an update starts every host, this one
// included. An update that an earlier restart left waiting thus goes unseen,
// and one that VS Code swapped in at once, as it does for an extension not
// yet started, reads as waiting, which costs only the heavier refresh.
export function updateWaits(roots: readonly string[]): boolean {
  const running = new Map<string, string>();
  for (const extension of vscode.extensions.all) {
    running.set(
      extension.id.toLowerCase(),
      path.resolve(extension.extensionUri.fsPath),
    );
  }
  const hostStart = Date.now() - process.uptime() * 1000;
  for (const root of roots.map((dir) => path.resolve(dir))) {
    let names: string[];
    try {
      names = fs.readdirSync(root);
    } catch {
      continue;
    }
    const byId = new Map<string, { name: string; version: string }[]>();
    for (const name of names) {
      const m = VERSION_FOLDER_RE.exec(name);
      if (!m) continue;
      const id = m[1].toLowerCase();
      byId.set(id, [...(byId.get(id) ?? []), { name, version: m[2] }]);
    }
    let obsolete: Set<string> | undefined;
    for (const [id, folders] of byId) {
      if (folders.length < 2) continue;
      const pendingRemoval = (obsolete ??= readObsolete(root));
      const newest = folders
        .filter(
          (folder) =>
            !pendingRemoval.has(folder.name) &&
            fs.existsSync(path.join(root, folder.name, "package.json")),
        )
        .sort((a, b) => compareVersions(b.version, a.version))[0];
      if (!newest) continue;
      const dir = path.join(root, newest.name);
      const mine = running.get(id);
      if (mine !== undefined && path.dirname(mine) === root) {
        if (mine !== dir) return true;
      } else if (installedAt(dir) > hostStart) {
        return true;
      }
    }
  }
  return false;
}

// The lightest refresh that brings in every change, given the refresh each
// one takes (`needs`). A restart of extensions starts Antigravity from the
// folder this window loaded it from, so it serves only while that folder is
// the one the changes went to (`restartReaches`), while no editor tab shows a
// webview, and while no update waits in the extensions roots (`roots`), asked
// last since it reads them.
export function lightest(
  needs: readonly Refresh[],
  restartReaches: boolean,
  roots: readonly string[],
): Refresh {
  return needs.every((need) => need === "extensions") &&
    restartReaches &&
    !webviewTabOpen() &&
    !updateWaits(roots)
    ? "extensions"
    : "window";
}

// One notification, `message` completed by when the change shows, with the
// button that runs the refresh. A restart is decided again at the click
// (`decide`), since an update can land, or a webview tab open, in between:
// where it no longer serves, the click runs nothing and asks for a fresh
// offer (`reoffer`), so the button never runs a refresh it does not name. A
// reload serves at any time.
export function offer(
  message: string,
  refresh: Refresh,
  decide: () => Refresh,
  reoffer: () => void,
): void {
  const { label, command, after } = OFFERS[refresh];
  void vscode.window
    .showInformationMessage(`${message} ${after}.`, label)
    .then((choice) => {
      if (choice !== label) return;
      if (refresh === "extensions" && decide() !== "extensions") reoffer();
      else void vscode.commands.executeCommand(command);
    });
}
