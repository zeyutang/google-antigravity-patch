# Google Antigravity Patch

[![VS Marketplace](https://badgen.net/vs-marketplace/v/zeyutang.google-antigravity-patch?label=VS%20Marketplace)](https://marketplace.visualstudio.com/items?itemName=zeyutang.google-antigravity-patch)
[![VS Marketplace downloads](https://badgen.net/vs-marketplace/d/zeyutang.google-antigravity-patch)](https://marketplace.visualstudio.com/items?itemName=zeyutang.google-antigravity-patch)
[![Open VSX](https://img.shields.io/open-vsx/v/zeyutang/google-antigravity-patch?label=Open%20VSX)](https://open-vsx.org/extension/zeyutang/google-antigravity-patch)
[![Open VSX downloads](https://img.shields.io/open-vsx/dt/zeyutang/google-antigravity-patch)](https://open-vsx.org/extension/zeyutang/google-antigravity-patch)

Patch the [Google Antigravity](https://marketplace.visualstudio.com/items?itemName=google.google-antigravity) extension for VS Code with settings that change its native behavior, such as moving its interface to a tab in the secondary side bar or attaching the editor selection to chat messages.

## What This Extension Patches

Settings live under the `antigravityPatch.*` namespace (prefix omitted below), and each defaults to Antigravity's native behavior.

```text
Layout                                  # where Antigravity's interface sits in the window
   └── secondarySideBar                 # Antigravity as a tab in the secondary side bar if On
                                        #   (Off -> native: a view in the primary side bar)
Chat                                    # what goes with a message to Antigravity's agent
   ├── attachSelection                  # the lines selected in the editor if On
   │                                    #   (Off -> native: only what you add yourself)
   └── commentsFollowConversation       # editor comments move to the chat's conversation if On
                                        #   (Off -> native: they stay where they were left)
```

## Using This Patch

### VS Code

Install from the **VS Code Marketplace**: [Google Antigravity Patch](https://marketplace.visualstudio.com/items?itemName=zeyutang.google-antigravity-patch)

### VSCodium, Cursor, Windsurf, and Other Forks

Install from the **Open VSX Registry**: [Google Antigravity Patch](https://open-vsx.org/extension/zeyutang/google-antigravity-patch)

### Get Antigravity Patched

- Turn on `antigravityPatch.secondarySideBar` in VS Code Settings, then click Reload Window in the notification that follows.
  Turning it off and reloading puts Antigravity back in the primary side bar.
- Turn on `antigravityPatch.attachSelection` the same way, and whatever you select in the editor goes with your next message to Antigravity, with no shortcut.
  The chat shows it as a pending comment on the selected lines, as the gutter's + button would.
- Turn on `antigravityPatch.commentsFollowConversation` the same way, and the comments you leave in the editor move to whichever conversation the chat shows, so they go with your next message wherever you send it.

## Caveats

- **The patch reverts when Antigravity updates.**
  The new version runs as Antigravity ships it until the window reloads, and a notification offers that reload.
- **The secondary side bar takes VS Code 1.106 or later.**
  On an older VS Code, or a fork built on one, the setting does nothing.
- **Where you drag Antigravity wins over the setting.**
  Choosing Reset Location in its context menu hands the placement back.
- **The selection goes with every message while it stays selected.**
  Clear the selection, or delete its comment in the chat, to send a message without it.
- **Uninstalling this extension restores Antigravity once VS Code restarts.**
  Disabling it leaves Antigravity patched, so turn the settings off first.
