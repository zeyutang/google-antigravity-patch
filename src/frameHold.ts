// The frame hold, which keeps Antigravity's view from flashing when it is
// shown again.
//
// VS Code 1.148 lays each webview over its view with CSS anchor positioning,
// and takes the view container you switch away from out of the page. With
// its anchor gone, the hidden webview falls back to an iframe's default size,
// 300 by 150 px, until you switch back. Antigravity's page holds the chat in
// a frame of its own, served by the agy server, at 100% of the page, so the
// chat is laid out again at 300 by 150 each time the view is hidden, and
// again at full size each time it is shown. Until that second layout lands,
// the view shows the chat's 300 by 150 picture, or nothing: the flash.
//
// The hold keeps the chat frame at the size it last had while the page has
// that default size, so the chat sees no change and has nothing to redo when
// the view comes back. A page that really is 300 by 150 px, give or take a
// pixel for zoom, keeps the frame at the size it had before. Off that size
// the frame follows the page as Antigravity lays it out.
//
// The edit is a fragment of HTML, a style and a script, in the template
// Antigravity renders all its webview pages from, right after the chat
// frame's tag. It is marked by HTML comments, since it sits inside that
// template, and comes off whole, leaving Antigravity's own bytes behind.
//
// No vscode import, so the uninstall hook can use it from plain Node.

export type FrameHoldState = "on" | "off" | "missing";

// The chat frame's tag, by the id that the template and Antigravity's
// webview script (bridge.js) both use to find it.
export const FRAME_TAG = '<iframe id="jetski-frame"';
const FRAME_END = "</iframe>";

const OPEN = "<!--gap:hold-->";
const CLOSE = "<!--gap:holdEnd-->";
const FRAGMENTS = /<!--gap:hold-->[\s\S]*?<!--gap:holdEnd-->/g;

// The size an anchorless webview falls back to, with a pixel either way for
// the rounding a zoomed window brings.
const COLLAPSED =
  "(min-width:299px) and (max-width:301px) and (min-height:149px) and (max-height:151px)";

// The style holds the frame at the size the script last measured, for as
// long as the page has the collapsed size. The script measures the frame
// whenever the page changes size, except at the collapsed size, and looks it
// up by id each time, since Antigravity's retry swaps in a copy of it.
const STYLE = `<style>@media ${COLLAPSED}{#jetski-frame{width:var(--gap-shown-width,100%)!important;height:var(--gap-shown-height,100%)!important}}</style>`;
const SCRIPT = `<script>(function(){var collapsed=matchMedia("${COLLAPSED}");new ResizeObserver(function(){var frame=document.getElementById("jetski-frame");if(!frame||collapsed.matches)return;var box=frame.getBoundingClientRect();frame.style.setProperty("--gap-shown-width",box.width+"px");frame.style.setProperty("--gap-shown-height",box.height+"px")}).observe(document.documentElement)})()</script>`;

// One line with no backtick, ${, backslash, or quote mark other than ", so
// it reads the same inside a template literal or a single-quoted string.
export const FRAGMENT = `${OPEN}${STYLE}${SCRIPT}${CLOSE}`;

// Just after the chat frame's closing tag, or undefined unless the tag is
// found exactly once, closed before any other tag opens, within the same
// string or template literal (no backtick on the way).
function site(js: string): number | undefined {
  const at = js.indexOf(FRAME_TAG);
  if (at < 0 || js.indexOf(FRAME_TAG, at + 1) >= 0) return undefined;
  const end = js.indexOf(FRAME_END, at);
  if (end < 0 || /[<`]/.test(js.slice(at + 1, end))) return undefined;
  return end + FRAME_END.length;
}

export function frameHoldState(js: string): FrameHoldState {
  if (js.includes(OPEN)) return "on";
  return site(js) === undefined ? "missing" : "off";
}

// The host code with the hold in (on) or out (off). A build where the frame
// is not found stays native.
export function setFrameHold(js: string, on: boolean): string {
  const native = js.replace(FRAGMENTS, "");
  if (!on) return native;
  const at = site(native);
  return at === undefined
    ? native
    : native.slice(0, at) + FRAGMENT + native.slice(at);
}
