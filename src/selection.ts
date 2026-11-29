// The attachSelection setting at run time: keeps the lines selected in the
// active editor attached to Antigravity's chat as a pending comment, the kind
// its gutter "+" adds, so the next message carries them with no shortcut.
//
// The chat holds pending comments per conversation, sends those of the
// conversation on screen with its next message and drops them, and adds or
// deletes a comment only in the conversation on screen. So the comment is
// kept per route of the chat (/c/<id> for a conversation, / for a new one),
// which the chat reports whenever it changes: entering a route brings the
// comment it holds up to date before a message can leave from there. A
// selection stays attached while it stays selected, message after message,
// as Claude Code's does.
//
// It all goes through the object the API hook (apiHook.ts) stores, checked
// for the members listed in AntigravityApi and ChatView before any use.

import * as vscode from "vscode";
import { ANTIGRAVITY_ID } from "./antigravity";
import { API_SLOT } from "./apiHook";

// Comment ids this extension owns: the only ones it ever deletes.
const PREFIX = "antigravity-patch-selection-";

// What the agent reads after "The user's comment was:", and what the chat
// shows for the comment.
export const NOTE =
  "This is my current selection in the editor, attached automatically. It may or may not relate to this message.";

// Antigravity's own gutter covers these too, and sends a remote file as a
// file URI on the remote host (its JM and FM helpers).
const SCHEMES = new Set(["file", "vscode-remote"]);

const SELECTION_DELAY_MS = 300; // a drag or a keyboard selection settles
const CONTENT_DELAY_MS = 1000; // edits, an agent's included, come in bursts
const OBSERVE_MS = 500; // a fresh comment shows up in the chat's state
const POLL_MS = 250;
const POLL_FOR_MS = 120_000; // then only the activation's end settles it

interface Disposable {
  dispose(): unknown;
}
type Event<T> = (listener: (e: T) => unknown) => Disposable;

interface Selected {
  content: string;
  startLine: number; // 0-based, first line
  endLine: number; // 0-based, one past the last line
}

interface ChatApi {
  addFileComment(request: {
    fileUri: string;
    commentId: string;
    comment: string;
    selection: Selected;
  }): Promise<unknown>;
  deleteFileComment(request: {
    fileUri: string;
    commentId: string;
  }): Promise<unknown>;
  getUrl(
    request: Record<string, never>,
  ): Promise<{ path?: string } | undefined>;
  onDidChangeUrl: Event<{ path?: string } | undefined>;
  onDidSendChatMessage: Event<unknown>;
}

interface ChatView {
  type: string;
  ready: Promise<unknown>;
  api: ChatApi;
}

export interface AntigravityApi {
  views: ChatView[];
  commentsStateJson: string; // the chat's comments, as its views last reported them
  onDidRegisterView: Event<ChatView>;
  broadcastComments(request: { commentsStateJson: string }): Promise<unknown>;
}

const isFunction = (x: unknown): boolean => typeof x === "function";

function isApi(x: unknown): x is AntigravityApi {
  const api = x as Partial<AntigravityApi> | undefined;
  return (
    typeof api === "object" &&
    api !== null &&
    Array.isArray(api.views) &&
    typeof api.commentsStateJson === "string" &&
    isFunction(api.onDidRegisterView) &&
    isFunction(api.broadcastComments)
  );
}

function isChatView(x: unknown): x is ChatView {
  const api = (x as Partial<ChatView> | undefined)?.api;
  return (
    (x as Partial<ChatView> | undefined)?.type === "main" &&
    typeof api === "object" &&
    api !== null &&
    [
      api.addFileComment,
      api.deleteFileComment,
      api.getUrl,
      api.onDidChangeUrl,
      api.onDidSendChatMessage,
    ].every(isFunction)
  );
}

// The object the hook stored in this extension host, if Antigravity runs the
// hooked code and its object has what this module uses.
export function loadedApi(): AntigravityApi | undefined {
  const api = (globalThis as Record<symbol, unknown>)[Symbol.for(API_SLOT)];
  return isApi(api) ? api : undefined;
}

interface Target extends Selected {
  fileUri: string;
  key: string; // the lines selected, whatever they hold
}

// Whole lines, as Antigravity's own comment command takes them: a selection
// ending at the start of a line leaves that line out.
function target(): Target | undefined {
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.selection.isEmpty) return undefined;
  const { document, selection } = editor;
  if (!SCHEMES.has(document.uri.scheme)) return undefined;
  const start = selection.start.line;
  const end =
    selection.end.character === 0 && selection.end.line > start
      ? selection.end.line - 1
      : selection.end.line;
  const content = document.getText(
    new vscode.Range(start, 0, end, document.lineAt(end).text.length),
  );
  const uri =
    document.uri.scheme === "vscode-remote"
      ? document.uri.with({ scheme: "file", authority: "" })
      : document.uri;
  const fileUri = uri.toString();
  return {
    fileUri,
    content,
    startLine: start,
    endLine: end + 1,
    key: `${fileUri}#${start}-${end}`,
  };
}

