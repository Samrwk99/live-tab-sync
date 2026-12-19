# Live Tab Sync for SillyTavern

Keeps every browser tab and device connected to the same SillyTavern server in sync in real time. You can still have different chats open in different tabs.

It has two parts, and **both are required**. Each has its own repository; install both from their `main` branch:

| Part | Repository | Goes in |
|---|---|---|
| **UI extension** | **https://github.com/Samrwk99/live-tab-sync** | `SillyTavern/data/<your-user>/extensions/live-tab-sync/` (just you), or `SillyTavern/public/scripts/extensions/third-party/live-tab-sync/` (all users) |
| **Server plugin** | **https://github.com/Samrwk99/live-tab-sync-plugin** | `SillyTavern/plugins/live-tab-sync-plugin/` |

**The first two numbers of the plugin's and the extension's versions must match.** Each folder has a version file in its root: `plugin-x.y.z.txt` in the plugin folder and `extension-x.y.z.txt` in the extension folder. `plugin-1.4.0.txt` with `extension-1.4.2.txt` is fine: the last number only changes for a fix to that one part. `plugin-1.4.0.txt` with `extension-1.5.0.txt` is not: update the other part too. If they don't match, SillyTavern shows a red warning on every page load.

Tested against SillyTavern release **1.19.0**. Requires Node 20+.

---

## Install

### 1. Enable server plugins

In `SillyTavern/config.yaml`, set:

```yaml
enableServerPlugins: true
```

### 2. Install the server plugin

SillyTavern's UI can't install server plugins, so this part is always done on the computer running SillyTavern. Pick one:

**With SillyTavern's plugin installer (needs git).** In a terminal, in the SillyTavern folder:

```bash
node plugins.js install https://github.com/Samrwk99/live-tab-sync-plugin
```

**With git.** In a terminal:

```bash
cd SillyTavern/plugins
git clone https://github.com/Samrwk99/live-tab-sync-plugin.git
```

**Without git.** Download **https://github.com/Samrwk99/live-tab-sync-plugin/archive/refs/heads/main.zip** (or on GitHub: **Code → Download ZIP**). Unzip it, rename the folder `live-tab-sync-plugin-main` to `live-tab-sync-plugin`, and move it into `SillyTavern/plugins/`.

You should end up with `SillyTavern/plugins/live-tab-sync-plugin/index.js` and `SillyTavern/plugins/live-tab-sync-plugin/plugin-x.y.z.txt`. The plugin has no dependencies of its own (it uses packages SillyTavern already ships), so there is no `npm install` step.

**Install only one copy of the plugin.** If you installed it before under another folder name (for example `plugins/live-tab-sync`), delete that folder. SillyTavern loads only the first copy it finds and refuses the other, so an old copy would keep running instead of the new one.

### 3. Install the UI extension (`main` branch)

Pick one:

**From SillyTavern (easiest).**
1. Open the **Extensions** panel (the stacked-blocks icon at the top).
2. Click **Install extension**.
3. Paste `https://github.com/Samrwk99/live-tab-sync` as the URL. Leave the branch empty (or type `main`).
4. Choose **Install just for me**, or **Install for all users** if you are an admin and want it for every user.

**With git.** In a terminal (replace `default-user` with your user handle):

```bash
cd SillyTavern/data/default-user/extensions
git clone https://github.com/Samrwk99/live-tab-sync.git live-tab-sync
```

**Without git.** Download **https://github.com/Samrwk99/live-tab-sync/archive/refs/heads/main.zip**, unzip it, rename the folder `live-tab-sync-main` to `live-tab-sync`, and move it into `SillyTavern/data/default-user/extensions/`.

You should end up with `.../extensions/live-tab-sync/manifest.json` and `.../extensions/live-tab-sync/extension-x.y.z.txt`.

### 4. Check, restart and verify

