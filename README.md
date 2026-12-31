# Live Tab Sync for SillyTavern

Keeps every browser tab and device connected to the same SillyTavern server in sync in real time. You can still have different chats open in different tabs.

It has two parts, and **both are required**. Each has its own repository; install both from their `main` branch:

| Part | Repository | Goes in |
|---|---|---|
| **UI extension** | **https://github.com/Samrwk99/live-tab-sync** | `SillyTavern/data/<your-user>/extensions/live-tab-sync/` (just you), or `SillyTavern/public/scripts/extensions/third-party/live-tab-sync/` (all users) |
| **Server plugin** | **https://github.com/Samrwk99/live-tab-sync-plugin** | `SillyTavern/plugins/live-tab-sync-plugin/` |

**The first two numbers of the plugin's and the extension's versions must match.** Each folder has a version file in its root: `plugin-x.y.z.txt` in the plugin folder and `extension-x.y.z.txt` in the extension folder. `plugin-1.4.0.txt` with `extension-1.4.2.txt` is fine: the last number only changes for a fix to that one part. `plugin-1.4.0.txt` with `extension-1.5.0.txt` is not: update the other part too. If they don't match, SillyTavern shows a red warning on every page load.

Tested against SillyTavern releases **1.19.0** to **1.20.2**. Requires Node 20+.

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
- The plugin keeps a small sidecar folder, `plugins/live-tab-sync-plugin/data/`, for replies that finished while no tab was open, and for a reply while it is still coming in. It goes away with the plugin folder.
- The only trace left behind is a `liveTabSync` block of extension settings in `settings.json`, which vanilla SillyTavern ignores. The browser also keeps a few small entries in its own site storage (tab identity, and any message that isn't saved yet).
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

### Nothing gets lost
A new message or reply normally exists only in the page until SillyTavern has saved it. Live Tab Sync covers that gap:
- **Closing the tab right after Send:** the message still gets saved.
- **Closing the tab when the reply has just finished**, before it was saved: the plugin saves it.
- **Stopping or closing SillyTavern** (also a crash or power cut) during a reply: what had arrived is saved the next time a tab connects. While a reply comes in, the plugin writes it to its own folder about twice a second, and deletes that copy once the reply is in the chat.
- **A message that couldn't be saved** (the server was gone, or the save was refused): it stays on screen, or is put back when the chat is next opened in that browser, as long as the chat hasn't been changed since. If it has, you get a notice to copy your text.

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
- **Files and pictures:** documents, images and other files attached to messages show in every tab. **Data Bank** documents (global, character and chat) added, removed, turned off or renamed in one tab appear in the others, and the Data Bank window redraws if it's open. **Backgrounds** uploaded, renamed or deleted in one tab appear in the others' background list, and a background locked to a chat (or unlocked) changes in every tab showing that chat.
- **Personas** (name, description, avatar) and **global regex scripts** created, edited or deleted in one tab appear in all others. These live inside `settings.json`, so in vanilla another tab's next settings save would silently undo them. Live Tab Sync pushes them to every tab first, so nothing is lost. Each tab keeps its own selected persona.
- **Settings stay global and last-save-wins, exactly like vanilla.** The exception is a small list of live keys: by default the **default Author's Note settings and character notes, personas, global regex scripts and Data Bank documents**. These are pushed to other tabs immediately, so a stale tab doesn't revert them on its next settings save. Only the ones a tab actually changed are sent, and a tab that was offline catches up when it reconnects.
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
| **Live settings keys** | Dotted paths (`extension_settings.…` or `power_user.…`) pushed to other tabs immediately. Add any other setting you want to stay consistent across tabs. Live Tab Sync's own settings are always mirrored and don't need to be listed. |
| **Status dot / Debug logging** | Cosmetic / troubleshooting. |
| **Advanced: send only the changes when saving chats larger than (MB)** | Default **0**: every chat save sends only what changed (see Large chats). A positive number: chats of that size or smaller are sent whole, larger ones send only the changes. A negative number: always send the whole chat, as before 1.5.0. Accepts whole numbers and decimals (`0,5` becomes `0.5`); an empty field means 0. Applies when you press Enter or leave the field; anything that isn't a number is refused with a note under the field, and the previous value stays. 1 MB = 1024 × 1024 bytes, measured on the chat file. |

Every Live Tab Sync setting is kept the same in all your tabs and devices in real time. A change in one tab applies at once in the others; a field being edited there loses focus and shows the new value. A tab that was offline catches up when it reconnects. A tab where Live Tab Sync is turned off (and reloaded) works like normal SillyTavern and doesn't take part until it's turned on again.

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

// 1.5.1: notices in tabs watching another tab's reply (Live Tab Sync's own, not SillyTavern events,
// so nothing like TTS or summaries is set off by them). Each on() returns a function that stops listening.
STLiveSync.on('live-begin', ({ room, messageId, opId, type }) => {});   // another tab's reply starts showing here
STLiveSync.on('live-update', ({ room, messageId, opId }) => {});        // after each redraw of it (at most once per frame)
STLiveSync.on('live-end', ({ room, messageId, opId, reason, saved }) => {});
//   reason: 'finished' | 'stopped' | 'ended' (the generating tab closed or failed) | 'replaced' | 'reload' | 'left'
//   saved: true when the saved reply has just replaced the preview
STLiveSync.on('message-rendered', ({ messageIds, reason }) => {});      // messages redrawn here: 'change' | 'reload' | 'restored'

// 1.5.1: send data to your own other tabs and devices (never this tab, never other users).
STLiveSync.broadcast('my-extension', { any: 'JSON' });                    // to tabs with this chat open
STLiveSync.broadcast('my-extension', data, { scope: 'user' });           // to all your tabs
const stop = STLiveSync.onMessage('my-extension', (data, { fromTab, room, scope }) => {});
```
Per-extension registration is the recommended route: it opts in one extension without affecting any other.

Messages are live only: a tab that's closed or offline when one is sent doesn't get it later. `broadcast` returns `false` when the tab isn't connected (or, for the chat scope, has no chat open). The channel name is 1 to 64 characters and the data must be plain JSON of up to 256 KB; anything else throws. Use the `message-rendered` and `live-*` notices to redraw your own additions to messages in watching tabs: SillyTavern's render events are held back there by default.

---

## Large chats

Tested with chats of 10,000 messages (12 MB) and 30,000 messages (36 MB): both tabs stay identical through generation, edits and external changes.

**Saving only the changes (1.5.0).** Normally SillyTavern uploads the whole chat every time it saves, even for a one-word edit. Live Tab Sync now sends only what changed: the tab keeps a copy of the chat as the server has it, compares each save with it, and sends a short list of the changes. The plugin rebuilds the full chat from its own copy and hands it to SillyTavern's normal save, so backups and the integrity check work as before. The saved file is byte-for-byte what a full save writes. Every save is checked (64-bit fingerprints of everything kept and of the finished chat, and the chat's revision); if anything doesn't match, the same save is sent in full straight away.

Measured on one machine, editing the last message and saving (median of several saves):

| Chat | Save, 1.4.5 | Save, 1.5.0 | Other tab shows it, 1.4.5 → 1.5.0 |
|---|---|---|---|
| 25 / 50 / 100 messages, local network | about 0.12 s | about 0.12 s | 0.14–0.23 s, unchanged |
| 100 messages, 10 Mbit/s upload | 0.29 s | 0.13 s | 0.35 s → 0.19 s |
| 30,000 messages (36 MB), local network | 2.5 s | 1.2 s | 2.5 s → 1.3 s |
| 30,000 messages (36 MB), 10 Mbit/s upload | 35 s | 1.3 s | 35 s → 1.4 s |

- What's left for a large chat is SillyTavern writing the whole file and its backup, which it does with or without this extension.
- Opening a chat takes as long as before: the tab builds its copy from the chat SillyTavern downloads anyway, in short slices of idle time.
- The tab's copy uses about as much memory as the chat file while the chat is open. With the threshold set to a negative number, no copy is kept.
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
- **A server restart** while a reply is generating ends that reply. What had arrived by then is kept (see Nothing gets lost), but the rest isn't generated.
- The prompt inspector ("?" on a message) only has data in the tab that generated the message. SillyTavern stores it per browser.
- Duplicating a browser tab gives the copy a new identity automatically.
- The regex scripts editor list in another tab updates the next time it's opened. The scripts themselves apply immediately.
- **Expression sprites** uploaded in one tab show in another tab after that tab reopens the chat: the Expressions extension keeps its own list of sprites.

## Changelog
Newest first. Each plugin release is followed by the extension releases made while it was the latest plugin. The first two numbers of the plugin and extension versions must match.

### 1.6
**Plugin 1.6.0**: Replies and messages under heavy load, and when tabs or SillyTavern are closed. Tested on SillyTavern 1.20.2.
  - **Fixed:** a reply was lost if its tab closed after it finished but before it was saved.
  - **Fixed:** a reply in progress was lost when SillyTavern was stopped, crashed or was killed. What had arrived is now kept and saved after the next start. On a normal stop, saves already under way are finished first.
  - **Fixed:** a reply without streaming, or from a model that takes a while to answer, was thrown away if its tab closed before the answer started. If the tab closed that early during a swipe, regenerate or continue, the reply could also land in the wrong place.
  - **Fixed:** a message sent while another tab's save was still being written could be refused as out of date.
  - **Fixed:** a tab that was too busy to answer for a few seconds could lose hold of its own reply. As long as the reply still reaches the page, the tab keeps it.
  - **Fixed:** after a restart, two open tabs could both run the "message received" follow-ups (TTS, summaries) for the same reply.
  - A closed tab is recognised within about a second, so the chat no longer stays "busy" for a while when you reopen it.
- **Extension 1.6.0**: Smooth Send and Stop buttons, and no lost messages.
  - **Fixed:** Send and Stop could show next to each other, mostly under load. Stop now replaces Send the moment you send, whatever the server or other extensions are doing, and pressing it that early works.
  - **Fixed:** a new message could disappear if the page or SillyTavern was closed, or the save was refused, before it was saved (see Nothing gets lost).
  - **Fixed:** a chat reload during a long reply (for example because the file changed on disk) could wipe the reply being written. The reload now waits for the reply.
  - **Fixed:** a message sent right after a reply, or while an extension ran a background request, could go without sync: other tabs didn't show it live, and it wasn't finished if its tab closed.
  - **Smoother in other tabs:** a finished reply is updated in place instead of being removed and added again, and the Stop button goes away sooner.

### 1.5
**Plugin 1.5.1**: A reply finished by another tab after the tab that started it closed now keeps its real thinking time ("Thought for 7 seconds" instead of "Thought for some time"). The plugin times it from when each part of the reply arrived, counted from the request until the reply text starts, like SillyTavern does. Fixed: for a swipe or reroll finished this way, the thinking (and its time) from the swipe being replaced could be kept when the new reply had none of its own.
- **Extension 1.5.4**: Changes made in two tabs at the same moment.
  - **Fixed:** when two tabs changed the same shared setting at once (for example each added a Data Bank document), each tab kept only the other tab's change, so the tabs disagreed and one document was lost from the Data Bank. Each change now says what it was made from, and both tabs merge the two changes the same way: entries added on either side are kept and entries removed on either side are removed. The merged result is saved. Older tabs ignore the extra information.
  - **Fixed:** a shared setting arriving from another tab replaced SillyTavern's list in memory instead of updating it. An upload still in progress in this tab then added its document to the old list, and it was lost. Lists and objects are now updated in place.
  - Tested with several files at once, mixed documents and images, and large files (a 25 MB document and a 6.5 MB image) on messages, in the Data Bank and as backgrounds.
- **Extension 1.5.3**: Loading fix, files and pictures.
  - **Fixed:** with uBlock Origin, Brave, AdGuard or another blocker using the EasyPrivacy list, the extension failed to load ("Extension "Live Tab Sync" failed to load: [object Event]"). One of its files was called `fingerprint.js`, a name those lists block on every site. It's now `line-hash.js`.
  - **Data Bank:** global and character documents (and which ones are turned off) now reach other tabs straight away. Before, they didn't, and another tab's next settings save removed them from the Data Bank (the uploaded file stayed on disk). An open Data Bank window redraws when documents change in another tab, including chat documents.
  - **Backgrounds:** backgrounds uploaded, renamed or deleted in one tab appear in the other tabs' lists, and locking or unlocking a chat's background changes it in every tab showing that chat.
  - **Live settings keys** are now sent only when a tab changed them, so a tab that missed a change while offline can't send an old value back; it catches up from the saved settings when it reconnects.
  - Documents and images attached to messages already synced; this is now covered by tests. Tested with SillyTavern 1.19.0 and 1.20.1.
- **Extension 1.5.2**: Tells the plugin where the reply text starts when it finishes a reply for a closed tab, so the plugin can save the real thinking time (needs plugin 1.5.1; with plugin 1.5.0 it shows "Thought for some time" as before). While it's finishing, its own "Thinking…" header now also counts from the request, like SillyTavern does.

**Plugin 1.5.0**: Incremental chat saves. A save can now carry only the changes (keep / drop / add lines). The plugin rebuilds the chat from its own copy, checks the fingerprint of every kept run and of the finished chat, runs the same busy and out-of-date checks as a full save, and forwards the full chat to SillyTavern's own save route, so backups and the integrity check are unchanged. If anything doesn't match it saves nothing and answers with a specific code, and the tab sends the full chat. The chat file's size is now reported to tabs (on joining a chat, after each save, and with each change) for the size threshold. The feature is announced in `/info` and on connect (`inc-save`), so a 1.5 extension with an older plugin just sends full saves.
- **Extension 1.5.1**: Thinking in other tabs, and tools for extensions.
  - **Fixed:** a tab watching another tab's reply showed "Thought for some time" (or the previous swipe's time, after a reroll) while the model was still thinking. It now shows "Thinking…" exactly while the generating tab does, then the same "Thought for …" time. This also holds for a tab that opens the chat mid-reply and when the generating tab closes and another tab finishes the reply.
  - **New for extension authors:** `STLiveSync.broadcast()` / `onMessage()` to send data to the same user's other tabs (this chat or all tabs), and the `live-begin`, `live-update`, `live-end` and `message-rendered` notices in watching tabs. Nothing changes until an extension uses them. See "For extension authors".
  - Works with plugin 1.5.0 (unchanged). Tabs on 1.5.0 ignore the new messages.
- **Extension 1.5.0**: Incremental chat saves.
  - **New:** saves send only what changed. The tab keeps a copy of the chat as the server has it, built from the chat SillyTavern downloads when it opens or reloads it, and kept up to date from its own saves and other tabs' changes. Each save is compared with the copy from both ends using plain text comparison; only changed messages are read. The result is exactly what a full save writes. A 36 MB chat on a 10 Mbit/s upload now saves in about 1.3 s instead of 35 s.
  - **Falls back to a full save** when: the threshold is negative or the chat isn't larger than it; the plugin doesn't support it; there's no copy yet; any check fails; the change is more than half the chat; a compressed request can't be read; or any error occurs.
  - **New setting (Advanced): "Send only the changes when saving chats larger than (MB)"**, default 0 (always). Negative means never. Accepts whole numbers and decimals, `0,5` is shown as `0.5`, an empty field means 0, and anything else is refused with a note under the field. Mirrored to all tabs like every other setting. The settings panel part is one marked block that can be commented out; the saved value or the default still applies.
  - **Saves from a tab go out one at a time**, so each is compared with the chat as the previous save left it.
  - **Fixed:** with SillyTavern's request compression turned on (it compresses requests between 256 KB and 8 MB), the 1.4.4 skip for a closed chat's half-finished reply couldn't read the compressed request. Compressed saves are now read correctly, and can be sent incrementally too.

### 1.4
**Plugin 1.4.0**: Each chat save now carries the chat's preview data (last message, message count, date and file size), so other tabs can update list entries in place. Chats deleted on disk are reported to tabs. Version file `plugin-x.y.z.txt` in the folder root.
- **Extension 1.4.5**: Every Live Tab Sync setting is now the same in all your tabs and devices, in real time.
  - **All of this extension's settings** are mirrored, including any added in later versions. Nothing outside Live Tab Sync's own settings is affected.
  - **A change applies at once everywhere:** checkboxes, menus, the number field, the event overrides and the live settings keys. If another tab is editing that same field, the field loses focus and shows the new value straight away. Other fields being edited keep their focus.
  - **Only the changed settings are sent**, so two tabs changing different settings at the same moment both keep their change.
  - **A tab that was offline** (sleeping, lost connection) catches up from the saved settings when it reconnects, then sends anything it changed meanwhile.
  - **Fixed:** a tab still holding old values could put them back on disk with its next settings save, because these settings weren't synced before.
  - **Fixed:** "Maximum reply duration" now keeps to its 1 to 240 minute range, and shows the value in use once you leave the field.
  - **Fixed:** after unticking "Enabled", the status line said "Disabled" while sync was still running until the reload. It now says it stops when the page is reloaded, and the status dot stays until then.
- **Extension 1.4.4**: "Close chat in all other tabs": a tab told to close its chat while generating skips saving the half-finished reply, because the plugin saves the whole reply. In 1.4.3 that skip covered every chat save from the tab for a few seconds, so a message sent in another chat straight away could be lost. It now covers only the chat being closed, and only while it closes.
- **Extension 1.4.3**: Editing, group chains, background tabs, and a new button.
  - **Editing the same message in two tabs** is no longer blocked. The first save wins; other open edits of that message close and offer their typed text back.
  - **New setting, "Continue group chains automatically"** (off by default): if the tab that started a group's replies closes mid-chain, another tab lets the remaining members reply without the button.
  - **Background tabs:** a hidden tab that's generating keeps streaming smoothly to other tabs.
  - **New button, "Close chat in all other tabs"**, in the extension settings.
- **Extension 1.4.2**: Five list fixes.
  - **Pins** follow a chat renamed in another tab.
  - **Character renames:** tags, extra lorebooks, the character Author's Note, attachments, the gallery folder and the "assistant" choice move to the new name in every tab.
  - **Character list page counter** and next-page button update when an entry is added or removed.
  - **Group editor** lists and World Info character pickers update in place.
  - **Search or tag filter:** a new character from another tab appears only if it matches the filter.
- **Extension 1.4.1**: Version-mismatch warning: a toast, the status line and a console warning when the first two version numbers of plugin and extension differ. `manifest.json` author `Samrwk99` and `homePage` https://github.com/Samrwk99/live-tab-sync.
- **Extension 1.4.0**: Lists update in place. The welcome screen's recent chats, the past-chats popup and the character/group list change instantly when another tab renames, deletes, edits or adds something, or sends a message, without re-sorting or jumping back to the first page. Version file `extension-x.y.z.txt` in the folder root.

### 1.3
**Plugin 1.3.7**: N/A
- **Extension 1.3.7**: Fixes a packaging mistake in the 1.3.4 to 1.3.6 extension zips: the settings panel file (settings.html) was missing, which stopped the extension from starting. A missing or broken settings panel can no longer stop sync from starting.

**Plugin 1.3.6**: If a character was deleted and added back with the same name, changes made to its chats outside a synced tab were no longer noticed until the server restarted; the chat folder is now watched again.
- **Extension 1.3.6**: N/A

**Plugin 1.3.5**: Malformed generation metadata from a tab can no longer end up in the saved task.
- **Extension 1.3.5**: Edit-watching also works when a hidden leftover edit box exists in another message; the progress poller stops itself after a fallback to plain generation.

**Plugin 1.3.4**: N/A
- **Extension 1.3.4**: Watching for an open message edit is now very cheap even in huge chats. When the generation proxy can't be used and the tab falls back to plain SillyTavern, it no longer re-sends requests your AI provider rejected on purpose, and it gives the chat lock back before falling back.

**Plugin 1.3.3**: N/A
- **Extension 1.3.3**: Chats no longer stay locked when a tab's "done generating" message was lost; the lock is given back when the tab reconnects. A lock granted after the tab gave up waiting is handed back too.

**Plugin 1.3.2**: A finished reply is kept on disk when the tab that took it over closes before saving it. If SillyTavern's IP whitelist refuses the plugin's internal calls, the server log says what to change. Malformed messages are ignored cleanly.
- **Extension 1.3.2**: A tab on the "everything" spectator tier no longer takes the generation lock while only watching (false "busy" warning). Saves and generations go straight to SillyTavern when the plugin's internal calls are refused.

**Plugin 1.3.1**: Security: room names are checked so one user can never reach another user's chat files; size limits on names and tickets. Reliability: a reply finished with no tab connected is kept for the next tab; two tabs can't both commit the same reply; rooms dropped from memory keep their revision counter.
- **Extension 1.3.1**: If the plugin disappears while a page is open, saves and replies go straight to SillyTavern. A chat change that fails to draw reloads the chat.

**Plugin 1.3.0**: Per-message edit locks, dead-connection detection, group chain marking, catch-up that notices changes which didn't alter the message count. Protocol 2.
- **Extension 1.3.0**: Editing across tabs (soft lock, restore/copy notice, offline edits applied again), reconnect catch-up, one-click continue for interrupted group chains, a reload requested right after another is no longer lost. Needs plugin 1.3.0.

### 1.2
**Plugin 1.2.0**: Server-Sent Events fallback when a proxy blocks WebSockets. Slow tabs skip intermediate snapshots. Cheaper saves and file checks for large chats, and a memory limit for idle chats. Fixed the file watcher going quiet after SillyTavern's first save of a chat. Stale unfinished work is discarded after 24 hours.
- **Extension 1.2.0**: Switches to SSE automatically. A tab that owns a reply resends its latest text after a dropped connection. Fixed a possible endless reload when the server and SillyTavern count a chat's messages differently.

### 1.1
**Plugin 1.1.0**: N/A
- **Extension 1.1.0**: Personas (name, description, avatar) and global regex scripts sync across tabs, and another tab's settings save no longer reverts them.

### 1.0
**Plugin 1.0.0**: First release.
- **Extension 1.0.0**: First release.

## How it works (short)
- The extension wraps `fetch` for a small allow-list of routes. Chat saves and generation requests go to the plugin, which forwards them to SillyTavern's own routes on the same server, using your session's auth. Successful saves are diffed against the previous version, and only the changes are sent to other tabs in that chat.
- Chat saves from a tab carry only the changes (keep N lines / drop N lines / add these lines), checked by fingerprints. The plugin rebuilds the full request and forwards it to SillyTavern's save route. If the plugin doesn't support this (older than 1.5.0), the tab has no copy yet, or any check fails, the whole chat is sent as before.
- Generation: the plugin calls the backend route itself and copies the stream to the owner tab (which parses it exactly as vanilla) and to a buffer. The owner tab relays the parsed text to the other tabs. If the owner disappears, another tab replays the buffer through SillyTavern's own stream parser and the plugin saves the result.
- A WebSocket at `/api/plugins/live-tab-sync/ws` carries live events. It authenticates with a one-time ticket from a normal authenticated request. If WebSockets are blocked, the same messages travel over Server-Sent Events (`/events`) for updates to the tab and plain POSTs (`/send`) for messages from the tab.
- Everything is scoped per user handle, so multi-user servers keep users separate.
- Versions: the extension compares its version with the plugin's on page load and on every reconnect. The first two numbers must match; the last may differ. A protocol number (sent by both) separately decides whether the two can talk at all: if it differs, sync switches off.