type Json = Record<string, unknown>;

function asObject(x: unknown): Json | undefined {
  return typeof x === "object" && x !== null && !Array.isArray(x)
    ? (x as Json)
    : undefined;
}

function parse(json: string): Json | undefined {
  try {
    return asObject(JSON.parse(json));
  } catch {
    return undefined;
  }
}

const ours = (comment: unknown): boolean => {
  const id = asObject(comment)?.commentId;
  return typeof id === "string" && id.startsWith(PREFIX);
};

// The chat's comments state holds file comments as
// files[<conversation>][<file>] = [{commentId, ...}].
function fileLists(state: Json | undefined): [Json, string, unknown[]][] {
  const lists: [Json, string, unknown[]][] = [];
  const files = asObject(state?.files);
  for (const scope of Object.values(files ?? {})) {
    const byFile = asObject(scope);
    for (const [file, list] of Object.entries(byFile ?? {})) {
      if (byFile && Array.isArray(list)) lists.push([byFile, file, list]);
    }
  }
  return lists;
}

export function heldIds(json: string): Set<string> {
  const ids = new Set<string>();
  for (const [, , list] of fileLists(parse(json))) {
    for (const comment of list.filter(ours)) {
      ids.add(String(asObject(comment)?.commentId));
    }
  }
  return ids;
}

// The state without this extension's comments, emptied lists and maps
// dropped as the chat's own reducer drops them, or undefined when it holds
// none.
export function withoutOurs(json: string): string | undefined {
  const state = parse(json);
  const files = asObject(state?.files);
  let removed = false;
  for (const [byFile, file, list] of fileLists(state)) {
    const kept = list.filter((comment) => !ours(comment));
    if (kept.length === list.length) continue;
    removed = true;
    if (kept.length > 0) byFile[file] = kept;
    else delete byFile[file];
  }
  if (!removed || !files) return undefined;
  for (const [scope, byFile] of Object.entries(files)) {
    if (Object.keys(asObject(byFile) ?? {}).length === 0) delete files[scope];
  }
  return JSON.stringify(state);
}

interface Attached {
  id: string;
  fileUri: string;
  key: string;
  content: string;
  seen: boolean; // found in the chat's reported state since it was added
}

// One window's attaching, for as long as the setting stays on.
class Attacher {
  private readonly subscriptions: Disposable[];
  private view: ChatView | undefined;
  private viewSubscriptions: Disposable[] = [];
  private route: string | undefined;
  // By route: the comment this extension left there.
  private readonly attached = new Map<string, Attached>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  // Apart from timer, so no event can put off the look that confirms a
  // fresh comment reached the chat's state.
  private observer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private again = false;
  private closed = false;
  private count = 0;

