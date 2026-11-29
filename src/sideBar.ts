// The secondary side bar patch.
//
// Antigravity contributes its view container (the one holding the webview
// view antigravity.panel) to the activity bar, so its interface opens in the
// primary side bar. The patch moves that container to the secondarySidebar
// contribution point, which VS Code 1.106 and later show as a tab of the
// secondary side bar, and tells Antigravity's host code that the view lives
// there now. Nothing else in Antigravity depends on the bar: its webview
// paints with --vscode-sideBar-background, which VS Code's secondary side bar
// paints with too.
//
// Each edit leaves a record in the file it changes, and undoing the recorded
// edits gives back the native bytes. So turning the setting off (or the
// uninstall hook) restores an install exactly, and a container Antigravity
// itself puts in the secondary side bar, which carries no record, is left
// alone.
//
// No vscode import, so the uninstall hook can use it from plain Node.

export const VIEW_ID = "antigravity.panel";
export const SECONDARY = "secondarySidebar";

// The property a moved container entry carries, saying where it was: the
// location key and the index within it. VS Code reads only id, title, and
// icon from a container entry, so the property is inert there. Its name is
// written into patched installs and does not follow the settings prefix: a
// renamed MARK would read an install patched under the old one as native,
// and never move it back.
export const MARK = "googleAntigravityPatch";

export type SideBarState =
  | "off" // in Antigravity's own place, outside the secondary side bar
  | "on" // moved to the secondary side bar by this patch
  | "native" // Antigravity itself puts it in the secondary side bar
  | "missing"; // no container holds VIEW_ID

export type HostState = "on" | "off" | "missing";

type Json = Record<string, unknown>;

interface Moved {
  movedFrom: string;
  index: number;
}

interface Site {
  containers: Json; // contributes.viewsContainers
  location: string; // the key of the list holding the entry
  list: unknown[];
  index: number;
  entry: Json;
}

function asObject(x: unknown): Json | undefined {
  return typeof x === "object" && x !== null && !Array.isArray(x)
    ? (x as Json)
    : undefined;
}

// The container entry whose views include VIEW_ID, wherever the manifest
// declares it.
function findSite(manifest: unknown): Site | undefined {
  const contributes = asObject(asObject(manifest)?.contributes);
  const views = asObject(contributes?.views);
  const containers = asObject(contributes?.viewsContainers);
  if (!views || !containers) return undefined;
  const id = Object.keys(views).find((key) => {
    const list = views[key];
    return Array.isArray(list) && list.some((v) => asObject(v)?.id === VIEW_ID);
  });
  if (id === undefined) return undefined;
  for (const location of Object.keys(containers)) {
    const list = containers[location];
    if (!Array.isArray(list)) continue;
    const index = list.findIndex((e) => asObject(e)?.id === id);
    const entry = asObject(list[index]);
    if (entry) return { containers, location, list, index, entry };
  }
  return undefined;
}

function movedRecord(entry: Json): Moved | undefined {
  const mark = asObject(entry[MARK]);
  return mark &&
    typeof mark.movedFrom === "string" &&
    typeof mark.index === "number"
    ? { movedFrom: mark.movedFrom, index: mark.index }
    : undefined;
}

function listAt(containers: Json, location: string): unknown[] {
  const list = containers[location];
  if (Array.isArray(list)) return list;
  const created: unknown[] = [];
  containers[location] = created;
  return created;
}

export function manifestState(manifest: unknown): SideBarState {
  const site = findSite(manifest);
  if (!site) return "missing";
  if (site.location !== SECONDARY) return "off";
  return movedRecord(site.entry) ? "on" : "native";
}

// Moves the container into the secondary side bar (on) or back to its
// recorded place (off), in place, and says whether the manifest changed.
//
// The list the container leaves stays, as an empty array, which VS Code
// registers nothing from, so its key keeps its position. A secondarySidebar
// list left empty by the move back goes. Moving back thus restores the native
// layout, key order included.
export function setManifest(manifest: unknown, on: boolean): boolean {
  const site = findSite(manifest);
  if (!site) return false;
  if (on) {
    if (site.location === SECONDARY) return false; // moved already, or native
    site.list.splice(site.index, 1);
    listAt(site.containers, SECONDARY).push({
      ...site.entry,
      [MARK]: { movedFrom: site.location, index: site.index },
    });
    return true;
  }
  const moved = movedRecord(site.entry);
  if (!moved) return false;
  const entry = { ...site.entry };
  delete entry[MARK];
  if (site.location !== SECONDARY) {
    // A record away from the secondary side bar moved nothing: drop it.
    site.list[site.index] = entry;
    return true;
  }
  site.list.splice(site.index, 1);
  if (site.list.length === 0) delete site.containers[SECONDARY];
  const home = listAt(site.containers, moved.movedFrom);
  home.splice(Math.min(moved.index, home.length), 0, entry);
  return true;
}

// The naming object Antigravity's activation configures its view with,
// {prefix:"antigravity",viewId:"antigravity.panel",...,viewLocation:"sidebar"}.
// Its viewLocation seeds the bar that closeChatView hides when Cmd/Ctrl+L
// closes the chat (antigravity.toggleChatFocus with "close"). A wrong seed
// still lands, since closeChatView finds the view still showing and switches
// to the other bar, but it flashes the primary side bar first, once per
// session. Anchored on the view id and bounded to the object literal, which
// holds no braces.
const NAMING = new RegExp(
  `(viewId:"${VIEW_ID.replace(/\./g, "\\.")}"[^{}]{0,800}?\\bviewLocation:)("sidebar")`,
  "g",
);

// The patched value reads /*gap:ssb*/"auxiliarybar"||/*gap:ssbEnd*/"sidebar":
// the marked fragment comes off whole and leaves the native value behind it.
const OPEN = "/*gap:ssb*/";
const CLOSE = "/*gap:ssbEnd*/";
const FRAGMENTS = /\/\*gap:ssb\*\/[\s\S]*?\/\*gap:ssbEnd\*\//g;

function namingSites(js: string): number {
  return js.match(NAMING)?.length ?? 0;
}

export function hostState(js: string): HostState {
  if (js.includes(OPEN)) return "on";
  return namingSites(js) === 1 ? "off" : "missing";
}

// The host code with the fragment in (on) or out (off). A build where the
// naming object is not found exactly once stays native: the move works
// without the seed, flash included.
export function setHost(js: string, on: boolean): string {
  const native = js.replace(FRAGMENTS, "");
  if (!on || namingSites(native) !== 1) return native;
  return native.replace(
    NAMING,
    (_match, head: string, value: string) =>
      `${head}${OPEN}"auxiliarybar"||${CLOSE}${value}`,
  );
}
