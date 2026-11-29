// VS Code's vscode:uninstall hook (package.json scripts), run in a plain Node
// process once this extension is gone for good: at the restart after an
// uninstall, and never for an update or while any version of it stays
// installed. Every Antigravity install beside it goes back to native, its
// manifest and its host code alike. VS Code then finds the rewritten manifest
// differs from its manifest cache and asks for a reload itself, since this
// process cannot reach that cache.

import * as path from "path";
import { findInstalls } from "./antigravity";
import { NATIVE, reconcile } from "./install";

// This file runs as <extensions root>/<this extension>/out/uninstall.js.
const root = path.dirname(path.dirname(__dirname));

for (const install of findInstalls([root])) {
  try {
    reconcile(install.dir, NATIVE);
  } catch {
    // An install this process cannot write stays patched until an update
    // replaces it.
  }
}
