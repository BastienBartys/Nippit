// engine.js — the part of Nippit that touches your computer.
// It finds and runs yt-dlp, ffmpeg and ffprobe, and reads and writes files,
// through the Claude desktop app's `desktop` API (fs + childProcess).
// Paths are kept with forward slashes inside the app; Windows accepts them.

import { extensionFiles, hostFiles, HOST_KEYS, HOST_NAME } from './extension.js';

// How many songs of a YouTube Mix to download: about what YouTube shows when you open one.
export const MIX_SONGS = 25;
export const AUDIO_EXT = new Set(['mp3', 'm4a', 'opus', 'ogg', 'webm', 'flac', 'wav', 'aac']);
export const slash = (p) => String(p).replace(/\\/g, '/');
export const extOf = (p) => (/\.([^./]+)$/.exec(p)?.[1] || '').toLowerCase();
export const baseName = (p) => slash(p).split('/').pop();
export const dirName = (p) => { const s = slash(p); return s.slice(0, s.lastIndexOf('/')); };
export const stem = (p) => baseName(p).replace(/\.[^.]+$/, '');
export const safeName = (s) => String(s).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 150);

// "Hotline Bling (Official Video) [HD]" → "Hotline Bling"
const NOISE = /\s*[([](?:[^)\]]*?\b(?:official|lyrics?|audio|video|visuali[sz]er|hd|hq|4k|mv|m\/v|clip officiel)\b[^)\]]*)[)\]]/gi;
export function cleanTitle(title) {
  return String(title || '')
    .replace(NOISE, '')
    .replace(/\s*\|\s*.*$/, '') // "Song | Official Video"
    .replace(/\s{2,}/g, ' ')
    .trim();
}
// "DrakeVEVO" / "Drake - Topic" → "Drake"
export function cleanArtist(artist) {
  return String(artist || '').replace(/\s*-\s*Topic$/i, '').replace(/VEVO$/i, '').replace(/\s*Official$/i, '').trim();
}

