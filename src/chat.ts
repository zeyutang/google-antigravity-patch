// What this patch does in Antigravity's chat as it runs, through the comment
// manager the API hook (apiHook.ts) stores, checked for every member listed
// in CommentsManager, AntigravityApi and ChatView before any use:
//
// - attachSelection keeps the lines selected in the active editor attached
//   as a pending comment, the kind the gutter "+" adds, so the next message
//   carries them with no shortcut. A selection stays attached while it stays
//   selected, message after message, as Claude Code's does.
// - commentsFollowConversation moves the comments left in the editor (with
//   the gutter "+" or Comment for Antigravity) into the conversation the chat
//   shows, so they go with whichever message leaves next.
//
// The chat holds pending comments per conversation, sends those of the one
// on screen with its next message and drops them, and adds or deletes a
// comment only in the one on screen. So both act on the route the chat
// reports as it changes (/c/<id> for a conversation, / for a new one), before
// a message can leave from there: the selection's comment is kept per route,
// and the editor's comments are moved into the route entered.

import * as vscode from "vscode";
import { ANTIGRAVITY_ID } from "./antigravity";
import { API_SLOT } from "./apiHook";

// Comment ids this extension owns: the only ones it adds or deletes itself.
const PREFIX = "antigravity-patch-selection-";

// What the agent reads after "The user's comment was:", and what the chat
// shows for the comment.
export const NOTE =
  "This is my current selection in the editor, attached automatically. It may or may not relate to this message.";

// Antigravity's own gutter covers these too, and sends a remote file as a
// file URI on the remote host (its JM and FM helpers).
const SCHEMES = new Set(["file", "vscode-remote"]);

// The routes whose comments go with the next message: a conversation's, with
// its id, or a new conversation's.
const CONVERSATION = /^\/(?:c\/([^/]+))?$/;

const SELECTION_DELAY_MS = 300; // a drag or a keyboard selection settles
const CONTENT_DELAY_MS = 1000; // edits, an agent's included, come in bursts
const OBSERVE_MS = 500; // a change of ours shows up in the chat's report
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

interface AntigravityApi {
  views: ChatView[];
  commentsStateJson: string; // the chat's comments, as its views last reported them
  onDidRegisterView: Event<ChatView>;
  // Replaces the chat's comments in every view.
  broadcastComments(request: { commentsStateJson: string }): Promise<unknown>;
}

// An editor comment thread, holding the comments it sent to the chat.
interface EditorThread {
  comments?: readonly unknown[];
}

interface CommentsManager {
  api: AntigravityApi;
  threads: Set<EditorThread>; // emptied, and the threads closed, when a message is sent
  // Sends one comment of an editor thread to the chat's conversation on screen.
  addCommentToView(
    view: ChatView,
    thread: EditorThread,
    comment: unknown,
  ): Promise<unknown>;
}

