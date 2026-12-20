// extension.js — the "Add to Nippit" browser extension and the small program that hands its requests to
// Nippit (a Chrome "native messaging host"). Nippit writes these files to %LOCALAPPDATA%\Nippit\browser
// from Settings → Browser button; nothing here runs inside Nippit itself.
//
// How a request travels:
//   YouTube page → content script (button) → service worker → chrome.runtime.sendNativeMessage
//   → Chrome starts host.cmd → host.ps1 checks the link and appends one JSON line to ~/.nippit/inbox.jsonl
//   → Nippit reads and empties the inbox on start and every few seconds (main.js, checkInbox).
// No port is opened: Chrome only starts the host for the extension id listed in the host's manifest,
// and works with Nippit closed (the line waits in the inbox).
//
// The content script and service worker are written as plain functions below and serialized with
// Function.prototype.toString, so they must not use anything from this module's scope.

export const HOST_NAME = 'com.nippit.inbox';
export const EXT_VERSION = '1.0.0';
// The manifest's public key fixes the extension id, so the host's allow-list survives setting up again.
// (Only the public half exists; an unpacked extension needs no private key.)
const EXT_KEY = 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAz3XZV25Cp3S87S1GdZWZPfo4+dsCnvFD27BoKOj1EPgCP89qnyBjvyhDmnPwGqaHjaVnSr3S77p6Dr1y3SnjpQ8+LCBb/4QIP4+TrzjCKUJnlSYgVj2YQqGvNNsONcSOG9gWUOqihnxusXpG/zglTEkxTU9TQYa9emnmqJTJON+h6DiSDjfXAOuPqGiDzaYxFKvCbFJvtvufqb1lKjquUqZjriDQ4TtWgQw+FHjBPdjyfeOsF6tmLHT6Bj/PaLHb5gSTC9eRAjvcvrgJGs5PiOrSrpLkNyuj6juD0e0UIBuxqFKeWgfCJ9fv82zqXOYxs/kKzQ7ZbG0ZjPj4n0C3uQIDAQAB';
export const EXT_ID = 'ipbjbdocjfanbipddebkihldlnnggold';

// The links the host accepts, and Nippit accepts again when it reads the inbox.
export const INBOX_URL = /^https:\/\/www\.youtube\.com\/(watch\?v=[\w-]{6,}|playlist\?list=[\w-]+)$/;

// ---------------------------------------------------------------- content script (runs on YouTube)

