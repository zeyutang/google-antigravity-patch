// Stand-in for the "vscode" module, so the compiled extension runs in plain
// Node (scripts/smoke.mjs). It implements only the surface out/extension.js
// touches. Through `state` the test plays the editor: it sets the version,
// the settings, the loaded Antigravity, and the answer to a notification,
// and reads back the messages shown and the commands run.

const state = {
  version: "1.148.0",
  settings: {},
  loaded: undefined, // { extensionUri: { fsPath }, packageJSON }
  answer: undefined, // what the next information message resolves to
  messages: [], // { kind, msg, items }
  commands: [],
  configListeners: [],
  extensionListeners: [],
};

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
  workspace: {
    getConfiguration: () => ({
      get: (key, fallback) =>
        key in state.settings ? state.settings[key] : fallback,
    }),
    onDidChangeConfiguration: (fn) => listen(state.configListeners, fn),
  },
  extensions: {
    getExtension: (id) =>
      id === "google.google-antigravity" ? state.loaded : undefined,
    onDidChange: (fn) => listen(state.extensionListeners, fn),
  },
  window: {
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
