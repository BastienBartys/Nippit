# Nippit

A personal music library app: download songs and playlists from YouTube, trim intros and outros, fix tags (by hand or with Claude), measure every song's tempo, and build playlists ordered by BPM.

Nippit is a Claude artifact you install as a desktop app from the Claude desktop app. It runs [yt-dlp](https://github.com/yt-dlp/yt-dlp) and [ffmpeg](https://ffmpeg.org) on your computer. There's no server and no build step.

**App:** https://claude.ai/artifact/Qi8hpZEU5fzVnQRjNU4z24

This is a personal project with one user. Issues and pull requests from others aren't accepted.

## What it does

- **One box at the top** searches and downloads. Type anything to search the library, or the open playlist, as you type (from Downloads or Settings it opens the library). Paste a YouTube link and the box shows that **Enter** (or **Download**) downloads it; a link never filters the list.
- **Download**: paste a YouTube link (a song or a whole playlist) in the top box, drag one onto the window, or copy a link anywhere and press `Alt+Shift+Y`. To get several at once, paste a list of links separated by commas, spaces or line breaks: each one becomes its own download, in order, and repeats are dropped. M4A keeps YouTube's original audio without re-encoding; Opus is smaller; MP3 plays everywhere. Cover art is cropped square, and "Artist - Title" video names become real tags. With **Whole playlist** on, Nippit first reads the playlist's name and size and shows them on the job ("Workout · 42 songs", "3 of 42"). YouTube Mixes (the endless "Mix - …" playlists YouTube generates) have no fixed size, so Nippit takes their first 25 songs and stops. Albums, your own playlists and YouTube Music playlists download in full.
- **Browser button** (Windows; Chrome, Edge or Brave): **Settings → Browser button → Set up** writes a small extension to `%LOCALAPPDATA%\Nippit\browser\extension`. Load it once from `chrome://extensions` (or `edge://extensions`): turn on Developer mode, press Load unpacked and choose that folder (**Copy folder path** helps). YouTube then shows a round Nippit button (its tooltip says **Add to Nippit**) next to Like and Share on a video, after Play all on a playlist page, and in YouTube Music's player bar; the extension's toolbar icon does the same. A video opened from a playlist or Mix adds just that song. A click waits 3 seconds before it reaches Nippit, with a countdown ring on the button: click again (or the toolbar icon) in that time to cancel. After that the button rests for a few seconds, so a late click doesn't add the song twice. A download still waiting in Nippit's queue has its own Cancel button in Downloads. Each click is queued like a pasted link, with a notification when Nippit isn't the window in front. If Nippit is closed, the requests wait and download in order the next time you open it. The extension reaches Nippit through Chrome's native messaging (a small PowerShell script that only accepts YouTube links and writes them to `~/.nippit/inbox.jsonl`), so no port is opened. **Set up again** replaces the files (then press the reload arrow on Add to Nippit in `chrome://extensions`); **Remove** deletes the files and the browser registration, and you remove the extension itself from `chrome://extensions`.
- **Library**: everything in your music folder (default `~/Music/Nippit`) where new downloads are saved, next to your other songs. To keep downloads apart, turn on **Save downloads in a separate folder** in Settings and choose one; its songs are in your library too. **Refresh** picks up songs added or removed outside Nippit, and the library also refreshes when you come back to the window. Drop audio files on the window to import them. Search from the top box by name, genre or mood, or type a tempo range like `120-130`; switching views clears the search. To select songs, tick their boxes, Ctrl-click rows to add or remove one, or Shift-click a row to select every song from the last one you clicked (or the open song) to it, in the order on screen. A plain click on a row clears the selection. The library and each playlist keep their own selection while you visit other views.
- **Tempo**: BPM is measured from the audio for every song. You can halve, double, tap it in, or measure again. Half and double time can sort together (70 next to 140), marked ½×.
- **Song panel**: click a song to open its panel on the right, and click it again to close it. It slides in and out (instantly if Windows' "reduce motion" is on); with more than 150 songs on screen it slides over the list, which then fits itself beside it in one step. Drag its left edge to make it wider or narrower (double-click the edge to reset); Nippit remembers the width. It steps aside in Settings and comes back as you left it.
- **Trim**: a waveform with draggable start and end. "Find the music" skips silence and noise at both ends. Cuts without fades copy the audio untouched; fades re-encode at high quality. The original is kept until you remove it.
- **Undo**: after you move songs to the trash or remove them from a playlist, the message at the bottom has an **Undo** button and a line along its bottom edge that shows how long it stays (it pauses while the pointer is over the message), and **Ctrl+Z** does the same for 10 minutes. The songs come back as they were: same files and names, same tags and tempo, same place in every playlist, and selected again. Only the latest trash or removal can be undone; the next one, closing Nippit, or 10 minutes sends the trashed files on to the Recycle Bin. Until then they wait in `.nippit/trash` in your music folder.
- **Tags**: edit title, artist, album, year, genre, style and mood, and optionally rename the file to "Artist - Title". "Tag with AI" sends song names and existing tags (never audio) to Claude and shows every change for review before writing; it also renames each file to "Artist - Title" from the new tags (shown in the review, and you can turn it off). To rename files whose tags are already right, select them and choose **More → Rename files**: you see every new name first, and only the file names change. Renaming never overwrites a file, and playlists, tempos and backups follow.
- **Playlists**: what you see is the order. Name a new playlist and press Enter to get back to the list. Sort by any column, or "Order by tempo", then export an `.m3u8` that any player opens.

## Keyboard

In the library and in playlists (not while you're typing in a field). Buttons show their key.

- **Up / Down**: open the previous or next song, like clicking its row.
- **Shift + Up / Down**: select songs from where you started; going back shrinks the selection.
- **Enter**: add the current song to the selection, or take it out.
- **Ctrl+A**: select every song on screen.
- **Left / Right**: with songs selected, move along the buttons above the list; **Enter** presses the highlighted one. **More** holds the rarer actions (measure tempo again, rename files from their tags) and opens as soon as you reach it; Up/Down move inside it.
- **Hold F**: tag with AI. An outline fills around the button; let go early to cancel. It tags the selection, else the open song, else the untagged songs. The very first time, click Tag with AI instead, so Claude can ask for permission.
- **P**: add the selection (or the open song) to a playlist.
- **R**: refresh the library.
- **Delete / Backspace**: move the selected songs (or the open song) to the trash. "Move to trash" is highlighted: **Enter** confirms, **Left / Right** switch to Cancel. In a playlist, they remove the songs from the playlist instead, and the files stay.
- **Ctrl+Z**: undo the last trash or removal from a playlist.
- **Escape**: close a dialog, then a confirmation or highlighted button, then clear the selection, then close the song panel, one per press.
- **Space**: play or pause. **Ctrl+F**: go to the top box (it selects what's in it, so you can type a new search). **T**: tap the tempo of the open song.
- In the top box, with search text, **Enter** (or **Down**) keeps the results and takes you back to the list, on the highlighted song or else the first result. With a link, **Enter** downloads it. **Escape** clears the box; a second **Escape** takes you back to the list.

## Folder layout

```
~/Music/Nippit/
  *.m4a …       downloads land here (or in a separate folder you choose in Settings)
  Imported/     files you dropped in
  Playlists/    exported .m3u8 files
  .nippit/      library.json, playlists.json, originals/ (untrimmed backups), trash/ (songs you can still undo)
```

The index is plain JSON inside your music folder, so it moves with your music. Settings live in `~/.nippit/config.json`. On Windows, the yt-dlp and ffmpeg that Nippit installs itself live in `%LOCALAPPDATA%\Nippit\bin`, and the browser button in `%LOCALAPPDATA%\Nippit\browser`. Requests from the browser button wait in `~/.nippit/inbox.jsonl` until Nippit takes them; links it refused are noted in `~/.nippit/inbox.log`.

## Code

| File | What it does |
| --- | --- |
| `index.html` | Page shell and the permissions manifest (`full-access`, `shortcuts`, `notifications`) |
| `style.css` | All styles, light and dark |
| `src/main.js` | Interface and state: library, detail panel, downloads, playlists, settings, AI review |
| `src/engine.js` | Finds, installs and runs yt-dlp, ffmpeg and ffprobe; reads and writes files |
| `src/bpm.js` | Tempo estimation (onset envelope → autocorrelation → comb filter), waveform peaks, trim suggestions |
| `src/ai.js` | The prompt and parsing for tagging with Claude |
| `src/extension.js` | The browser button: the extension's files and its native messaging host, written to disk from Settings |

The artifact declares two capabilities: `desktop` (files, processes, global shortcut, notifications) and `sample` (asks Claude). It calls `window.claude.use(...)` for each. Outside the installed app, the page shows an install button instead.

## Notes

- First launch: if yt-dlp or ffmpeg is missing, **Settings → Install missing tools** installs them. yt-dlp updates itself every time Nippit opens, because YouTube changes often break older versions.
  - **JavaScript runtime:** YouTube now asks downloaders to solve a JavaScript challenge, and without a runtime it refuses some downloads with "HTTP Error 403: Forbidden". Nippit finds [Deno](https://deno.com), [Node.js](https://nodejs.org) or [Bun](https://bun.sh) if one is installed and hands it to yt-dlp; Settings shows which one under **JavaScript**. Nippit doesn't install one itself. A download refused with a 403 is tried once more by itself a few seconds later. To ask less of YouTube at once, Nippit waits 2 to 5 seconds between queued downloads, and between the songs of a playlist.
  - **Windows:** Nippit downloads `yt-dlp.exe` from [yt-dlp's releases](https://github.com/yt-dlp/yt-dlp/releases) and ffmpeg with ffprobe from [yt-dlp/FFmpeg-Builds](https://github.com/yt-dlp/FFmpeg-Builds/releases) (about 200 MB), using the `curl.exe` that comes with Windows. It checks each file against the SHA-256 checksums the release publishes and saves the programs in `%LOCALAPPDATA%\Nippit\bin`. It doesn't use winget and doesn't change any Windows or winget settings. The tools card shows progress. If no data arrives for 60 seconds, the download stops and tells you which tool stalled, with **Try again**. **Cancel** stops the install and removes partial files. Tools you already installed with winget, Scoop, Chocolatey or on your PATH are still found and used.
  - **macOS:** `brew`.
- BPM and mood are written into MP3, FLAC and Opus tags. M4A has no standard place for them that ffmpeg can write, so for M4A files they live in Nippit's index.
- Downloading from YouTube goes against YouTube's terms of service. This is a personal tool for your own listening.

## License

All rights reserved. You can read the code here, but you may not reuse, change or redistribute it. See [LICENSE](LICENSE).
