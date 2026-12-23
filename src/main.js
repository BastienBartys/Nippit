// main.js — Nippit's interface: library, track detail (tags, tempo, trim), downloads,
// playlists and settings. State lives in `S`; render() redraws from it.
// Your library index is plain JSON inside your music folder (.nippit/), so it travels with it.

import { createEngine, MIX_SONGS, AUDIO_EXT, extOf, baseName, dirName, stem, slash, safeName, cleanTitle, cleanArtist } from './engine.js';
import { estimateTempo, waveformPeaks, suggestTrim, foldTempo } from './bpm.js';
import { suggestTags, AI_FIELDS } from './ai.js';
import { INBOX_URL } from './extension.js';

const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const clock = (s) => { s = Math.max(0, +s || 0); const m = Math.floor(s / 60); return `${m}:${String(Math.floor(s - m * 60)).padStart(2, '0')}`; };
const clockTenth = (s) => `${clock(s)}.${Math.floor(((+s || 0) % 1) * 10)}`;
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const isYouTube = (t) => /^(https?:\/\/)?((www|m|music)\.)?(youtube\.com|youtu\.be)\/\S+/i.test(String(t || '').trim());
const QUICK_KEY = 'Alt+Shift+Y';
const DETAIL_W = 372, DETAIL_MIN = 320, LIBRARY_MIN = 420, SIDEBAR_W = 212; // keep in step with style.css
const LABEL = { title: 'Title', artist: 'Artist', album: 'Album', year: 'Year', genre: 'Genre', style: 'Style', mood: 'Mood' };
const ICON = {
  play: '<svg viewBox="0 0 10 10"><path d="M2 1l7 4-7 4z"/></svg>',
  pause: '<svg viewBox="0 0 10 10"><path d="M2 1h2v8H2zM6 1h2v8H6z"/></svg>',
};

const S = {
  config: { musicDir: '', downloadDir: '', format: 'm4a', wholePlaylist: false, fold: true, quickAdd: false, detailWidth: DETAIL_W },
  tracks: new Map(),
  playlists: [],
  view: 'library',
  query: '',
  sort: { key: 'added', dir: -1 },
  selected: new Set(),
  more: false,         // the selection bar's More menu is open
  undo: null,          // the last trash or playlist removal, until it can't be undone (see holdUndo)
  selByView: {},       // each list view's selection and anchor, kept while you're elsewhere
  lastClicked: null,   // anchor for Shift-click and Shift + arrows
  cursor: null,        // moving end of a Shift + arrows range
  visible: [],
  jobs: [],
  analyzing: new Set(),
  scanning: false,
  toolsBusy: false,
  toolLog: [],
  toolStep: null,   // { tool, phase: 'download'|'verify'|'unpack', got, total } while installing
  toolCancel: null, // stops the running install, where it can be stopped
  toolNote: null,   // { text, error } after an install that didn't finish
  quickAddOn: false,
  browser: { state: null, busy: '', done: null, note: null }, // the browser button (see browserCard)
  confirmTrash: false,
  ytMove: null, // the offer to move old downloads out of YouTube/ (see moveYouTube)
  confirmDelete: false,
  modal: null,
  playing: null,
  dirDraft: null,
};
let desktop, engine, sample = null;
let D = null; // the open track's detail state

// ------------------------------------------------------------------ start

boot();

async function boot() {
  let d = null;
  try { d = await window.claude?.use?.('desktop'); } catch {}
  desktop = d;
  if (!d?.fs) return gateInstall(d);
  d.app.dock.setIcon(drawIcon()).catch(() => {});
  d.window.setOptions({ titleBarStyle: 'hiddenInset', dragHeight: 56, minWidth: 900, minHeight: 600 }).catch(() => {});
  const platform = await d.os.platform().catch(() => '');
  document.body.classList.toggle('mac', platform === 'darwin');
  const st = await d.permissions.state('full-access').catch(() => 'unavailable');
  if (st === 'granted') return start();
  gateAccess(st);
}

function gate(text, button, onClick, note = '') {
  $('#gate').hidden = false;
  $('#app').hidden = true;
  $('#gate-text').textContent = text;
  $('#gate-note').textContent = note;
  const b = $('#gate-btn');
  b.hidden = !button;
  b.textContent = button || '';
  b.onclick = onClick || null;
}

async function gateInstall(d) {
  const state = await d?.install?.state().catch(() => 'unavailable');
  if (state === 'available') {
    gate('Nippit runs as a desktop app so it can use yt-dlp and ffmpeg on your computer.', 'Install Nippit', async () => {
      const r = await d.install.request().catch(() => 'failed');
      if (r === 'installed') $('#gate-note').textContent = 'Installed. Open Nippit from your apps.';
    });
  } else if (state === 'installed') {
    gate('Nippit is installed on this computer. Open it from your apps.', '');
  } else {
    gate('Nippit runs as a desktop app. Open this page in the Claude desktop app and choose “Install as app”.', '');
  }
}

function gateAccess(st) {
  const ask = async () => {
    const r = await desktop.permissions.request(['full-access']).catch(() => null);
    if (r?.['full-access'] === 'granted') start(); else gateAccess(r?.['full-access'] || 'unavailable');
  };
  if (st === 'denied') gate('Nippit was not allowed to use your computer, so it can’t save music or run yt-dlp.', 'Open permissions', () => desktop.permissions.manage().then(boot).catch(() => {}));
  else if (st === 'unavailable') gate('Access isn’t available right now. If Claude is still signing in, try again in a moment.', 'Try again', boot);
  else gate('Nippit needs access to your computer to save music in your folder and run yt-dlp and ffmpeg.', 'Allow access', ask, 'Nothing leaves your computer except the song names you choose to send to Claude for tagging.');
}

async function start() {
  $('#gate').hidden = true;
  $('#app').hidden = false;
  engine = createEngine(desktop);
  await engine.init();
  await loadConfig();
  await loadLibrary();
  binLeftovers();
  checkYouTubeFolder();
  bindUI();
  render();
  window.claude.use('sample').then((s) => { sample = s; render(); }).catch(() => {});
  checkTools().then(() => engine.tools.ytdlp && engine.updateYtdlp().then(render));
  if (S.config.quickAdd) enableQuickAdd(false);
  if (engine.env.platform === 'win32') { refreshBrowser(); checkInbox(); setInterval(checkInbox, INBOX_MS); }
}

// ------------------------------------------------------------------ storage

