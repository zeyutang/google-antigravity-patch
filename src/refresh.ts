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

import * as vscode from "vscode";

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

// The lightest refresh that brings in every change, given the refresh each
// one takes (`needs`). A restart of extensions starts Antigravity from the
// folder this window loaded it from, so it serves only while that folder is
// the one the changes went to (`restartReaches`), and only while no editor
// tab shows a webview.
export function lightest(
  needs: readonly Refresh[],
  restartReaches: boolean,
): Refresh {
  return needs.every((need) => need === "extensions") &&
    restartReaches &&
    !webviewTabOpen()
    ? "extensions"
    : "window";
}

// One notification, `message` completed by when the change shows, with the
// button that runs the refresh.
export function offer(message: string, refresh: Refresh): void {
  const { label, command, after } = OFFERS[refresh];
  void vscode.window
    .showInformationMessage(`${message} ${after}.`, label)
    .then((choice) => {
      if (choice === label) void vscode.commands.executeCommand(command);
    });
}