1. **Check the versions match:** the first two numbers in `plugin-x.y.z.txt` and `extension-x.y.z.txt` must be the same (for example 1.4.0 and 1.4.2).
2. **Restart SillyTavern** (a restart is needed for the plugin) and reload every open tab.
3. Open **Extensions → Live Tab Sync**. The pill next to the title should say **live**. A small dot in the bottom-left corner shows the status: green = connected, blue = a reply is generating in this chat, amber = offline.

## Updating

Keep both parts up to date. When the middle number goes up (for example 1.4 → 1.5), both parts change and must be updated together; a change to the last number only affects one part. After updating, restart SillyTavern and reload every tab.

- **Plugin, installed with `plugins.js` or git:** SillyTavern pulls the latest version by itself every time it starts (this is SillyTavern's `enableServerPluginsAutoUpdate` setting, on by default, and needs git installed). To update by hand, run `node plugins.js update` in the SillyTavern folder, or `git pull` in `SillyTavern/plugins/live-tab-sync-plugin`.
- **Extension, installed from SillyTavern or with git:** open **Extensions → Manage extensions** and click the update button next to Live Tab Sync. Because the plugin updates itself on restart, do this whenever you restart after an update, so the two don't drift apart.
- **Either part, installed from a ZIP:** download the new ZIP, delete the old folder, and put the new one in its place (renamed as above: `live-tab-sync` for the extension, `live-tab-sync-plugin` for the plugin).

Afterwards, check that `plugin-x.y.z.txt` and `extension-x.y.z.txt` have the same first two numbers.

### Reverse proxies and tunnels

Live Tab Sync prefers a WebSocket (`/api/plugins/live-tab-sync/ws`). If your proxy blocks WebSocket upgrades, it switches automatically to a **Server-Sent Events** fallback (`/api/plugins/live-tab-sync/events`), and tries WebSockets again every 10 minutes. The status line in the extension settings shows which one is in use. You don't need to configure anything for the fallback, but a proxy that **buffers** responses will delay it:

- **nginx:** for `/api/plugins/live-tab-sync/`, set `proxy_buffering off;`, `proxy_read_timeout 1h;` and `proxy_http_version 1.1;`. For WebSockets also add `proxy_set_header Upgrade $http_upgrade;` and `proxy_set_header Connection "upgrade";`. The plugin already sends `X-Accel-Buffering: no`.
- **Caddy, Cloudflare Tunnel, Tailscale, plain LAN:** work without changes.
- **Use HTTPS with HTTP/2 if you can.** On plain HTTP/1.1, browsers allow about six connections per host *across all tabs*. On the SSE fallback each tab holds one open, so with many tabs SillyTavern's own requests can queue. WebSockets don't have this problem.

## Uninstall / disable

Delete both folders (`SillyTavern/plugins/live-tab-sync-plugin` and `live-tab-sync` in your extensions folder) and restart. You can remove the extension from SillyTavern too: **Extensions → Manage extensions → delete** next to Live Tab Sync. The plugin folder always has to be deleted by hand. Nothing else is needed, and you can add both back later the same way.

Tested: with only the extension, only the plugin, neither, and then both added back again, SillyTavern chats, saves and generation all work normally and chat files are unchanged.

- Live Tab Sync never writes its own data into chats, characters, presets or settings files. Every save goes through SillyTavern's normal routes, so files stay vanilla.
- The plugin keeps a small sidecar folder, `plugins/live-tab-sync-plugin/data/`, for replies that finished while no tab was open. It goes away with the plugin folder.
- The only trace left behind is a `liveTabSync` block of extension settings in `settings.json`, which vanilla SillyTavern ignores.
- Unfinished work (a reply waiting to be saved, a post-processing note) is thrown away if it is more than 24 hours old when the plugin starts, so nothing stale appears after you re-add it later.

You can also untick **Enabled** in the extension settings, or disable the extension in the Extensions manager. If the plugin is missing, or is too old or too new for the extension to talk to, the extension shows a one-time notice and SillyTavern runs exactly as normal. If both parts can still talk but their first two version numbers differ (for example plugin 1.5.0 and extension 1.4.2), sync keeps running but every page load shows a red **version mismatch** warning, the extension's status line says which versions differ, and the browser console logs it. The warning also appears without a reload if the plugin changes while a tab is open (for example after a restart pulled a new plugin version).

---

## What it does

### Chats
- Tabs viewing the same chat see each other's messages, edits, deletions, swipes and swipe navigation immediately. This includes the **live token stream** of a reply.
- **The server owns the reply stream.** The tab that sends still builds the prompt exactly as normal, with all your extensions. The plugin then makes the request to the backend and passes the stream to every tab in the chat.
- **Closing the tab that started a reply doesn't kill it** (configurable). Another tab in the chat takes over: it keeps showing the stream, then saves the finished reply. If no tab is open, the reply is still finished. The next tab that connects saves it, even after a server restart.
- **Stop works from any tab** in the chat. The partial text is kept, as in vanilla.
- **One action per chat at a time.** The first request the server receives wins. While a chat is busy, other tabs show the Stop button instead of Send. If two tabs press Send at the same moment, the loser gets a notice, its message is not sent, and its typed text is put back in the box.
- Chats are independent: tabs in different chats never block or affect each other.
- A tab that opens a chat mid-reply sees the text so far, then the live stream.
- Group chats are supported. A whole group reply chain counts as one action. If the tab that started a group chain closes, another tab finishes the reply in progress and shows a notice: click it to let the remaining members reply.
- Chat metadata syncs with the chat, including the chat's Author's Note.

### Editing
- **"Being edited in another tab".** While you have a message open for editing, other tabs in that chat show a small label on it, "Being edited in another tab", whether or not they're editing themselves. Nothing is blocked: another tab can still edit, delete or swipe that message. **The first save wins.** If someone else saves that message first, your edit box closes and a notice offers your typed text back. When you start editing a message that's already open elsewhere, a short notice tells you so.
- **Changes elsewhere don't wipe your edit.** If a message above the one you're editing is added or deleted, your edit box stays open with your text. If the message you're editing is **deleted** elsewhere, your edit closes and a notice lets you copy your text. If it is **changed** elsewhere (something that bypassed the lock), your edit closes and a notice lets you put your text back with one click.
- **Edits made while offline** (or while the connection was dead, or rejected because another tab was busy) are remembered. When the connection is back, the chat is reloaded and your edit is applied again, as long as nobody else changed that message in the meantime. If they did, you get a notice with your text instead, and their version stays.
- **Reconnecting catches up.** After a drop, a tab compares notes with the server and reloads the chat if it missed anything, even when the number of messages didn't change. A tab that woke from sleep or came back online checks its connection immediately instead of waiting for it to time out.

### Lists and other data
- **Characters, groups, presets, World Info books and Quick Reply sets** created, imported, edited or deleted in one tab update in all others. **No tab's selection changes.**
- If the preset a tab has **selected** is edited elsewhere, that tab reloads the new contents. If it's deleted, the tab falls back like vanilla.
- Edits to a character (including the open one) refresh in every tab.
- **Kicks:** if the chat, character or group a tab is viewing is **renamed or deleted in another tab**, that tab closes it and shows a notice.
- **Open lists update in place, instantly, and are never re-sorted or reloaded.** This covers the welcome screen's recent chats, the past-chats popup, and the character/group list:
  - A chat **renamed** elsewhere changes its name where it is.
  - A chat **deleted** elsewhere disappears; the entries below move up by one. On the welcome screen the next hidden chat becomes visible, and the freed slot at the end is filled with the next chat from the server.
  - A **new message** in a listed chat updates its preview, message count, date and size in place. Nothing moves to the top.
  - Chats not already in a list are not added (they appear the next time the list is opened).
  - Characters and groups: edits, favourites and renames update the entry in place; a deleted one disappears and the next entry (also from the next page) moves up; a new one is added at the end of the list.
  - The page counter ("1-50 .. 120") and the next-page button follow along.
  - If a search or tag filter is active, a new character is only added when it matches the filter.
  - The group editor's two lists (the group's members, and characters you can add) work the same way. A member added or removed in another tab moves between the two lists.
  - The character picker in open World Info entries ("Filter to Characters or Tags") gains, renames and drops characters the same way.
