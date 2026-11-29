# Google Antigravity Patch

[![VS Marketplace](https://badgen.net/vs-marketplace/v/zeyutang.google-antigravity-patch?label=VS%20Marketplace)](https://marketplace.visualstudio.com/items?itemName=zeyutang.google-antigravity-patch)
[![VS Marketplace downloads](https://badgen.net/vs-marketplace/d/zeyutang.google-antigravity-patch)](https://marketplace.visualstudio.com/items?itemName=zeyutang.google-antigravity-patch)
[![Open VSX](https://img.shields.io/open-vsx/v/zeyutang/google-antigravity-patch?label=Open%20VSX)](https://open-vsx.org/extension/zeyutang/google-antigravity-patch)
[![Open VSX downloads](https://img.shields.io/open-vsx/dt/zeyutang/google-antigravity-patch)](https://open-vsx.org/extension/zeyutang/google-antigravity-patch)

Patch the [Google Antigravity](https://marketplace.visualstudio.com/items?itemName=google.google-antigravity) extension for VS Code with settings that change its native behavior, such as moving its interface to a tab in the secondary side bar.

## What This Extension Patches

Settings live under the `googleAntigravityPatch.*` namespace (prefix omitted below), and each defaults to Antigravity's native behavior.

```text
Layout                                  # where Antigravity's interface sits in the window
   └── secondarySideBar                 # Antigravity as a tab in the secondary side bar if On
                                        #   (Off -> native: a view in the primary side bar)
```

## Using This Patch

### VS Code

Install from the **VS Code Marketplace**: [Google Antigravity Patch](https://marketplace.visualstudio.com/items?itemName=zeyutang.google-antigravity-patch)

### VSCodium, Cursor, Windsurf, and Other Forks

Install from the **Open VSX Registry**: [Google Antigravity Patch](https://open-vsx.org/extension/zeyutang/google-antigravity-patch)

### Get Antigravity Patched

Turn on `googleAntigravityPatch.secondarySideBar` in VS Code Settings, then click **Reload Window** in the notification that follows.
Turning it off and reloading puts Antigravity back in the primary side bar.

## Caveats

- **The patch reverts when Antigravity updates.**
  The new version opens in the primary side bar until the window reloads, and a notification offers that reload.
- **The secondary side bar takes VS Code 1.106 or later.**
  On an older VS Code, or a fork built on one, the setting does nothing.
- **Where you drag Antigravity wins over the setting.**
  **Reset Location** in its context menu hands the placement back.
- **Uninstalling this extension puts Antigravity back in the primary side bar once VS Code restarts.**
  Disabling it leaves Antigravity where it is, so turn the setting off first.
