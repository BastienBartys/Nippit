# Nippit

Personal music library app: download songs and playlists from YouTube, trim intros and outros, fix tags (by hand or with Claude), measure every song's BPM, and build playlists ordered by tempo. It has one user, the repo owner, who uses it on Windows on a desktop and a laptop. A phone remote is a possible later step.

Read this file before working on an issue. The README is for people; this file is for dev sessions.

## How Nippit runs

- Nippit is a **Claude artifact**: a static page (HTML, CSS and ES modules) hosted by Claude. The owner installs it from the Claude desktop app with "Install as app", which gives it its own window and icon.
- In that installed window, `await window.claude.use("desktop")` returns an API for files, child processes, a global shortcut, notifications, the window and the app icon. Everywhere else (a browser, the artifact panel, the phone), the same call returns an object holding only `install`, and the page shows its install or permission screen. The API shapes come from the `desktop` capability docs; `engine.js` uses `fs`, `childProcess.spawn`, `os`, and `shell` (`openPath`, `showItemInFolder`, `trashItem`).
- `await window.claude.use("sample")` asks Claude a question. Tagging with AI uses it, so it's free for the owner and needs no API key.
- Declared capabilities: `desktop` and `sample`. The permissions manifest in `index.html` lists `full-access`, `shortcuts` and `notifications`. A page can only use what is declared.
- **There's no build step, no npm, no bundler and no framework.** Don't add any. The files in the repo are exactly the files the artifact serves.
- The external programs are yt-dlp, ffmpeg and ffprobe, which run on the owner's machine. `engine.js` finds them on PATH, in the WinGet Links folder, in Homebrew's folders, and similar places. On Windows, "Install missing tools" doesn't use winget (its Delivery Optimization downloads can stall forever, #1): it downloads from the official GitHub releases with Windows' own `curl.exe`, checks SHA-256 with `certutil`, unpacks with Windows' `tar.exe`, and saves to `%LOCALAPPDATA%\Nippit\bin`, which `candidates()` checks last. It calls these by their `System32` path because Git's `tar` can't read zips.
- yt-dlp needs a JavaScript runtime to answer YouTube's challenges; without one, YouTube refuses some downloads with a 403. `engine.js` finds Deno, Node or Bun (`locateJs()`, `tools.js`, optional, not part of `ready()`) and passes it with `--js-runtimes name:path` (`jsArgs()`) to every yt-dlp call that talks to YouTube. yt-dlp's own builds already include the challenge scripts (`yt_dlp_ejs`). `runJobs()` retries a 403 once by itself, and waits 2 to 5 seconds between jobs (`nextStart`); a playlist gets the same pause from yt-dlp (`--sleep-interval 2 --max-sleep-interval 5`).

## Files

