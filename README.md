# Google Antigravity Patch

[![VS Marketplace](https://badgen.net/vs-marketplace/v/zeyutang.google-antigravity-patch?label=VS%20Marketplace)](https://marketplace.visualstudio.com/items?itemName=zeyutang.google-antigravity-patch)
[![VS Marketplace downloads](https://badgen.net/vs-marketplace/d/zeyutang.google-antigravity-patch)](https://marketplace.visualstudio.com/items?itemName=zeyutang.google-antigravity-patch)
[![Open VSX](https://img.shields.io/open-vsx/v/zeyutang/google-antigravity-patch?label=Open%20VSX)](https://open-vsx.org/extension/zeyutang/google-antigravity-patch)
[![Open VSX downloads](https://img.shields.io/open-vsx/dt/zeyutang/google-antigravity-patch)](https://open-vsx.org/extension/zeyutang/google-antigravity-patch)

Patch the Google Antigravity extension with settings that change its native behavior, such as moving its interface to a tab in the secondary side bar or attaching the editor selection to chat messages.

## What This Extension Patches

Settings live under the `antigravityPatch.*` namespace (prefix omitted below), and each defaults to Antigravity's native behavior.
The one exception is the "Always applied" group at the end, which has no setting: installing the patch is the opt-in and uninstalling it is the undo.

```text
Layout                                  # where Antigravity's interface sits in the window
   └── secondarySideBar                 # Antigravity as a tab in the secondary side bar if On
                                        #   (Off -> native: a view in the primary side bar)
Chat                                    # what goes with a message to Antigravity's agent
   ├── attachSelection                  # the lines selected in the editor if On
   │                                    #   (Off -> native: only what you add yourself)
   └── commentsFollowConversation       # editor comments move to the chat's conversation if On
                                        #   (Off -> native: they stay where they were left)
Always applied                          # no setting: installing this patch is the opt-in
   └── view switch flash                # switching back to Antigravity shows its chat as it
                                        #   was left (native: a shrunken copy flashes first)
```

## Using This Patch

### VS Code

Install from the **VS Code Marketplace**: [Google Antigravity Patch](https://marketplace.visualstudio.com/items?itemName=zeyutang.google-antigravity-patch)

### VSCodium, Cursor, Windsurf, and Other Forks

Install from the **Open VSX Registry**: [Google Antigravity Patch](https://open-vsx.org/extension/zeyutang/google-antigravity-patch)

### Get Antigravity Patched

- After the install, click Restart Extensions in the notification that follows.
  That stops the view switch flash, which needs nothing turned on, and from then on `attachSelection` and `commentsFollowConversation` apply at once when you turn them on or off.
- Turn on `antigravityPatch.secondarySideBar` in VS Code Settings, then click Reload Window in the notification that follows.
  Turning it off and reloading puts Antigravity back in the primary side bar.
- Turn on `antigravityPatch.attachSelection`, and whatever you select in the editor goes with your next message to Antigravity, with no shortcut.
  The chat shows it as a pending comment on the selected lines, as the gutter's + button would.
- Turn on `antigravityPatch.commentsFollowConversation`, and the comments you leave in the editor move to whichever conversation the chat shows, so they go with your next message wherever you send it.

## Caveats

- While an editor tab shows a webview, such as a Markdown preview, notifications offer Reload Window instead of Restart Extensions, which would leave that tab stale.
- While any extension's update waits to load, notifications offer Reload Window instead of Restart Extensions, which would leave that update waiting.
- With `secondarySideBar` on, an Antigravity update loaded by Restart Extensions takes one more window reload, which a notification offers.
- `secondarySideBar` needs VS Code 1.106 or later.
- Dragging Antigravity elsewhere overrides `secondarySideBar` until you choose Reset Location in its context menu.
- With `attachSelection`, a selection goes with every message until you clear it or delete its comment in the chat.
- Uninstalling restores Antigravity after a VS Code restart, but disabling leaves it patched.