- **Renames carry their data along in every tab.** When a chat is renamed elsewhere, its pin (welcome screen) moves to the new name. When a character is renamed, its tags, extra lorebooks, character Author's Note, attachments, gallery folder and "assistant" choice move to the new name too. That way, a later settings save from another tab doesn't put the old names back.
- **Personas** (name, description, avatar) and **global regex scripts** created, edited or deleted in one tab appear in all others. These live inside `settings.json`, so in vanilla another tab's next settings save would silently undo them. Live Tab Sync pushes them to every tab first, so nothing is lost. Each tab keeps its own selected persona.
- **Settings stay global and last-save-wins, exactly like vanilla.** The exception is a small list of live keys: by default the **default Author's Note settings and character notes, personas and global regex scripts**. These are pushed to other tabs immediately, so a stale tab doesn't revert them on its next settings save.
- Changes made outside the browser (another tool, a tab without the extension, manual edits) are picked up by a file watcher. Affected tabs reload the chat.

---

## Settings (Extensions → Live Tab Sync)

| Setting | What it does |
|---|---|
| **When the tab that started a reply closes** | *Always continue* (default): finish and save the reply. *Stop when no tabs remain in the chat*: stop about 10 s after the last tab in that chat leaves. *Stop when the starting tab leaves*: stop immediately. In every case the partial text is saved. |
| **Maximum reply duration** | Safety net: replies are stopped after this many minutes. |
| **Run missed post-processing** | When a reply was finished by another tab, or with no tab open, run the "message received" side effects once (Summarize, TTS, Quick Reply automation, Vectors…). This runs in the tab that saved it, or in the next tab that opens the chat. |
| **Continue group chains automatically** | Off by default. If the tab that started a group's replies closes before every member has replied, the tab that receives the finished reply lets the remaining members reply by itself. Off: you get a notice with a button instead. |
| **Close chat in all other tabs** (button) | Asks for confirmation (showing how many other tabs and devices are connected), then sends every other tab and device signed in as you back to the start screen. Replies being generated there finish and are saved in the background; a tab that was editing gets its typed text offered back. This tab and other users aren't affected. |
| **Events in other tabs** | See below. Default *Minimal* is recommended. |
| **Live settings keys** | Dotted paths (`extension_settings.…` or `power_user.…`) pushed to other tabs immediately. Add any other setting you want to stay consistent across tabs. |
| **Status dot / Debug logging** | Cosmetic / troubleshooting. |