function contentScript() {
  const ID = 'nippit-add';
  const MUSIC = location.hostname === 'music.youtube.com';
  const LABEL = 'Add to Nippit';
  const NOT_SET_UP = 'Nippit isn’t set up for this browser. Open Nippit → Settings → Browser button.';
  const NO_ANSWER = 'Nippit’s browser link didn’t answer. Open Nippit → Settings → Browser button and set it up again.';
  const RELOAD = 'The Nippit extension was updated. Reload this page to use its button again.';
  const NOTHING = 'Open a YouTube video or playlist, then try again.';

  // What this page adds: one song on a watch page (even inside a playlist or Mix), or a whole playlist.
  function target() {
    const u = new URL(location.href);
    const v = u.searchParams.get('v') || '', list = u.searchParams.get('list') || '';
    if (u.pathname === '/watch' && /^[\w-]{6,}$/.test(v)) return { kind: 'video', url: `https://www.youtube.com/watch?v=${v}` };
    if (!MUSIC && u.pathname === '/playlist' && /^[\w-]+$/.test(list)) return { kind: 'playlist', url: `https://www.youtube.com/playlist?list=${list}` };
    return null;
  }
  const pageTitle = () => document.title.replace(/^\(\d+\)\s*/, '').replace(/\s*-\s*YouTube( Music)?$/, '').trim();

  // Where the button goes, newest layouts first. YouTube renames these now and then; when none is
  // found, the button floats in a corner instead, so it's never missing.
  const PLACES = {
    video: ['ytd-watch-metadata #top-level-buttons-computed', 'ytd-watch-metadata #actions #menu', '#top-level-buttons-computed'],
    playlist: ['yt-page-header-view-model yt-flexible-actions-view-model', 'ytd-playlist-header-renderer .metadata-buttons-wrapper', 'ytd-playlist-header-renderer #top-level-buttons-computed'],
    music: ['ytmusic-player-bar .middle-controls-buttons', 'ytmusic-player-bar #right-content'],
  };
  // YouTube keeps earlier pages' elements around, hidden: only a visible one counts.
  const shown = (el) => el && el.getClientRects().length > 0;
  function place(kind) {
    for (const s of PLACES[MUSIC ? 'music' : kind]) for (const el of document.querySelectorAll(s)) if (shown(el)) return el;
    return null;
  }

  let state = 'idle', last = { url: '', at: 0 }, waitingSince = 0, resetTimer = 0;

  function button() {
    let b = document.getElementById(ID);
    if (b) return b;
    b = document.createElement('button');
    b.id = ID;
    b.type = 'button';
    b.title = 'Download this with Nippit';
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 120 40');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', 'M4 24h32l7-15 9 27 8-21 5 9h51');
    svg.append(path);
    const span = document.createElement('span');
    span.textContent = LABEL;
    b.append(svg, span);
    b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); add(); });
    return b;
  }
  const setLabel = (text) => { const s = document.querySelector(`#${ID} span`); if (s) s.textContent = text; };

  function floatBox() {
    let f = document.querySelector('.nippit-float');
    if (!f) { f = document.createElement('div'); f.className = MUSIC ? 'nippit-float nippit-float-music' : 'nippit-float'; document.body.append(f); }
    return f;
  }

  // Puts the button where it belongs for the current page, once, and takes it away elsewhere.
  function ensure() {
    const t = target();
    const old = document.getElementById(ID);
    if (!t) { old?.remove(); document.querySelector('.nippit-float')?.remove(); waitingSince = 0; return; }
    let where = place(t.kind);
    if (!where) {
      // the actions row usually renders a moment after the page: wait before floating
      waitingSince ||= Date.now();
      if (Date.now() - waitingSince < 2500) { setTimeout(schedule, 600); return; }
      where = floatBox();
    } else {
      waitingSince = 0;
      if (!where.classList.contains('nippit-float')) document.querySelector('.nippit-float')?.remove();
    }
    const b = button();
    // Music's player bar and the playlist header are dark whatever the theme
    b.className = 'nippit-btn' + (MUSIC ? ' nippit-music' : t.kind === 'playlist' ? ' nippit-overlay' : '');
    if (b.parentElement !== where) where.append(b);
    if (b.dataset.url !== t.url) {
      b.dataset.url = t.url;
      if (state !== 'sending') { clearTimeout(resetTimer); setLabel(LABEL); }
    }
  }
  let pending = 0;
  function schedule() { if (!pending) pending = setTimeout(() => { pending = 0; ensure(); }, 250); }

  function bubble(text) {
    document.querySelector('.nippit-bubble')?.remove();
    const el = document.createElement('div');
    el.className = 'nippit-bubble';
    el.setAttribute('role', 'status');
    el.textContent = text;
    el.addEventListener('click', () => el.remove());
    document.body.append(el);
    const b = document.getElementById(ID);
    const r = shown(b) ? b.getBoundingClientRect() : null;
    if (r && r.bottom + 8 + el.offsetHeight < innerHeight) {
      el.style.top = `${r.bottom + 8}px`;
      el.style.left = `${Math.max(8, Math.min(innerWidth - el.offsetWidth - 8, r.left))}px`;
    } else { el.style.top = '72px'; el.style.right = '16px'; }
    setTimeout(() => el.remove(), 7000);
  }

  function explain(res) {
    if (res?.message) return res.message; // the host's own words
    const err = String(res?.error || '');
    if (/context invalidated|receiving end/i.test(err)) return RELOAD;
    if (/not found|forbidden/i.test(err)) return NOT_SET_UP;
    return NO_ANSWER;
  }

  async function add() {
    const t = target();
    if (!t) return bubble(NOTHING);
    if (state === 'sending') return;
    const visible = shown(document.getElementById(ID));
    // the same song again within a few seconds: it's already on its way
    if (t.url === last.url && Date.now() - last.at < 5000) { if (!visible) bubble('Added to Nippit'); return; }
    state = 'sending';
    clearTimeout(resetTimer);
    setLabel('Sending…');
    let res;
    try { res = await chrome.runtime.sendMessage({ type: 'nippit-send', url: t.url, kind: t.kind, title: pageTitle() }); }
    catch (e) { res = { ok: false, error: String(e?.message || e) }; }
    state = 'idle';
    if (res?.ok) {
      last = { url: t.url, at: Date.now() };
      setLabel('Added to Nippit');
      if (!visible) bubble('Added to Nippit');
      resetTimer = setTimeout(() => setLabel(LABEL), 5000);
    } else {
      setLabel(LABEL);
      bubble(explain(res));
    }
  }

  // the toolbar icon: add whatever this page offers, the same way as the button
  try {
    chrome.runtime.onMessage.addListener((msg) => { if (msg?.type === 'nippit-add') add(); });
  } catch {}

  // YouTube changes pages without reloading: follow its own event, and any re-render of the actions row.
  document.addEventListener('yt-navigate-finish', schedule);
  window.addEventListener('popstate', schedule);
  new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });
  schedule();
}