const fs = () => desktop.fs;
const configPath = () => `${engine.env.home}/.nippit/config.json`;
const metaPath = (name) => `${S.config.musicDir}/.nippit/${name}`;
// Songs inside the music folder are keyed by their relative path; songs in a downloads
// folder outside it are keyed by their absolute path.
const isAbs = (id) => /^([A-Za-z]:)?\//.test(id);
const abs = (id) => (isAbs(id) ? id : `${S.config.musicDir}/${id}`);
const inside = (path, dir) => path.toLowerCase().startsWith(`${dir.toLowerCase()}/`);
const idFor = (path) => (inside(path, S.config.musicDir) ? path.slice(S.config.musicDir.length + 1) : path);
// New downloads go straight into the music folder, unless Settings names a separate folder.
const downloadDir = () => S.config.downloadDir || S.config.musicDir;
const oldYouTubeDir = () => `${S.config.musicDir}/YouTube`; // the default downloads folder before #5
const sameDir = (a, b) => slash(a).replace(/\/+$/, '').toLowerCase() === slash(b).replace(/\/+$/, '').toLowerCase();
const roots = () => [S.config.musicDir, ...(sameDir(downloadDir(), S.config.musicDir) || inside(downloadDir(), S.config.musicDir) ? [] : [downloadDir()])];
const backupPath = (id) => metaPath(`originals/${isAbs(id) ? `elsewhere/${id.replace(/^([A-Za-z]):/, '$1').replace(/^\//, '')}` : id}`);
const shown = (path) => engine.native(path);

async function loadConfig() {
  try { Object.assign(S.config, JSON.parse(await fs().readFile(configPath(), 'utf8'))); } catch {}
  S.config.musicDir = engine.expand(S.config.musicDir || '~/Music/Nippit');
  // an empty downloadDir means the music folder (before #5 it meant <music folder>/YouTube)
  if (S.config.downloadDir && sameDir(S.config.downloadDir, S.config.musicDir)) S.config.downloadDir = '';
  setDetailWidth(S.config.detailWidth);
  await fs().mkdir(`${S.config.musicDir}/.nippit`, { recursive: true }).catch(() => {});
  $('#fmt').value = S.config.format;
  $('#whole').checked = !!S.config.wholePlaylist;
}

async function saveConfig() {
  try {
    await fs().mkdir(dirName(configPath()), { recursive: true });
    await fs().writeFile(configPath(), JSON.stringify(S.config, null, 2));
  } catch (e) { toast(`Couldn’t save settings: ${e.message}`); }
}

async function loadLibrary() {
  S.tracks.clear();
  S.playlists = [];
  try { for (const t of JSON.parse(await fs().readFile(metaPath('library.json'), 'utf8')).tracks || []) S.tracks.set(t.id, t); } catch {}
  try { S.playlists = JSON.parse(await fs().readFile(metaPath('playlists.json'), 'utf8')).playlists || []; } catch {}
}

/** Writes the index now (persist() waits 400 ms). Used while moving files, so a closed window loses nothing. */
async function saveIndexNow() {
  clearTimeout(persistTimer);
  await fs().writeFile(metaPath('library.json'), JSON.stringify({ version: 1, tracks: [...S.tracks.values()] }));
  await fs().writeFile(metaPath('playlists.json'), JSON.stringify({ version: 1, playlists: S.playlists }, null, 1));
}

let persistTimer;
function persist() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(async () => {
    try {
      await fs().writeFile(metaPath('library.json'), JSON.stringify({ version: 1, tracks: [...S.tracks.values()] }));
      await fs().writeFile(metaPath('playlists.json'), JSON.stringify({ version: 1, playlists: S.playlists }, null, 1));
    } catch (e) { toast(`Couldn’t save the library index: ${e.message}`); }
  }, 400);
}

// ------------------------------------------------------------------ library

let lastScan = 0;
async function scan({ manual = false } = {}) {
  if (S.scanning || !engine.tools.ffprobe) {
    if (manual && !engine.tools.ffprobe) toast('Nippit needs ffmpeg to read your songs. Set it up in Settings.');
    return;
  }
  S.scanning = true; lastScan = Date.now(); schedule();
  const before = S.tracks.size;
  try {
    const files = (await Promise.all(roots().map((r) => engine.walk(r, 5)))).flat();
    const seen = new Set();
    const todo = [];
    for (const f of files) {
      const id = idFor(f.path);
      seen.add(id);
      const t = S.tracks.get(id);
      if (!t || t.unreadable || t.mtime !== f.mtimeMs || t.size !== f.size) todo.push({ id, stat: f });
    }
    for (const id of [...S.tracks.keys()]) if (!seen.has(id)) forgetTrack(id);
    await pool(todo, 3, async ({ id, stat }) => { await indexFile(id, stat); schedule(); });
  } catch (e) { toast(`Couldn’t read your music folder: ${e.message}`); }
  S.scanning = false;
  persist();
  render();
  if (manual) { const d = S.tracks.size - before; toast(d > 0 ? `Found ${plural(d, 'new song')}` : d < 0 ? `${plural(-d, 'song')} no longer in the folder` : 'Your library is up to date'); }
  queueAnalysis([...S.tracks.values()].filter((t) => t.bpm == null && !t.bpmFailed).map((t) => t.id));
}

async function indexFile(id, stat, extra = {}) {
  stat = stat || await engine.stat(abs(id));
  const prev = S.tracks.get(id) || {};
  const t = { ...prev, id, name: baseName(id), ext: extOf(id), size: stat.size, mtime: stat.mtimeMs, added: prev.added || Date.now(), ...extra };
  try {
    const info = await engine.probe(abs(id));
    const fromName = /^(.+?) - (.+)$/.exec(stem(id));
    Object.assign(t, {
      duration: info.duration, codec: info.codec, bitrate: info.bitrate, hasCover: info.hasCover,
      title: info.title || cleanTitle(fromName ? fromName[2] : stem(id)),
      artist: info.artist || (fromName ? fromName[1] : ''),
      album: info.album, year: info.year, genre: info.genre,
      style: info.style || prev.style || '', mood: info.mood || prev.mood || '',
    });
    if (info.bpm && t.bpmSource !== 'manual' && t.bpmSource !== 'tap') { t.bpm = info.bpm; t.bpmSource = t.bpmSource || 'tag'; }
    delete t.unreadable;
  } catch { t.title = t.title || stem(id); t.unreadable = true; }
  S.tracks.set(id, t);
  return t;
}

function forgetTrack(id) {
  S.tracks.delete(id);
  S.selected.delete(id);
  for (const p of S.playlists) p.items = p.items.filter((x) => x !== id);
  if (D?.id === id) closeDetail();
}

function renameTrack(oldId, newId) {
  const t = S.tracks.get(oldId);
  S.tracks.delete(oldId);
  Object.assign(t, { id: newId, name: baseName(newId) });
  S.tracks.set(newId, t);
  for (const p of S.playlists) p.items = p.items.map((x) => (x === oldId ? newId : x));
  if (S.selected.delete(oldId)) S.selected.add(newId);
  if (D?.id === oldId) D.id = newId;
  if (S.playing === oldId) S.playing = newId;
  if ($('#audio').dataset.id === oldId) $('#audio').dataset.id = newId;
}

/** Writes tags into the file; with rename, also renames it to "Artist - Title" (see renameFile). */
async function saveTags(t, { rename = false, quiet = false } = {}) {
  try {
    await engine.writeTags(abs(t.id), t);
    const st = await engine.stat(abs(t.id));
    t.size = st.size; t.mtime = st.mtimeMs;
    persist();
  } catch (e) {
    toast(`Couldn’t save ${t.name}: ${e.message}`);
    schedule();
    return false;
  }
  if (rename) {
    const newId = targetId(t);
    try { if (newId) await renameFile(t, newId); }
    catch (e) { toast(`Saved the tags, but couldn’t rename the file: ${e.message}`); schedule(); return true; }
  }
  if (!quiet) toast('Saved to the file');
  schedule();
  return true;
}

// ---- file names from tags: "Artist - Title.ext", or "Title.ext" with no artist, in the same folder.
// Used by the panel's "Rename file", by tagging with AI, and by "Rename files" on a selection.

/** The id a song's file would have after renaming from these tags, or '' when there's no title. */
function targetId(t) {
  if (!String(t.title || '').trim()) return '';
  // safeName drops characters Windows refuses; a name can't end with a dot or a space there either
  const base = safeName(t.artist ? `${t.artist} - ${t.title}` : t.title).replace(/[. ]+$/, '');
  if (!base) return '';
  return (t.id.includes('/') ? `${dirName(t.id)}/` : '') + `${base}.${t.ext || extOf(t.id)}`;
}

/** Renames a song's file (and its untrimmed backup) and keeps playlists, the panel and the
 *  player pointing at it. Never overwrites: throws "“name” already exists". Tags are untouched. */
async function renameFile(t, newId) {
  if (newId === t.id) return false;
  const caseOnly = newId.toLowerCase() === t.id.toLowerCase(); // Windows sees the same file
  if (!caseOnly && await fs().exists(abs(newId))) throw new Error(`“${baseName(newId)}” already exists`);
  await fs().rename(abs(t.id), abs(newId));
  if (await fs().exists(backupPath(t.id)).catch(() => false)) {
    await fs().mkdir(dirName(backupPath(newId)), { recursive: true }).catch(() => {});
    await fs().rename(backupPath(t.id), backupPath(newId)).catch(() => {});
  }
  renameTrack(t.id, newId);
  persist();
  return true;
}

async function importFiles(files) {
  const list = [...files].filter((f) => AUDIO_EXT.has(extOf(f.name)));
  if (!list.length) return toast('Those aren’t audio files Nippit can read.');
  const dir = `${S.config.musicDir}/Imported`;
  await fs().mkdir(dir, { recursive: true });
  let n = 0;
  for (const f of list) {
    try {
      const ext = extOf(f.name), base = safeName(stem(f.name)) || 'Untitled';
      let target = `${dir}/${base}.${ext}`;
      for (let k = 2; await fs().exists(target); k++) target = `${dir}/${base} (${k}).${ext}`;
      await fs().writeFile(target, new Uint8Array(await f.arrayBuffer()));
      const id = target.slice(S.config.musicDir.length + 1);
      await indexFile(id);
      queueAnalysis([id]);
      n++;
      schedule();
    } catch (e) { toast(`Couldn’t add ${f.name}: ${e.message}`); }
  }
  persist();
  if (n) toast(`Added ${plural(n, 'song')} to Imported`);
}

// ------------------------------------------------------------------ tempo analysis

const analysisQueue = [];
let analysisRunning = 0;

function queueAnalysis(ids, force = false) {
  for (const id of ids) {
    const t = S.tracks.get(id);
    if (!t || (!force && t.bpm != null)) continue;
    if (force) { delete t.bpmFailed; t.bpmForce = true; }
    if (!analysisQueue.includes(id) && !S.analyzing.has(id)) analysisQueue.push(id);
  }
  pumpAnalysis();
  schedule();
}

function pumpAnalysis() {
  if (!engine?.tools.ffmpeg) return;
  while (analysisRunning < 2 && analysisQueue.length) {
    const id = analysisQueue.shift();
    analysisRunning++;
    S.analyzing.add(id);
    analyze(id).finally(() => {
      analysisRunning--;
      S.analyzing.delete(id);
      persist();
      schedule();
      pumpAnalysis();
    });
  }
}

async function analyze(id) {
  const t = S.tracks.get(id);
  if (!t) return;
  try {
    const dur = t.duration || 0;
    const from = dur > 60 ? Math.min(dur * 0.15, 45) : 0; // skip the intro, where the beat often isn't in yet
    const pcm = await engine.decodePCM(abs(id), 11025, from, 120);
    const r = estimateTempo(pcm, 11025);
    if (r) Object.assign(t, { bpm: r.bpm, bpmConf: r.confidence, bpmSource: 'measured' });
    else t.bpmFailed = true;
  } catch { t.bpmFailed = true; }
  delete t.bpmForce;
}

// ------------------------------------------------------------------ downloads

function enqueue(url, opts = {}) {
  url = String(url || '').trim();
  if (!isYouTube(url)) { toast('That doesn’t look like a YouTube link.'); return null; }
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
  const job = {
    id: Math.random().toString(36).slice(2), url, format: opts.format || S.config.format,
    whole: opts.whole ?? S.config.wholePlaylist, status: 'queued', pct: 0, title: '', item: '', phase: '',
    files: [], error: '', log: [], showLog: false,
  };
  S.jobs.unshift(job);
  runJobs();
  schedule();
  return job;
}

// Every YouTube link in a pasted or dropped text, in order and without repeats. Links can be
// separated by spaces, line breaks, commas or semicolons.
function ytLinks(text) {
  const parts = String(text || '').replace(/(?=https?:\/\/)/gi, ' ').split(/[\s,;]+/).filter(Boolean);
  const links = [...new Set(parts.filter(isYouTube))];
  return { links, other: parts.length - parts.filter(isYouTube).length };
}

// The top box does two jobs: a link (or anything that starts like one) downloads, anything else searches.
const looksLink = (v) => /^\s*(https?:\/\/|www\.)/i.test(v) || ytLinks(v).links.length > 0;
// Reads the top box into S.query. Search text filters the open list, and from Downloads or Settings
// it opens the library so the results show. A link never filters.
function syncBox() {
  const v = $('#url').value, link = looksLink(v);
  $('#grab').classList.toggle('link', link);
  S.query = link ? '' : v;
  if (S.query.trim() && (S.view === 'downloads' || S.view === 'settings')) switchView('library');
}
function clearBox() { $('#url').value = ''; syncBox(); }

// Queues each link as its own download. Returns how many were queued.
function enqueueAll(text, opts = {}) {
  const { links, other } = ytLinks(text);
  if (!links.length) { toast('That doesn’t look like a YouTube link.'); return 0; }
  for (const url of links) enqueue(url, opts);
  const what = links.length === 1 ? 'Downloading' : `Downloading ${links.length} links`;
  const skip = other ? ` ${plural(other, 'piece')} of what you pasted ${other === 1 ? 'wasn’t a YouTube link' : 'weren’t YouTube links'}, so Nippit skipped ${other === 1 ? 'it' : 'them'}.` : '';
  toast(engine.ready() ? `${what}. Follow ${links.length === 1 ? 'it' : 'them'} in Downloads.${skip}`
    : `Queued ${plural(links.length, 'link')}. ${links.length === 1 ? 'It starts' : 'They start'} once yt-dlp and ffmpeg are installed (see Settings).${skip}`);
  return links.length;
}

let jobRunning = false;
// A pause of 2 to 5 seconds between downloads: YouTube refuses more requests (HTTP 403) when they come
// back to back. Inside a playlist, yt-dlp pauses between songs itself (engine.download).
let nextStart = 0, pauseTimer = null;
const pauseAfterJob = () => { nextStart = Date.now() + 2000 + Math.random() * 3000; };
async function runJobs() {
  if (jobRunning || !engine.ready()) return;
  const job = [...S.jobs].reverse().find((j) => j.status === 'queued');
  if (!job) return;
  const wait = nextStart - Date.now();
  if (wait > 0) {
    if (!pauseTimer) pauseTimer = setTimeout(() => { pauseTimer = null; runJobs(); }, wait);
    return;
  }
  jobRunning = true;
  job.status = 'downloading';
  Object.assign(job, { list: null, item: '', pct: 0, phase: '', song: '', error: '' });
  schedule();
  // A playlist is read first: its name and size show on the card, and a Mix gets a limit.
  if (job.whole) {
    const reading = engine.readPlaylist(job.url);
    job.phase = 'Reading the playlist…';
    job.cancel = reading.cancel;
    schedule();
    job.list = await reading.promise;
    job.cancel = null;
    job.phase = '';
    if (reading.cancelled()) {
      job.status = 'cancelled';
      jobRunning = false;
      schedule();
      return runJobs();
    }
    if (job.list) job.log.push(`Playlist: ${job.list.title || job.list.id} · ${job.list.mix ? `Mix, first ${MIX_SONGS} songs` : job.list.count ? plural(job.list.count, 'song') : 'size unknown'}${job.list.guessed ? ' (couldn’t read it; decided from the link)' : ''}`);
  }
  const outDir = downloadDir();
  await fs().mkdir(outDir, { recursive: true }).catch(() => {});
  const list = job.list;
  const task = engine.download(list ? list.url : job.url, { format: job.format, playlist: job.whole, outDir, limit: list?.mix ? MIX_SONGS : 0 }, {
    progress: (pct, title) => {
      job.pct = pct; job.phase = '';
      if (title && title !== 'NA') { if (list) job.song = title; else job.title = title; }
      schedule();
    },
    item: (i, n) => { job.item = `${i} of ${n}`; schedule(); },
    phase: (p) => { job.phase = p; schedule(); },
    file: (path) => { job.files.push(path); afterDownload(path); },
    line: (l) => { job.log.push(l); if (job.log.length > 400) job.log.shift(); if (job.showLog) schedule(); },
  });
  job.cancel = task.cancel;
  const r = await task.promise;
  job.cancel = null;
  if (r.cancelled) job.status = 'cancelled';
  else if (r.code === 0) job.status = 'done';
  else {
    job.status = job.files.length ? 'partial' : 'failed';
    job.error = (r.lastError || r.error?.message || 'yt-dlp stopped with an error.').replace(/;?\s*please report this issue[\s\S]*$/i, '').slice(0, 280);
    if (/HTTP Error 403/i.test(job.error)) {
      // YouTube refuses some requests at random, more often without a JavaScript runtime: try once more.
      if (!job.retried && job.status === 'failed') {
        job.retried = true;
        job.status = 'queued';
        job.error = '';
        job.log.push('YouTube refused the download (HTTP 403). Trying once more in a few seconds.');
        jobRunning = false;
        nextStart = Date.now() + 4000;
        schedule();
        return runJobs();
      }
      if (!engine.tools.js) job.error += ' Nippit found no JavaScript runtime, which YouTube now expects. Install Node.js or Deno, then press Check again in Settings.';
    }
  }
  jobRunning = false;
  pauseAfterJob();
  scan(); // safety net: index anything yt-dlp saved that we didn't hear about
  if (job.status === 'done') notify(`Downloaded ${job.files.length > 1 ? plural(job.files.length, 'song') : job.title || 'your song'}`);
  schedule();
  runJobs();
}

async function afterDownload(path) {
  path = slash(path);
  const id = idFor(path);
  try {
    const t = await indexFile(id, null, { source: 'youtube' });
    const title = cleanTitle(t.title), artist = cleanArtist(t.artist);
    if (title !== t.title || artist !== t.artist) { Object.assign(t, { title, artist }); await saveTags(t, { quiet: true }); }
    queueAnalysis([t.id]);
    persist();
  } catch (e) { toast(`Downloaded, but couldn’t read ${baseName(path)}: ${e.message}`); }
  schedule();
}

// ------------------------------------------------------------------ tools

async function checkTools() {
  await engine.detect();
  if (D) loadMedia(D); // a panel opened before the check (or before an install) loads now
  render();
  if (engine.ready()) { runJobs(); pumpAnalysis(); scan(); }
}

async function installTools() {
  if (S.toolsBusy) return;
  S.toolsBusy = true;
  S.toolLog = [];
  S.toolNote = null;
  S.toolStep = null;
  const task = engine.install({
    line: (line) => { S.toolLog.push(line.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')); if (S.toolLog.length > 300) S.toolLog.shift(); schedule(); },
    progress: (step) => { S.toolStep = step; schedule(); },
  });
  S.toolCancel = task.cancel;
  render();
  const r = await task.promise;
  S.toolsBusy = false;
  S.toolCancel = null;
  S.toolStep = null;
  if (r.cancelled) S.toolNote = { text: 'Install cancelled. Nothing was left behind.', error: false };
  else if (!r.ok) S.toolNote = { text: r.message || 'Some tools are still missing. See the log below.', error: true };
  await checkTools();
  toast(r.cancelled ? 'Install cancelled.' : engine.ready() ? 'yt-dlp and ffmpeg are ready.' : `Couldn’t install ${r.tool || 'the tools'}. See the message in the tools card.`);
}

function cancelInstall() {
  if (!S.toolCancel) return;
  S.toolCancel();
  S.toolCancel = null;
  S.toolStep = { ...(S.toolStep || {}), phase: 'cancel' };
  render();
}

async function updateTools() {
  S.toolsBusy = true; S.toolLog = []; render();
  const v = await engine.updateYtdlp((l) => { S.toolLog.push(l); schedule(); });
  S.toolsBusy = false;
  toast(v ? `yt-dlp is at ${v}` : 'Couldn’t update yt-dlp.');
  render();
}

// ------------------------------------------------------------------ quick add (global shortcut)

const keyLabel = () => (document.body.classList.contains('mac') ? '⌥⇧Y' : 'Alt+Shift+Y');

async function enableQuickAdd(fromClick) {
  try {
    if (fromClick) await desktop.permissions.request(['shortcuts', 'notifications']);
    if ((await desktop.permissions.state('shortcuts')) !== 'granted') {
      if (fromClick) toast('Nippit wasn’t allowed to use a global shortcut.');
      return;
    }
    const ok = await desktop.globalShortcut.register(QUICK_KEY, quickAdd);
    S.quickAddOn = ok;
    if (!ok && fromClick) toast(`${keyLabel()} is already taken by another app.`);
    if (fromClick) { S.config.quickAdd = ok; saveConfig(); }
  } catch (e) { if (fromClick) toast(`Couldn’t set the shortcut: ${e.message}`); }
  render();
}

async function disableQuickAdd() {
  await desktop.globalShortcut.unregister(QUICK_KEY).catch(() => {});
  S.quickAddOn = false;
  S.config.quickAdd = false;
  saveConfig();
  render();
}

async function quickAdd() {
  const { links } = ytLinks(await engine.readClipboard().catch(() => ''));
  for (const url of links) enqueue(url);
  if (links.length) notify(links.length === 1 ? 'Added to Nippit. Downloading now.' : `Added ${links.length} links to Nippit. Downloading now.`);
  else notify(`Copy a YouTube link first, then press ${keyLabel()}.`);
}

// ---- the browser button (#12, extension.js): the extension's host leaves one line per request in
// ~/.nippit/inbox.jsonl; Nippit takes them in order, on start and every few seconds, and queues each
// like a pasted link. Requests made while Nippit was closed wait there.
const INBOX_MS = 3000;
let inboxBusy = false;
async function checkInbox() {
  if (inboxBusy || !S.config.musicDir) return;
  inboxBusy = true;
  try {
    const items = await engine.takeInbox();
    const added = [];
    for (const it of items) {
      const url = String(it?.url || '');
      if (!INBOX_URL.test(url) || !isYouTube(url)) { console.warn('Nippit ignored a browser request that isn’t a YouTube song or playlist:', it); continue; }
      if (enqueue(url, { whole: it.kind === 'playlist' })) added.push(String(it.title || '').trim());
    }
    if (added.length) {
      S.config.browserLast = Date.now();
      saveConfig();
      const text = added.length > 1 ? `Added ${added.length} songs from your browser. Downloading now.`
        : added[0] ? `Added “${added[0]}” from your browser. Downloading now.` : 'Added a song from your browser. Downloading now.';
      if (document.hasFocus()) toast(text); else notify(text);
    }
  } catch (e) { console.warn('Nippit couldn’t read the browser inbox:', e); }
  inboxBusy = false;
}

async function refreshBrowser() {
  S.browser.state = await engine.browserState().catch(() => null);
  render();
}

async function browserSetup() {
  S.browser.busy = 'setup';
  S.browser.note = null;
  render();
  try {
    const icons = Object.fromEntries([16, 32, 48, 128].map((n) => [n, drawIcon(n).split(',')[1]]));
    const r = await engine.browserSetup(icons);
    S.browser.done = r;
    if (r.test) S.browser.note = { error: true, text: `The button is set up, but its link to Nippit didn’t answer a test: ${r.test}` };
  } catch (e) {
    S.browser.note = { error: true, text: e.message };
  }
  S.browser.busy = '';
  await refreshBrowser();
}

async function browserRemove() {
  S.browser.busy = 'remove';
  S.browser.note = null;
  S.browser.done = null;
  render();
  try {
    await engine.browserRemove();
    S.browser.note = { text: 'Nippit removed the button’s files and its link to your browsers. To remove the button from the browser too, press Remove on Add to Nippit in chrome://extensions or edge://extensions.' };
  } catch (e) {
    S.browser.note = { error: true, text: e.message };
  }
  S.browser.busy = '';
  await refreshBrowser();
}

// "2 min ago"
function ago(ms) {
  const m = Math.round((Date.now() - ms) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  return d === 1 ? 'yesterday' : `${d} days ago`;
}

function browserCard() {
  const head = '<h3>Browser button</h3>';
  if (engine.env.platform !== 'win32') return `<div class="card set">${head}<p>The Add to Nippit button for YouTube works on Windows only for now.</p></div>`;
  const b = S.browser, st = b.state;
  const set = !!(st?.files && st.browsers.length);
  const status = !st ? 'Checking…'
    : set ? `<span class="ok">Connected</span> · ${S.config.browserLast ? `last request ${ago(S.config.browserLast)}` : 'no request yet'}`
    : st.files ? '<span class="err">Not connected</span> · set it up again' : 'Not set up';
  const dir = st?.dir || b.done?.dir || '';
  const steps = b.done && !b.done.test ? (b.done.replaced
    ? `<p class="tool-note" role="status">Nippit replaced the button’s files. In <b>chrome://extensions</b> (or <b>edge://extensions</b>), press the reload arrow on Add to Nippit, then reload your YouTube tabs. If you haven’t loaded it in this browser yet:</p>`
    : '<p class="tool-note" role="status">Nippit wrote the button’s files. Now add it to your browser:</p>') + `
    <ol class="steps">
      <li>Open <b>chrome://extensions</b> in Chrome or Brave, or <b>edge://extensions</b> in Edge.</li>
      <li>Turn on <b>Developer mode</b>.</li>
      <li>Press <b>Load unpacked</b> and choose this folder: <span class="path">${esc(shown(dir))}</span></li>
    </ol>` : '';
  return `<div class="card set">${head}
    <p>Adds an <b>Add to Nippit</b> button to YouTube and YouTube Music in Chrome, Edge or Brave. One click queues the song or playlist here. If Nippit is closed, it downloads the next time you open it.</p>
    <p class="browser-status" role="status">${status}</p>
    ${steps}
    ${b.note ? `<p class="tool-note ${b.note.error ? 'err' : ''}" role="alert">${esc(b.note.text)}</p>` : ''}
    <div class="line">
      <button class="btn ${set ? '' : 'primary'}" data-act="browser-setup" ${b.busy ? 'disabled' : ''}>${b.busy === 'setup' ? 'Setting up…' : st?.files ? 'Set up again' : 'Set up'}</button>
      ${dir && st?.files ? `<button class="btn" data-act="browser-copy">Copy folder path</button><button class="btn ghost" data-act="browser-folder">Show folder</button>` : ''}
      ${st?.files || st?.browsers.length ? `<button class="btn ghost" data-act="browser-remove" ${b.busy ? 'disabled' : ''}>${b.busy === 'remove' ? 'Removing…' : 'Remove'}</button>` : ''}
    </div>
  </div>`;
}

function notify(body) {
  // never throws: runJobs() notifies before starting the next download
  try { desktop.notification.show({ body: body.slice(0, 300) }).catch(() => toast(body)); } catch { toast(body); }
}

// ------------------------------------------------------------------ playback

const audio = () => $('#audio');

async function loadAudio(id) {
  const a = audio();
  if (a.dataset.id === id && a.src) return;
  const t = S.tracks.get(id);
  const bytes = await fs().readFile(abs(id));
  const mime = { mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', opus: 'audio/ogg', ogg: 'audio/ogg', webm: 'audio/webm', flac: 'audio/flac', wav: 'audio/wav' }[t?.ext] || '';
  if (a.src) URL.revokeObjectURL(a.src);
  a.src = URL.createObjectURL(new Blob([bytes], { type: mime }));
  a.dataset.id = id;
}

function unloadAudio(id) {
  const a = audio();
  if (a.dataset.id !== id) return;
  a.pause();
  if (a.src) URL.revokeObjectURL(a.src);
  a.removeAttribute('src');
  a.dataset.id = '';
  a.load();
}

async function togglePlay(id, at) {
  const a = audio();
  try {
    if (at == null && S.playing === id && !a.paused) { a.pause(); return; }
    await loadAudio(id);
    S.playing = id;
    if (at != null) a.currentTime = at;
    await a.play();
  } catch (e) { toast(`Can’t play this file here: ${e.message}`); }
}

// ------------------------------------------------------------------ detail panel

function openDetail(id, { defer = false } = {}) {
  const t = S.tracks.get(id);
  if (!t) return;
  if (D?.cover) URL.revokeObjectURL(D.cover);
  D = {
    id, draft: Object.fromEntries(AI_FIELDS.map((f) => [f, t[f] || ''])), rename: false,
    pcm: null, rate: 8000, peaks: null, dur: t.duration || 0, start: 0, end: t.duration || 0,
    fadeIn: 0, fadeOut: 0, cover: null, hasBackup: false, busy: '', waveError: '', taps: [], tapBpm: null,
  };
  const mine = D;
  render();
  // Arrowing through the list waits a moment, so passing over a row doesn't start ffmpeg for it.
  if (defer) setTimeout(() => loadMedia(mine), 250); else loadMedia(mine);
  fs().exists(backupPath(id)).then((x) => { if (D === mine) { D.hasBackup = x; render(); } }).catch(() => {});
}

// The waveform and cover need ffmpeg. While the first tools check runs, the panel shows
// "Drawing the waveform…" and checkTools() calls this again; if ffmpeg is missing, it says so.
const mediaTools = () => !!(engine.tools.ffmpeg && engine.tools.ffprobe);
function loadMedia(mine) {
  if (D !== mine || mine.peaks || mine.loading || mine.waveError) return;
  if (!engine.checked()) return;
  mine.missing = !mediaTools();
  if (mine.missing) return render();
  mine.loading = true;
  const id = mine.id;
  engine.extractCover(abs(id)).then((bytes) => {
    if (D !== mine || !bytes) return;
    D.cover = URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' }));
    render();
  }).catch(() => {});
  const t = S.tracks.get(id);
  const rate = (t?.duration || 0) > 1200 ? 2000 : 8000;
  engine.decodePCM(abs(id), rate).then((pcm) => {
    if (D !== mine) return;
    Object.assign(D, { pcm, rate, peaks: waveformPeaks(pcm, 1400), dur: pcm.length / rate });
    D.end = D.dur;
    render();
  }).catch((e) => { if (D === mine) { D.waveError = e.message; render(); } })
    .finally(() => { mine.loading = false; });
}

function closeDetail() {
  if (D?.cover) URL.revokeObjectURL(D.cover);
  D = null;
  render();
}

// Settings has nothing to do with the open song, so the panel steps aside there.
// D stays as it is (draft tags, trim, fades) and comes back with the library.
const detailShown = () => !!(D && S.tracks.has(D.id) && S.view !== 'settings');

// ---- resizing the panel by its left edge (only where it sits beside the library: 1180px and up).
// The width lives in a CSS variable on #app; style.css clamps it to the window, so a narrow window
// shrinks the panel and a wider one brings back the saved width without any code here.

function setDetailWidth(w) {
  w = Math.round(Math.max(DETAIL_MIN, +w || DETAIL_W));
  S.config.detailWidth = w;
  $('#app').style.setProperty('--detail-w', `${w}px`);
}

function bindDetailEdge() {
  const edge = $('#detail-edge');
  let frame = 0;
  const redraw = () => { if (!frame) frame = requestAnimationFrame(() => { frame = 0; drawWave(); }); };
  edge.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    edge.setPointerCapture(e.pointerId);
    edge.classList.add('dragging');
    document.body.classList.add('resizing');
    const max = () => window.innerWidth - SIDEBAR_W - LIBRARY_MIN;
    const move = (ev) => {
      setDetailWidth(Math.min(max(), window.innerWidth - ev.clientX));
      redraw();
    };
    const up = () => {
      edge.removeEventListener('pointermove', move);
      edge.removeEventListener('pointerup', up);
      edge.removeEventListener('pointercancel', up);
      edge.classList.remove('dragging');
      document.body.classList.remove('resizing');
      saveConfig();
      redraw();
    };
    edge.addEventListener('pointermove', move);
    edge.addEventListener('pointerup', up);
    edge.addEventListener('pointercancel', up);
  });
  edge.addEventListener('dblclick', () => { setDetailWidth(DETAIL_W); saveConfig(); redraw(); });
}

async function applyTrim() {
  const id = D.id;
  D.busy = 'Cutting…';
  render();
  try {
    unloadAudio(id);
    await engine.trim(abs(id), D.start, D.end, { fadeIn: D.fadeIn, fadeOut: D.fadeOut, backup: backupPath(id) });
    await indexFile(id);
    persist();
    toast('Trimmed. The original is kept until you remove it.');
    openDetail(id);
  } catch (e) {
    D.busy = '';
    toast(`Couldn’t trim: ${e.message}`);
    render();
  }
}

async function restoreOriginal() {
  const id = D.id;
  try {
    unloadAudio(id);
    await fs().copyFile(backupPath(id), abs(id));
    await fs().rm(backupPath(id), { force: true });
    await indexFile(id);
    persist();
    toast('Original restored.');
    openDetail(id);
  } catch (e) { toast(`Couldn’t restore: ${e.message}`); }
}

async function dropOriginal() {
  try {
    await engine.trash(backupPath(D.id));
    D.hasBackup = false;
    toast('The untrimmed original is in the trash.');
    render();
  } catch (e) { toast(`Couldn’t remove it: ${e.message}`); }
}

function tap() {
  const now = performance.now();
  if (D.taps.length && now - D.taps[D.taps.length - 1] > 2000) D.taps = [];
  D.taps.push(now);
  if (D.taps.length > 12) D.taps.shift();
  if (D.taps.length >= 4) {
    const gaps = D.taps.slice(1).map((x, i) => x - D.taps[i]).sort((a, b) => a - b);
    D.tapBpm = Math.round(60000 / gaps[Math.floor(gaps.length / 2)]);
  }
  render();
}

function setBpm(t, bpm, source) {
  t.bpm = Math.round(bpm * 10) / 10;
  t.bpmSource = source;
  delete t.bpmFailed;
  persist();
  render();
}

// waveform drawing and dragging the cut points
function drawWave() {
  const c = $('#wave-canvas');
  if (!c || !D?.peaks) return;
  const w = c.clientWidth, h = c.clientHeight, dpr = window.devicePixelRatio || 1;
  if (c.width !== Math.round(w * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
  const g = c.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  const { ink, mute, red } = D.colors || (D.colors = { ink: cssColor('--ink'), mute: cssColor('--line-2'), red: cssColor('--red') });
  const xs = D.start / D.dur * w, xe = D.end / D.dur * w;
  const bars = Math.floor(w / 3);
  for (let i = 0; i < bars; i++) {
    const p = D.peaks[Math.floor((i / bars) * D.peaks.length)] || 0;
    const bh = Math.max(1, p * (h - 16));
    const x = i * 3;
    g.fillStyle = x >= xs && x <= xe ? ink : mute;
    g.fillRect(x, (h - bh) / 2, 2, bh);
  }
  g.fillStyle = red;
  for (const x of [xs, xe]) { g.fillRect(Math.round(x) - 1, 0, 2, h); g.fillRect(Math.round(x) - 5, 0, 10, 4); }
  const a = audio();
  if (S.playing === D.id && a.dataset.id === D.id) { g.fillStyle = red; g.globalAlpha = .55; g.fillRect(a.currentTime / D.dur * w, 0, 1, h); g.globalAlpha = 1; }
}

function updateTrimLabels() {
  const el = $('#trim-times');
  if (el) el.innerHTML = trimTimes();
}
const trimTimes = () => `<span>Start <b>${clockTenth(D.start)}</b></span><span>Keeps <b>${clock(D.end - D.start)}</b> of ${clock(D.dur)}</span><span>End <b>${clockTenth(D.end)}</b></span>`;

function bindWave() {
  const box = $('#wave');
  if (!box || !D?.peaks) return;
  const hit = (x, w) => (Math.abs(x - D.start / D.dur * w) < 10 ? 'start' : Math.abs(x - D.end / D.dur * w) < 10 ? 'end' : null);
  box.onpointermove = (e) => { if (!box.dataset.drag) { const r = box.getBoundingClientRect(); box.style.cursor = hit(e.clientX - r.left, r.width) ? 'ew-resize' : 'pointer'; } };
  box.onpointerdown = (e) => {
    const r = box.getBoundingClientRect();
    const toTime = (cx) => Math.max(0, Math.min(D.dur, ((cx - r.left) / r.width) * D.dur));
    const which = hit(e.clientX - r.left, r.width);
    if (!which) { togglePlay(D.id, toTime(e.clientX)); return; }
    box.setPointerCapture(e.pointerId);
    box.dataset.drag = which;
    const move = (ev) => {
      const t = toTime(ev.clientX);
      if (which === 'start') D.start = Math.min(t, D.end - 1); else D.end = Math.max(t, D.start + 1);
      drawWave(); updateTrimLabels();
    };
    const up = () => {
      box.removeEventListener('pointermove', move);
      box.removeEventListener('pointerup', up);
      delete box.dataset.drag;
      render();
      togglePlay(D.id, which === 'start' ? D.start : Math.max(D.start, D.end - 4)); // hear the cut you just made
    };
    box.addEventListener('pointermove', move);
    box.addEventListener('pointerup', up);
  };
}

// keep the playhead moving, and stop at the end handle so you hear what you'll keep
(function tick() {
  const a = $('#audio');
  if (D && S.playing === D.id && !a.paused) {
    if (D.end < D.dur - 0.05 && a.currentTime >= D.end) a.pause();
    drawWave();
  }
  requestAnimationFrame(tick);
})();

// ------------------------------------------------------------------ AI tagging

async function aiTag(ids, { byKey = false } = {}) {
  if (!sample) return toast('Tagging with Claude isn’t available here.');
  const tracks = ids.map((id) => S.tracks.get(id)).filter(Boolean);
  if (!tracks.length) return;
  S.modal = { kind: 'ai', phase: 'working', done: 0, total: tracks.length, rows: [], rename: S.config.aiRename !== false };
  render();
  try {
    const res = await suggestTags(sample, tracks, (done) => { if (S.modal) { S.modal.done = done; render(); } });
    if (!S.config.aiOk) { S.config.aiOk = true; saveConfig(); }
    if (!S.modal) return;
    S.modal.rows = res.map((r) => {
      const t = S.tracks.get(r.id);
      const changes = AI_FIELDS
        .filter((f) => r[f] && String(r[f]) !== String(t?.[f] ?? ''))
        .map((f) => ({ f, from: t?.[f] ?? '', to: r[f] }));
      return { id: r.id, conf: r.confidence, changes, on: r.confidence >= 0.6 };
    }).filter((r) => r.changes.length && S.tracks.has(r.id));
    S.modal.phase = 'review';
  } catch (e) {
    if (!S.modal) return;
    S.modal.phase = 'error';
    S.modal.error = e?.code === 'rate_limited' ? 'Claude is busy right now. Try again in a minute.'
      : e?.code === 'not_granted' ? 'Nippit wasn’t allowed to ask Claude. You’ll be asked again next time.'
      : (e?.message || String(e));
    // Claude's permission can only be asked from a click; a held F can't be the very first request.
    if (byKey && !S.config.aiOk) S.modal.error = 'Click Tag with AI once to let Claude tag your songs. After that, holding F works too.';
  }
  render();
}

async function applyAI() {
  const rows = S.modal.rows.filter((r) => r.on);
  const why = engine.toolProblem('ffmpeg');
  if (why) return toast(`Couldn’t save the tags: ${why}`); // the review stays open for later
  const rename = S.modal.rename;
  S.modal.phase = 'saving'; S.modal.done = 0; S.modal.total = rows.length;
  render();
  let ok = 0, renamed = 0;
  const problems = [];
  for (const r of rows) {
    const t = S.tracks.get(r.id);
    if (!t) continue;
    for (const c of r.changes) t[c.f] = c.to;
    if (await saveTags(t, { quiet: true })) {
      ok++;
      // the tags are written either way; a name that's taken (even by an earlier song in
      // this batch) leaves the file as it was
      const newId = rename ? targetId(t) : '';
      if (newId && newId !== t.id) {
        try { if (await renameFile(t, newId)) renamed++; }
        catch (e) { problems.push(`${t.name}: ${e.message}`); }
      }
    }
    S.modal.done++;
    render();
  }
  persist();
  if (D) openDetail(D.id);
  const text = `Updated ${plural(ok, 'song')}${rename ? ` and renamed ${plural(renamed, 'file')}` : ''}.`;
  if (problems.length) S.modal = { kind: 'ai', phase: 'done', title: 'Tags written', text, problems, problemsTitle: 'These files kept their name:' };
  else { S.modal = null; toast(text); }
  render();
}

// "Write tags to 12 songs", "Write tags and rename 12 songs", "Write tags to 12 songs and rename 9"
function aiApplyLabel(m) {
  const on = m.rows.filter((r) => r.on);
  const n = m.rename ? on.filter((r) => aiRenameTo(r)).length : 0;
  if (!n) return `Write tags to ${plural(on.length, 'song')}`;
  return n === on.length ? `Write tags and rename ${plural(n, 'song')}` : `Write tags to ${plural(on.length, 'song')} and rename ${n}`;
}
/** The new id a review row would get, from the tags as they'll be written, or '' if the name stays. */
function aiRenameTo(r) {
  const t = S.tracks.get(r.id);
  if (!t) return '';
  const next = { ...t, ...Object.fromEntries(r.changes.map((c) => [c.f, c.to])) };
  const id = targetId(next);
  return id && id !== t.id ? id : '';
}

// ---- "Rename files" on a selection (#9): names from the current tags, no Claude, tags untouched

async function renameSelected() {
  const tracks = [...S.selected].map((id) => S.tracks.get(id)).filter(Boolean);
  let same = 0, noTitle = 0;
  const rows = [];
  for (const t of tracks) {
    const newId = targetId(t);
    if (!newId) { noTitle++; continue; }
    if (newId === t.id) { same++; continue; }
    rows.push({ id: t.id, newId, on: true, problem: '' });
  }
  // two songs heading for one name, or a name already on disk: shown, but can't be picked
  const count = new Map();
  for (const r of rows) count.set(r.newId.toLowerCase(), (count.get(r.newId.toLowerCase()) || 0) + 1);
  for (const r of rows) {
    const caseOnly = r.newId.toLowerCase() === r.id.toLowerCase();
    if (count.get(r.newId.toLowerCase()) > 1) r.problem = `another selected song would also be named “${baseName(r.newId)}”`;
    else if (!caseOnly && await fs().exists(abs(r.newId)).catch(() => false)) r.problem = `“${baseName(r.newId)}” already exists`;
    if (r.problem) r.on = false;
  }
  S.modal = { kind: 'rename', phase: 'review', rows, same, noTitle };
  render();
}

async function applyRename() {
  const rows = S.modal.rows.filter((r) => r.on && !r.problem);
  S.modal.phase = 'saving'; S.modal.done = 0; S.modal.total = rows.length;
  render();
  let renamed = 0;
  const problems = [];
  for (const r of rows) {
    const t = S.tracks.get(r.id);
    if (t) {
      try { if (await renameFile(t, r.newId)) renamed++; }
      catch (e) { problems.push(`${t.name}: ${e.message}`); }
    }
    S.modal.done++;
    render();
  }
  persist();
  const text = `Renamed ${plural(renamed, 'file')}.`;
  if (problems.length) S.modal = { kind: 'rename', phase: 'done', title: 'Files renamed', text, problems, problemsTitle: 'These files couldn’t be renamed:' };
  else { S.modal = null; toast(text); }
  render();
}

// ------------------------------------------------------------------ playlists

function currentPlaylist() {
  return S.view.startsWith('pl:') ? S.playlists.find((p) => p.id === S.view.slice(3)) : null;
}

function newPlaylist(ids = []) {
  const p = { id: Math.random().toString(36).slice(2, 9), name: 'New playlist', items: [...ids] };
  S.playlists.push(p);
  persist();
  return p;
}

function addToPlaylist(p, ids) {
  let n = 0;
  for (const id of ids) if (!p.items.includes(id)) { p.items.push(id); n++; }
  persist();
  toast(`Added ${plural(n, 'song')} to ${p.name}`);
}

async function exportPlaylist(p) {
  try {
    const dir = `${S.config.musicDir}/Playlists`;
    await fs().mkdir(dir, { recursive: true });
    const lines = ['#EXTM3U', `#PLAYLIST:${p.name}`];
    for (const id of p.items) {
      const t = S.tracks.get(id);
      if (!t) continue;
      lines.push(`#EXTINF:${Math.round(t.duration || 0)},${t.artist ? `${t.artist} - ` : ''}${t.title}`, engine.native(isAbs(id) ? id : `../${id}`));
    }
    const file = `${dir}/${safeName(p.name) || 'Playlist'}.m3u8`;
    await fs().writeFile(file, `${lines.join('\n')}\n`);
    toast(`Saved ${baseName(file)} in Playlists`);
    engine.showInFolder(file).catch(() => {});
  } catch (e) { toast(`Couldn’t export: ${e.message}`); }
}

// ------------------------------------------------------------------ sorting and filtering

const effBpm = (t) => (t.bpm == null ? null : S.config.fold ? foldTempo(t.bpm) : t.bpm);
const SORT = {
  title: (t) => (t.title || t.name).toLowerCase(), artist: (t) => (t.artist || '').toLowerCase(),
  album: (t) => (t.album || '').toLowerCase(), year: (t) => t.year || '', genre: (t) => (t.genre || '').toLowerCase(),
  mood: (t) => (t.mood || '').toLowerCase(), bpm: effBpm, time: (t) => t.duration || 0, added: (t) => t.added || 0,
};
function sortTracks(list, key, dir) {
  const f = SORT[key] || SORT.added;
  return [...list].sort((a, b) => {
    const x = f(a), y = f(b);
    const ex = x == null || x === '', ey = y == null || y === '';
    if (ex || ey) return ex === ey ? 0 : ex ? 1 : -1; // blanks last
    return (x < y ? -1 : x > y ? 1 : 0) * dir;
  });
}
function filterTracks(list) {
  const q = S.query.trim().toLowerCase();
  if (!q) return list;
  const range = /^(\d{2,3})\s*[-–]\s*(\d{2,3})$/.exec(q);
  if (range) {
    const lo = +range[1], hi = +range[2];
    return list.filter((t) => { const b = effBpm(t); return b != null && b >= lo && b <= hi; });
  }
  return list.filter((t) => [t.title, t.artist, t.album, t.genre, t.style, t.mood, t.name].some((v) => String(v || '').toLowerCase().includes(q)));
}

// ------------------------------------------------------------------ render

let pending = 0;
function schedule() { if (!pending) pending = setTimeout(() => { pending = 0; render(); }, 120); }

function render() {
  if ($('#app').hidden) return;
  clearTimeout(pending); pending = 0;
  const focus = document.activeElement;
  const fid = focus?.id, sel = fid && 'selectionStart' in focus ? [focus.selectionStart, focus.selectionEnd] : null;
  const mainScroll = $('.scroll-y')?.scrollTop;
  const detailScroll = $('#detail').scrollTop;

  $('#side').innerHTML = renderSide();
  $('#main').innerHTML = renderMain();
  renderDetail();
  renderModal();

  const s = $('.scroll-y'); if (s && mainScroll) s.scrollTop = mainScroll;
  if (detailScroll) $('#detail').scrollTop = detailScroll;
  if (fid && fid !== document.activeElement?.id) {
    const el = document.getElementById(fid);
    if (el) { el.focus(); if (sel) try { el.setSelectionRange(...sel); } catch {} }
  }
}

function navItem(view, label, count = '', alert = false) {
  return `<button class="nav-i ${S.view === view ? 'on' : ''}" data-view="${esc(view)}"><span>${esc(label)}</span><span class="n ${alert ? 'alert' : ''}">${esc(count)}</span></button>`;
}

function renderSide() {
  const active = S.jobs.filter((j) => j.status === 'downloading' || j.status === 'queued').length;
  const measuring = analysisQueue.length + analysisRunning;
  const status = S.scanning ? 'Reading your folder' : active ? `Downloading · ${active} in queue` : measuring ? `Measuring tempo · ${measuring} left` : '';
  return `
    ${navItem('library', 'Library', S.tracks.size || '')}
    ${navItem('downloads', 'Downloads', active || '')}
    <div class="nav-h"><span>Playlists</span><button class="icon-btn" data-act="pl-new" title="New playlist" aria-label="New playlist">+</button></div>
    ${S.playlists.map((p) => navItem(`pl:${p.id}`, p.name, p.items.length)).join('') || '<p class="muted small" style="padding:4px 10px;margin:0">None yet. Select songs and choose “Add to playlist”.</p>'}
    <div class="side-foot">
      <div class="status">${status ? `<span class="dot"></span>${esc(status)}` : ''}</div>
      ${navItem('settings', 'Settings', engine.ready() ? '' : 'Setup', !engine.ready())}
    </div>`;
}

function renderMain() {
  if (S.view === 'downloads') return renderDownloads();
  if (S.view === 'settings') return renderSettings();
  const pl = currentPlaylist();
  if (S.view.startsWith('pl:') && !pl) S.view = 'library';
  return renderTracks(pl);
}

const kbd = (k) => `<kbd class="key" aria-hidden="true">${k}</kbd>`;

function renderTracks(pl) {
  const all = [...S.tracks.values()];
  let list = pl ? pl.items.map((id) => S.tracks.get(id)).filter(Boolean) : sortTracks(all, S.sort.key, S.sort.dir);
  list = filterTracks(list);
  S.visible = list.map((t) => t.id);
  const cur = currentRow();
  const n = S.selected.size;
  const untagged = all.filter((t) => !t.genre || !t.artist).map((t) => t.id);

  if (!n) S.more = false;
  let actions;
  if (S.confirmTrash && trashTargets().length) {
    actions = `<span class="sel-n">Move ${plural(trashTargets().length, 'file')} to the trash?</span><button id="act-trash-yes" class="btn danger" data-act="trash-yes">Move to trash</button><button id="act-trash-no" class="btn ghost" data-act="trash-no">Cancel</button>`;
  } else if (n) {
    actions = `<span class="sel-n">${n} selected</span>
      ${sample ? `<button id="act-ai" class="btn" data-act="ai-sel" title="Hold F">Tag with AI${kbd('F')}</button>` : ''}
      <button id="act-pl" class="btn" data-act="pl-pick">Add to playlist${kbd('P')}</button>
      ${pl ? `<button id="act-plrm" class="btn" data-act="pl-remove" title="Remove from this playlist. The files stay.">Remove${kbd('Del')}</button>`
        : `<button id="act-trash" class="btn danger" data-act="trash-ask">Move to trash${kbd('Del')}</button>`}
      <span class="more"><button id="act-more" class="btn" data-act="more" aria-haspopup="menu" aria-expanded="${S.more}">More<svg viewBox="0 0 10 10" width="10" height="10" aria-hidden="true"><path d="M2 3.5 5 6.5 8 3.5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
        ${S.more ? `<div class="menu" role="menu">
          <button id="more-bpm" class="pick-i" role="menuitem" data-act="bpm-sel">Measure tempo again</button>
          <button id="more-rename" class="pick-i" role="menuitem" data-act="rename-sel">Rename files to “Artist - Title”</button>
          ${pl ? '<button id="more-trash" class="pick-i danger" role="menuitem" data-act="trash-ask">Move to trash</button>' : ''}
        </div>` : ''}</span>
      <button id="act-clear" class="btn ghost" data-act="sel-clear">Clear</button>`;
  } else if (pl) {
    actions = S.confirmDelete
      ? `<span class="sel-n">Delete this playlist? Songs stay in your library.</span><button class="btn danger" data-act="pl-delete-yes">Delete</button><button class="btn ghost" data-act="pl-delete-no">Cancel</button>`
      : `<button class="btn" data-act="pl-bpm">Order by tempo</button><button class="btn primary" data-act="pl-export" ${pl.items.length ? '' : 'disabled'}>Export .m3u8</button><button class="btn ghost" data-act="pl-delete">Delete</button>`;
  } else {
    actions = `<button class="btn" data-act="add-files">Add files</button>
      ${sample ? `<button id="act-ai-untagged" class="btn" data-act="ai-untagged" title="Hold F" ${untagged.length ? '' : 'disabled'}>Tag with AI${untagged.length ? ` · ${untagged.length} untagged` : ''}${kbd('F')}</button>` : ''}`;
  }

  const title = pl
    ? `<input id="pl-name" class="pl-name" type="text" value="${esc(pl.name)}" aria-label="Playlist name">`
    : `<h1>Library <span class="count">${plural(S.tracks.size, 'song')}</span></h1>`;
  const bpms = list.map(effBpm).filter((b) => b != null);
  const sub = pl && list.length ? `<div class="subbar"><span>${plural(list.length, 'song')} · ${clock(list.reduce((s, t) => s + (t.duration || 0), 0))}</span>${bpms.length ? `<span>Tempo ${Math.round(Math.min(...bpms))}–${Math.round(Math.max(...bpms))} BPM</span>` : ''}<span>Sorting a column changes the playlist order. Exports keep what you see.</span></div>` : '';

  let body;
  if (!S.tracks.size) {
    body = `<div class="empty"><h2>${S.scanning ? 'Reading your folder…' : 'Nothing here yet'}</h2><p>Paste a YouTube link above, drag one onto this window, or drop audio files here. Downloads are saved in <b>${esc(shown(downloadDir()))}</b>.</p><button class="btn" data-act="add-files">Add files</button></div>`;
  } else if (pl && !pl.items.length) {
    body = '<div class="empty"><h2>An empty playlist</h2><p>Go to your library, select songs, and choose “Add to playlist”.</p><button class="btn" data-view="library">Open library</button></div>';
  } else if (!list.length) {
    body = `<div class="empty"><h2>No matches</h2><p>Nothing matches “${esc(S.query)}”. Try a name, a genre, or a tempo range like 120-130.</p></div>`;
  } else body = `<table class="tracks">${trackHead(list, pl)}<tbody>${list.map((t, i) => trackRow(t, i, pl, cur)).join('')}</tbody></table>`;

  return `
    <div class="bar">
      ${title}
      <button class="btn" data-act="rescan" ${S.scanning ? 'disabled' : ''} title="Look for new, changed or removed songs in your folders"><svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" class="${S.scanning ? 'spin' : ''}"><path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 2.5v3h-3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>${S.scanning ? 'Refreshing…' : 'Refresh'}${kbd('R')}</button>
      <div class="actions">${actions}</div>
    </div>
    ${sub}
    ${pl ? '' : moveNotice()}
    <div class="scroll-y">${body}</div>`;
}

function trackHead(list, pl) {
  const cols = [['title', 'Title'], ['artist', 'Artist'], ['album', 'Album'], ['year', 'Year'], ['genre', 'Genre'], ['mood', 'Mood'], ['bpm', 'BPM'], ['time', 'Time']];
  const all = list.length && list.every((t) => S.selected.has(t.id));
  const arrow = (k) => (!pl && S.sort.key === k ? (S.sort.dir > 0 ? ' ↑' : ' ↓') : '');
  return `<thead><tr>
    <th class="c-sel"><input type="checkbox" data-act="sel-all" ${all ? 'checked' : ''} aria-label="Select all"></th>
    <th class="c-play"></th>${pl ? '<th class="c-n">#</th>' : ''}
    ${cols.map(([k, l]) => `<th class="c-${k} ${!pl && S.sort.key === k ? 'sorted' : ''}" data-sort="${k}">${l}${arrow(k)}</th>`).join('')}
  </tr></thead>`;
}

function trackRow(t, i, pl, cur) {
  const a = $('#audio');
  const playing = S.playing === t.id && !a.paused;
  let bpm;
  if (S.analyzing.has(t.id) || t.bpmForce) bpm = '<span class="muted">…</span>';
  else if (t.bpm == null) bpm = `<span class="muted" title="${t.bpmFailed ? 'Couldn’t find a steady beat' : 'Not measured yet'}">—</span>`;
  else {
    const folded = S.config.fold && foldTempo(t.bpm) !== t.bpm;
    bpm = `${folded ? `<span class="flag" title="Measured ${Math.round(t.bpm)}. Sorted as ${Math.round(foldTempo(t.bpm))} because half and double time are treated alike.">½×</span>` : ''}${Math.round(t.bpm)}`;
  }
  return `<tr data-id="${esc(t.id)}" class="${S.selected.has(t.id) ? 'sel' : ''} ${cur === t.id ? 'cur' : ''}">
    <td class="c-sel"><input type="checkbox" data-act="sel" ${S.selected.has(t.id) ? 'checked' : ''} aria-label="Select ${esc(t.title)}"></td>
    <td class="c-play"><button class="play ${playing ? 'on' : ''}" data-act="play" aria-label="${playing ? 'Pause' : 'Play'}">${playing ? ICON.pause : ICON.play}</button></td>
    ${pl ? `<td class="c-n">${i + 1}</td>` : ''}
    <td class="c-title" title="${esc(t.name)}">${esc(t.title || t.name)}</td>
    <td class="c-artist">${esc(t.artist)}</td><td class="c-album">${esc(t.album)}</td><td class="c-year">${esc(t.year)}</td>
    <td class="c-genre">${esc(t.genre)}</td><td class="c-mood">${esc(t.mood)}</td>
    <td class="c-bpm">${bpm}</td><td class="c-time">${clock(t.duration)}</td></tr>`;
}

function renderDownloads() {
  const jobs = S.jobs.map((j) => {
    const running = j.status === 'downloading';
    const status = {
      queued: !engine.ready() ? 'Waiting for yt-dlp and ffmpeg' : j.retried ? 'YouTube refused it. Trying once more' : 'Waiting',
      downloading: j.phase || [j.item, j.pct != null && `${Math.round(j.pct)}%`].filter(Boolean).join(' · ') || 'Starting',
      done: `Done · ${plural(j.files.length, 'song')}`, partial: `Stopped · ${plural(j.files.length, 'song')} saved`,
      failed: 'Failed', cancelled: 'Cancelled',
    }[j.status];
    const pct = j.status === 'done' ? 100 : j.pct || 0;
    const indef = running && (j.phase || j.pct == null);
    const l = j.list;
    // "Workout · 42 songs", "Mix - Song · first 25 songs"
    const name = l ? l.title || (l.mix ? 'YouTube Mix' : 'Playlist') : j.title || j.url;
    const size = l?.mix ? `first ${MIX_SONGS} songs` : l?.count ? plural(l.count, 'song') : '';
    return `<div class="card job ${j.status}">
      <div class="job-top"><div class="job-t"><span class="job-name">${esc(name)}</span>${size ? `<span class="job-size">· ${esc(size)}</span>` : ''}</div><div class="job-s">${esc(status)}</div></div>
      <div class="meter ${indef ? 'indef' : ''}"><i style="width:${pct}%"></i></div>
      <div class="job-meta">${esc(j.format.toUpperCase())}${j.song ? ` · ${esc(j.song)}` : ''} · ${esc(j.url)}</div>
      ${l?.mix ? `<p class="muted small job-note">YouTube Mixes never end, so Nippit takes the first ${MIX_SONGS} songs.</p>` : ''}
      ${j.error ? `<p class="err small job-note">${esc(j.error)}</p>` : ''}
      <div class="row-act">
        ${running || j.status === 'queued' ? `<button class="btn" data-act="job-cancel" data-job="${j.id}">Cancel</button>` : ''}
        ${['failed', 'cancelled', 'partial'].includes(j.status) ? `<button class="btn" data-act="job-retry" data-job="${j.id}">Try again</button>` : ''}
        <button class="btn ghost" data-act="job-log" data-job="${j.id}">${j.showLog ? 'Hide log' : 'Show log'}</button>
      </div>
      ${j.showLog ? `<pre class="log">${esc(j.log.slice(-120).join('\n') || 'No output yet.')}</pre>` : ''}
    </div>`;
  }).join('');
  const finished = S.jobs.some((j) => !['queued', 'downloading'].includes(j.status));
  return `
    <div class="bar"><h1>Downloads</h1><div class="actions">${finished ? '<button class="btn ghost" data-act="jobs-clear">Clear finished</button>' : ''}</div></div>
    <div class="scroll-y"><div class="list">
      ${engine.ready() ? '' : toolsCard()}
      ${jobs || `<div class="empty"><h2>Nothing downloading</h2><p>Paste a YouTube link above or drag one onto this window. ${S.quickAddOn ? `Or copy a link anywhere and press <span class="kbd">${keyLabel()}</span>.` : 'Turn on the quick-add shortcut in Settings to grab links from anywhere.'}</p></div>`}
    </div></div>`;
}

function toolsCard() {
  const tl = engine.tools;
  const row = (name, t) => `<dt>${name}</dt><dd>${t ? `<span class="ok">Ready</span> · ${esc(t.version)}` : '<span class="err">Not found</span>'}</dd>`;
  return `<div class="card set ${engine.ready() ? '' : 'warn'}">
    <h3>yt-dlp and ffmpeg</h3>
    <p>Nippit uses yt-dlp to download and ffmpeg to convert, tag and trim. ${engine.ready() ? 'yt-dlp updates itself each time Nippit opens.' : 'Install them once and Nippit takes care of the rest.'}</p>
    <dl class="tools">${row('yt-dlp', tl.ytdlp)}${row('ffmpeg', tl.ffmpeg)}${row('ffprobe', tl.ffprobe)}
      <dt>JavaScript</dt><dd>${tl.js ? `<span class="ok">Ready</span> · ${esc(tl.js.version)}` : engine.checked() ? '<span class="err">Not found</span> · YouTube may refuse some downloads. Install Node.js or Deno, then press Check again.' : 'Looking…'}</dd></dl>
    ${S.toolsBusy && S.toolStep ? toolProgress(S.toolStep) : ''}
    ${!S.toolsBusy && S.toolNote && !engine.ready() ? `<p class="tool-note ${S.toolNote.error ? 'err' : ''}" role="alert">${esc(S.toolNote.text)}</p>` : ''}
    <div class="line">
      ${S.toolsBusy && S.toolCancel ? '<button class="btn" data-act="tools-cancel">Cancel</button>'
        : engine.ready() ? '' : `<button class="btn primary" data-act="tools-install" ${S.toolsBusy ? 'disabled' : ''}>${S.toolsBusy ? 'Installing…' : S.toolNote ? 'Try again' : 'Install missing tools'}</button>`}
      ${tl.ytdlp ? `<button class="btn" data-act="tools-update" ${S.toolsBusy ? 'disabled' : ''}>Update yt-dlp</button>` : ''}
      <button class="btn ghost" data-act="tools-check" ${S.toolsBusy ? 'disabled' : ''}>Check again</button>
    </div>
    ${S.toolLog.length ? `<pre class="log">${esc(S.toolLog.slice(-120).join('\n'))}</pre>` : ''}
  </div>`;
}

// "Downloading ffmpeg · 23.6 MB of 197 MB · 12%"
function toolProgress(st) {
  const mb = (b) => `${(b / 1048576).toFixed(b < 10 * 1048576 ? 1 : 0)} MB`;
  const pct = st.phase === 'download' && st.total > 0 ? Math.min(100, (st.got / st.total) * 100) : null;
  const text = {
    download: !st.got ? `Connecting to download ${st.tool}…`
      : st.total > 0 ? `Downloading ${st.tool} · ${mb(st.got)} of ${mb(st.total)} · ${Math.floor(pct)}%`
      : `Downloading ${st.tool} · ${mb(st.got)}`,
    verify: `Checking the ${st.tool} download…`,
    unpack: `Unpacking ${st.tool}…`,
    cancel: 'Cancelling…',
  }[st.phase] || 'Installing…';
  return `<div class="tool-progress" role="status">
    <div class="meter ${pct == null ? 'indef' : ''}"><i style="width:${pct ?? 0}%"></i></div>
    <div class="job-s">${esc(text)}</div>
  </div>`;
}

function renderSettings() {
  const dir = S.dirDraft ?? shown(S.config.musicDir);
  const dl = downloadDir();
  const dlCustom = !!S.config.downloadDir;
  return `
    <div class="bar"><h1>Settings</h1></div>
    <div class="scroll-y"><div class="list">
      <div class="card set">
        <h3>Music folder</h3>
        <p>Your library: every song in this folder and its subfolders. Dropped files go to <b>Imported</b>, exported playlists to <b>Playlists</b>. Nippit keeps its index in a hidden <b>.nippit</b> folder inside, so it moves with your music.</p>
        <div class="line"><input id="set-dir" type="text" value="${esc(dir)}" spellcheck="false" aria-label="Music folder">
          <button class="btn" data-act="dir-pick" ${S.picking ? 'disabled' : ''}>Choose…</button>
          <button class="btn" data-act="dir-save" ${dir === shown(S.config.musicDir) ? 'disabled' : ''}>Use typed path</button>
          <button class="btn ghost" data-act="dir-open">Open</button></div>
      </div>
      <div class="card set">
        <h3>Downloads folder</h3>
        ${dlCustom
          ? `<p>New YouTube downloads are saved in this folder. ${inside(dl, S.config.musicDir) ? 'It’s inside your music folder, so they appear in your library.' : 'It’s outside your music folder, so Nippit adds it to your library too.'} Changing it doesn’t move songs you already have.${!inside(dl, S.config.musicDir) ? ' If you switch away from this folder, its songs leave the library, but the files stay where they are.' : ''}</p>`
          : '<p>New YouTube downloads are saved straight in your music folder, next to your other songs.</p>'}
        <label class="check set-toggle"><input id="dl-separate" type="checkbox" data-act="dl-separate" ${dlCustom ? 'checked' : ''} ${S.picking ? 'disabled' : ''}> Save downloads in a separate folder</label>
        ${dlCustom ? `<div class="line"><input type="text" value="${esc(shown(dl))}" readonly aria-label="Downloads folder">
          <button class="btn" data-act="dl-pick" ${S.picking ? 'disabled' : ''}>Choose…</button>
          <button class="btn ghost" data-act="dl-open">Open</button></div>` : ''}
      </div>
      ${toolsCard()}
      <div class="card set">
        <h3>Quick add from anywhere</h3>
        <p>Copy a YouTube link in any app, press <span class="kbd">${keyLabel()}</span>, and Nippit downloads it in the background. You can also drag a link from your browser onto this window.</p>
        <div class="line">${S.quickAddOn
          ? `<span class="ok">On</span><button class="btn ghost" data-act="quick-off">Turn off</button>`
          : `<button class="btn" data-act="quick-on">Turn on ${keyLabel()}</button>`}</div>
      </div>
      ${browserCard()}
      <div class="card set">
        <h3>Tempo</h3>
        <p>Beat trackers often read a song at half or double its tempo, and a 70 BPM song walks at the same pace as a 140 BPM one. With this on, both sort together, marked ½×.</p>
        <label class="check" style="color:var(--ink)"><input id="set-fold" type="checkbox" data-act="fold" ${S.config.fold ? 'checked' : ''}> Treat half and double time as the same tempo when sorting</label>
      </div>
      <div class="card set">
        <h3>Tagging with Claude</h3>
        <p>${sample ? 'Claude identifies songs from their names and suggests artist, title, album, year, genre, style and mood. You review every change before it’s written. Only names and existing tags are sent, never audio.' : 'Not available in this window.'}</p>
      </div>
    </div></div>`;
}

// ---- opening and closing the panel: its grid column (or, overlaid, the panel itself) slides over
// about 150 ms (style.css, .detail-anim). Closing keeps the last content, inert, until it has slid out.
// Opening again mid-motion just flips the class, so the CSS transition reverses from where it is.
// A list longer than LOCK_ROWS doesn't follow the panel frame by frame (one layout of 2,000 rows takes
// ~100 ms): it keeps its closed-panel width while the panel slides over it, and settles once at the end.
const PANEL_MS = 150, LOCK_ROWS = 150;
let panelOpen = false, panelTimer = 0;

function slidePanel(open) {
  const app = $('#app'), box = $('#detail');
  panelOpen = open;
  clearTimeout(panelTimer);
  const instant = matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (!instant && !app.classList.contains('detail-anim')) {
    if (S.visible.length > LOCK_ROWS && matchMedia('(min-width: 1181px)').matches) {
      const w = $('#main').getBoundingClientRect().width + (open ? 0 : box.getBoundingClientRect().width);
      app.style.setProperty('--list-lock', `${w}px`);
      app.classList.add('list-lock');
    }
    app.classList.add('detail-anim');
    if (open && box.hidden) { box.hidden = false; void getComputedStyle(box).transform; } // start from the closed state
  }
  box.hidden = false;
  box.inert = !open;
  app.classList.toggle('has-detail', open);
  const done = () => {
    app.classList.remove('detail-anim', 'list-lock');
    if (!panelOpen) { box.hidden = true; box.innerHTML = ''; box.inert = false; }
  };
  if (instant) done(); else panelTimer = setTimeout(done, PANEL_MS + 60);
}

function renderDetail() {
  const box = $('#detail');
  const t = detailShown() && S.tracks.get(D.id);
  if (!t) { if (panelOpen) slidePanel(false); return; }
  if (!panelOpen) slidePanel(true);
  if (box.querySelector('#wave')?.dataset.drag) return; // don't redraw mid-drag
  const dr = D.draft;
  const measuring = S.analyzing.has(t.id) || t.bpmForce;
  const bpmSource = { measured: `Measured from the audio${t.bpmConf != null ? ` · ${Math.round(t.bpmConf * 100)}% sure` : ''}`, tag: 'From the file’s tags', manual: 'Set by you', tap: 'Tapped by you' }[t.bpmSource] || '';
  const trimmed = D.start > 0.05 || D.end < D.dur - 0.05;
  const fadeSel = (id, v) => { const name = id === 'fade-in' ? 'Fade in' : 'Fade out'; return `<select id="${id}" class="mini-sel" aria-label="${name}">${[0, 0.5, 1, 2, 4].map((s) => `<option value="${s}" ${v === s ? 'selected' : ''}>${name}: ${s ? `${s}s` : 'none'}</option>`).join('')}</select>`; };
  D.colors = null; // re-read theme colours on each redraw of the panel

  box.innerHTML = `
    <div class="d-sec d-head">
      ${D.cover ? `<img class="cover" src="${D.cover}" alt="">` : `<div class="cover" aria-hidden="true">${esc((t.title || t.name).trim()[0] || '♪')}</div>`}
      <div><div class="d-title">${esc(t.title || t.name)}</div><div class="d-artist">${esc(t.artist || 'Unknown artist')}</div></div>
      <button class="icon-btn" data-act="detail-close" aria-label="Close">×</button>
    </div>

    <div class="d-sec">
      <div class="d-bpm">
        <div class="tempo">${measuring ? '…' : t.bpm != null ? Math.round(t.bpm) : '—'}<small>BPM</small></div>
        <div class="tempo-meta">${measuring ? 'Measuring…' : esc(bpmSource || (t.bpmFailed ? 'No steady beat found. Tap it in.' : ''))}</div>
        <div class="row-act">
          <button class="btn" data-act="bpm-half" ${t.bpm ? '' : 'disabled'} title="Halve it">÷2</button>
          <button class="btn" data-act="bpm-double" ${t.bpm ? '' : 'disabled'} title="Double it">×2</button>
          <button class="btn" data-act="tap" title="Tap along with the beat">Tap${D.tapBpm ? ` · ${D.tapBpm}` : ''}</button>
          ${D.tapBpm ? `<button class="btn primary" data-act="tap-use">Use ${D.tapBpm}</button>` : ''}
          <button class="btn ghost" data-act="bpm-again" ${measuring ? 'disabled' : ''}>Measure again</button>
        </div>
      </div>
    </div>

    <div class="d-sec">
      <div class="sec-h"><h3>Trim</h3><span class="muted small">Drag the red edges · click to listen</span></div>
      <div id="wave" class="wave">${D.peaks ? '<canvas id="wave-canvas"></canvas>' : `<div class="wave-msg">${esc(D.missing ? 'ffmpeg isn’t installed, so Nippit can’t draw the waveform. Install it in Settings → Install missing tools.' : D.waveError ? `Can’t read the audio: ${D.waveError}` : 'Drawing the waveform…')}</div>`}</div>
      ${D.peaks ? `<div id="trim-times" class="trim-times">${trimTimes()}</div>
      <div class="row-act">
        <button class="btn" data-act="trim-suggest">Find the music</button>
        ${fadeSel('fade-in', D.fadeIn)}${fadeSel('fade-out', D.fadeOut)}
      </div>
      <div class="row-act">
        <button class="btn primary" data-act="trim-apply" ${(trimmed || D.fadeIn || D.fadeOut) && !D.busy ? '' : 'disabled'}>${D.busy || 'Apply trim'}</button>
        ${trimmed ? '<button class="btn ghost" data-act="trim-reset">Reset</button>' : ''}
        ${D.hasBackup ? '<button class="btn ghost" data-act="trim-restore">Restore original</button><button class="btn ghost" data-act="trim-keep">Remove original</button>' : ''}
      </div>
      <p class="muted small" style="margin:8px 0 0">${D.fadeIn || D.fadeOut ? 'Fades re-encode the audio at high quality.' : 'Without fades, the cut keeps the audio untouched.'}${D.hasBackup ? ' The untrimmed original is kept in .nippit/originals.' : ''}</p>` : ''}
    </div>

    <form id="tags" class="d-sec">
      <div class="sec-h"><h3>Tags</h3>${sample ? '<button id="ai-one" class="btn ghost" type="button" data-act="ai-one">Ask Claude</button>' : ''}</div>
      <div class="fields">
        ${['title', 'artist', 'album', 'year', 'genre', 'style', 'mood'].map((f) => `<label class="${f === 'title' || f === 'artist' || f === 'album' ? 'wide' : ''}">${LABEL[f]}<input id="f-${f}" type="text" value="${esc(dr[f])}" data-field="${f}" spellcheck="false"></label>`).join('')}
      </div>
      <div class="row-act">
        <button class="btn primary" type="submit">Save tags</button>
        <label class="check"><input id="f-rename" type="checkbox" ${D.rename ? 'checked' : ''}> Rename file to “Artist - Title”</label>
      </div>
    </form>

    <div class="d-sec">
      <dl class="facts">
        <dt>File</dt><dd>${esc(t.id)}</dd>
        <dt>Format</dt><dd>${esc((t.codec || t.ext).toUpperCase())}${t.bitrate ? ` · ${t.bitrate} kbps` : ''} · ${(t.size / 1048576).toFixed(1)} MB</dd>
        <dt>Length</dt><dd>${clock(t.duration)}</dd>
      </dl>
      <div class="row-act"><button class="btn ghost" data-act="reveal">Show in folder</button></div>
    </div>`;
  requestAnimationFrame(() => { drawWave(); bindWave(); });
}

function renderModal() {
  const box = $('#modal');
  const m = S.modal;
  if (!m) { box.hidden = true; box.innerHTML = ''; return; }
  box.hidden = false;
  if (m.phase === 'working' || m.phase === 'saving') {
    box.innerHTML = `<div class="sheet"><div class="sheet-h"><h2>${m.phase === 'working' ? 'Asking Claude' : m.kind === 'rename' ? 'Renaming files' : 'Writing tags'}</h2>
      <p>${m.phase === 'working' ? `Identifying ${plural(m.total, 'song')} from their names…` : `${m.done} of ${m.total}`}</p>
      <div class="meter ${m.phase === 'working' && !m.done ? 'indef' : ''}"><i style="width:${m.total ? (m.done / m.total) * 100 : 0}%"></i></div></div>
      <div class="sheet-f"><button class="btn ghost" data-act="modal-close">${m.phase === 'working' ? 'Cancel' : 'Hide'}</button></div></div>`;
    return;
  }
  if (m.phase === 'error') {
    box.innerHTML = `<div class="sheet"><div class="sheet-h"><h2>That didn’t work</h2><p class="err">${esc(m.error)}</p></div><div class="sheet-f"><button class="btn" data-act="modal-close">Close</button></div></div>`;
    return;
  }
  if (m.phase === 'done') {
    box.innerHTML = `<div class="sheet"><div class="sheet-h"><h2>${esc(m.title)}</h2><p>${esc(m.text)}</p></div>
      <div class="sheet-b"><p class="small">${esc(m.problemsTitle)}</p><ul class="problems">${m.problems.map((p) => `<li>${esc(p)}</li>`).join('')}</ul></div>
      <div class="sheet-f"><button class="btn primary" data-act="modal-close">Close</button></div></div>`;
    return;
  }
  if (m.kind === 'rename') return renderRenameReview(box, m);
  if (m.kind === 'pick') return renderPick(box, m);
  const on = m.rows.filter((r) => r.on).length;
  box.innerHTML = `<div class="sheet">
    <div class="sheet-h"><h2>Review the changes</h2>
      <p>${m.rows.length ? 'Claude matched these songs by name. Low-confidence matches are unchecked. Tempo stays measured from the audio.' : 'Claude has nothing to change. Your tags already look right.'}</p>
      ${m.rows.length ? `<label class="check rv-opt"><input type="checkbox" data-act="rv-rename" ${m.rename ? 'checked' : ''}> Rename files to “Artist - Title”</label>` : ''}</div>
    <div class="sheet-b">${m.rows.map((r, i) => {
      const t = S.tracks.get(r.id);
      const to = r.on && m.rename ? aiRenameTo(r) : '';
      return `<label class="rv"><input type="checkbox" data-act="rv" data-i="${i}" ${r.on ? 'checked' : ''}>
        <div><div class="rv-name"><span>${esc(t?.name || r.id)}</span><span class="conf ${r.conf < 0.6 ? 'low' : ''}">${Math.round(r.conf * 100)}% sure</span></div>
        <dl>${r.changes.map((c) => `<dt>${LABEL[c.f]}</dt><dd>${c.from ? `<s>${esc(c.from)}</s> → ` : ''}<b>${esc(c.to)}</b></dd>`).join('')}
        ${to ? `<dt>File</dt><dd><s>${esc(t.name)}</s> → <b>${esc(baseName(to))}</b></dd>` : ''}</dl></div></label>`;
    }).join('')}</div>
    <div class="sheet-f"><button class="btn ghost" data-act="modal-close">Cancel</button>${m.rows.length ? `<button class="btn primary" data-act="rv-apply" ${on ? '' : 'disabled'}>${esc(aiApplyLabel(m))}</button>` : ''}</div>
  </div>`;
}

// A small list dialog: Up/Down move, Enter or a click picks, Escape closes. #18 reuses it for Alt+P.
function renderPick(box, m) {
  box.innerHTML = `<div class="sheet small" role="dialog" aria-label="${esc(m.title)}">
    <div class="sheet-h"><h2>${esc(m.title)}</h2>${m.text ? `<p>${esc(m.text)}</p>` : ''}</div>
    <div class="sheet-b pick">${m.items.map((it, i) => `<button class="pick-i ${i === m.i ? 'on' : ''}" data-act="pick" data-i="${i}"><span>${esc(it.label)}</span><span class="muted">${esc(it.sub || '')}</span></button>`).join('')}</div>
    <div class="sheet-f"><button class="btn ghost" data-act="modal-close">Cancel</button></div></div>`;
}

function choose(i) {
  const m = S.modal;
  if (m?.kind !== 'pick' || !m.items[i]) return;
  S.modal = null;
  m.items[i].pick();
}

// P, or the Add to playlist button: add the selection (else the open song) to a playlist.
function pickPlaylist() {
  const ids = S.selected.size ? [...S.selected] : detailShown() ? [D.id] : [];
  if (!ids.length) return;
  const here = currentPlaylist();
  const items = S.playlists.filter((p) => p !== here).map((p) => ({
    label: p.name, sub: plural(p.items.length, 'song'),
    pick: () => { addToPlaylist(p, ids); S.selected.clear(); render(); },
  }));
  items.push({ label: 'New playlist', sub: '', pick: () => { const p = newPlaylist(ids); S.selected.clear(); switchView(`pl:${p.id}`); render(); $('#pl-name')?.select(); } });
  S.modal = { kind: 'pick', title: 'Add to playlist', text: `${plural(ids.length, 'song')}`, items, i: 0 };
  render();
}

function renderRenameReview(box, m) {
  const on = m.rows.filter((r) => r.on && !r.problem).length;
  const notes = [
    m.same && `${plural(m.same, 'song')} already ${m.same === 1 ? 'has its' : 'have their'} name.`,
    m.noTitle && `${plural(m.noTitle, 'song')} ${m.noTitle === 1 ? 'has' : 'have'} no title, so ${m.noTitle === 1 ? 'it keeps its' : 'they keep their'} name.`,
  ].filter(Boolean).join(' ');
  box.innerHTML = `<div class="sheet">
    <div class="sheet-h"><h2>Rename files</h2>
      <p>${m.rows.length ? 'New names come from each song’s tags, as “Artist - Title”. Only the file names change: tags, playlists and tempos stay as they are.' : 'Nothing to rename.'}${notes ? ` ${esc(notes)}` : ''}</p></div>
    <div class="sheet-b">${m.rows.map((r, i) => {
      const t = S.tracks.get(r.id);
      return `<label class="rv ${r.problem ? 'off' : ''}"><input type="checkbox" data-act="rn" data-i="${i}" ${r.on ? 'checked' : ''} ${r.problem ? 'disabled' : ''}>
        <div><div class="rv-file"><s>${esc(t?.name || r.id)}</s> → <b>${esc(baseName(r.newId))}</b></div>
        ${r.problem ? `<p class="err small rv-why">Can’t be renamed: ${esc(r.problem)}</p>` : ''}</div></label>`;
    }).join('')}</div>
    <div class="sheet-f"><button class="btn ghost" data-act="modal-close">${m.rows.length ? 'Cancel' : 'Close'}</button>${m.rows.length ? `<button class="btn primary" data-act="rn-apply" ${on ? '' : 'disabled'}>Rename ${plural(on, 'file')}</button>` : ''}</div>
  </div>`;
}

// ------------------------------------------------------------------ events

function bindUI() {
  $('#toast').addEventListener('pointerenter', () => { clearTimeout(toastTimer); toastLeft = Math.max(0, toastEnd - Date.now()); });
  $('#toast').addEventListener('pointerleave', () => { if (!$('#toast').hidden) hideToastLater(toastLeft); });
  $('#grab').addEventListener('submit', (e) => {
    e.preventDefault();
    if (enqueueAll($('#url').value, { format: $('#fmt').value, whole: $('#whole').checked })) { clearBox(); render(); }
  });
  // A one-line box drops line breaks, which would glue a pasted list of links together: keep them apart.
  $('#url').addEventListener('paste', (e) => {
    const text = e.clipboardData?.getData('text/plain') || '';
    if (!/[\r\n]/.test(text.trim())) return;
    e.preventDefault();
    const u = e.target;
    u.setRangeText(text.trim().replace(/\s*[\r\n]+\s*/g, ' '), u.selectionStart, u.selectionEnd, 'end');
  });
  $('#fmt').addEventListener('change', (e) => { S.config.format = e.target.value; saveConfig(); });
  $('#whole').addEventListener('change', (e) => { S.config.wholePlaylist = e.target.checked; saveConfig(); });
  $('#filepick').addEventListener('change', (e) => { importFiles(e.target.files); e.target.value = ''; });

  document.addEventListener('click', onClick);
  // Shift- and Ctrl-clicks on rows select songs; stop them from highlighting text across rows.
  document.addEventListener('mousedown', (e) => {
    if ((e.shiftKey || e.ctrlKey || e.metaKey) && e.target.closest('tr[data-id]') && !e.target.closest('input,button,select,a')) e.preventDefault();
  });
  document.addEventListener('change', onChange);
  document.addEventListener('input', onInput);
  document.addEventListener('submit', onSubmit);
  document.addEventListener('keydown', onKey);
  document.addEventListener('keyup', (e) => { if (e.key.toLowerCase() === 'f') holdEnd(); });
  window.addEventListener('blur', holdEnd);

  const a = audio();
  for (const ev of ['play', 'pause', 'ended']) a.addEventListener(ev, () => { if (ev === 'ended') S.playing = null; schedule(); });

  // drag and drop: audio files or a YouTube link
  let depth = 0;
  const veil = $('#veil');
  window.addEventListener('dragenter', (e) => { e.preventDefault(); depth++; veil.hidden = false; });
  window.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; veil.hidden = true; } });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    depth = 0; veil.hidden = true;
    if (e.dataTransfer.files.length) return importFiles(e.dataTransfer.files);
    const text = e.dataTransfer.getData('text/uri-list') || e.dataTransfer.getData('text/plain') || '';
    if (ytLinks(text).links.length) enqueueAll(text);
  });
  window.addEventListener('resize', () => drawWave());
  bindDetailEdge();
  // coming back to Nippit: pick up anything added or removed in the folders meanwhile
  window.addEventListener('focus', () => { if (Date.now() - lastScan > 15000) scan(); });
}

function onClick(e) {
  const el = e.target.closest('[data-act],[data-view],[data-sort],tr[data-id]');
  if (S.more && !e.target.closest('#act-more')) { S.more = false; if (!el) return render(); }
  if (!el) return;
  if (el.dataset.view) {
    switchView(el.dataset.view);
    if (!looksLink($('#url').value)) clearBox(); // search text clears; a link waiting to download stays
    return render();
  }
  if (el.dataset.sort) return sortBy(el.dataset.sort);
  const act = el.dataset.act;
  const row = el.closest('tr[data-id]');
  const id = row?.dataset.id;
  const t = D && S.tracks.get(D.id);
  const job = S.jobs.find((j) => j.id === el.dataset.job);

  // Shift-click selects a range from the anchor, Ctrl-click adds or removes one song; neither touches the panel.
  // A plain click toggles its song's panel: clicking the open song's row closes it, like the ×.
  // As in Explorer, a plain click also drops the selection; then it opens the song (never closes it).
  if (!act && el.matches('tr[data-id]')) {
    if (e.shiftKey) return selectRange(id);
    if (e.ctrlKey || e.metaKey) return toggleSelect(id, false, !S.selected.has(id));
    S.lastClicked = S.cursor = id;
    if (S.selected.size) { S.selected.clear(); S.confirmTrash = false; return D?.id === id ? render() : openDetail(id); }
    return D?.id === id ? closeDetail() : openDetail(id);
  }
  switch (act) {
    case 'sel': return toggleSelect(id, e.shiftKey, e.target.checked);
    case 'sel-all': S.visible.forEach((x) => (e.target.checked ? S.selected.add(x) : S.selected.delete(x))); return render();
    case 'sel-clear': S.selected.clear(); S.confirmTrash = false; return render();
    case 'play': return togglePlay(id);
    case 'add-files': return $('#filepick').click();
    case 'rescan': return scan({ manual: true });
    case 'ai-sel': return aiTag([...S.selected]);
    case 'ai-untagged': return aiTag([...S.tracks.values()].filter((x) => !x.genre || !x.artist).map((x) => x.id));
    case 'ai-one': return aiTag([D.id]);
    case 'bpm-sel': return queueAnalysis([...S.selected], true);
    case 'trash-ask': S.confirmTrash = true; render(); return $('#act-trash-yes')?.focus();
    case 'trash-no': S.confirmTrash = false; return render();
    case 'trash-yes': return trashSelected();
    case 'undo': return undo();
    case 'pl-new': { const p = newPlaylist(); switchView(`pl:${p.id}`); render(); $('#pl-name')?.select(); return; }
    case 'pl-remove': return removeFromPlaylist([...S.selected]);
    case 'pl-pick': return pickPlaylist();
    case 'more': S.more = !S.more; render(); return S.more ? $('.menu button')?.focus() : undefined;
    case 'pick': return choose(+el.dataset.i);
    case 'pl-bpm': { const p = currentPlaylist(); const asc = !p.bpmAsc; p.bpmAsc = asc; p.items = sortTracks(p.items.map((x) => S.tracks.get(x)).filter(Boolean), 'bpm', asc ? 1 : -1).map((x) => x.id); persist(); toast(asc ? 'Slowest to fastest' : 'Fastest to slowest'); return render(); }
    case 'pl-export': return exportPlaylist(currentPlaylist());
    case 'pl-delete': S.confirmDelete = true; return render();
    case 'pl-delete-no': S.confirmDelete = false; return render();
    case 'pl-delete-yes': S.playlists = S.playlists.filter((p) => p !== currentPlaylist()); switchView('library'); persist(); return render();
    case 'job-cancel':
      // a queued job hasn't started: it just never will (runJobs only takes 'queued' ones)
      if (job?.status === 'queued') { job.status = 'cancelled'; return render(); }
      job?.cancel?.(); return;
    case 'job-retry': if (job) enqueue(job.url, { format: job.format, whole: job.whole }); return;
    case 'job-log': if (job) job.showLog = !job.showLog; return render();
    case 'jobs-clear': S.jobs = S.jobs.filter((j) => ['queued', 'downloading'].includes(j.status)); return render();
    case 'tools-install': return installTools();
    case 'tools-cancel': return cancelInstall();
    case 'tools-update': return updateTools();
    case 'tools-check': return checkTools();
    case 'quick-on': return enableQuickAdd(true);
    case 'browser-setup': return browserSetup();
    case 'browser-remove': return browserRemove();
    case 'browser-folder': return engine.openPath(S.browser.state?.dir || '').catch((err) => toast(err.message));
    case 'browser-copy': return navigator.clipboard.writeText(shown(S.browser.state?.dir || '')).then(() => toast('Folder path copied. Paste it in the Load unpacked window.'), (err) => toast(`Couldn’t copy: ${err.message}`));
    case 'quick-off': return disableQuickAdd();
    case 'dir-save': return changeFolder();
    case 'dir-pick': return pickFolder(S.config.musicDir, (p) => { S.dirDraft = p; changeFolder(); });
    case 'dir-open': return engine.openPath(S.config.musicDir).catch((err) => toast(err.message));
    case 'dl-pick': return pickFolder(downloadDir(), setDownloadDir);
    // the toggle reflects S.config.downloadDir, so it turns on only once a folder is chosen
    case 'dl-separate': e.preventDefault(); return S.config.downloadDir ? setDownloadDir('') : pickFolder(S.config.musicDir, setDownloadDir);
    case 'dl-open': return engine.openPath(downloadDir()).catch((err) => toast(err.message));
    case 'yt-move': return moveYouTube();
    case 'yt-later': S.ytMove = null; return render();
    case 'detail-close': return closeDetail();
    case 'reveal': return engine.showInFolder(abs(D.id)).catch((err) => toast(err.message));
    case 'bpm-half': return setBpm(t, t.bpm / 2, 'manual');
    case 'bpm-double': return setBpm(t, t.bpm * 2, 'manual');
    case 'bpm-again': return queueAnalysis([D.id], true);
    case 'tap': return tap();
    case 'tap-use': { const v = D.tapBpm; D.tapBpm = null; D.taps = []; return setBpm(t, v, 'tap'); }
    case 'trim-suggest': { const r = suggestTrim(D.pcm, D.rate); D.start = r.start; D.end = r.end; render(); if (r.start === 0 && r.end === D.dur) toast('No silence or noise to cut at either end.'); return; }
    case 'trim-reset': D.start = 0; D.end = D.dur; D.fadeIn = D.fadeOut = 0; return render();
    case 'trim-apply': return applyTrim();
    case 'trim-restore': return restoreOriginal();
    case 'trim-keep': return dropOriginal();
    case 'modal-close': S.modal = null; return render();
    case 'rv-apply': return applyAI();
    case 'rn-apply': return applyRename();
    case 'rename-sel': return renameSelected();
    default:
  }
}

function onChange(e) {
  const el = e.target;
  if (el.id === 'fade-in' || el.id === 'fade-out') { D[el.id === 'fade-in' ? 'fadeIn' : 'fadeOut'] = +el.value; return render(); }
  if (el.id === 'f-rename') { D.rename = el.checked; return; }
  if (el.id === 'set-fold') { S.config.fold = el.checked; saveConfig(); return render(); }
  if (el.dataset.act === 'rv') { S.modal.rows[+el.dataset.i].on = el.checked; return render(); }
  if (el.dataset.act === 'rn') { S.modal.rows[+el.dataset.i].on = el.checked; return render(); }
  if (el.dataset.act === 'rv-rename') { S.modal.rename = el.checked; S.config.aiRename = el.checked; saveConfig(); return render(); }
}

function onInput(e) {
  const el = e.target;
  if (el.id === 'url') { syncBox(); return render(); }
  if (el.id === 'pl-name') { const p = currentPlaylist(); if (p) { p.name = el.value; persist(); $('#side').innerHTML = renderSide(); } return; }
  if (el.dataset.field && D) { D.draft[el.dataset.field] = el.value; return; }
  if (el.id === 'set-dir') { S.dirDraft = el.value; const b = $('[data-act="dir-save"]'); if (b) b.disabled = !el.value.trim(); }
}

function onSubmit(e) {
  if (e.target.id !== 'tags') return;
  e.preventDefault();
  const t = S.tracks.get(D.id);
  // without ffmpeg, keep the edits in the panel and change nothing, in the file or the index
  const why = engine.toolProblem('ffmpeg');
  if (why) return toast(`Couldn’t save ${t.name}: ${why}`);
  Object.assign(t, D.draft);
  saveTags(t, { rename: D.rename }).then(() => render());
}

function onKey(e) {
  const shown = detailShown();
  const typing = /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement?.tagName || '');
  const list = !S.modal && (S.view === 'library' || S.view.startsWith('pl:'));
  const barEl = document.activeElement?.closest?.('.actions [id^="act-"], .menu button');
  if (S.modal?.kind === 'pick' && !e.ctrlKey && !e.metaKey) {
    const m = S.modal;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); m.i = Math.max(0, Math.min(m.items.length - 1, m.i + (e.key === 'ArrowDown' ? 1 : -1))); return render(); }
    if (e.key === 'Enter' && !document.activeElement?.closest('#modal button:not(.pick-i)')) { e.preventDefault(); if (!e.repeat) choose(m.i); return; }
  }
  // The playlist name saves as you type; Enter or Escape hands the keyboard back to the list.
  if (document.activeElement?.id === 'pl-name' && (e.key === 'Enter' || e.key === 'Escape')) {
    e.preventDefault();
    const p = currentPlaylist(), el = document.activeElement;
    if (p && !el.value.trim()) { p.name = 'New playlist'; persist(); }
    el.blur();
    return render();
  }
  // In the top box, Enter on a link downloads it (the form's submit). On search text, Enter (or Down)
  // keeps the results and hands the keyboard to the list, on the current row or else the first result.
  // Escape clears the box first, then leaves it.
  if (document.activeElement?.id === 'url') {
    const el = document.activeElement;
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') { e.preventDefault(); return el.select(); }
    if (e.key === 'Escape') {
      e.preventDefault();
      if (el.value) { clearBox(); return render(); }
      el.blur();
      return;
    }
    if ((e.key === 'Enter' || e.key === 'ArrowDown') && !looksLink(el.value) && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
      e.preventDefault();
      syncBox();
      el.blur();
      render();
      if (currentRow() == null && S.visible.length) { S.lastClicked = S.cursor = S.visible[0]; render(); }
      const id = currentRow();
      if (id != null) reveal(id);
      return;
    }
  }
  if (S.more && !typing) {
    const items = [...document.querySelectorAll('.menu button')];
    const i = items.indexOf(document.activeElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); items[Math.max(0, Math.min(items.length - 1, i < 0 ? 0 : i + (e.key === 'ArrowDown' ? 1 : -1)))]?.focus(); return; }
    if (e.key === 'Escape' || e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault(); S.more = false; render(); $('#act-more')?.focus();
      // Left/Right leave the menu for the neighbouring button; Escape stays on More.
      if (e.key !== 'Escape') barStep(e.key === 'ArrowRight' ? 1 : -1, $('#act-more'), e);
      return;
    }
  }
  if (e.key === 'Escape') {
    if (S.modal) { if (S.modal.phase !== 'saving') { S.modal = null; render(); } return; }
    if (typing) return;
    // One thing per press: the confirmation, the highlighted button, the selection, the panel.
    if (trashTargets().length || S.confirmDelete) { S.confirmTrash = S.confirmDelete = false; return render(); }
    if (barEl) return barEl.blur();
    if (list && S.selected.size) { S.selected.clear(); S.lastClicked = S.cursor = null; return render(); }
    if (shown) return closeDetail();
    return;
  }
  if (e.key.toLowerCase() === 'f' && !e.ctrlKey && !e.metaKey && !e.altKey && !typing) holdStart(e);
  if (typing) return;
  const ctrl = e.metaKey || e.ctrlKey;
  if (e.key === ' ' && (shown || S.playing) && !barEl) { e.preventDefault(); togglePlay(S.playing || D.id); }
  if (ctrl && e.key.toLowerCase() === 'f') { e.preventDefault(); $('#url').focus(); $('#url').select(); }
  if (!ctrl && e.key.toLowerCase() === 't' && shown) tap();
  if (ctrl && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'z' && !S.modal) { e.preventDefault(); if (!e.repeat) undo(); return; }
  if (!list) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); barEl?.blur(); return arrow(e.key === 'ArrowDown' ? 1 : -1, e.shiftKey); }
  if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') return barStep(e.key === 'ArrowRight' ? 1 : -1, barEl, e);
  if (ctrl && e.key.toLowerCase() === 'a') {
    e.preventDefault();
    S.visible.forEach((x) => S.selected.add(x));
    S.confirmTrash = false;
    return render();
  }
  if (e.key === 'Delete' || e.key === 'Backspace') {
    e.preventDefault();
    if (e.repeat || trashTargets().length) return;
    const ids = S.selected.size ? [...S.selected] : shown ? [D.id] : [];
    if (!ids.length) return;
    if (currentPlaylist()) return removeFromPlaylist(ids);
    S.confirmTrash = S.selected.size ? true : ids;
    render();
    return $('#act-trash-yes')?.focus();
  }
  if (e.key === 'Enter') {
    e.preventDefault();
    if (e.repeat) return;
    if (barEl) return barEl.click();                 // the highlighted button
    if (trashTargets().length) return trashSelected();
    // Otherwise Enter adds or removes the current song, like Ctrl-click.
    const id = currentRow();
    if (id != null) toggleSelect(id, false, !S.selected.has(id));
    return;
  }
  if (ctrl || e.altKey) return;
  if (e.key.toLowerCase() === 'r') { if (!S.scanning && !e.repeat) scan({ manual: true }); return; }
  if (e.key.toLowerCase() === 'p') { if (!e.repeat) pickPlaylist(); return; }
}