### Events in other tabs (extension compatibility)
The tab that does something is the **owner** of that action. It runs everything as vanilla, including every extension's side effects. Other tabs viewing the chat are **spectators**. They render updates through SillyTavern's own rendering, so regex display scripts, formatting and reasoning blocks all work. By default they **don't** fire the events that make extensions act, so summaries, TTS, Quick Reply automation and translation happen **once**, not once per tab. (In SillyTavern, `CHARACTER_MESSAGE_RENDERED` is not "render only": Quick Replies, Summarize, TTS and Translate all act on it.)

- **Minimal:** no extension events in spectators.
- **Visual:** also `STREAM_TOKEN_RECEIVED` and `MESSAGE_UPDATED`.
- **Everything:** all message and generation events. Expect duplicate TTS, summaries and so on.
- Per-event overrides are listed under the preset.

### For extension authors
```js
if (window.STLiveSync) {
    STLiveSync.registerExtension({
        id: 'my-extension',
        spectatorEvents: ['STREAM_TOKEN_RECEIVED', 'CHARACTER_MESSAGE_RENDERED'],
        // Called only for your extension, in spectator tabs, without touching the global event bus:
        onSpectatorEvent(name, ...args) { /* update your UI */ },
    });
}
STLiveSync.getRole();      // 'owner' | 'spectator' | 'idle'
STLiveSync.isReplaying();  // true while Live Tab Sync is emitting/rendering for another tab
STLiveSync.getRoom();      // { key, rev, busy, opKind, members } | null
STLiveSync.on('room-busy' | 'room-idle' | 'role-changed' | 'patch-applied' | 'kicked' | 'presence', fn);
```
Per-extension registration is the recommended route: it opts in one extension without affecting any other.