export interface Behaviors {
  selection: boolean; // antigravityPatch.attachSelection
  follow: boolean; // antigravityPatch.commentsFollowConversation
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

function isManager(x: unknown): x is CommentsManager {
  const manager = x as Partial<CommentsManager> | undefined;
  return (
    typeof manager === "object" &&
    manager !== null &&
    manager.threads instanceof Set &&
    isFunction(manager.addCommentToView) &&
    isApi(manager.api)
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

// The manager the hook stored in this extension host, if Antigravity runs the
// hooked code and its manager has what this module uses.
export function loadedManager(): CommentsManager | undefined {
  const manager = (globalThis as Record<symbol, unknown>)[Symbol.for(API_SLOT)];
  return isManager(manager) ? manager : undefined;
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

const idOf = (comment: unknown): string | undefined => {
  const id = asObject(comment)?.commentId;
  return typeof id === "string" ? id : undefined;
};

const isOurs = (id: string): boolean => id.startsWith(PREFIX);

// The chat's comments state holds file comments as
// files[<conversation>][<file>] = [{commentId, ...}].
function fileLists(
  state: Json | undefined,
): { scope: string; byFile: Json; file: string; list: unknown[] }[] {
  const lists = [];
  const files = asObject(state?.files);
  for (const [scope, value] of Object.entries(files ?? {})) {
    const byFile = asObject(value);
    if (!byFile) continue;
    for (const [file, list] of Object.entries(byFile)) {
      if (Array.isArray(list)) lists.push({ scope, byFile, file, list });
    }
  }
  return lists;
}

// The conversations each comment sits in.
function locate(json: string): Map<string, string[]> {
  const scopes = new Map<string, string[]>();
  for (const { scope, list } of fileLists(parse(json))) {
    for (const id of list.map(idOf)) {
      if (id !== undefined) scopes.set(id, [...(scopes.get(id) ?? []), scope]);
    }
  }
  return scopes;
}

// The state without the comments `drop` picks, emptied lists and maps dropped
// as the chat's own reducer drops them, or undefined when it picks none.
function without(
  json: string,
  drop: (id: string) => boolean,
): string | undefined {
  const state = parse(json);
  const files = asObject(state?.files);
  let removed = false;
  for (const { byFile, file, list } of fileLists(state)) {
    const kept = list.filter((comment) => {
      const id = idOf(comment);
      return id === undefined || !drop(id);
    });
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

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

// One window's run, for as long as either setting stays on.
class ChatRuntime {
  private readonly subscriptions: Disposable[];
  private view: ChatView | undefined;
  private viewSubscriptions: Disposable[] = [];
  private route: string | undefined;
  // By route: the selection's comment this extension left there.
  private readonly attached = new Map<string, Attached>();
  // Ids of comments seen in editor threads, so the chat's copy of one whose
  // thread is gone can be told from the chat's own comments.
  private readonly known = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  // Apart from timer, so no event can put off the look that confirms a
  // fresh comment reached the chat's state.
  private observer: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<void> | undefined;
  private again = false;
  private closed = false;
  private moving = false; // a route was entered since the last move
  private detaching = false; // the selection was turned off
  private lastChange = 0; // when a change of ours last went to the chat
  private count = 0;

  constructor(
    private readonly manager: CommentsManager,
    private behaviors: Behaviors,
  ) {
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
      manager.api.onDidRegisterView((view) => {
        if (isChatView(view)) void this.bind(view);
      }),
    ];
    const main = manager.api.views.find(isChatView);
    if (main) void this.bind(main);
  }

  // A selection turned off takes its comments out of the chat, and following
  // turned on moves the editor's comments at once.
  set(behaviors: Behaviors): void {
    const was = this.behaviors;
    if (
      was.selection === behaviors.selection &&
      was.follow === behaviors.follow
    ) {
      return;
    }
    this.behaviors = behaviors;
    if (was.selection && !behaviors.selection) this.detaching = true;
    if (!was.follow && behaviors.follow) this.moving = true;
    this.schedule(0);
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
        this.moving = true;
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
    this.moving = true;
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

  // One pass at a time, so the chat sees each change before the next.
  private run(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        do {
          this.again = false;
          try {
            await this.pass();
          } catch {
            // a view torn down mid-call: the next event brings a pass
          }
        } while (this.again && !this.closed);
      } finally {
        this.running = undefined;
      }
    })();
    return this.running;
  }

  private async pass(): Promise<void> {
    if (this.detaching) {
      this.detaching = false;
      await this.detach();
    }
    const view = this.view;
    const route = this.route;
    if (this.closed || !view || route === undefined) return;
    const live = this.editorComments();
    if (this.moving) {
      this.moving = false;
      if (this.behaviors.follow) await this.follow(view, route, live);
    }
    if (this.behaviors.selection) await this.attach(view, route);
  }

  private changed(): void {
    this.lastChange = Date.now();
  }

  // Until the chat has reported the last change of ours: its state is then
  // safe to replace whole.
  private async settled(): Promise<void> {
    const wait = this.lastChange + OBSERVE_MS - Date.now();
    if (wait > 0) await sleep(wait);
  }

  // The comments the editor threads hold now, by id.
  private editorComments(): Map<string, [EditorThread, unknown]> {
    const live = new Map<string, [EditorThread, unknown]>();
    for (const thread of this.manager.threads) {
      for (const comment of thread?.comments ?? []) {
        const id = idOf(comment);
        if (id === undefined) continue;
        live.set(id, [thread, comment]);
        this.known.add(id);
      }
    }
    return live;
  }

  // Moves the editor's comments into the conversation on screen, and drops
  // the chat's copies of comments whose editor thread is gone. A comment the
  // chat no longer holds anywhere stays out: it was deleted there.
  private async follow(
    view: ChatView,
    route: string,
    live: Map<string, [EditorThread, unknown]>,
  ): Promise<void> {
    const conversation = CONVERSATION.exec(route);
    if (!conversation) return;
    const here = conversation[1]; // undefined for a new conversation
    const scopes = locate(this.manager.api.commentsStateJson);
    const moving = [...live.keys()].filter((id) => {
      const at = scopes.get(id) ?? [];
      return (
        at.length > 0 && (here === undefined || at.length > 1 || at[0] !== here)
      );
    });
    const stale = [...this.known].filter(
      (id) => !live.has(id) && scopes.has(id),
    );
    if (moving.length === 0 && stale.length === 0) return;
    await this.settled();
    const gone = new Set([...moving, ...stale]);
    const cleaned = without(this.manager.api.commentsStateJson, (id) =>
      gone.has(id),
    );
    if (cleaned !== undefined) {
      await this.manager.api.broadcastComments({ commentsStateJson: cleaned });
      this.changed();
    }
    for (const id of moving) {
      const [thread, comment] = live.get(id) as [EditorThread, unknown];
      await this.manager.addCommentToView(view, thread, comment);
      this.changed();
    }
  }

  // Forgets the comments the chat no longer holds, sent with a message or
  // deleted there, so the route gets the selection again. Only a comment the
  // chat was seen to hold counts as gone, since its report trails each add.
  private prune(): void {
    const held = locate(this.manager.api.commentsStateJson);
    for (const [route, attached] of this.attached) {
      if (held.has(attached.id)) attached.seen = true;
      else if (attached.seen) this.attached.delete(route);
    }
  }

  // Keeps the route's comment equal to the current selection.
  private async attach(view: ChatView, route: string): Promise<void> {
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
      this.changed();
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
    this.changed();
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

  // Takes the selection's comments out of the chat: the one on screen by
  // deleting it there, then any left in other conversations by replacing the
  // chat's state, once it has reported the delete, which would otherwise
  // arrive after the replacement and bring the others back.
  private async detach(): Promise<void> {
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
        this.changed();
      }
    } catch {
      // a view already gone holds nothing to delete
    }
    await this.settled();
    const cleaned = without(this.manager.api.commentsStateJson, isOurs);
    if (cleaned !== undefined) {
      try {
        await this.manager.api.broadcastComments({
          commentsStateJson: cleaned,
        });
      } catch {
        // the chat keeps them until its view is made again
      }
    }
  }

  // Stops, after the pass under way, taking the selection's comments out of
  // the chat when it was on. The editor's comments stay where they are.
  async close(): Promise<void> {
    if (this.closed) return;
    const detach = this.behaviors.selection;
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.observer) clearTimeout(this.observer);
    for (const subscription of [
      ...this.subscriptions,
      ...this.viewSubscriptions,
    ]) {
      subscription.dispose();
    }
    await this.running;
    if (detach) await this.detach();
  }
}

// Starts, steers and stops the run with the settings, once Antigravity has
// made its manager, and tells whether Antigravity has to read its host code
// again, hook included, before the settings can apply in this window.
export class ChatPatch implements vscode.Disposable {
  private runtime: ChatRuntime | undefined;
  private wanted: Behaviors = { selection: false, follow: false };
  private poll: ReturnType<typeof setInterval> | undefined;
  private waiting = false;
  // Antigravity finished activating in this window without the hook.
  private unhooked = false;