  constructor(private readonly api: AntigravityApi) {
    this.subscriptions = [
      vscode.window.onDidChangeTextEditorSelection(() =>
        this.schedule(SELECTION_DELAY_MS),
      ),
      vscode.window.onDidChangeActiveTextEditor(() =>
        this.schedule(SELECTION_DELAY_MS),
      ),
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (e.document === vscode.window.activeTextEditor?.document) {
          this.schedule(CONTENT_DELAY_MS);
        }
      }),
      api.onDidRegisterView((view) => {
        if (isChatView(view)) void this.bind(view);
      }),
    ];
    const main = api.views.find(isChatView);
    if (main) void this.bind(main);
  }

  // Follows the chat view, which Antigravity replaces when its webview is
  // made again. The new one starts from the comments the host keeps for all
  // views, so what was attached stays attached.
  private async bind(view: ChatView): Promise<void> {
    for (const subscription of this.viewSubscriptions) subscription.dispose();
    this.viewSubscriptions = [];
    this.view = view;
    this.route = undefined;
    try {
      await view.ready;
    } catch {
      return;
    }
    if (this.closed || this.view !== view) return;
    this.viewSubscriptions = [
      view.api.onDidChangeUrl((e) => {
        if (typeof e?.path === "string") this.route = e.path;
        this.schedule(0);
      }),
      // The chat has sent and dropped the comments of its conversation.
      view.api.onDidSendChatMessage(() => this.schedule(SELECTION_DELAY_MS)),
    ];
    try {
      const url = await view.api.getUrl({});
      if (this.view === view && this.route === undefined) {
        this.route = typeof url?.path === "string" ? url.path : undefined;
      }
    } catch {
      // the next route change says where the chat is
    }
    this.schedule(0);
  }

  private schedule(delay: number): void {
    if (this.closed) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.run();
    }, delay);
  }

  // One pass at a time, so the chat sees each delete before the next add.
  private async run(): Promise<void> {
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = true;
    try {
      do {
        this.again = false;
        try {
          await this.sync();
        } catch {
          // a view torn down mid-call: the next event brings a pass
        }
      } while (this.again && !this.closed);
    } finally {
      this.running = false;
    }
  }

  // Forgets the comments the chat no longer holds, sent with a message or
  // deleted there, so the route gets the selection again. Only a comment the
  // chat was seen to hold counts as gone, since its report trails each add.
  private prune(): void {
    const held = heldIds(this.api.commentsStateJson);
    for (const [route, attached] of this.attached) {
      if (held.has(attached.id)) attached.seen = true;
      else if (attached.seen) this.attached.delete(route);
    }
  }

  private async sync(): Promise<void> {
    const view = this.view;
    const route = this.route;
    if (this.closed || !view || route === undefined) return;
    this.prune();
    const want = target();
    const held = this.attached.get(route);
    if (held && want?.key === held.key && want.content === held.content) {
      return;
    }
    if (held) {
      this.attached.delete(route);
      await view.api.deleteFileComment({
        fileUri: held.fileUri,
        commentId: held.id,
      });
    }
    if (!want || this.closed || this.view !== view || this.route !== route) {
      return;
    }
    const id = `${PREFIX}${Date.now().toString(36)}-${++this.count}`;
    await view.api.addFileComment({
      fileUri: want.fileUri,
      commentId: id,
      comment: NOTE,
      selection: {
        content: want.content,
        startLine: want.startLine,
        endLine: want.endLine,
      },
    });
    this.attached.set(route, {
      id,
      fileUri: want.fileUri,
      key: want.key,
      content: want.content,
      seen: false,
    });
    if (this.observer) clearTimeout(this.observer);
    this.observer = setTimeout(() => {
      this.observer = undefined;
      if (!this.closed) void this.run();
    }, OBSERVE_MS);
  }

  // Stops, and takes this extension's comments out of the chat: the one on
  // screen by deleting it there, then any left in other conversations
  // through the state the host relays to every view. That state is replaced
  // whole, so it is read only once the chat has reported the delete, which
  // would otherwise arrive after it and bring the others back.
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.observer) clearTimeout(this.observer);
    for (const subscription of [
      ...this.subscriptions,
      ...this.viewSubscriptions,
    ]) {
      subscription.dispose();
    }
    const view = this.view;
    const held =
      this.route === undefined ? undefined : this.attached.get(this.route);
    this.attached.clear();
    try {
      if (view && held) {
        await view.api.deleteFileComment({
          fileUri: held.fileUri,
          commentId: held.id,
        });
        await new Promise((resolve) => setTimeout(resolve, OBSERVE_MS));
      }
    } catch {
      // a view already gone holds nothing to delete
    }
    const cleaned = withoutOurs(this.api.commentsStateJson);
    if (cleaned !== undefined) {
      try {
        await this.api.broadcastComments({ commentsStateJson: cleaned });
      } catch {
        // the chat keeps them until the window reloads
      }
    }
  }
}

// Starts and stops the attaching with the setting, once Antigravity has made
// its object, and tells whether this window needs a reload to run the hook.
export class SelectionContext implements vscode.Disposable {
  private attacher: Attacher | undefined;
  private wanted = false;
  private poll: ReturnType<typeof setInterval> | undefined;
  private waiting = false;
  // Antigravity finished activating in this window without the hook.
  private unhooked = false;

  constructor(private readonly onSettled: () => void) {}

  get needsReload(): boolean {
    return this.wanted && !this.attacher && this.unhooked;
  }

  update(wanted: boolean): void {
    this.wanted = wanted;
    if (!wanted) {
      const attacher = this.attacher;
      this.attacher = undefined;
      void attacher?.close();
      return;
    }
    if (this.attacher) return;
    const api = loadedApi();
    if (api) {
      this.attacher = new Attacher(api);
      this.unhooked = false;
    } else if (!this.unhooked) {
      this.awaitActivation();
    }
  }

  // Antigravity makes its object early in its activation, which resolves only
  // once its server is up: the object is watched for meanwhile, and its
  // absence counts only once the activation is over.
  private awaitActivation(): void {
    const extension = vscode.extensions.getExtension(ANTIGRAVITY_ID);
    if (this.waiting || !extension) return;
    this.waiting = true;
    const stopPolling = (): void => {
      if (this.poll) clearInterval(this.poll);
      this.poll = undefined;
    };
    const settle = (): void => {
      if (!this.waiting) return;
      this.waiting = false;
      stopPolling();
      this.unhooked = loadedApi() === undefined;
      if (!this.unhooked) this.update(this.wanted);
      this.onSettled();
    };
    const since = Date.now();
    this.poll = setInterval(() => {
      if (loadedApi()) settle();
      else if (Date.now() - since > POLL_FOR_MS) stopPolling();
    }, POLL_MS);
    extension.activate().then(settle, settle);
  }

  dispose(): void {
    this.waiting = false;
    if (this.poll) clearInterval(this.poll);
    void this.attacher?.close();
    this.attacher = undefined;
  }
}