// Left/Right walk through the selection bar's buttons (or Move to trash / Cancel), without wrapping.
function barStep(step, current, e) {
  const btns = [...document.querySelectorAll('.actions [id^="act-"]:not(:disabled)')];
  if (!btns.length || (!S.selected.size && !trashTargets().length)) return;
  e.preventDefault();
  const i = current ? btns.indexOf(current) + step : step > 0 ? 0 : -1;
  if (i < 0 || i >= btns.length) return;
  btns[i].focus();
  // Arriving on More opens its menu straight away, with the first item highlighted.
  if (btns[i].id === 'act-more') { S.more = true; render(); $('.menu button')?.focus(); }
}

// ---- hold F to tag with AI: an outline fills around the button; letting go early empties it.
const HOLD_MS = 800;
let hold = null;

function holdTarget() {
  if (S.modal || !sample || !(S.view === 'library' || S.view.startsWith('pl:'))) return null;
  if (S.selected.size) return { el: $('#act-ai'), ids: () => [...S.selected] };
  if (detailShown()) return { el: $('#ai-one'), ids: () => [D.id] };
  const b = $('#act-ai-untagged');
  return b && !b.disabled ? { el: b, ids: () => [...S.tracks.values()].filter((x) => !x.genre || !x.artist).map((x) => x.id) } : null;
}