// ---------------------------------------------------------------- service worker (the extension's background)

function serviceWorker(HOST) {
  // Only this extension's own content scripts can reach onMessage (no externally_connectable).
  chrome.runtime.onMessage.addListener((msg, sender, reply) => {
    if (msg?.type !== 'nippit-send') return false;
    const request = { url: String(msg.url || ''), kind: msg.kind === 'playlist' ? 'playlist' : 'video', title: String(msg.title || '').slice(0, 300) };
    chrome.runtime.sendNativeMessage(HOST, request, (res) => {
      const err = chrome.runtime.lastError;
      reply(err ? { ok: false, error: err.message } : res || { ok: false, error: 'no answer' });
    });
    return true; // answers later
  });

  const flag = (tabId, title) => {
    chrome.action.setBadgeBackgroundColor({ color: '#d4311d', tabId });
    chrome.action.setBadgeText({ text: '!', tabId });
    chrome.action.setTitle({ title, tabId });
    setTimeout(() => { chrome.action.setBadgeText({ text: '', tabId }); chrome.action.setTitle({ title: 'Add to Nippit', tabId }); }, 5000);
  };
  chrome.action.onClicked.addListener((tab) => {
    chrome.tabs.sendMessage(tab.id, { type: 'nippit-add' }).catch(() => flag(tab.id, 'Open a YouTube video or playlist, then click again. If you’re on one, reload the page.'));
  });
}

// ---------------------------------------------------------------- styles (YouTube marks its dark theme with <html dark>)

const CSS = `
.nippit-btn { display: inline-flex; align-items: center; gap: 6px; flex: none; height: 36px; margin: 0 0 0 8px; padding: 0 16px 0 12px;
  border: 0; border-radius: 18px; background: rgba(0,0,0,.05); color: #0f0f0f;
  font: 500 14px/36px "Roboto", "Arial", sans-serif; white-space: nowrap; cursor: pointer; vertical-align: middle }
.nippit-btn:hover { background: rgba(0,0,0,.1) }
html[dark] .nippit-btn { background: rgba(255,255,255,.1); color: #f1f1f1 }
html[dark] .nippit-btn:hover { background: rgba(255,255,255,.2) }
.nippit-btn:focus-visible { outline: 2px solid #065fd4; outline-offset: 2px }
html[dark] .nippit-btn:focus-visible { outline-color: #3ea6ff }
.nippit-btn svg { width: 27px; height: 18px; flex: none }
.nippit-btn path { fill: none; stroke: currentColor; stroke-width: 6; stroke-linejoin: round; stroke-linecap: round }
.nippit-btn.nippit-music, .nippit-btn.nippit-overlay { background: rgba(255,255,255,.1); color: #fff }
.nippit-btn.nippit-music:hover, .nippit-btn.nippit-overlay:hover { background: rgba(255,255,255,.2) }
.nippit-music { height: 32px; line-height: 32px; margin: 0 8px; font-size: 13px }
.nippit-overlay { align-self: flex-start; margin: 8px 0 0 }
.nippit-float { position: fixed; left: 16px; bottom: 16px; z-index: 2100 }
.nippit-float-music { bottom: 88px }
.nippit-float .nippit-btn { margin: 0; box-shadow: 0 2px 8px rgba(0,0,0,.25); background: #fff }
html[dark] .nippit-float .nippit-btn, .nippit-float .nippit-btn.nippit-music { background: #272727 }
.nippit-bubble { position: fixed; z-index: 2200; max-width: 320px; padding: 10px 14px; border-radius: 8px; cursor: pointer;
  background: #0f0f0f; color: #fff; font: 400 13px/1.45 "Roboto", "Arial", sans-serif; box-shadow: 0 4px 16px rgba(0,0,0,.3) }
html[dark] .nippit-bubble { background: #f1f1f1; color: #0f0f0f }
`;

// ---------------------------------------------------------------- the files

/** The extension's files: { relative path: text, or { base64 } for an image }. icons: { size: PNG base64 }. */
export function extensionFiles(icons = {}) {
  const sizes = Object.keys(icons);
  const iconMap = Object.fromEntries(sizes.map((s) => [s, `icons/${s}.png`]));
  const manifest = {
    manifest_version: 3,
    name: 'Add to Nippit',
    version: EXT_VERSION,
    description: 'Adds an Add to Nippit button to YouTube. One click and Nippit downloads the song or playlist.',
    key: EXT_KEY,
    permissions: ['nativeMessaging'],
    background: { service_worker: 'background.js' },
    action: { default_title: 'Add to Nippit', ...(sizes.length ? { default_icon: iconMap } : {}) },
    ...(sizes.length ? { icons: iconMap } : {}),
    content_scripts: [{
      matches: ['https://www.youtube.com/*', 'https://music.youtube.com/*'],
      js: ['content.js'],
      css: ['content.css'],
      run_at: 'document_idle',
    }],
  };
  const files = {
    'manifest.json': JSON.stringify(manifest, null, 2),
    'background.js': `// Written by Nippit (src/extension.js). Changes here are lost when you set it up again.\n(${serviceWorker})(${JSON.stringify(HOST_NAME)});\n`,
    'content.js': `// Written by Nippit (src/extension.js). Changes here are lost when you set it up again.\n(${contentScript})();\n`,
    'content.css': CSS.trim() + '\n',
  };
  for (const s of sizes) files[`icons/${s}.png`] = { base64: icons[s] };
  return files;
}