---

## Large chats

Tested with chats of 10,000 messages (12 MB) and 30,000 messages (36 MB): both tabs stay identical through generation, edits and external changes. What to expect with a 36 MB chat:

- Opening a chat in a second tab takes about as long as opening it normally.
- Live Tab Sync adds roughly 0.1 to 0.25 s to each save (serialising, comparing and forwarding it). The rest of the 3 to 5 s before another tab shows a new message is SillyTavern itself uploading and saving the whole chat file, which it does with or without this extension.
- Only the changed messages are sent to other tabs, never the whole chat. A change affecting more than 200 messages or 512 KB makes the other tabs reload the chat instead.
- The plugin keeps recently used chats in memory to compare saves. Chats nobody has open are dropped once they exceed about 256 MB in total.

## Known limitations
- **Background tabs:** a hidden tab keeps receiving every update as it happens, and catches up immediately when shown (it reconnects and resyncs if needed). A tab that's generating a reply keeps streaming it smoothly to other tabs even while hidden, because the text is passed on as it arrives from the network, not on a timer. Phones may freeze background tabs completely; the reply itself is unaffected and finishes normally.
- **Prompt building stays in the browser.** If the starting tab dies mid-reply, the reply is finished and saved by another tab, but that tab only runs the *post*-processing. The rest of a group reply chain isn't continued by default, because it lived in the closed tab: you get a notice with a button to continue it. Turn on **Continue group chains automatically** to have another tab carry on by itself.
- **Impersonate** locks the chat but its text isn't streamed to other tabs, because it goes into that tab's input box, not the chat.
- **AI Horde** isn't streamed. Other tabs see the reply when it's saved.
- **Editing the same message in two tabs** isn't blocked; the first save wins and the other tab's typed text is offered back (see Editing).
- **Offline edits** are put back only when nobody else touched that message, and only while the chat is idle (not while another tab is generating).
- **World Info editor:** two tabs editing the same book at once is last-save-wins. The other tab's editor reloads the book.
- **Presets changed directly on disk** (not through a tab) need a page reload to appear.
- **Extensions that add their own buttons** to messages when they're rendered won't add them in spectator tabs until the chat is reopened, unless you enable those events.
- **A server restart** while a reply is generating loses that reply, the same as vanilla.
- The prompt inspector ("?" on a message) only has data in the tab that generated the message. SillyTavern stores it per browser.
- Duplicating a browser tab gives the copy a new identity automatically.
- The regex scripts editor list in another tab updates the next time it's opened. The scripts themselves apply immediately.

## Changelog
- **1.4.4 (extension only; works with plugin 1.4.0, which is unchanged):** Fix for "Close chat in all other tabs". When a tab that was generating is told to close its chat, it skips saving the half-finished reply, because the plugin saves the whole reply. In 1.4.3, that skip covered every chat save from the tab for a few seconds after the close, so a message sent in another chat straight away could be lost. It now covers only the chat being closed, and only while it closes.
- **1.4.3 (extension only; works with plugin 1.4.0, which is unchanged):** Editing, group chains, background tabs, and a new button.
  - **Editing the same message in two tabs** is no longer blocked. The "Being edited in another tab" label stays on the message, but its edit, delete and swipe buttons work. The first save wins: other open edits of that message close and offer their typed text back. Opening an edit on a message that's already open elsewhere shows a short notice.
  - **New setting, "Continue group chains automatically"** (off by default): if the tab that started a group's replies closes mid-chain, another tab lets the remaining members reply without the button.
  - **Background tabs:** a hidden tab that's generating keeps streaming smoothly to other tabs. Text is passed on as it arrives instead of on a timer, which browsers slow to once a second in hidden tabs. In a test with slowed timers, other tabs saw 32 updates in 4 seconds instead of 4.
  - **New button, "Close chat in all other tabs"**, in the extension settings. It asks for confirmation, showing how many other tabs are connected and how many have a chat open. It then sends them all back to the start screen. Replies being generated there finish and are saved in the background, and editing tabs get their typed text offered back.