| File | Responsibility |
| --- | --- |
| `index.html` | Page shell, the `claude-artifacts-manifest` permissions tag, Google Fonts link |
| `style.css` | All styles. Colours use `light-dark()` variables at the top; light and dark themes must both work |
| `src/main.js` | Interface and state: boot and permission screens, library, detail panel (tempo, trim, tags), downloads, playlists, settings, AI review dialog, events |
| `src/engine.js` | Everything that touches the computer: running programs, tool detection and install, yt-dlp downloads, ffprobe reads, ffmpeg tag writes, trims, PCM decoding, cover extraction, folder walk, clipboard, folder chooser |
| `src/bpm.js` | Pure functions on mono PCM: `estimateTempo`, `foldTempo`, `waveformPeaks`, `suggestTrim`. No I/O |
| `src/ai.js` | The tagging prompt, batching (20 per call), parsing, genre list |
| `src/extension.js` | The browser button (#12): `extensionFiles()` (MV3 extension; content script and service worker are plain functions serialized with `toString`, so they can't use module scope) and `hostFiles()` (native messaging host: `host.cmd` → `host.ps1`). Nothing in it runs inside Nippit |

## Architecture in `main.js`

- `S` is the app state. `render()` redraws the sidebar, main view, detail panel and modal from it as HTML strings. `schedule()` batches renders (about 120 ms). `render()` restores focus, cursor position and scroll after each redraw, so inputs must keep stable `id`s and write their value into state on `input`.
- `D` is the state of the open detail panel, including `D.draft`, the unsaved tag edits. Don't re-render the detail panel during a waveform drag: `renderDetail` returns early while `#wave` has `data-drag`.
- The detail panel is hidden (not closed) in Settings: `detailShown()` decides, and `D` survives. Its width is the `--detail-w` variable on `#app`; `style.css` clamps it (panel ≥ 320 px, library ≥ 420 px). The resize handle `#detail-edge` sits outside `#detail` so redraws never replace it mid-drag. Opening and closing go through `slidePanel()`: `#app` always has three grid columns (the third is `0px` when closed), and `detail-anim` turns the transition on for ~150 ms only, so dragging and window resizes stay instant. Closing keeps the last panel HTML, `inert`, until the motion ends; `renderDetail()` must not empty `#detail` itself. Above `LOCK_ROWS` (150) visible songs, `list-lock` holds the list at its closed-panel width during the motion, because one layout of 2,000 rows takes ~100 ms.
- The library shows before the tools check finishes, so nothing may assume ffmpeg is there. In `engine.js`, get a tool's path with `need(name)`, which throws a plain "isn't installed / still looking" message, never `tools.x.path`. In `main.js`, `engine.checked()` says whether the first check is done, and `engine.toolProblem(name)` gives the message. The panel's waveform and cover load through `loadMedia()`, which `checkTools()` calls again after detection or an install.
- Events are delegated on `document` and routed by `data-act`, `data-view` and `data-sort` in `onClick`, `onChange`, `onInput` and `onSubmit`. To add a button, give it a `data-act` and add a `case`. Keyboard shortcuts live in `onKey()`; they skip text fields and act on songs only in the library and playlists. Selection keeps an anchor (`S.lastClicked`) and a moving end (`S.cursor`) shared by Shift-click and Shift + arrows. The current row (`tr.cur`, where Up/Down and Enter start) is `currentRow()`: `S.cursor` when it's on screen, else the open song. The top box `#url` (static in `index.html`, never redrawn) both searches and downloads: `syncBox()` copies it into `S.query` unless `looksLink()`, and opens the library from Downloads or Settings. Enter or Down on search text blurs it and makes the first result current if no row is; Enter on a link submits `#grab`. Escape clears it, then blurs. Selection-bar buttons have stable `act-…` ids so Left/Right can move real focus across them; `renderPick()` is the small list dialog (P, and later Alt+P).
- **Escape every value** that comes from files, tags, yt-dlp, Claude or the user with `esc()` before it goes into an HTML string (attributes included), or set it with `textContent`.

## Data and files on disk

```
<music folder>              default ~/Music/Nippit; scanned recursively (5 levels, skips dot-folders)
  *.m4a …                   downloads land at the root; S.config.downloadDir set = a separate folder instead
  Imported/                 files dropped on the window
  Playlists/                exported .m3u8
  .nippit/library.json      track index { version: 1, tracks: [...] }
  .nippit/playlists.json    { version: 1, playlists: [{ id, name, items: [trackId] }] }
  .nippit/originals/        untrimmed backups (elsewhere/... for tracks outside the music folder)
  .nippit/trash/<stamp>/<n>/<name>   trashed songs held for undo (S.undo); they go to the Recycle Bin after
                            10 minutes, at the next trash or playlist removal, on a folder change, or on start
~/.nippit/config.json       { musicDir, downloadDir, format, wholePlaylist, fold, quickAdd, detailWidth, aiRename, aiOk, browserLast }
                            aiOk = a Claude call has succeeded once, so a held F can start tagging.
                            browserLast = time of the last browser-button request (Settings shows "last request 2 min ago").
                            downloadDir "" = the music folder. Before #5 it meant <music folder>/YouTube; on start, if
                            YouTube/ still holds audio, the library offers to move it (checkYouTubeFolder, moveYouTube)
%LOCALAPPDATA%/Nippit/bin   Windows: yt-dlp.exe, ffmpeg.exe, ffprobe.exe installed by Nippit
%LOCALAPPDATA%/Nippit/download   Windows: install scratch space, emptied before and after each install
%LOCALAPPDATA%/Nippit/browser    Windows: extension/ (loaded unpacked in the browser) and host/ (native messaging host),
                            written by Settings → Browser button; the host is registered under HKCU\Software\{Google\Chrome,
                            Microsoft\Edge,BraveSoftware\Brave-Browser}\NativeMessagingHosts\com.nippit.inbox
~/.nippit/inbox.jsonl       one JSON line { url, kind: 'video'|'playlist', title, at } per browser request; main.js
                            checkInbox() renames it to inbox.jsonl.<ms>.taking, reads, deletes (every 3 s and on start)
~/.nippit/inbox.log         links the host refused
```

- **Track id**: the path relative to the music folder, or the absolute path when the file is in a downloads folder outside it. Always go through `abs(id)`, `idFor(path)` and `isAbs(id)`; never build paths by hand. Playlists reference ids, so a rename must go through `renameTrack()`.
- Track fields include `title, artist, album, year, genre, style, mood, bpm, bpmConf, bpmSource ('measured'|'tag'|'manual'|'tap'), duration, codec, bitrate, size, mtime, added`.
- The index is the source of truth for BPM, mood and style on M4A files: ffmpeg can't write them into M4A, but it does write them into MP3 (TBPM, TXXX), FLAC, Opus and Ogg.
- Keep the JSON formats backward compatible. If a format must change, bump `version` and migrate on load.

## Rules learned the hard way

- **Paths:** use forward slashes inside the app (`slash()`). Convert with `engine.native()` only for shell calls and for paths shown to the user. Windows accepts forward slashes everywhere else.
- **Encoding:** never trust a file path or any non-ASCII text that a program prints to stdout on Windows; the console code page drops characters like `⧸`, `｜` or Hangul. yt-dlp reports finished files with `--print-to-file` into a UTF-8 file, and stdout only carries the video id. When PowerShell output can contain non-ASCII text (as in the folder chooser), the script sets `[Console]::OutputEncoding = UTF8` and is passed with `-EncodedCommand`.
- **Running programs:** always call `childProcess.spawn` with an argument array. No shell strings. `run()` never rejects; check `code`.
- **Writing audio files:** write to a temp file next to the original, then rename over it (`writeTags`, `trim`). Trims without fades copy the audio stream (lossless); fades re-encode. Back up the original before a trim.
- **Never re-encode YouTube audio by default.** M4A downloads pick `bestaudio[ext=m4a]` so yt-dlp doesn't convert.
- **Platform constraints:** `alert`, `confirm` and `prompt` don't work; build any confirmation into the page (see `confirmTrash`). `navigator.clipboard.readText()` is refused; `engine.readClipboard()` asks the OS instead. Network requests from the page are blocked, except scripts and stylesheets from the CDNs the artifact platform allows; downloads go through yt-dlp or a spawned program. Anything that asks for a permission (`permissions.request`, the first `sample` call, `globalShortcut.register`) must come from a click.
- `desktop.window.setOptions()` must be called with exactly the same options on every load, or the window reloads in a loop.
- Processes end when the Nippit window closes or reloads.
- **Deleting the owner's files:** use `engine.trash()` (Recycle Bin), never `fs.rm`, and show an in-page confirmation first unless the button's label already says what it deletes. Move to trash first holds the files in `.nippit/trash` so Undo (Ctrl+Z, `undo()`) can put them back; `binHeld()` sends them on to the Recycle Bin and removes the empty folders with `fs.rmdir` only. `toast(text, { undo: true })` shows the Undo button.

## Design and copy

- Minimal, classical, quiet. Geist for the interface, Instrument Serif for titles and the big tempo number, one red accent (`--red`) for the pulse and the cut. No emoji, no new colours, no new fonts.
- Copy: plain, short sentences in sentence case, addressed to "you". Say what happened and what to do next. Errors name the file and the reason.
- Desktop window first (minimum 900 × 600). Below 1180 px the detail panel overlays; below 760 px the sidebar hides.

## Working on an issue

- Issues follow `.github/ISSUE_TEMPLATE/issue.md`. Respect **Out of scope** strictly. Treat an **Affected area** marked "(unverified)" as a guess: check the code before relying on it.
- If an **Open question** or something you find changes the plan, comment on the issue, add the `needs-clarification` label, and stop instead of guessing. The issue manager (`.github/ISSUE_MANAGER.md`) answers by editing the issue body.
- Use `gh api` (REST) for issues and comments; GitHub's GraphQL API, which `gh issue …` uses, is blocked in these sessions.
- Commit straight to `main`; no branches. Put `Closes #N` in the commit message. One issue per commit where practical. End commit messages with the attribution lines the session asks for.
- Update `README.md` when a change is visible to the owner, and this file when a rule or a structure changes.
- **License:** all rights reserved (`LICENSE`, #22). Don't paste third-party code into the repo. If a small piece is truly needed, take it only from a permissive license (MIT, BSD, Apache-2.0, ISC) and keep its copyright notice in a comment above it. Programs Nippit runs or downloads at runtime (yt-dlp, ffmpeg, Deno…) and CDN scripts aren't part of the repo and don't count.
- **Repo settings (#22):** `main` is protected against force pushes and deletion only, so direct commits still work; never force-push. Wiki and Discussions are off. Pull requests are limited to collaborators (`pull_request_creation_policy`). Issues and comments are limited to collaborators by interaction limits, which GitHub caps at 6 months: they expire on 2027-06-21. Renew with `gh api -X PUT repos/BastienBartys/Nippit/interaction-limits -f limit=collaborators_only -f expiry=six_months`. Forking can't be turned off on a personal account's public repo.

## Checking your work

There's no test suite yet. At minimum:

1. `node --check src/*.js` (one file at a time).
2. For `bpm.js` or `engine.js` changes: run the functions in Node against real ffmpeg. The engine only needs an object shaped like the `desktop` API, and Node's `fs/promises` and `child_process` (with stdout set to utf8) can stand in for it. Generate test audio with ffmpeg's `aevalsrc` (for example a kick at a known BPM) rather than committing audio files.
3. For interface changes: load `index.html` from a local server in headless Chrome with a fake `window.claude` that bridges `desktop` calls to Node, then click through the change and take screenshots. Check that the browser console shows no errors.
4. Say plainly what you couldn't test. Windows-only behaviour (winget, PowerShell, the folder chooser) usually can't be tested in a Linux sandbox, so name it in the issue comment.

## Shipping

Pushing to GitHub does **not** update the app. The app is the published artifact:

- Slug `c0006e6e-edec-47c0-87b8-ee86a115a609`: https://claude.ai/artifact/Qi8hpZEU5fzVnQRjNU4z24
- Republish the changed files with the artifact tools: call `list_files` (or `get_artifact`) for the current version, then `publish_files` with `slug`, `base_version` and the changed files. Their `as` paths match the repo paths (`index.html`, `style.css`, `src/...`). Patch mode keeps the files you don't list.
- Adding a capability (for example `db` for a phone remote) means calling `declare_capabilities` **before** publishing the code that uses it. The declaration replaces the whole list, so include `desktop` and `sample`.
- If your session has no artifact tools, say so in the issue comment so the owner can publish from a claude.ai chat.
- The owner reloads by closing and reopening Nippit. A new published version may ask for its permissions again.

## Known gaps (not yet issues)

- Downloaded files arrive named after the channel ("SMTOWN - …", "HYBE LABELS - …") with noise like "M⧸V" or "｜ League of Legends". Files are renamed to "Artist - Title" when you tag with AI (#8), save in the panel with "Rename file", or use **More → Rename files** on a selection (#9), all through `targetId()` and `renameFile()`; downloads themselves still keep yt-dlp's name.
- **Browser button:** the extension's id (`ipbjbdocjfanbipddebkihldlnnggold`) comes from the public `key` in its manifest; the host's `allowed_origins` names it, so never change `EXT_KEY` without `EXT_ID`. The host and Nippit both check links against `INBOX_URL`. YouTube's markup changes: when `PLACES` stops matching, the button floats bottom-left instead. A click waits `WAIT_MS` in the service worker (not the page, so closing the tab doesn't lose it) before it goes to the host, so a second click can cancel it (#27); `contentScript` and `serviceWorker` are serialized alone, so values they need are passed as arguments. Test it in real Chrome with the DevTools protocol (`--remote-debugging-port`, `--enable-unsafe-extension-debugging`, then `Extensions.loadUnpacked`; branded Chrome ignores `--load-extension`), and set the `SOCS=CAI` cookie to skip YouTube's consent page. Use a fresh `--user-data-dir` each run: a reused one keeps the old extension scripts. Never click through to the real host while testing: point the installed `host.ps1`'s `$inbox` at a scratch file first, or the click becomes a real download.
- Nippit depends on the Claude desktop app being installed and signed in. A standalone build (Electron or Tauri) would mostly mean swapping what `engine.js` talks to.