const psQuote = (s) => `'${String(s).replace(/'/g, "''")}'`;

/** The native messaging host's files. Paths are native Windows paths (backslashes). */
export function hostFiles({ dir, inbox, log }) {
  const ps1 = `# Written by Nippit (src/extension.js): the "Add to Nippit" browser button's link to Nippit.
# Chrome or Edge starts this for the Nippit extension only, with one request on standard input
# (a 4-byte length, then JSON). A YouTube link is added as one line to Nippit's inbox; nothing is run.
$ErrorActionPreference = 'Stop'
$inbox = ${psQuote(inbox)}
$log = ${psQuote(log)}
$in = [Console]::OpenStandardInput()
$out = [Console]::OpenStandardOutput()
$utf8 = New-Object System.Text.UTF8Encoding $false

function Read-Bytes([int]$n) {
  $buf = New-Object byte[] $n
  $got = 0
  while ($got -lt $n) {
    $r = $in.Read($buf, $got, $n - $got)
    if ($r -le 0) { return $null }
    $got += $r
  }
  return ,$buf
}
function Send($obj) {
  $bytes = $utf8.GetBytes((ConvertTo-Json $obj -Compress))
  $out.Write([BitConverter]::GetBytes([int]$bytes.Length), 0, 4)
  $out.Write($bytes, 0, $bytes.Length)
  $out.Flush()
}
function Note([string]$text) {
  try { [IO.File]::AppendAllText($log, ((Get-Date -Format s) + ' ' + $text + [Environment]::NewLine), $utf8) } catch {}
}

try {
  $head = Read-Bytes 4
  if ($null -eq $head) { exit 0 }
  $n = [BitConverter]::ToInt32($head, 0)
  if ($n -le 0 -or $n -gt 65536) { Note "Refused a request of $n bytes."; exit 1 }
  $msg = $utf8.GetString((Read-Bytes $n)) | ConvertFrom-Json
  if ($msg.test) { Send @{ ok = $true; test = $true; version = ${psQuote(EXT_VERSION)} }; exit 0 }
  $url = [string]$msg.url
  if ($url -cnotmatch ${psQuote(INBOX_URL.source)}) {
    Note ('Ignored a link that is not a YouTube song or playlist: ' + $url.Substring(0, [Math]::Min(200, $url.Length)))
    Send @{ ok = $false; message = 'Nippit only adds YouTube songs and playlists.' }
    exit 0
  }
  $kind = if ($msg.kind -eq 'playlist') { 'playlist' } else { 'video' }
  $title = ([string]$msg.title)
  if ($title.Length -gt 300) { $title = $title.Substring(0, 300) }
  $line = ConvertTo-Json @{ url = $url; kind = $kind; title = $title; at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() } -Compress
  New-Item -ItemType Directory -Force -Path (Split-Path $inbox) | Out-Null
  [IO.File]::AppendAllText($inbox, $line + "\`n", $utf8)
  Send @{ ok = $true }
} catch {
  Note ('Error: ' + $_.Exception.Message)
  try { Send @{ ok = $false; message = 'Nippit couldn’t save the request: ' + $_.Exception.Message } } catch {}
  exit 1
}
`;
  const cmd = `@echo off\r\nrem Written by Nippit: Chrome and Edge start this for the Nippit extension.\r\n"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0host.ps1"\r\n`;
  const manifest = {
    name: HOST_NAME,
    description: 'Hands requests from the Add to Nippit button to Nippit',
    path: `${dir}\\host.cmd`,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${EXT_ID}/`],
  };
  return {
    'host.ps1': ps1.replace(/\r?\n/g, '\r\n'),
    'host.cmd': cmd,
    [`${HOST_NAME}.json`]: JSON.stringify(manifest, null, 2),
  };
}

// Where each browser looks for native messaging hosts (per user, no admin rights needed).
export const HOST_KEYS = {
  Chrome: `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}`,
  Edge: `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${HOST_NAME}`,
  Brave: `HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\${HOST_NAME}`,
};