export function createEngine(desktop) {
  const { fs, childProcess, os, shell } = desktop;
  const env = { platform: '', home: '', tmp: '' };
  // js: the JavaScript runtime yt-dlp uses to answer YouTube's challenges. Optional: without one,
  // YouTube refuses some downloads with "HTTP Error 403: Forbidden".
  const tools = { ytdlp: null, ffmpeg: null, ffprobe: null, js: null };
  const win = () => env.platform === 'win32';
  const native = (p) => (win() ? slash(p).replace(/\//g, '\\') : p);

  async function init() {
    env.platform = await os.platform();
    env.home = slash(await os.homedir());
    env.tmp = slash(await os.tmpdir());
  }
  const expand = (p) => slash(String(p).trim()).replace(/^~(?=\/|$)/, env.home).replace(/\/+$/, '');

  /** Run a program; never rejects. onLine gets each output line as it arrives. */
  function run(cmd, args = [], { onLine, timeout = 0, onSpawn, input } = {}) {
    return new Promise((resolve) => {
      let out = '', err = '', bufs = ['', ''], done = false, timer;
      const finish = (code, error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (onLine) bufs.forEach((b, i) => b && onLine(b, i === 1));
        resolve({ code, stdout: out, stderr: err, error });
      };
      let p;
      try { p = childProcess.spawn(cmd, args); } catch (e) { finish(-1, e); return; }
      onSpawn?.(p);
      if (input != null) p.stdin.write(input).then(() => p.stdin.end()).catch(() => {});
      const feed = (chunk, isErr) => {
        if (isErr) err = (err + chunk).slice(-100000); else out = (out + chunk).slice(-4000000);
        if (!onLine) return;
        const k = isErr ? 1 : 0;
        const lines = (bufs[k] + chunk).split(/\r\n|\n|\r/);
        bufs[k] = lines.pop();
        for (const l of lines) if (l.trim()) onLine(l, isErr);
      };
      p.stdout.on('data', (c) => feed(c, false));
      p.stderr.on('data', (c) => feed(c, true));
      p.on('error', (e) => finish(-1, e));
      p.on('close', (code) => finish(code));
      p.on('exit', (code) => setTimeout(() => finish(code), 250));
      if (timeout) timer = setTimeout(() => { p.kill('SIGKILL').catch(() => {}); finish(-2, new Error('timed out')); }, timeout);
    });
  }

  // ---------- tools

  // On Windows, Nippit installs missing tools here itself (see installWindows).
  const nippitDir = () => `${env.home}/AppData/Local/Nippit`;
  const binDir = () => `${nippitDir()}/bin`;

  function candidates(name) {
    const h = env.home;
    // where the JavaScript runtimes' own installers put them
    const own = { deno: `${h}/.deno/bin/deno`, bun: `${h}/.bun/bin/bun`, node: win() ? 'C:/Program Files/nodejs/node' : '' }[name];
    if (win()) return [name, `${h}/AppData/Local/Microsoft/WinGet/Links/${name}.exe`, `${h}/scoop/shims/${name}.exe`, `C:/ProgramData/chocolatey/bin/${name}.exe`, ...(own ? [`${own}.exe`] : []), `${binDir()}/${name}.exe`];
    if (env.platform === 'darwin') return [`/opt/homebrew/bin/${name}`, `/usr/local/bin/${name}`, name, `${h}/.local/bin/${name}`, ...(own ? [own] : [])];
    return [name, `/usr/local/bin/${name}`, `/usr/bin/${name}`, `${h}/.local/bin/${name}`, ...(own ? [own] : [])];
  }
  async function locate(name, flag) {
    for (const path of candidates(name)) {
      const r = await run(path, [flag], { timeout: 20000 });
      if (r.code === 0) {
        const first = (r.stdout || r.stderr).split('\n')[0].trim();
        return { path, version: /version\s+(\S+)/.exec(first)?.[1] || first };
      }
    }
    return null;
  }
  async function detect() {
    const [y, f, p, js] = await Promise.all([locate('yt-dlp', '--version'), locate('ffmpeg', '-version'), locate('ffprobe', '-version'), locateJs()]);
    tools.ytdlp = y; tools.ffmpeg = f; tools.ffprobe = p; tools.js = js;
    detected = true;
    return tools;
  }
  // yt-dlp only looks for Deno on PATH by itself; Nippit also finds Node and Bun, and their usual folders.
  async function locateJs() {
    const found = await Promise.all(['deno', 'node', 'bun'].map((name) => locate(name, '--version').then((t) => t && { ...t, name })));
    const t = found.find(Boolean);
    return t && { ...t, version: `${t.name} ${t.version.replace(/^(deno\s+|v)/, '').split(/\s/)[0]}` };
  }
  // "--js-runtimes node:C:\Program Files\nodejs\node.exe" (yt-dlp splits at the first colon)
  const jsArgs = () => (tools.js ? ['--js-runtimes', /[\\/]/.test(tools.js.path) ? `${tools.js.name}:${native(tools.js.path)}` : tools.js.name] : []);
  let detected = false;
  /** True once the first tools check has finished (until then, a missing tool may still turn up). */
  const checked = () => detected;
  const ready = () => !!(tools.ytdlp && tools.ffmpeg && tools.ffprobe);
  /** Why a tool can't be used right now, in words for the person, or '' if it can. */
  function toolProblem(name) {
    if (tools[name]) return '';
    if (!detected) return `Nippit is still looking for ${name}. Try again in a moment.`;
    return `${name} isn’t installed. Install it in Settings → Install missing tools.`;
  }
  /** The tool's path, or an Error that says plainly why it can't run. */
  function need(name) {
    const why = toolProblem(name);
    if (why) throw Object.assign(new Error(why), { missingTool: name });
    return tools[name].path;
  }

  async function findBrew() {
    for (const b of ['/opt/homebrew/bin/brew', '/usr/local/bin/brew']) if (await fs.exists(b)) return b;
    return null;
  }

  /**
   * Installs whatever is missing. Returns { promise, cancel }; cancel is null where
   * the install can't be stopped (Homebrew). The promise resolves
   * { ok, message?, tool?, stalled?, cancelled? }.
   * hooks: line(text) · progress({ tool, phase: 'download'|'verify'|'unpack', got, total })
   */
  function install(hooks = {}) {
    if (win()) {
      const task = { proc: null, cancelled: false };
      const promise = installWindows(task, hooks).then(async (r) => { await detect(); return { ...r, ok: r.ok && ready() }; });
      return { promise, cancel: () => { task.cancelled = true; task.proc?.kill('SIGTERM').catch(() => {}); } };
    }
    const promise = (async () => {
      if (env.platform === 'darwin') {
        const brew = await findBrew();
        if (!brew) return { ok: false, message: 'Homebrew is needed to install yt-dlp and ffmpeg on a Mac. Install it from https://brew.sh, then press "Install missing tools" again.' };
        const pkgs = [!tools.ytdlp && 'yt-dlp', !(tools.ffmpeg && tools.ffprobe) && 'ffmpeg'].filter(Boolean);
        if (pkgs.length) await run(brew, ['install', ...pkgs], { onLine: hooks.line });
      } else {
        return { ok: false, message: 'On Linux, install them with your package manager, for example: sudo apt install ffmpeg && pipx install yt-dlp' };
      }
      await detect();
      return { ok: ready() };
    })();
    return { promise, cancel: null };
  }

  // Windows: download straight from the official GitHub releases with the curl.exe that
  // ships with Windows. winget isn't used: its downloads go through Delivery Optimization,
  // which can stall forever (issue #1). Nothing here changes winget or system settings.
  const STALL_SECONDS = 60;
  const winSources = (arm) => ({
    ytdlp: {
      name: 'yt-dlp',
      asset: arm ? 'yt-dlp_arm64.exe' : 'yt-dlp.exe',
      base: 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/',
      sums: 'SHA2-256SUMS',
    },
    ffmpeg: {
      name: 'ffmpeg',
      // the builds yt-dlp recommends; the zip holds <asset name>/bin/ffmpeg.exe and ffprobe.exe
      asset: `ffmpeg-master-latest-${arm ? 'winarm64' : 'win64'}-gpl.zip`,
      base: 'https://github.com/yt-dlp/FFmpeg-Builds/releases/download/latest/',
      sums: 'checksums.sha256',
    },
  });
  // Prefer Windows' own curl, tar and certutil: Git's tar, if first on PATH, can't read zips.
  async function sysExe(name) {
    const p = `C:/Windows/System32/${name}.exe`;
    return (await fs.exists(p).catch(() => false)) ? p : `${name}.exe`;
  }
  class InstallError extends Error {
    constructor(message, extra = {}) { super(message); Object.assign(this, extra); }
  }
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  // A killed process can hold its file for a moment after it exits.
  async function removeDir(dir) {
    for (let i = 0; i < 6; i++) {
      try { await fs.rm(dir, { recursive: true, force: true }); return true; } catch { await pause(500); }
    }
    return false;
  }
  const UNITS = { k: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 };
  const bytesOf = (s) => { const m = /^([\d.]+)([kMGT]?)$/.exec(s); return m ? parseFloat(m[1]) * (UNITS[m[2]] || 1) : 0; };

  /** Downloads url to dest with curl. Rejects with an InstallError naming the tool. */
  async function fetchTo(url, dest, tool, task, hooks, { quiet = false } = {}) {
    if (task.cancelled) throw new InstallError('Install cancelled.', { cancelled: true });
    const curl = await sysExe('curl');
    const args = [
      '--location', '--fail', '--show-error',
      '--proto', '=https', '--proto-redir', '=https',
      '--connect-timeout', '30',
      // curl gives up by itself if less than 1 byte a second arrives for 60 seconds
      '--speed-limit', '1', '--speed-time', String(STALL_SECONDS),
      '--output', native(dest), url,
    ];
    let got = 0, total = 0, last = Date.now(), stalled = false, curlError = '';
    const onLine = (line) => {
      // progress meter: "  12  197M   12 23.6M    0     0  10.2M      0  0:00:19 ..."
      const m = /^\s*\d+\s+([\d.]+[kMGT]?)\s+\d+\s+([\d.]+[kMGT]?)\s/.exec(line);
      if (m) {
        const g = bytesOf(m[2]);
        if (g !== got) { got = g; last = Date.now(); }
        total = bytesOf(m[1]);
        if (!quiet) hooks.progress?.({ tool, phase: 'download', got, total });
      }
      // the error can arrive on the same line as the last progress update
      const e = /curl: \(\d+\)\s*(.*)$/.exec(line);
      if (e) curlError = e[1].trim();
    };
    // backstop in case curl itself hangs without timing out
    const watch = setInterval(() => {
      if (Date.now() - last > (STALL_SECONDS + 5) * 1000) { stalled = true; task.proc?.kill('SIGTERM').catch(() => {}); }
    }, 2000);
    if (!quiet) hooks.progress?.({ tool, phase: 'download', got: 0, total: 0 });
    hooks.line?.(`Downloading ${url}`);
    const r = await run(curl, args, { onLine, onSpawn: (p) => { task.proc = p; } });
    clearInterval(watch);
    task.proc = null;
    if (task.cancelled) throw new InstallError('Install cancelled.', { cancelled: true });
    if (r.code === 0) return;
    if (r.code === -1 && !curlError) throw new InstallError(`Nippit downloads ${tool} with curl.exe, which comes with Windows 10 and 11, but couldn’t run it (${r.error?.message || 'not found'}).`, { tool });
    // 28 is curl's timeout: --speed-limit/--speed-time, unless it never connected
    if (stalled || /too slow/i.test(curlError) || (r.code === 28 && !/connect|resolv/i.test(curlError))) {
      throw new InstallError(`The ${tool} download stalled: no data arrived for ${STALL_SECONDS} seconds. Check your internet connection, then try again.`, { tool, stalled: true });
    }
    const reason = (curlError || `curl stopped with code ${r.code}`).replace(/\.$/, '');
    throw new InstallError(`The ${tool} download failed: ${reason}. Check your internet connection, then try again.`, { tool });
  }

  /** SHA-256 of a file, through certutil so a 200 MB zip never passes through the page. */
  async function sha256(path) {
    const r = await run(await sysExe('certutil'), ['-hashfile', native(path), 'SHA256'], { timeout: 120000 });
    // certutil prints the hex on its own line; older versions space the bytes out
    const line = r.stdout.split(/\r?\n/).map((l) => l.replace(/\s+/g, '')).find((l) => /^[0-9a-f]{64}$/i.test(l));
    return r.code === 0 && line ? line.toLowerCase() : null;
  }
  async function verify(file, sumsFile, asset, tool, task, hooks) {
    hooks.progress?.({ tool, phase: 'verify' });
    const sums = await fs.readFile(sumsFile, 'utf8').catch(() => '');
    const want = sums.split(/\r?\n/).map((l) => /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(l.trim())).find((m) => m && m[2] === asset)?.[1]?.toLowerCase();
    if (!want) throw new InstallError(`Couldn’t check the ${tool} download: its checksum isn’t listed on GitHub. Try again in a few minutes.`, { tool });
    const have = await sha256(file);
    if (!have) throw new InstallError(`Couldn’t check the ${tool} download: Windows’ certutil didn’t give a checksum. Try again.`, { tool });
    if (task.cancelled) throw new InstallError('Install cancelled.', { cancelled: true });
    if (have !== want) throw new InstallError(`The ${tool} download was damaged: its checksum doesn’t match the one GitHub publishes. Try again.`, { tool });
    hooks.line?.(`${asset}: checksum OK`);
  }
  async function place(from, name, tool) {
    const to = `${binDir()}/${name}`;
    try {
      await fs.rm(to, { force: true });
      await fs.rename(from, to);
    } catch (e) {
      throw new InstallError(`Couldn’t save ${name} to ${native(binDir())}: ${e.message}. If ${tool} is running, close it and try again.`, { tool });
    }
  }

  async function installWindows(task, hooks) {
    const work = `${nippitDir()}/download`;
    const arch = await os.arch().catch(() => 'x64');
    const src = winSources(arch === 'arm64');
    try {
      // leftovers from a cancelled or interrupted install
      await removeDir(work);
      await fs.mkdir(work, { recursive: true });
      await fs.mkdir(binDir(), { recursive: true });
      if (!tools.ytdlp) {
        const s = src.ytdlp, file = `${work}/yt-dlp.exe`, sums = `${work}/yt-dlp.sums`;
        await fetchTo(s.base + s.sums, sums, s.name, task, hooks, { quiet: true });
        await fetchTo(s.base + s.asset, file, s.name, task, hooks);
        await verify(file, sums, s.asset, s.name, task, hooks);
        await place(file, 'yt-dlp.exe', s.name);
        hooks.line?.(`yt-dlp saved to ${native(binDir())}`);
        tools.ytdlp = await locate('yt-dlp', '--version'); // shows Ready while ffmpeg downloads
      }
      if (!tools.ffmpeg || !tools.ffprobe) {
        const s = src.ffmpeg, zip = `${work}/ffmpeg.zip`, sums = `${work}/ffmpeg.sums`, out = `${work}/ffmpeg`;
        await fetchTo(s.base + s.sums, sums, s.name, task, hooks, { quiet: true });
        await fetchTo(s.base + s.asset, zip, s.name, task, hooks);
        await verify(zip, sums, s.asset, s.name, task, hooks);
        if (task.cancelled) throw new InstallError('Install cancelled.', { cancelled: true });
        hooks.progress?.({ tool: s.name, phase: 'unpack' });
        await fs.mkdir(out, { recursive: true });
        const folder = s.asset.replace(/\.zip$/, '');
        // Windows' tar.exe (bsdtar) reads zip files
        const r = await run(await sysExe('tar'), ['-xf', native(zip), '-C', native(out), `${folder}/bin/ffmpeg.exe`, `${folder}/bin/ffprobe.exe`], { onSpawn: (p) => { task.proc = p; }, timeout: 300000 });
        task.proc = null;
        if (task.cancelled) throw new InstallError('Install cancelled.', { cancelled: true });
        if (r.code !== 0) throw new InstallError(`Couldn’t unpack ffmpeg: ${(r.stderr.trim().split(/\r?\n/).pop() || `tar stopped with code ${r.code}`).replace(/\.$/, '')}. Try again.`, { tool: 'ffmpeg' });
        await place(`${out}/${folder}/bin/ffmpeg.exe`, 'ffmpeg.exe', 'ffmpeg');
        await place(`${out}/${folder}/bin/ffprobe.exe`, 'ffprobe.exe', 'ffmpeg');
        hooks.line?.(`ffmpeg and ffprobe saved to ${native(binDir())}`);
      }
      return { ok: true };
    } catch (e) {
      if (!(e instanceof InstallError)) e = new InstallError(`Couldn’t install the tools: ${e.message}`);
      hooks.line?.(e.message);
      return { ok: false, message: e.message, tool: e.tool, stalled: !!e.stalled, cancelled: !!e.cancelled };
    } finally {
      task.proc = null;
      await removeDir(work);
    }
  }

  /** yt-dlp breaks when YouTube changes things; keep it current. */
  async function updateYtdlp(onLine) {
    if (!tools.ytdlp) return null;
    const r = await run(tools.ytdlp.path, ['-U'], { onLine, timeout: 180000 });
    const text = r.stdout + r.stderr;
    if (r.code !== 0 && /brew/i.test(text)) { const brew = await findBrew(); if (brew) await run(brew, ['upgrade', 'yt-dlp'], { onLine, timeout: 300000 }); }
    else if (r.code !== 0 && /winget/i.test(text)) await run('winget', ['upgrade', '--id', 'yt-dlp.yt-dlp', '-e', '--accept-source-agreements', '--accept-package-agreements'], { onLine, timeout: 300000 });
    await detect();
    return tools.ytdlp?.version;
  }

  // ---------- download

  /**
   * Reads a playlist's name and song count before downloading it, without walking an endless
   * YouTube Mix. Returns { promise, cancel }; the promise resolves null when the link has no
   * list, or { id, title, count, mix, url, guessed }:
   *  - count: the number of songs, or null when yt-dlp reports none (a Mix) or couldn't read it
   *  - mix: true for a Mix, which never ends; download only the first MIX_SONGS of it
   *  - url: the link to download (the playlist's own page when that's where the count came from)
   *  - guessed: both reads failed, so mix was decided from the list id
   * How yt-dlp reports each list type (checked with yt-dlp 2026.12.06):
   *  - PL…, OLAK5uy_… (albums), RDCLAK5uy_… (YouTube Music): playlist?list=<id> gives a count.
   *    RDCLAK5uy_ as a watch link gives no count, so the playlist page is read first.
   *  - Mixes (RD<video id>, RDAMVM…, RDMM…): playlist?list=<id> fails ("This playlist type is
   *    unviewable"); the watch link gives a "Mix - …" title and no count.
   */
  function readPlaylist(url) {
    let id = '';
    try { id = new URL(url).searchParams.get('list') || ''; } catch {}
    const task = { proc: null, cancelled: false };
    const cancel = () => { task.cancelled = true; task.proc?.kill('SIGTERM').catch(() => {}); };
    if (!id || !tools.ytdlp) return { promise: Promise.resolve(null), cancel };
    const page = `https://www.youtube.com/playlist?list=${encodeURIComponent(id)}`;
    const deadline = Date.now() + 20000;
    // One flat read, at most 26 entries, its result written to a UTF-8 file (stdout loses non-ASCII on Windows).
    const read = async (link, ms) => {
      ms = Math.min(ms, deadline - Date.now());
      if (task.cancelled || ms < 1000) return null;
      const file = `${env.tmp}/nippit-pl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}.txt`;
      await run(tools.ytdlp.path, [
        ...jsArgs(), '--flat-playlist', '--yes-playlist', '--playlist-items', ':26', '--simulate', '--quiet', '--no-warnings',
        '--encoding', 'utf-8', '--print-to-file', 'playlist:%(playlist_count)s\t%(title)s', file, link,
      ], { timeout: ms, onSpawn: (p) => { task.proc = p; } });
      task.proc = null;
      const text = await fs.readFile(file, 'utf8').catch(() => '');
      fs.rm(file, { force: true }).catch(() => {});
      const line = text.split(/\r?\n/).filter(Boolean).pop();
      if (!line) return null;
      const [count, ...title] = line.split('\t');
      return { count: /^\d+$/.test(count) && +count > 0 ? +count : null, title: title.join('\t').trim() };
    };
    const rdMix = /^RD/.test(id) && !/^RDCLAK/.test(id);
    const promise = (async () => {
      const a = await read(page, 12000);
      if (a?.count) return { id, title: a.title, count: a.count, mix: false, url: page, guessed: false };
      const b = await read(url, 20000);
      if (task.cancelled) return null;
      if (b?.count) return { id, title: b.title, count: b.count, mix: false, url, guessed: false };
      // no count: a Mix, unless it's a YouTube Music playlist whose page didn't answer in time
      if (b) return /^RDCLAK/.test(id) ? { id, title: b.title, count: null, mix: false, url: page, guessed: false }
        : { id, title: b.title, count: null, mix: true, url, guessed: false };
      return { id, title: '', count: null, mix: rdMix, url, guessed: true };
    })();
    return { promise, cancel, cancelled: () => task.cancelled };
  }

  /**
   * Download audio from a YouTube video or playlist into outDir. limit > 0 keeps only the
   * first `limit` songs of a playlist (for Mixes).
   * hooks: progress(pct, title) · item(i, n) · phase(text) · file(path) · line(text)
   */
  function download(url, { format = 'm4a', playlist = false, outDir, limit = 0 }, hooks = {}) {
    const ffdir = /[\\/]/.test(tools.ffmpeg?.path || '') ? dirName(tools.ffmpeg.path) : null;
    const fmt = {
      m4a: ['-f', 'bestaudio[ext=m4a]/bestaudio', '--audio-format', 'm4a'], // YouTube's own AAC: no re-encode
      opus: ['-f', 'bestaudio', '--audio-format', 'opus'],
      mp3: ['-f', 'bestaudio', '--audio-format', 'mp3', '--audio-quality', '0'],
    }[format] || [];
    const listFile = `${env.tmp}/nippit-dl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}.tsv`;
    const pathFor = async (id) => {
      const text = await fs.readFile(listFile, 'utf8').catch(() => '');
      const line = text.split(/\r?\n/).reverse().find((l) => l.startsWith(`${id}\t`));
      return line ? slash(line.slice(id.length + 1).trim()) : null;
    };
    const args = [
      '--newline', '--progress', '--no-mtime', '--windows-filenames',
      '-x', ...fmt,
      '--embed-metadata', '--embed-thumbnail', '--convert-thumbnails', 'jpg',
      // square, centred cover art instead of a 16:9 video frame
      '--ppa', `ThumbnailsConvertor+ffmpeg_o:-c:v mjpeg -vf crop="'if(gt(ih,iw),iw,ih)':'if(gt(iw,ih),ih,iw)'"`,
      // "Artist - Title" in the video title becomes real artist and title tags
      '--parse-metadata', 'title:(?P<artist>.+?) - (?P<title>.+)',
      '-o', `${outDir}/%(artist,uploader)s - %(title)s.%(ext)s`,
      '--progress-template', 'download:NIPPIT|%(progress.downloaded_bytes)s|%(progress.total_bytes,progress.total_bytes_estimate)s|%(info.title)s',
      // Windows pipes yt-dlp's output through the console code page, which drops characters
      // like ⧸ ｜ or Hangul from printed paths. So stdout only announces the video id, and the
      // exact path is read from a UTF-8 file yt-dlp writes itself.
      '--encoding', 'utf-8',
      '--print', 'after_move:NIPPITFILE|%(id)s',
      '--print-to-file', 'after_move:%(id)s\t%(filepath)s', listFile,
      playlist ? '--yes-playlist' : '--no-playlist',
      ...(playlist && limit ? ['--playlist-items', `:${limit}`] : []), // a Mix: only the first songs
      // 2 to 5 seconds between a playlist's songs: back-to-back requests get more HTTP 403s from YouTube
      ...(playlist ? ['--sleep-interval', '2', '--max-sleep-interval', '5'] : []),
      ...(ffdir ? ['--ffmpeg-location', ffdir] : []),
      ...jsArgs(),
      url,
    ];
    let proc = null, cancelled = false, lastError = '';
    const onLine = (raw) => {
      const line = raw.replace(/\x1b\[[0-9;]*m/g, '');
      hooks.line?.(line);
      let m;
      if ((m = /^NIPPIT\|(\S*)\|(\S*)\|(.*)$/.exec(line))) {
        const got = parseFloat(m[1]), total = parseFloat(m[2]);
        hooks.progress?.(total > 0 ? Math.min(100, (got / total) * 100) : null, m[3]);
      } else if ((m = /^NIPPITFILE\|(.+)$/.exec(line))) {
        const id = m[1].trim();
        // give yt-dlp a moment to flush the line to the file
        const tryRead = (left) => pathFor(id).then((p) => (p ? hooks.file?.(p) : left ? setTimeout(() => tryRead(left - 1), 300) : null));
        tryRead(5);
      }
      else if ((m = /Downloading item (\d+) of (\d+)/.exec(line))) hooks.item?.(+m[1], +m[2]);
      else if (/^\[download\] Sleeping /.test(line)) hooks.phase?.('Waiting for YouTube'); // our pause, or one YouTube asks for
      else if ((m = /^\[(ExtractAudio|EmbedThumbnail|Metadata|ThumbnailsConvertor|FixupM4a|MoveFiles)\]/.exec(line))) hooks.phase?.(m[1] === 'ExtractAudio' ? 'Converting' : 'Tagging');
      else if (/^ERROR:/.test(line)) lastError = line.replace(/^ERROR:\s*/, '');
    };
    const promise = run(tools.ytdlp.path, args, { onLine, onSpawn: (p) => { proc = p; } }).then((r) => {
      setTimeout(() => fs.rm(listFile, { force: true }).catch(() => {}), 5000);
      return { ...r, cancelled, lastError };
    });
    return { promise, cancel: () => { cancelled = true; proc?.kill('SIGTERM').catch(() => {}); } };
  }

  // ---------- reading and writing audio files

  async function probe(path) {
    const r = await run(need('ffprobe'), ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', path], { timeout: 30000 });
    if (r.code !== 0) throw new Error(`ffprobe could not read ${baseName(path)}`);
    const j = JSON.parse(r.stdout);
    const streams = j.streams || [];
    const audio = streams.find((s) => s.codec_type === 'audio') || {};
    const tags = {};
    for (const src of [audio.tags, j.format?.tags]) for (const [k, v] of Object.entries(src || {})) if (!(k.toLowerCase() in tags)) tags[k.toLowerCase()] = String(v);
    const bpm = parseFloat(tags.tbpm || tags.bpm);
    return {
      duration: parseFloat(j.format?.duration) || parseFloat(audio.duration) || 0,
      codec: audio.codec_name || '',
      bitrate: Math.round((parseFloat(j.format?.bit_rate) || 0) / 1000),
      hasCover: streams.some((s) => s.disposition?.attached_pic),
      title: tags.title || '',
      artist: tags.artist || tags.album_artist || '',
      album: tags.album || '',
      year: (tags.date || tags.year || '').slice(0, 4),
      genre: tags.genre || '',
      style: tags.style || '',
      mood: tags.mood || '',
      bpm: bpm > 0 ? bpm : null,
    };
  }

  const tmpBeside = (path) => `${dirName(path)}/.nippit-tmp-${Date.now().toString(36)}.${extOf(path)}`;
  async function replaceWith(tmp, path) {
    try { await fs.rename(tmp, path); }
    catch (e) { await fs.rm(tmp, { force: true }).catch(() => {}); throw e; }
  }

  /** Writes tags in place (audio is copied, never re-encoded). */
  async function writeTags(path, t) {
    const ext = extOf(path);
    const tmp = tmpBeside(path);
    const args = ['-v', 'error', '-y', '-i', path, '-map', '0', '-c', 'copy', '-map_metadata', '0'];
    const md = (k, v) => args.push('-metadata', `${k}=${v ?? ''}`);
    md('title', t.title); md('artist', t.artist); md('album', t.album); md('date', t.year); md('genre', t.genre);
    const bpm = t.bpm ? String(Math.round(t.bpm)) : '';
    if (ext === 'mp3') { args.push('-id3v2_version', '3'); md('TBPM', bpm); md('mood', t.mood); md('style', t.style); }
    else if (['flac', 'ogg', 'opus', 'webm'].includes(ext)) { md('BPM', bpm); md('MOOD', t.mood); md('STYLE', t.style); }
    // m4a has no standard slot for BPM/mood that ffmpeg writes; Nippit keeps those in its library index.
    args.push(tmp);
    const r = await run(need('ffmpeg'), args, { timeout: 120000 });
    if (r.code !== 0) { await fs.rm(tmp, { force: true }).catch(() => {}); throw new Error(r.stderr.trim().split('\n').pop() || 'ffmpeg failed'); }
    await replaceWith(tmp, path);
  }

  const ENCODER = {
    mp3: ['-c:a', 'libmp3lame', '-q:a', '0'],
    m4a: ['-c:a', 'aac', '-b:a', '256k'],
    aac: ['-c:a', 'aac', '-b:a', '256k'],
    opus: ['-c:a', 'libopus', '-b:a', '160k'],
    ogg: ['-c:a', 'libopus', '-b:a', '160k'],
    webm: ['-c:a', 'libopus', '-b:a', '160k'],
    flac: ['-c:a', 'flac'],
    wav: ['-c:a', 'pcm_s16le'],
  };

  /**
   * Cut a file to [start, end] seconds. Without fades the audio is copied (no quality loss);
   * fades need a re-encode. The untouched original is copied to `backup` first.
   */
  async function trim(path, start, end, { fadeIn = 0, fadeOut = 0, backup } = {}) {
    const ffmpeg = need('ffmpeg'); // before the backup: nothing on disk changes without ffmpeg
    if (backup && !(await fs.exists(backup))) {
      await fs.mkdir(dirName(backup), { recursive: true });
      await fs.copyFile(path, backup);
    }
    const ext = extOf(path);
    const len = Math.max(0.5, end - start);
    const tmp = tmpBeside(path);
    const args = ['-v', 'error', '-y', '-ss', start.toFixed(3), '-t', len.toFixed(3), '-i', path, '-map', '0:a', '-map', '0:v?', '-map_metadata', '0', '-c:v', 'copy'];
    if (fadeIn || fadeOut) {
      const f = [];
      if (fadeIn) f.push(`afade=t=in:st=0:d=${fadeIn}`);
      if (fadeOut) f.push(`afade=t=out:st=${Math.max(0, len - fadeOut).toFixed(3)}:d=${fadeOut}`);
      args.push('-af', f.join(','), ...(ENCODER[ext] || ['-c:a', 'aac']));
    } else args.push('-c:a', 'copy');
    args.push(tmp);
    const r = await run(ffmpeg, args, { timeout: 300000 });
    if (r.code !== 0) { await fs.rm(tmp, { force: true }).catch(() => {}); throw new Error(r.stderr.trim().split('\n').pop() || 'ffmpeg failed'); }
    await replaceWith(tmp, path);
  }

  /** Mono 16-bit PCM decoded by ffmpeg, returned as Float32Array. */
  async function decodePCM(path, rate, start = 0, dur = 0) {
    const tmp = `${env.tmp}/nippit-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}.pcm`;
    const args = ['-v', 'error', '-y'];
    if (start) args.push('-ss', String(start));
    if (dur) args.push('-t', String(dur));
    args.push('-i', path, '-vn', '-ac', '1', '-ar', String(rate), '-f', 's16le', tmp);
    const r = await run(need('ffmpeg'), args, { timeout: 300000 });
    if (r.code !== 0) throw new Error(r.stderr.trim().split('\n').pop() || 'ffmpeg could not decode the file');
    const bytes = await fs.readFile(tmp);
    fs.rm(tmp, { force: true }).catch(() => {});
    const n = bytes.byteLength >> 1;
    const view = new DataView(bytes.buffer, bytes.byteOffset, n * 2);
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = view.getInt16(i * 2, true) / 32768;
    return out;
  }

  /** The embedded cover as JPEG bytes, or null. */
  async function extractCover(path) {
    if (toolProblem('ffmpeg')) return null;
    const tmp = `${env.tmp}/nippit-cover-${Date.now().toString(36)}.jpg`;
    const r = await run(tools.ffmpeg.path, ['-v', 'error', '-y', '-i', path, '-map', '0:v:0', '-frames:v', '1', '-vf', 'scale=600:600:force_original_aspect_ratio=decrease', tmp], { timeout: 30000 });
    if (r.code !== 0) return null;
    const bytes = await fs.readFile(tmp).catch(() => null);
    fs.rm(tmp, { force: true }).catch(() => {});
    return bytes;
  }

  // ---------- files and system

  /** Every file under dir (skips folders starting with "."), up to `depth` levels. */
  async function walk(dir, depth = 5) {
    const out = [];
    const visit = async (d, level) => {
      let entries;
      try { entries = await fs.readdir(d); } catch { return; }
      for (const e of entries) {
        if (e.name.startsWith('.')) continue;
        const p = `${d}/${e.name}`;
        if (e.isDirectory && level < depth) await visit(p, level + 1);
        else if (e.isFile && AUDIO_EXT.has(extOf(e.name))) {
          try { const s = await fs.stat(p); out.push({ path: p, size: s.size, mtimeMs: s.mtimeMs }); } catch {}
        }
      }
    };
    await visit(dir, 0);
    return out;
  }

  async function readClipboard() {
    const cmd = win() ? ['powershell', ['-NoProfile', '-Command', 'Get-Clipboard']]
      : env.platform === 'darwin' ? ['pbpaste', []]
      : ['sh', ['-c', 'wl-paste 2>/dev/null || xclip -o -selection clipboard']];
    const r = await run(cmd[0], cmd[1], { timeout: 5000 });
    return (r.stdout || '').trim();
  }

  /** Opens the system's folder chooser. Resolves the chosen folder, or null if cancelled. */
  async function pickFolder(start = '') {
    let r;
    if (win()) {
      const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
      const script = [
        '[Console]::OutputEncoding = [Text.Encoding]::UTF8', // keep ⧸, accents, Hangul intact
        'Add-Type -AssemblyName System.Windows.Forms',
        '$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false }',
        '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
        `$d.Description = ${q('Choose a folder for Nippit')}`,
        '$d.ShowNewFolderButton = $true',
        `$d.SelectedPath = ${q(native(start))}`,
        "if ($d.ShowDialog($owner) -eq 'OK') { $d.SelectedPath }",
      ].join('; ');
      // -EncodedCommand takes UTF-16LE base64, which avoids every quoting problem
      let bin = '';
      for (let i = 0; i < script.length; i++) { const c = script.charCodeAt(i); bin += String.fromCharCode(c & 255, c >> 8); }
      r = await run('powershell', ['-NoProfile', '-STA', '-EncodedCommand', btoa(bin)]);
    } else if (env.platform === 'darwin') {
      const from = start && (await fs.exists(start)) ? ` default location (POSIX file "${start.replace(/"/g, '\\"')}")` : '';
      r = await run('osascript', ['-e', `POSIX path of (choose folder with prompt "Choose a folder for Nippit"${from})`]);
    } else {
      r = await run('zenity', ['--file-selection', '--directory', '--title=Choose a folder for Nippit', ...(start ? [`--filename=${start}/`] : [])]);
    }
    const picked = (r.stdout || '').trim().split(/\r?\n/).pop();
    return r.code === 0 && picked ? expand(picked) : null;
  }

  // ---------- browser button (#12): the extension and its native messaging host, see extension.js

  const browserDir = () => `${nippitDir()}/browser`;
  const inboxPath = () => `${env.home}/.nippit/inbox.jsonl`;
  const regExe = () => sysExe('reg');

  /** Writes the extension and host, registers the host for Chrome, Edge and Brave, then tests it.
   *  Resolves { dir (the folder to load in the browser), replaced (it was set up before), test }. */
  async function browserSetup(icons) {
    if (!win()) throw new Error('The browser button works on Windows only for now.');
    const root = browserDir(), ext = `${root}/extension`, host = `${root}/host`;
    const replaced = await fs.exists(`${ext}/manifest.json`).catch(() => false);
    const files = [
      ...Object.entries(extensionFiles(icons)).map(([k, v]) => [`${ext}/${k}`, v]),
      ...Object.entries(hostFiles({ dir: native(host), inbox: native(inboxPath()), log: native(`${env.home}/.nippit/inbox.log`) })).map(([k, v]) => [`${host}/${k}`, v]),
    ];
    for (const [path, v] of files) {
      await fs.mkdir(dirName(path), { recursive: true });
      if (typeof v === 'string') await fs.writeFile(path, v, 'utf8'); else await fs.writeFile(path, v.base64, 'base64');
    }
    const manifest = native(`${host}/${HOST_NAME}.json`);
    for (const [name, key] of Object.entries(HOST_KEYS)) {
      const r = await run(await regExe(), ['add', key, '/ve', '/t', 'REG_SZ', '/d', manifest, '/f'], { timeout: 20000 });
      if (r.code !== 0) throw new Error(`Windows didn't let Nippit register the button for ${name}: ${(r.stderr || r.stdout).trim() || `reg exited with ${r.code}`}.`);
    }
    return { dir: ext, replaced, test: await browserTest() };
  }

  /** Starts the host the way the browser does, with a test request. Resolves '' when it answers, or what went wrong. */
  async function browserTest() {
    const msg = JSON.stringify({ test: true }); // ASCII and under 128 bytes, so the length prefix survives as text
    const len = msg.length;
    const r = await run('C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', native(`${browserDir()}/host/host.ps1`)],
      { input: String.fromCharCode(len & 255, (len >> 8) & 255, 0, 0) + msg, timeout: 30000 });
    if (/"ok"\s*:\s*true/.test(r.stdout)) return '';
    return (r.stderr || r.stdout || r.error?.message || `exit code ${r.code}`).trim().split(/\r?\n/)[0].slice(0, 200);
  }

  /** Unregisters the host from every browser and deletes Nippit's browser folder (files Nippit wrote itself). */
  async function browserRemove() {
    if (!win()) return;
    for (const key of Object.values(HOST_KEYS)) {
      const q = await run(await regExe(), ['query', key, '/ve'], { timeout: 20000 });
      if (q.code !== 0) continue; // not registered for this browser
      const r = await run(await regExe(), ['delete', key, '/f'], { timeout: 20000 });
      if (r.code !== 0) throw new Error(`Windows didn't let Nippit remove the button's registration: ${(r.stderr || r.stdout).trim()}.`);
    }
    if (!(await removeDir(browserDir()))) throw new Error(`Nippit couldn't delete ${native(browserDir())}. Close the browser and try again.`);
  }

  /** { files: the extension and host are on disk, browsers: names the host is registered for }. */
  async function browserState() {
    if (!win()) return { files: false, browsers: [] };
    const files = (await fs.exists(`${browserDir()}/extension/manifest.json`).catch(() => false)) && (await fs.exists(`${browserDir()}/host/host.ps1`).catch(() => false));
    const browsers = [];
    for (const [name, key] of Object.entries(HOST_KEYS)) {
      const r = await run(await regExe(), ['query', key, '/ve'], { timeout: 20000 });
      if (r.code === 0) browsers.push(name);
    }
    return { files, browsers, dir: `${browserDir()}/extension` };
  }

  /** Takes every request waiting in the inbox, oldest first, and empties it: [{ url, kind, title, at }].
   *  The host may be writing at that moment; then the rename fails and the next check gets them.
   *  A file left half-taken (Nippit closed between rename and read) is picked up first. */
  async function takeInbox() {
    const path = inboxPath(), dir = dirName(path);
    if (await fs.exists(path).catch(() => false)) await fs.rename(path, `${path}.${Date.now()}.taking`).catch(() => {});
    const names = (await fs.readdir(dir).catch(() => [])).map((e) => e.name).filter((n) => /^inbox\.jsonl\.\d+\.taking$/.test(n)).sort();
    const out = [];
    for (const n of names) {
      let text;
      try { text = await fs.readFile(`${dir}/${n}`, 'utf8'); } catch { continue; }
      await fs.rm(`${dir}/${n}`, { force: true }).catch(() => {});
      for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
        if (!line.trim()) continue;
        try { out.push(JSON.parse(line)); } catch { out.push({ bad: line.slice(0, 200) }); }
      }
    }
    return out;
  }

  return {
    browserSetup, browserTest, browserRemove, browserState, takeInbox,
    env, tools, init, expand, native, run, detect, checked, ready, toolProblem, install, updateYtdlp, pickFolder, readPlaylist,
    download, probe, writeTags, trim, decodePCM, extractCover, walk, readClipboard,
    stat: (p) => fs.stat(p),
    showInFolder: (p) => shell.showItemInFolder(native(p)),
    openPath: (p) => shell.openPath(native(p)),
    trash: (p) => shell.trashItem(native(p)),
  };
}
