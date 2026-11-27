// engine.js — the part of Nippit that touches your computer.
// It finds and runs yt-dlp, ffmpeg and ffprobe, and reads and writes files,
// through the Claude desktop app's `desktop` API (fs + childProcess).
// Paths are kept with forward slashes inside the app; Windows accepts them.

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
  const tools = { ytdlp: null, ffmpeg: null, ffprobe: null };
  const win = () => env.platform === 'win32';
  const native = (p) => (win() ? slash(p).replace(/\//g, '\\') : p);

  async function init() {
    env.platform = await os.platform();
    env.home = slash(await os.homedir());
    env.tmp = slash(await os.tmpdir());
  }
  const expand = (p) => slash(String(p).trim()).replace(/^~(?=\/|$)/, env.home).replace(/\/+$/, '');

  /** Run a program; never rejects. onLine gets each output line as it arrives. */
  function run(cmd, args = [], { onLine, timeout = 0, onSpawn } = {}) {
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

  function candidates(name) {
    const h = env.home;
    if (win()) return [name, `${h}/AppData/Local/Microsoft/WinGet/Links/${name}.exe`, `${h}/scoop/shims/${name}.exe`, `C:/ProgramData/chocolatey/bin/${name}.exe`];
    if (env.platform === 'darwin') return [`/opt/homebrew/bin/${name}`, `/usr/local/bin/${name}`, name, `${h}/.local/bin/${name}`];
    return [name, `/usr/local/bin/${name}`, `/usr/bin/${name}`, `${h}/.local/bin/${name}`];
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
    const [y, f, p] = await Promise.all([locate('yt-dlp', '--version'), locate('ffmpeg', '-version'), locate('ffprobe', '-version')]);
    tools.ytdlp = y; tools.ffmpeg = f; tools.ffprobe = p;
    return tools;
  }
  const ready = () => !!(tools.ytdlp && tools.ffmpeg && tools.ffprobe);

  async function findBrew() {
    for (const b of ['/opt/homebrew/bin/brew', '/usr/local/bin/brew']) if (await fs.exists(b)) return b;
    return null;
  }

  /** Installs whatever is missing with the system's package manager. */
  async function install(onLine) {
    if (win()) {
      const flags = ['-e', '--accept-source-agreements', '--accept-package-agreements', '--disable-interactivity'];
      if (!tools.ytdlp) await run('winget', ['install', '--id', 'yt-dlp.yt-dlp', ...flags], { onLine });
      await detect();
      if (!tools.ffmpeg || !tools.ffprobe) await run('winget', ['install', '--id', 'Gyan.FFmpeg', ...flags], { onLine });
    } else if (env.platform === 'darwin') {
      const brew = await findBrew();
      if (!brew) return { ok: false, message: 'Homebrew is needed to install yt-dlp and ffmpeg on a Mac. Install it from https://brew.sh, then press "Install missing tools" again.' };
      const pkgs = [!tools.ytdlp && 'yt-dlp', !(tools.ffmpeg && tools.ffprobe) && 'ffmpeg'].filter(Boolean);
      if (pkgs.length) await run(brew, ['install', ...pkgs], { onLine });
    } else {
      return { ok: false, message: 'On Linux, install them with your package manager, for example: sudo apt install ffmpeg && pipx install yt-dlp' };
    }
    await detect();
    return { ok: ready() };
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
   * Download audio from a YouTube video or playlist into outDir.
   * hooks: progress(pct, title) · item(i, n) · phase(text) · file(path) · line(text)
   */
  function download(url, { format = 'm4a', playlist = false, outDir }, hooks = {}) {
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
      ...(ffdir ? ['--ffmpeg-location', ffdir] : []),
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
    const r = await run(tools.ffprobe.path, ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', path], { timeout: 30000 });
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
    const r = await run(tools.ffmpeg.path, args, { timeout: 120000 });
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
    const r = await run(tools.ffmpeg.path, args, { timeout: 300000 });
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
    const r = await run(tools.ffmpeg.path, args, { timeout: 300000 });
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

  return {
    env, tools, init, expand, native, run, detect, ready, install, updateYtdlp, pickFolder,
    download, probe, writeTags, trim, decodePCM, extractCover, walk, readClipboard,
    stat: (p) => fs.stat(p),
    showInFolder: (p) => shell.showItemInFolder(native(p)),
    openPath: (p) => shell.openPath(native(p)),
    trash: (p) => shell.trashItem(native(p)),
  };
}