  constructor(private readonly onSettled: () => void) {}

  get needsRefresh(): boolean {
    return (
      (this.wanted.selection || this.wanted.follow) &&
      !this.runtime &&
      this.unhooked
    );
  }

  update(wanted: Behaviors): void {
    this.wanted = wanted;
    if (!wanted.selection && !wanted.follow) {
      const runtime = this.runtime;
      this.runtime = undefined;
      void runtime?.close();
      return;
    }
    if (this.runtime) {
      this.runtime.set(wanted);
      return;
    }
    const manager = loadedManager();
    if (manager) {
      this.runtime = new ChatRuntime(manager, wanted);
      this.unhooked = false;
    } else if (!this.unhooked) {
      this.awaitActivation();
    }
  }

  // Antigravity makes its manager early in its activation, which resolves
  // only once its server is up: the manager is watched for meanwhile, and its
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
      this.unhooked = loadedManager() === undefined;
      if (!this.unhooked) this.update(this.wanted);
      this.onSettled();
    };
    const since = Date.now();
    this.poll = setInterval(() => {
      if (loadedManager()) settle();
      else if (Date.now() - since > POLL_FOR_MS) stopPolling();
    }, POLL_MS);
    extension.activate().then(settle, settle);
  }

  dispose(): void {
    this.waiting = false;
    if (this.poll) clearInterval(this.poll);
    void this.runtime?.close();
    this.runtime = undefined;
  }
}
