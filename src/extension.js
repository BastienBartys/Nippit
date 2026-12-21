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
/** How long a click waits in the extension before it reaches Nippit: a second click in that time cancels it (#27). */
const WAIT_MS = 5000;

export const INBOX_URL = /^https:\/\/www\.youtube\.com\/(watch\?v=[\w-]{6,}|playlist\?list=[\w-]+)$/;

// ---------------------------------------------------------------- content script (runs on YouTube)

function contentScript(WAIT) {
  const ID = 'nippit-add';
  const MUSIC = location.hostname === 'music.youtube.com';
  const LABEL = 'Add to Nippit';
  const NOT_SET_UP = 'Nippit isn’t set up for this browser. Open Nippit → Settings → Browser button.';
  const NO_ANSWER = 'Nippit’s browser link didn’t answer. Open Nippit → Settings → Browser button and set it up again.';
  const RELOAD = 'The Nippit extension was updated. Reload this page to use its button again.';
  const NOTHING = 'Open a YouTube video or playlist, then try again.';
  const TOO_LATE = 'Too late to cancel here: it’s already in Nippit. Cancel it in Nippit’s Downloads.';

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
    playlist: ['yt-page-header-view-model .ytFlexibleActionsViewModelActionRow', 'yt-page-header-view-model yt-flexible-actions-view-model', 'ytd-playlist-header-renderer .metadata-buttons-wrapper', 'ytd-playlist-header-renderer #top-level-buttons-computed'],
    music: ['ytmusic-player-bar .middle-controls-buttons', 'ytmusic-player-bar #right-content'],
  };
  // YouTube keeps earlier pages' elements around, hidden: only a visible one counts.
  const shown = (el) => el && el.getClientRects().length > 0;
  // on screen now, not scrolled away: otherwise feedback goes in a bubble
  const inView = (el) => { if (!shown(el)) return false; const r = el.getBoundingClientRect(); return r.bottom > 0 && r.top < innerHeight; };
  function place(kind) {
    for (const s of PLACES[MUSIC ? 'music' : kind]) for (const el of document.querySelectorAll(s)) if (shown(el)) return el;
    return null;
  }

  let waitingSince = 0;

  // Each request, by link: 'waiting' (the 5 s to cancel), 'sending', then 'added' or 'cancelled' for a
  // moment. The button shows the one for this page's link.
  const jobs = new Map();
  const ICONS = {
    idle: 'M2 12.5h5.5l2-4.5 3 9 2.5-6.5 1.5 2H22',
    waiting: 'M7 7l10 10M17 7L7 17',
    sending: 'M2 12.5h5.5l2-4.5 3 9 2.5-6.5 1.5 2H22',
    added: 'M5 12.5l4.5 4.5L19 7.5',
    cancelled: 'M2 12.5h5.5l2-4.5 3 9 2.5-6.5 1.5 2H22',
  };
  const WORDS = { idle: LABEL, waiting: 'Click again to cancel', sending: 'Sending…', added: 'Added to Nippit', cancelled: 'Cancelled' };
  const lookNow = () => jobs.get(target()?.url) || 'idle';

  // The button is a round icon like YouTube's own; its words live in a YouTube-style tooltip.
  function button() {
    let b = document.getElementById(ID);
    if (b) return b;
    b = document.createElement('button');
    b.id = ID;
    b.type = 'button';
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.append(document.createElementNS(NS, 'path'));
    // the countdown: a ring that closes over the 5 s left to cancel
    const ring = document.createElementNS(NS, 'svg');
    ring.setAttribute('class', 'nippit-ring');
    ring.setAttribute('viewBox', '0 0 40 40');
    ring.setAttribute('aria-hidden', 'true');
    const c = document.createElementNS(NS, 'circle');
    for (const [k, v] of Object.entries({ cx: 20, cy: 20, r: 18.5, pathLength: 100 })) c.setAttribute(k, v);
    ring.append(c);
    b.append(svg, ring);
    b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); add(); });
    b.addEventListener('mouseenter', () => tip(true));
    b.addEventListener('mouseleave', () => tip(false));
    b.addEventListener('focus', () => { if (b.matches(':focus-visible')) tip(true); });
    b.addEventListener('blur', () => tip(false));
    paint(b);
    return b;
  }
  function paint(b = document.getElementById(ID)) {
    if (!b) return;
    const look = lookNow();
    if (b.dataset.look === look) return;
    b.dataset.look = look;
    b.setAttribute('aria-label', look === 'waiting' ? `Adding to Nippit. ${WORDS.waiting}` : WORDS[look]);
    b.querySelector('path').setAttribute('d', ICONS[look]);
    const t = document.querySelector('.nippit-tip');
    if (t) { t.textContent = WORDS[look]; tipPlace(t, b); }
  }
  // url's state becomes s (none: forgotten); for ms, then forgotten if nothing changed it meanwhile
  function mark(url, s, ms) {
    if (s) jobs.set(url, s); else jobs.delete(url);
    if (s && ms) setTimeout(() => { if (jobs.get(url) === s) { jobs.delete(url); paint(); } }, ms);
    paint();
  }

  // Same look and timing as YouTube's tooltip: 16 px under the button, centred, a 150 ms fade.
  function tip(on) {
    document.querySelector('.nippit-tip')?.remove();
    const b = document.getElementById(ID);
    if (!on || !shown(b)) return;
    const t = document.createElement('div');
    t.className = 'nippit-tip';
    t.setAttribute('aria-hidden', 'true');
    t.textContent = WORDS[lookNow()];
    document.body.append(t);
    tipPlace(t, b);
  }
  function tipPlace(t, b) {
    const r = b.getBoundingClientRect();
    const below = r.bottom + 16 + t.offsetHeight <= innerHeight - 8;
    t.style.top = `${below ? r.bottom + 16 : r.top - 16 - t.offsetHeight}px`;
    t.style.left = `${Math.max(8, Math.min(innerWidth - t.offsetWidth - 8, r.left + r.width / 2 - t.offsetWidth / 2))}px`;
  }
  window.addEventListener('scroll', () => tip(false), { passive: true }); // the page's own scroll, not inner lists

  function floatBox() {
    let f = document.querySelector('.nippit-float');
    if (!f) { f = document.createElement('div'); f.className = MUSIC ? 'nippit-float nippit-float-music' : 'nippit-float'; document.body.append(f); }
    return f;
  }

  // Puts the button where it belongs for the current page, once, and takes it away elsewhere.
  function ensure() {
    const t = target();
    const old = document.getElementById(ID);
    if (!t) { old?.remove(); document.querySelector('.nippit-float')?.remove(); tip(false); waitingSince = 0; return; }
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
    if (b.dataset.url !== t.url) { b.dataset.url = t.url; paint(b); }
  }
  let pending = 0;
  function schedule() { if (!pending) pending = setTimeout(() => { pending = 0; ensure(); }, 250); }

  // A note by the button, or in a corner when the button isn't on screen. onClick: what a click on it does.
  function bubble(text, { onClick, ms = 7000 } = {}) {
    document.querySelector('.nippit-bubble')?.remove();
    const el = document.createElement('div');
    el.className = 'nippit-bubble';
    el.setAttribute('role', 'status');
    el.textContent = text;
    el.addEventListener('click', () => { el.remove(); onClick?.(); });
    document.body.append(el);
    const b = document.getElementById(ID);
    const r = inView(b) ? b.getBoundingClientRect() : null;
    if (r && r.bottom + 8 + el.offsetHeight < innerHeight) {
      el.style.top = `${r.bottom + 8}px`;
      el.style.left = `${Math.max(8, Math.min(innerWidth - el.offsetWidth - 8, r.left))}px`;
    } else { el.style.top = '72px'; el.style.right = '16px'; }
    setTimeout(() => el.remove(), ms);
    return el;
  }

  function explain(res) {
    if (res?.message) return res.message; // the host's own words
    const err = String(res?.error || '');
    if (/context invalidated|receiving end/i.test(err)) return RELOAD;
    if (/not found|forbidden/i.test(err)) return NOT_SET_UP;
    return NO_ANSWER;
  }

  // A click waits WAIT ms in the extension's background before it reaches Nippit: a second click
  // (on the button, the toolbar icon or its shortcut) in that time takes it back.
  async function add() {
    const t = target();
    if (!t) return bubble(NOTHING);
    const now = jobs.get(t.url);
    if (now === 'waiting') return cancel(t.url);
    const visible = inView(document.getElementById(ID));
    if (now === 'sending') return;
    if (now === 'added') { if (!visible) bubble('Added to Nippit'); return; } // already on its way
    mark(t.url, 'waiting');
    if (!visible) bubble(`Adding this to Nippit in ${WAIT / 1000} seconds. Click here to cancel.`, { onClick: () => cancel(t.url), ms: WAIT });
    const sent = setTimeout(() => { if (jobs.get(t.url) === 'waiting') mark(t.url, 'sending'); }, WAIT);
    let res;
    try { res = await chrome.runtime.sendMessage({ type: 'nippit-send', url: t.url, kind: t.kind, title: pageTitle() }); }
    catch (e) { res = { ok: false, error: String(e?.message || e) }; }
    clearTimeout(sent);
    if (res?.cancelled) {
      mark(t.url, 'cancelled', 2500);
      if (!visible) bubble('Cancelled. Nothing was sent to Nippit.');
    } else if (res?.ok) {
      mark(t.url, 'added', 5000);
      if (!visible) bubble('Added to Nippit');
    } else {
      mark(t.url, null);
      bubble(explain(res));
    }
  }

  async function cancel(url) {
    let res;
    try { res = await chrome.runtime.sendMessage({ type: 'nippit-cancel', url }); } catch { res = null; }
    // add() hears about a cancel from its own answer; this only reports one that came too late
    if (!res?.ok) bubble(TOO_LATE);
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

function serviceWorker(HOST, WAIT) {
  // Requests wait here WAIT ms before going to Nippit, so a second click can take them back. They wait in
  // the background, not the page: closing the tab or moving to another video doesn't lose them.
  const waiting = new Map(); // url → { timer, reply }
  // Only this extension's own content scripts can reach onMessage (no externally_connectable).
  chrome.runtime.onMessage.addListener((msg, sender, reply) => {
    const url = String(msg?.url || '');
    if (msg?.type === 'nippit-cancel') {
      const w = waiting.get(url);
      if (!w) { reply({ ok: false }); return false; }
      clearTimeout(w.timer);
      waiting.delete(url);
      w.reply({ ok: false, cancelled: true });
      reply({ ok: true });
      return false;
    }
    if (msg?.type !== 'nippit-send') return false;
    if (waiting.has(url)) { reply({ ok: false, error: 'already waiting' }); return false; }
    const request = { url, kind: msg.kind === 'playlist' ? 'playlist' : 'video', title: String(msg.title || '').slice(0, 300) };
    const send = () => {
      waiting.delete(url);
      chrome.runtime.sendNativeMessage(HOST, request, (res) => {
        const err = chrome.runtime.lastError;
        try { reply(err ? { ok: false, error: err.message } : res || { ok: false, error: 'no answer' }); } catch {} // the tab may be gone
      });
    };
    waiting.set(url, { timer: setTimeout(send, WAIT), reply });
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
.nippit-btn { display: inline-flex; align-items: center; justify-content: center; flex: none; box-sizing: border-box;
  width: 40px; height: 40px; margin: 0 0 0 8px; padding: 0; border: 0; border-radius: 20px;
  background: rgba(0,0,0,.05); color: #0f0f0f; cursor: pointer; vertical-align: middle;
  position: relative; overflow: hidden; --nippit-rim: rgba(0,0,0,.05); --nippit-wash: rgba(255,255,255,.2) }
/* YouTube's "rim light": a hairline lit from the top, and a soft glow over the top half */
.nippit-btn::before { content: ""; position: absolute; inset: 0; border-radius: inherit; padding: .5px; pointer-events: none;
  background: linear-gradient(var(--nippit-rim), transparent 75%);
  mask: linear-gradient(#fff 0 0) content-box exclude, linear-gradient(#fff 0 0) }
.nippit-btn::after { content: ""; position: absolute; left: 0; bottom: 50%; width: 100%; height: 100%; border-radius: inherit;
  background: var(--nippit-wash); filter: blur(10px); pointer-events: none }
html[dark] .nippit-btn { --nippit-rim: rgba(255,255,255,.1); --nippit-wash: rgba(255,255,255,.05) }
/* the playlist header and Music's player bar draw their buttons without it */
.nippit-btn.nippit-overlay::before, .nippit-btn.nippit-overlay::after, .nippit-btn.nippit-music::before, .nippit-btn.nippit-music::after { content: none }
.nippit-btn:hover { background: rgba(0,0,0,.1) }
html[dark] .nippit-btn { background: rgba(255,255,255,.1); color: #f1f1f1 }
html[dark] .nippit-btn:hover { background: rgba(255,255,255,.2) }
.nippit-btn:focus-visible { outline: 2px solid #065fd4; outline-offset: 2px }
html[dark] .nippit-btn:focus-visible { outline-color: #3ea6ff }
.nippit-btn svg { width: 24px; height: 24px; flex: none; pointer-events: none }
.nippit-btn path { fill: none; stroke: currentColor; stroke-width: 2; stroke-linejoin: round; stroke-linecap: round }
.nippit-btn[data-look="sending"] svg { animation: nippit-wait .9s ease-in-out infinite alternate }
.nippit-btn .nippit-ring { display: none; position: absolute; inset: 0; width: 100%; height: 100%; transform: rotate(-90deg) }
.nippit-ring circle { fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-dasharray: 100; stroke-dashoffset: 100 }
.nippit-btn[data-look="waiting"] .nippit-ring { display: block }
.nippit-btn[data-look="waiting"] .nippit-ring circle { animation: nippit-count ${WAIT_MS / 1000}s linear forwards }
@keyframes nippit-count { to { stroke-dashoffset: 0 } }
@keyframes nippit-wait { to { opacity: .35 } }
.nippit-btn.nippit-overlay { background: rgba(255,255,255,.1); color: #fff }
.nippit-btn.nippit-overlay:hover { background: rgba(255,255,255,.2) }
.nippit-btn.nippit-music { margin: 0; background: transparent; color: #f1f1f1 }
.nippit-btn.nippit-music:hover { background: rgba(255,255,255,.1) }
.nippit-float { position: fixed; left: 16px; bottom: 16px; z-index: 2100 }
.nippit-float-music { bottom: 88px }
.nippit-float .nippit-btn { margin: 0; box-shadow: 0 2px 8px rgba(0,0,0,.25); background: #fff }
html[dark] .nippit-float .nippit-btn, .nippit-float .nippit-btn.nippit-music { background: #272727 }
.nippit-tip { position: fixed; z-index: 2300; padding: 8px; border-radius: 4px; background: #606060; color: #fff; opacity: .9;
  font: 400 12px/18px "Roboto", "Arial", sans-serif; white-space: nowrap; pointer-events: none; animation: nippit-tip-in .15s ease-in }
@keyframes nippit-tip-in { from { opacity: 0 } }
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
    'background.js': `// Written by Nippit (src/extension.js). Changes here are lost when you set it up again.\n(${serviceWorker})(${JSON.stringify(HOST_NAME)}, ${WAIT_MS});\n`,
    'content.js': `// Written by Nippit (src/extension.js). Changes here are lost when you set it up again.\n(${contentScript})(${WAIT_MS});\n`,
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