function holdStart(e) {
  e.preventDefault();
  if (e.repeat || hold?.down) return;
  const target = holdTarget();
  if (!target?.el) return;
  hold = { down: true, p: hold?.p || 0, id: target.el.id, ids: target.ids, last: performance.now() };
  requestAnimationFrame(holdTick);
}

function holdEnd() { if (hold) hold.down = false; }

function holdTick(now) {
  if (!hold) return;
  const dt = now - hold.last; hold.last = now;
  hold.p = Math.max(0, Math.min(1, hold.p + (hold.down ? dt / HOLD_MS : -dt / 200)));
  const el = document.getElementById(hold.id);
  if (el) { el.classList.toggle('hold', hold.p > 0); el.style.setProperty('--p', hold.p.toFixed(3)); }
  if (hold.p >= 1) {
    const ids = hold.ids();
    hold = null;
    el?.classList.remove('hold');
    if (ids.length) aiTag(ids, { byKey: true });
    return;
  }
  if (hold.p <= 0 && !hold.down) { hold = null; el?.classList.remove('hold'); return; }
  requestAnimationFrame(holdTick);
}

// Up/Down move to the next song and open it, like a plain click. With Shift they move the end of a
// range that starts at the anchor, so heading back towards the anchor shrinks the selection.
function arrow(step, shift) {
  const vis = S.visible;
  if (!vis.length) return;
  const at = (x) => x != null && vis.includes(x);
  if (!shift) {
    const from = currentRow() ?? [S.lastClicked].find(at);
    const i = from == null ? (step > 0 ? 0 : vis.length - 1) : vis.indexOf(from) + step;
    if (i < 0 || i >= vis.length) return;
    const id = vis[i];
    S.lastClicked = S.cursor = id;
    S.selected.clear(); S.confirmTrash = false;
    if (D?.id === id) render(); else openDetail(id, { defer: true });
    return reveal(id);
  }
  let anchor = S.selected.size && at(S.lastClicked) ? S.lastClicked : [D && detailShown() ? D.id : null, S.lastClicked].find(at);
  if (anchor == null) {
    anchor = vis[step > 0 ? 0 : vis.length - 1];
    S.lastClicked = S.cursor = anchor;
    S.selected.add(anchor); S.confirmTrash = false;
    render();
    return reveal(anchor);
  }
  const cur = S.selected.size && at(S.cursor) ? S.cursor : anchor;
  const i = vis.indexOf(cur) + step;
  if (i < 0 || i >= vis.length) return;
  const span = (x) => { const a = vis.indexOf(anchor), b = vis.indexOf(x); return vis.slice(Math.min(a, b), Math.max(a, b) + 1); };
  if (S.selected.size) span(cur).forEach((x) => S.selected.delete(x));
  span(vis[i]).forEach((x) => S.selected.add(x));
  S.lastClicked = anchor; S.cursor = vis[i]; S.confirmTrash = false;
  render();
  reveal(vis[i]);
}

