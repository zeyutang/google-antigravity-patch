// Finding the Google Antigravity installs this patch keeps in step with its
// setting. No vscode import, so the uninstall hook can use it from plain Node.

import * as fs from "fs";
import * as path from "path";

export const ANTIGRAVITY_ID = "google.google-antigravity";

// Version folders are named <publisher>.<name>-<version>[-<platform>], as in
// google.google-antigravity-1.13.0. The digits right after the name keep
// another extension whose name merely starts the same way out.
const FOLDER_RE = /^google\.google-antigravity-(\d+(?:\.\d+)*)(?:-|$)/;

export interface Install {
  dir: string;
  version: string;
}

// The extensions root's .obsolete file maps folder names pending deletion to
// true (an uninstall, the old version after an update, or the newer one
// after a downgrade), which VS Code deletes at its next launch. A folder
// listed there is never patched, nor taken for the install an extension
// starts from next (refresh.ts).
export function readObsolete(root: string): Set<string> {
  try {
    const raw = JSON.parse(
      fs.readFileSync(path.join(root, ".obsolete"), "utf8"),
    ) as Record<string, unknown>;
    return new Set(Object.keys(raw).filter((k) => raw[k] === true));
  } catch {
    return new Set();
  }
}

// The time VS Code writes into an install's package.json
// (__metadata.installedTimestamp) once every file of it is in place, before
// it renames the folder into the extensions root, or undefined for a folder
// without one, as one laid down by other means.
export function installStamp(dir: string): number | undefined {
  try {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(dir, "package.json"), "utf8"),
    ) as { __metadata?: { installedTimestamp?: unknown } } | null;
    const stamp = manifest?.__metadata?.installedTimestamp;
    return typeof stamp === "number" ? stamp : undefined;
  } catch {
    return undefined;
  }
}

// Whether a folder is an Antigravity install VS Code has finished: a version
// folder carrying its stamp holds every file, since VS Code extracts an
// install into a hidden folder and renames it into place only after writing
// the stamp there.
export function installComplete(dir: string): boolean {
  return FOLDER_RE.test(path.basename(dir)) && installStamp(dir) !== undefined;
}

// Numeric, component-wise: as strings "1.9.0" would rank above "1.13.0".
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((x) => parseInt(x, 10) || 0);
  const pb = b.split(".").map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

// Every install under the given extensions roots that VS Code has not marked
// for removal, newest first. Several can coexist (profiles may pin different
// versions), and the setting applies to all of them, since every profile
// loads an install from the same folder.
export function findInstalls(roots: readonly string[]): Install[] {
  const seen = new Set<string>();
  const out: Install[] = [];
  for (const root of roots) {
    let names: string[];
    try {
      names = fs.readdirSync(root);
    } catch {
      continue;
    }
    const obsolete = readObsolete(root);
    for (const name of names) {
      const m = FOLDER_RE.exec(name);
      if (!m || obsolete.has(name)) continue;
      const dir = path.resolve(root, name);
      if (seen.has(dir)) continue;
      if (!fs.existsSync(path.join(dir, "package.json"))) continue;
      seen.add(dir);
      out.push({ dir, version: m[1] });
    }
  }
  return out.sort((a, b) => compareVersions(b.version, a.version));
}
