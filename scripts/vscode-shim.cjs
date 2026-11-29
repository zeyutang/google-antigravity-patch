// Stand-in for the "vscode" module, so the compiled extension runs in plain
// Node (scripts/smoke.mjs). It implements only the surface out/extension.js
// touches. Through `state` the test plays the editor: it sets the version,
// the settings, the loaded Antigravity, the active text editor, and the
// answer to a notification, and reads back the messages shown and the
// commands run.

const state = {
  version: "1.148.0",
  settings: {},
  loaded: undefined, // { extensionUri: { fsPath }, packageJSON }
  editor: undefined, // { document, selection }, see smoke.mjs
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