// The current row, highlighted: the keyboard's place in the list (S.cursor), else the open song.
// Clicks and arrows put both on the same song; Ctrl-click and Enter after a search move only S.cursor.
// Up/Down and Enter start from it, and it stays after the panel closes, like Explorer's focus.
function currentRow() {
  const on = (x) => x != null && S.visible.includes(x);
  return [S.cursor, D && detailShown() ? D.id : null].find(on) ?? null;
}

// Scroll a row into view only if it's off screen (scroll-margin keeps it clear of the sticky header).
function reveal(id) {
  const row = [...document.querySelectorAll('tr[data-id]')].find((r) => r.dataset.id === id);
  row?.scrollIntoView({ block: 'nearest' });
}

function sortBy(key) {
  const pl = currentPlaylist();
  if (pl) {
    const asc = pl.sortKey === key ? !pl.sortAsc : true;
    Object.assign(pl, { sortKey: key, sortAsc: asc });
    pl.items = sortTracks(pl.items.map((x) => S.tracks.get(x)).filter(Boolean), key, asc ? 1 : -1).map((x) => x.id);
    persist();
  } else S.sort = { key, dir: S.sort.key === key ? -S.sort.dir : key === 'added' ? -1 : 1 };
  render();
}

// Switching views keeps each list's selection: the library and every playlist get theirs back when
// you return, minus songs that have left the library or that playlist since. Pending confirmations end.
function switchView(view) {
  if (view === S.view) return;
  if (S.selected.size) S.selByView[S.view] = { sel: [...S.selected], anchor: S.lastClicked, cursor: S.cursor };
  else delete S.selByView[S.view];
  const saved = S.selByView[view];
  S.view = view;
  const pl = currentPlaylist();
  const keep = (id) => S.tracks.has(id) && (!pl || pl.items.includes(id));
  S.selected = new Set((saved?.sel || []).filter(keep));
  S.lastClicked = keep(saved?.anchor) ? saved.anchor : null;
  S.cursor = keep(saved?.cursor) ? saved.cursor : null;
  S.confirmTrash = S.confirmDelete = false;
}

