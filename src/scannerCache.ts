// VS Code's cache of every installed extension's manifest, which has to go
// whenever a manifest is rewritten.
//
// A window starts from <user data>/CachedProfilesData/<profile>/
// extensions.user[.<language>].cache (VS Code 1.148 writes
// extensions.user.en.cache, where 1.137 wrote extensions.user.cache), and
// about 3 s later rescans the disk: where the two differ, it deletes the
// cache and asks for another reload. A moved view container would thus show
// only after two reloads, so the cache goes with the manifest write, for
// every profile. VS Code treats a missing cache as routine and rebuilds it.

import * as fs from "fs";
import * as path from "path";

// The user data folder, found from this extension's global storage, which
// sits below it: User/globalStorage/<id> on the default profile and
// User/profiles/<profile>/globalStorage/<id> on any other. Undefined for an
// unrecognized layout, which then deletes nothing (VS Code's own second
// prompt still covers the change).
export function userDataDir(globalStorage: string): string | undefined {
  const parts = globalStorage.split(path.sep);
  const at = parts.lastIndexOf("globalStorage");
  const user = at < 0 ? -1 : parts.lastIndexOf("User", at);
  return user < 1 ? undefined : parts.slice(0, user).join(path.sep);
}

// Matches the names VS Code gives the user cache (extensions.user.cache and
// extensions.user.<language>.cache) and leaves the built-in one alone.
function isUserCache(name: string): boolean {
  return name.startsWith("extensions.user.") && name.endsWith(".cache");
}

export function deleteScannerCaches(userData: string): void {
  const root = path.join(userData, "CachedProfilesData");
  let profiles: string[];
  try {
    profiles = fs.readdirSync(root);
  } catch {
    return;
  }
  for (const profile of profiles) {
    let names: string[];
    try {
      names = fs.readdirSync(path.join(root, profile));
    } catch {
      continue;
    }
    for (const name of names.filter(isUserCache)) {
      try {
        fs.rmSync(path.join(root, profile, name), { force: true });
      } catch {
        // a cache left behind costs one more reload, nothing worse
      }
    }
  }
}
