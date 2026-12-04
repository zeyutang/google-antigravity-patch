// Stand-in for the "vscode" module, so the compiled extension runs in plain
// Node (scripts/smoke.mjs). It implements only the surface out/extension.js
// touches. Through `state` the test plays the editor: it sets the version,
// the settings, the loaded Antigravity, the other extensions this host runs,
// the active text editor, the inputs of the open editor tabs, and the answer
// to a notification (a promise holds the click back until it settles), and
// reads back the messages shown and the commands run.

class TabInputText {
  constructor(uri) {
    this.uri = uri;
  }
}
class TabInputCustom {
  constructor(uri, viewType) {
    this.uri = uri;
    this.viewType = viewType;
  }
}
class TabInputWebview {
  constructor(viewType) {
    this.viewType = viewType;
  }
}

const state = {
  version: "1.148.0",
  settings: {},
  loaded: undefined, // { extensionUri: { fsPath }, packageJSON }
  running: [], // this host's other extensions, as { id, extensionUri: { fsPath } }
  editor: undefined, // { document, selection }, see smoke.mjs
  tabs: [], // the input of each open editor tab, in one group
  answer: undefined, // what the next information message resolves to
  messages: [], // { kind, msg, items }
  commands: [],
  configListeners: [],
  extensionListeners: [],
  selectionListeners: [],
  activeEditorListeners: [],
  documentListeners: [],
};

class Range {
  constructor(startLine, startCharacter, endLine, endCharacter) {
    this.start = { line: startLine, character: startCharacter };
    this.end = { line: endLine, character: endCharacter };
  }
}

function listen(listeners, fn) {
  listeners.push(fn);
  return {
    dispose() {
      const at = listeners.indexOf(fn);
      if (at >= 0) listeners.splice(at, 1);
    },
  };
}

function show(kind) {
  return (msg, ...items) => {
    state.messages.push({ kind, msg, items });
    return Promise.resolve(kind === "info" ? state.answer : undefined);
  };
}

module.exports = {
  state,
  get version() {
    return state.version;
  },
  Range,
  TabInputText,
  TabInputCustom,
  TabInputWebview,
  workspace: {
    getConfiguration: () => ({
      get: (key, fallback) =>
        key in state.settings ? state.settings[key] : fallback,
    }),
    onDidChangeConfiguration: (fn) => listen(state.configListeners, fn),
    onDidChangeTextDocument: (fn) => listen(state.documentListeners, fn),
  },
  extensions: {
    // Activating Antigravity settles at once, as it does once activated.
    getExtension: (id) =>
      id === "google.google-antigravity" && state.loaded
        ? { ...state.loaded, activate: () => Promise.resolve() }
        : undefined,
    // This host's extensions: Antigravity once loaded, and the others.
    get all() {
      return [
        ...(state.loaded
          ? [{ id: "google.google-antigravity", ...state.loaded }]
          : []),
        ...state.running,
      ];
    },
    onDidChange: (fn) => listen(state.extensionListeners, fn),
  },
  window: {
    get activeTextEditor() {
      return state.editor;
    },
    onDidChangeTextEditorSelection: (fn) =>
      listen(state.selectionListeners, fn),
    onDidChangeActiveTextEditor: (fn) =>
      listen(state.activeEditorListeners, fn),
    tabGroups: {
      get all() {
        return [{ tabs: state.tabs.map((input) => ({ input })) }];
      },
    },
    showInformationMessage: show("info"),
    showWarningMessage: show("warn"),
    showErrorMessage: show("error"),
  },
  commands: {
    executeCommand: (command) => {
      state.commands.push(command);
      return Promise.resolve();
    },
  },
};