function toggleSelect(id, shift, on) {
  if (shift && S.lastClicked != null) {
    const a = S.visible.indexOf(S.lastClicked), b = S.visible.indexOf(id);
    if (a >= 0 && b >= 0) for (const x of S.visible.slice(Math.min(a, b), Math.max(a, b) + 1)) on ? S.selected.add(x) : S.selected.delete(x);
  } else on ? S.selected.add(id) : S.selected.delete(id);
  S.lastClicked = S.cursor = id;
  S.confirmTrash = false;
  render();
}

// Shift-click on a row: add every visible song from the anchor to this one. The anchor is the last
// row clicked (checkbox, row or Ctrl-click), else the open song; with neither, just this row.
// The anchor stays put, so another Shift-click from it adds a new range, as in Explorer.
function selectRange(id) {
  const anchor = [S.lastClicked, D?.id].find((x) => x != null && S.visible.includes(x));
  const a = anchor == null ? -1 : S.visible.indexOf(anchor), b = S.visible.indexOf(id);
  if (a < 0) { S.selected.add(id); S.lastClicked = id; }
  else for (const x of S.visible.slice(Math.min(a, b), Math.max(a, b) + 1)) S.selected.add(x);
  S.cursor = id;
  S.confirmTrash = false;
  render();
}