- **1.4.2 (extension only; works with plugin 1.4.0, which is unchanged):** Five list inconsistencies fixed.
  - **Pins:** a pinned chat renamed in another tab stays pinned here under its new name. Before, the pin was lost until reload.
  - **Character renames:** tags, extra lorebooks, the character Author's Note, attachments, the gallery folder and the "assistant" choice now move to the new name in every tab. Before, other tabs showed no tags for the renamed character, and a settings save from one of them could put the old names back.
  - **Character list page counter:** the counter and the next-page button now update when an entry is added or removed. A page left empty steps back one page.
  - **Group editor:** its member and "add members" lists now update in place for new, renamed, edited and deleted characters, and when members are added or removed in another tab. Open World Info character pickers update too.
  - **Active search or tag filter:** a new character from another tab appears only if it matches the filter. Before, it never appeared until the filter changed.
- **1.4.1 (extension only; works with plugin 1.4.0, which is unchanged):** Version-mismatch warning.
  - **Version rule:** the first two numbers of the plugin and extension versions must match (1.4.x with 1.4.x). The last number can differ, because it only goes up for a fix to one part.
  - **New `src/version-check.js`:** compares the plugin's version with the extension's own. It checks when the page loads (from the plugin's `/info`) and on every connect or reconnect (from the plugin's welcome message), so a plugin that changed while a tab was open is caught without a reload.
  - **When the first two numbers differ:** sync keeps running, and the extension shows:
    - a red toast on every page load, at most once per load;
    - the line "Version mismatch: plugin X / extension Y" in its status line in Extensions → Live Tab Sync;
    - a warning in the browser console.
  - **Extension sends its version when it connects:** plugin 1.4.0 ignores it, so it changes nothing yet.
  - **`manifest.json`:**
    - version 1.4.1;
    - author `Samrwk99`;
    - `homePage` set to https://github.com/Samrwk99/live-tab-sync, so SillyTavern's extension manager links to the repository.
  - **Version file:** the extension's is now `extension-1.4.1.txt` and explains the rule. The plugin stays at 1.4.0 with `plugin-1.4.0.txt`.
