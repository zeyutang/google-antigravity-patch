// The hook that hands this extension Antigravity's running comment manager.
//
// Antigravity keeps the comments left in the editor in one object of its host
// code, a CommentsManager, built with the object that talks to the chat's
// views, and gives other extensions no handle on either. The hook stores the
// manager, as its constructor starts, in a global slot that chat.ts reads. It
// stores a reference and nothing more, so Antigravity runs exactly as before.
//
// It goes in whenever this extension runs, as the frame hold does, whether
// or not a setting uses it: Antigravity builds the manager once, as it
// activates, so a hook written only when a setting is turned on would wait
// for Antigravity to start again. Written always, it is running by the time
// a setting is turned on, once Antigravity has started after the first pass.
// The uninstall hook takes it off.
//
// No vscode import, so the uninstall hook can use it from plain Node.

export const API_SLOT = "antigravityPatch.commentsManager";

// The patched constructor opens with the marked statement, which comes off
// whole and leaves Antigravity's own bytes behind it. The same markers held
// the hook of 0.0.2, on another class, so a pass strips that one too.
const OPEN = "/*gap:api*/";
const CLOSE = "/*gap:apiEnd*/";
const FRAGMENTS = /\/\*gap:api\*\/[\s\S]*?\/\*gap:apiEnd\*\//g;
const HOOK = `${OPEN}globalThis[Symbol.for(${JSON.stringify(API_SLOT)})]=this;${CLOSE}`;

// Found from the class's own name, which the minifier keeps, rather than from
// the statements its constructor happens to start with.
export const CLASS = ".CommentsManager=class{";
const CONSTRUCTOR = /constructor\([^)]*\)\{/g;

// Just inside the class's constructor body, or undefined when the class is
// not declared exactly once or its first constructor belongs to some class
// declared further on.
function site(js: string): number | undefined {
  const at = js.indexOf(CLASS);
  if (at < 0 || js.indexOf(CLASS, at + 1) >= 0) return undefined;
  CONSTRUCTOR.lastIndex = at + CLASS.length;
  const m = CONSTRUCTOR.exec(js);
  if (!m || /\bclass\b/.test(js.slice(at + CLASS.length, m.index))) {
    return undefined;
  }
  return m.index + m[0].length;
}

export type HookState = "on" | "off" | "missing";

export function apiHookState(js: string): HookState {
  if (js.includes(OPEN)) return "on";
  return site(js) === undefined ? "missing" : "off";
}

// The host code with the hook in (on) or out (off). A build where the class
// is not found stays native, and the settings that need it do nothing.
export function setApiHook(js: string, on: boolean): string {
  const native = js.replace(FRAGMENTS, "");
  if (!on) return native;
  const at = site(native);
  return at === undefined
    ? native
    : native.slice(0, at) + HOOK + native.slice(at);
}