// What the trash confirmation is about: the selection, or (from Delete with nothing selected) the open song.
const trashTargets = () => (Array.isArray(S.confirmTrash) ? S.confirmTrash : S.confirmTrash ? [...S.selected] : []);

// After songs leave the list, the next song on screen (else the previous one) becomes the anchor.
function anchorAfter(ids) {
  const gone = new Set(ids);
  const idx = S.visible.map((x, i) => (gone.has(x) ? i : -1)).filter((i) => i >= 0);
  if (!idx.length) return;
  const next = S.visible.slice(Math.max(...idx) + 1).find((x) => !gone.has(x))
    ?? S.visible.slice(0, Math.min(...idx)).reverse().find((x) => !gone.has(x));
  S.lastClicked = S.cursor = next ?? null;
}

function removeFromPlaylist(ids) {
  const p = currentPlaylist();
  if (!p || !ids.length) return;
  const wasOpen = D && ids.includes(D.id);
  anchorAfter(ids);
  const places = placesOf(ids, [p]);
  p.items = p.items.filter((x) => !ids.includes(x));
  S.selected.clear();
  persist();
  holdUndo({ kind: 'playlist', view: S.view, ids, places });
  toast(`Removed ${plural(ids.length, 'song')} from ${p.name}.`, { undo: true });
  if (wasOpen && S.lastClicked) openDetail(S.lastClicked); else render();
}