- **1.4.0:** Lists update in place. The welcome screen's recent chats, the past-chats popup and the character/group list now change instantly when another tab renames, deletes, edits or adds something, or sends a message: names and previews change where they are, deleted entries close the gap, new characters and groups go at the end, and nothing is re-sorted or redrawn. Both folders also have a version file in their root (`plugin-x.y.z.txt` / `extension-x.y.z.txt`). Before, the character list was redrawn and jumped back to the first page, and the welcome screen didn't update at all.
- **1.3.7:** Fixes a packaging mistake in the 1.3.4–1.3.6 extension zips: the settings panel file (settings.html) was missing, which stopped the extension from starting, so tabs did not sync at all. The extension zip now contains every file, and a missing or broken settings panel can no longer stop sync from starting.
- **1.3.6:** If a character was deleted and added back with the same name, changes made to its chats outside a synced tab (other tools, manual edits) were no longer noticed until the server restarted; the chat folder is now watched again.
- **1.3.5:** Small hardening. Edit-watching also works when a hidden leftover edit box exists in another message; the progress poller stops itself after a fallback to plain generation; malformed generation metadata from a tab can no longer end up in the saved task.
- **1.3.4:** Performance and fallback polish. Watching for an open message edit is now very cheap even in huge chats (it used to scan the whole chat several times a second). When the sync's generation proxy can't be used and the tab falls back to plain SillyTavern, it no longer re-sends requests your AI provider rejected on purpose (e.g. a 404 from the provider), and it gives the chat lock back before falling back.
- **1.3.3:** Fixes for chats staying locked: if a tab's "I'm done generating" message was lost (for example during a connection drop), other tabs stayed locked out of the chat until that tab closed; it is now given back when the tab reconnects. A lock the server granted after the tab had given up waiting is now handed back too.
- **1.3.2:** Second audit. A tab set to replay every event (spectator tier "everything") no longer tries to take the generation lock while it is only watching, which showed a false "busy" warning. A finished reply is now also kept on disk when the tab that took it over closes before it could save it (previously it survived only until the server restarted). If SillyTavern's own IP whitelist refuses the plugin's internal calls, saves and generations go straight to SillyTavern and the server log says what to change. Malformed messages are ignored cleanly.
- **1.3.1:** Audit fixes. Security: room names are now checked so one user can never point the sync at another user's chat files on a multi-user server; size limits on names and one-time tickets. Reliability: a reply that finishes while no tab is connected is now reliably kept for the next tab (it could fail to be stored); two tabs can no longer both commit the same reply; rooms dropped from memory no longer lose their revision counter or get dropped mid-save. Extension: if the plugin disappears while a page is open, saves and replies go straight to SillyTavern instead of failing; a chat change that fails to draw reloads the chat instead of leaving edit locking stuck.
- **1.3.0:** Editing across tabs: a soft per-message lock, edits that survive changes elsewhere, a restore/copy notice when a message you were editing is changed or deleted, and edits made offline are applied again after reconnecting. Reconnect catch-up now notices changes that didn't alter the message count. Dead-connection detection after sleep or a network change. Interrupted group reply chains offer a one-click continue. A reload requested right after another no longer gets lost. The extension needs this version of the plugin (protocol 2).
- **1.2.0:** Automatic fallback to Server-Sent Events when a proxy blocks WebSockets. Safer reconnects: a tab that owns a reply resends its latest text after a dropped connection, and slow tabs skip intermediate snapshots instead of building up a backlog. Large chats: cheaper saves and file checks, and a memory limit for idle chats. Fixed the file watcher going quiet after SillyTavern's first save of a chat (changes made on disk or by a tab without the extension were missed). Fixed a possible endless reload when the server and SillyTavern count a chat's messages differently. Stale unfinished work is discarded after 24 hours.
- **1.1.0:** Personas (name, description, avatar) and global regex scripts sync across tabs, and another tab's settings save no longer reverts them. Existing installs get the new live keys automatically.
- **1.0.0:** First release.

## How it works (short)
- The extension wraps `fetch` for a small allow-list of routes. Chat saves and generation requests go to the plugin, which forwards them to SillyTavern's own routes on the same server, using your session's auth. Successful saves are diffed against the previous version, and only the changes are sent to other tabs in that chat.
- Generation: the plugin calls the backend route itself and copies the stream to the owner tab (which parses it exactly as vanilla) and to a buffer. The owner tab relays the parsed text to the other tabs. If the owner disappears, another tab replays the buffer through SillyTavern's own stream parser and the plugin saves the result.
- A WebSocket at `/api/plugins/live-tab-sync/ws` carries live events. It authenticates with a one-time ticket from a normal authenticated request. If WebSockets are blocked, the same messages travel over Server-Sent Events (`/events`) for updates to the tab and plain POSTs (`/send`) for messages from the tab.
- Everything is scoped per user handle, so multi-user servers keep users separate.
- Versions: the extension compares its version with the plugin's on page load and on every reconnect. The first two numbers must match; the last may differ. A protocol number (sent by both) separately decides whether the two can talk at all: if it differs, sync switches off.