// ---- undo for "Move to trash" and for removing songs from a playlist (one step, the latest).
// Trashed files first wait in .nippit/trash/<stamp>/<n>/<name> in the music folder: the desktop API
// can send a file to the Recycle Bin but not bring it back. Undo moves them back and restores their
// index entries and playlist places. They go to the Recycle Bin (engine.trash) after UNDO_MS, at the
// next trash or playlist removal, when the music folder changes, or the next time Nippit starts.
// S.undo = { kind: 'trash'|'playlist', view, ids, places: [{ pid, id, i }], hold?, items?: [{ id, track, held }] }

const UNDO_MS = 10 * 60 * 1000;
let undoTimer;

/** Every playlist place of these songs, so undo can put them back at the same positions. */
function placesOf(ids, lists = S.playlists) {
  const set = new Set(ids), out = [];
  for (const p of lists) p.items.forEach((id, i) => { if (set.has(id)) out.push({ pid: p.id, id, i }); });
  return out;
}

function holdUndo(u) {
  finishUndo();
  S.undo = u;
  clearTimeout(undoTimer);
  undoTimer = setTimeout(finishUndo, UNDO_MS);
}

/** Ends the pending undo: held files go to the Recycle Bin. */
async function finishUndo() {
  const u = S.undo;
  S.undo = null;
  clearTimeout(undoTimer);
  if (u?.hold) await binHeld(u.hold);
}

/** Sends every file in a hold folder to the Recycle Bin, then removes the folders, which are empty by then. */
async function binHeld(dir) {
  for (const e of await fs().readdir(dir).catch(() => [])) {
    const p = `${dir}/${e.name}`;
    if (e.isDirectory) await binHeld(p);
    else await engine.trash(p).catch((err) => toast(`Couldn’t move ${e.name} to the trash: ${err.message}`));
  }
  await fs().rmdir(dir).catch(() => {}); // rmdir only ever removes an empty folder
}

/** On start: files still held from the last session (the window closed before the undo ended). */
async function binLeftovers() {
  const dir = metaPath('trash');
  if (await fs().exists(dir).catch(() => false)) await binHeld(dir);
}

async function trashSelected() {
  const ids = trashTargets();
  if (!ids.length) return;
  await finishUndo();
  const wasOpen = D && ids.includes(D.id);
  anchorAfter(ids);
  S.confirmTrash = false;
  while (S.scanning) await new Promise((r) => setTimeout(r, 200)); // a scan mid-move would forget or re-add songs
  S.scanning = true;
  const hold = metaPath(`trash/${Date.now()}`);
  const places = placesOf(ids), items = [];
  const binned = [];
  for (const [n, id] of ids.entries()) {
    const track = structuredClone(S.tracks.get(id));
    const held = `${hold}/${n}/${baseName(id)}`;
    try {
      unloadAudio(id);
      try {
        await fs().mkdir(`${hold}/${n}`, { recursive: true });
        await fs().rename(abs(id), held);
        items.push({ id, track, held });
      } catch (e) {
        // can't be held (another drive, say): straight to the Recycle Bin, without undo
        await engine.trash(abs(id));
        binned.push(`${baseName(id)} (${e.message})`);
      }
      forgetTrack(id);
    } catch (e) { toast(`Couldn’t move ${baseName(id)}: ${e.message}`); }
  }
  S.scanning = false;
  await saveIndexNow().catch(() => persist());
  const n = items.length + binned.length;
  if (items.length) {
    holdUndo({ kind: 'trash', view: S.view, ids: items.map((x) => x.id), places: places.filter((x) => items.some((y) => y.id === x.id)), hold, items });
    toast(`Moved ${plural(n, 'song')} to the trash.${binned.length ? ` Nippit couldn’t keep ${binned.join(', ')} for undo, so ${binned.length === 1 ? 'it' : 'they'} went straight to the Recycle Bin.` : ''}`, { undo: true });
  } else {
    if (await fs().exists(hold).catch(() => false)) binHeld(hold);
    if (n) toast(`Moved ${plural(n, 'song')} to the Recycle Bin.`);
  }
  // If the open song went, the panel moves on to the next one, so the arrows carry on from there.
  if (wasOpen && S.tracks.has(S.lastClicked)) openDetail(S.lastClicked); else render();
}

/** Ctrl+Z or the toast's Undo: brings back the songs of the last trash or playlist removal. */
async function undo() {
  const u = S.undo;
  if (!u) return toast('Nothing to undo.');
  S.undo = null;
  clearTimeout(undoTimer);
  const back = [], failed = [];
  if (u.kind === 'trash') {
    while (S.scanning) await new Promise((r) => setTimeout(r, 200));
    S.scanning = true;
    for (const x of u.items) {
      try {
        if (await fs().exists(abs(x.id))) throw new Error('a file with that name is there now');
        await fs().mkdir(dirName(abs(x.id)), { recursive: true }).catch(() => {});
        await fs().rename(x.held, abs(x.id));
        S.tracks.set(x.id, x.track);
        back.push(x.id);
      } catch (e) { failed.push(`${baseName(x.id)} (${e.message})`); }
    }
    S.scanning = false;
    binHeld(u.hold); // what couldn't go back goes to the Recycle Bin, so it's never lost
  } else back.push(...u.ids.filter((id) => S.tracks.has(id)));
  // Playlist places go back in ascending order, so each lands where it was.
  const ok = new Set(back);
  for (const pl of u.places.filter((x) => ok.has(x.id)).sort((a, b) => a.i - b.i)) {
    const p = S.playlists.find((x) => x.id === pl.pid);
    if (p && !p.items.includes(pl.id)) p.items.splice(Math.min(pl.i, p.items.length), 0, pl.id);
  }
  await saveIndexNow().catch(() => persist());
  if (S.view !== u.view && (u.view === 'library' || S.playlists.some((p) => `pl:${p.id}` === u.view))) switchView(u.view);
  S.selected = new Set(back);
  S.confirmTrash = false;
  render();
  const first = S.visible.find((id) => ok.has(id));
  if (first != null) { S.lastClicked = S.cursor = first; render(); reveal(first); }
  const what = u.kind === 'trash' ? `Brought back ${plural(back.length, 'song')}.` : `Put ${plural(back.length, 'song')} back in the playlist.`;
  toast(failed.length ? `${back.length ? `${what} ` : ''}Couldn’t bring back ${failed.join(', ')}. ${failed.length === 1 ? 'It is' : 'They are'} in the Recycle Bin.` : what);
}

async function pickFolder(start, then) {
  S.picking = true; render();
  try {
    const p = await engine.pickFolder(start);
    if (p) await then(p);
  } catch (e) { toast(`Couldn’t open the folder chooser: ${e.message}`); }
  S.picking = false; render();
}

// '' (or the music folder itself) sends downloads back to the music folder.
async function setDownloadDir(path) {
  const dir = path && !sameDir(path, S.config.musicDir) ? path : '';
  if (path && !dir) toast('That’s your music folder, where downloads go anyway.');
  try {
    if (dir) await fs().mkdir(dir, { recursive: true });
    S.config.downloadDir = dir;
    await saveConfig();
    toast(`New downloads go to ${shown(downloadDir())}`);
    scan();
  } catch (e) { toast(`Can’t use that folder: ${e.message}`); }
  render();
}

// ---- moving old downloads out of <music folder>/YouTube (the default downloads folder before #5)
// S.ytMove: { count } offered · { busy } moving · { moved, kept: [names] } done. "Not now" stores nothing,
// so the offer comes back on the next start until YouTube/ has no audio left.

async function checkYouTubeFolder() {
  if (S.config.downloadDir) return; // a separate downloads folder: nothing to move
  const files = await engine.walk(oldYouTubeDir(), 5).catch(() => []);
  S.ytMove = files.length ? { count: files.length } : null;
  render();
}

async function moveYouTube() {
  if (S.ytMove?.busy) return;
  S.ytMove = { busy: true };
  render();
  while (S.scanning) await new Promise((r) => setTimeout(r, 200)); // a scan mid-move would see the files twice
  S.scanning = true;
  const src = oldYouTubeDir();
  let moved = 0;
  const kept = [], failed = [];
  try {
    for (const f of await engine.walk(src, 5)) {
      const name = baseName(f.path), to = `${S.config.musicDir}/${name}`;
      if (await fs().exists(to)) { kept.push(name); continue; } // never overwrite
      const oldId = idFor(f.path), newId = idFor(to);
      try {
        unloadAudio(oldId);
        await fs().rename(f.path, to);
      } catch { failed.push(name); continue; }
      if (await fs().exists(backupPath(oldId)).catch(() => false)) {
        await fs().mkdir(dirName(backupPath(newId)), { recursive: true }).catch(() => {});
        await fs().rename(backupPath(oldId), backupPath(newId)).catch(() => {});
      }
      if (S.tracks.has(oldId)) renameTrack(oldId, newId);
      moved++;
      // the index follows each file at once, so closing Nippit halfway loses nothing
      await saveIndexNow().catch(() => {});
    }
    if (!(await hasFiles(src))) await engine.trash(src).catch(() => {});
  } catch (e) { toast(`Couldn’t finish moving the songs: ${e.message}`); }
  S.scanning = false;
  S.ytMove = { moved, kept, failed };
  render();
  scan();
}

async function hasFiles(dir) {
  for (const e of await fs().readdir(dir).catch(() => [])) {
    if (!e.isDirectory || await hasFiles(`${dir}/${e.name}`)) return true;
  }
  return false;
}

function moveNotice() {
  const m = S.ytMove;
  if (!m) return '';
  if (m.count) {
    return `<div class="card set notice" role="status">
      <p>Downloads now go straight into your music folder. ${plural(m.count, 'song')} you downloaded before ${m.count === 1 ? 'is' : 'are'} still in the <b>YouTube</b> folder. Move ${m.count === 1 ? 'it' : 'them'} into your music folder too? Playlists, tags and tempos stay as they are.</p>
      <div class="row-act"><button class="btn primary" data-act="yt-move">Move ${plural(m.count, 'song')}</button><button class="btn ghost" data-act="yt-later">Not now</button></div>
    </div>`;
  }
  if (m.busy) return '<div class="card set notice" role="status"><p>Moving your songs into the music folder…</p></div>';
  const kept = m.kept.length
    ? ` ${plural(m.kept.length, 'song')} stayed in the YouTube folder because a song with the same name is already in your music folder: ${m.kept.map(esc).join(', ')}.`
    : '';
  const failed = m.failed.length ? ` ${plural(m.failed.length, 'song')} couldn’t be moved and ${m.failed.length === 1 ? 'is' : 'are'} still in the YouTube folder: ${m.failed.map(esc).join(', ')}.` : '';
  return `<div class="card set notice" role="status">
    <p>Moved ${plural(m.moved, 'song')} into your music folder.${kept}${failed}</p>
    <div class="row-act"><button class="btn ghost" data-act="yt-later">OK</button></div>
  </div>`;
}

async function changeFolder() {
  const dir = engine.expand(S.dirDraft || '');
  if (!dir) return;
  try {
    await fs().mkdir(`${dir}/.nippit`, { recursive: true });
    await finishUndo(); // held files live in the old folder's .nippit/trash
    S.config.musicDir = dir;
    S.dirDraft = null;
    await saveConfig();
    closeDetail();
    S.selected.clear();
    await loadLibrary();
    checkYouTubeFolder();
    render();
    scan();
    toast('Using the new folder');
  } catch (e) { toast(`Can’t use that folder: ${e.message}`); }
}

// ------------------------------------------------------------------ small helpers

// A message at the bottom. With undo, it has an Undo button and stays 10 seconds instead of about 4,
// with a line along its bottom edge that runs out with the time left. It never hides while the pointer
// is over it (bindUI): the timer and the line both pause, and carry on from there when it leaves.
let toastTimer, toastEnd = 0, toastLeft = 0, toastMs = 3800;
function toast(text, { undo = false } = {}) {
  const el = $('#toast');
  el.textContent = text;
  if (undo) {
    const b = document.createElement('button');
    Object.assign(b, { className: 'toast-act', textContent: 'Undo', title: 'Undo (Ctrl+Z)' });
    b.dataset.act = 'undo';
    const time = document.createElement('span');
    time.className = 'toast-time';
    time.style.animationDuration = '10000ms';
    el.append(b, time);
  }
  el.hidden = false;
  toastMs = undo ? 10000 : 3800;
  hideToastLater(toastMs);
}
function hideToastLater(ms) {
  clearTimeout(toastTimer);
  toastEnd = Date.now() + ms;
  toastTimer = setTimeout(() => { $('#toast').hidden = true; }, ms);
}

function cssColor(name) {
  const el = document.createElement('i');
  el.style.color = `var(${name})`;
  document.body.appendChild(el);
  const c = getComputedStyle(el).color;
  el.remove();
  return c;
}

async function pool(items, size, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => { while (i < items.length) await fn(items[i++]); }));
}

// The app's icon, also the browser button's (16 to 128 px): drawn on a 256 grid and scaled.
function drawIcon(size = 256) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d');
  g.scale(size / 256, size / 256);
  g.fillStyle = '#121212';
  g.beginPath(); g.roundRect(8, 8, 240, 240, 56); g.fill();
  g.strokeStyle = '#f2f1ed'; g.lineWidth = 13; g.lineJoin = 'round'; g.lineCap = 'round';
  g.beginPath(); g.moveTo(40, 146); g.lineTo(96, 146); g.lineTo(112, 104); g.lineTo(134, 182); g.lineTo(154, 116); g.lineTo(166, 146); g.lineTo(196, 146); g.stroke();
  g.fillStyle = '#ff4d36';
  g.beginPath(); g.arc(214, 146, 13, 0, Math.PI * 2); g.fill();
  return c.toDataURL('image/png');
}
