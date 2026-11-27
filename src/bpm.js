// bpm.js — everything Nippit learns from the sound itself.
// Input is mono PCM as a Float32Array (-1..1) plus its sample rate.
// No libraries: an onset envelope, an autocorrelation for the rough tempo,
// then a comb filter to pin it down to a tenth of a BPM.

const round1 = (x) => Math.round(x * 10) / 10;

/** Estimate tempo. Returns { bpm, confidence 0..1 } or null when there is no beat to find. */
export function estimateTempo(pcm, rate) {
  const hop = Math.max(1, Math.round(rate / 172)); // ~5.8 ms per frame
  const fps = rate / hop;
  const env = onsetEnvelope(pcm, rate, hop);
  if (env.length < fps * 8) return null; // under 8 seconds: not enough to judge

  // 1. Rough tempo: autocorrelation of the onset envelope, gently biased toward ~120 BPM
  //    so we don't pick 240 or 60 when the music says 120.
  const minLag = Math.floor((60 * fps) / 210);
  const maxLag = Math.ceil((60 * fps) / 55);
  const acf = new Float64Array(maxLag + 2);
  for (let lag = minLag - 1; lag <= maxLag + 1; lag++) {
    let s = 0;
    for (let i = 0, n = env.length - lag; i < n; i++) s += env[i] * env[i + lag];
    acf[lag] = s / (env.length - lag);
  }
  let bestLag = 0, bestScore = -Infinity, sum = 0, count = 0;
  for (let lag = minLag; lag <= maxLag; lag++) {
    const bpm = (60 * fps) / lag;
    const prior = Math.exp(-0.5 * (Math.log2(bpm / 120) / 0.9) ** 2);
    const score = acf[lag] * prior;
    sum += Math.max(0, acf[lag]); count++;
    if (score > bestScore) { bestScore = score; bestLag = lag; }
  }
  if (!bestLag || acf[bestLag] <= 0) return null;
  // Parabolic interpolation around the peak for a sub-frame lag.
  const a = acf[bestLag - 1], b = acf[bestLag], c = acf[bestLag + 1];
  const shift = a - 2 * b + c !== 0 ? (0.5 * (a - c)) / (a - 2 * b + c) : 0;
  const rough = (60 * fps) / (bestLag + Math.max(-0.5, Math.min(0.5, shift)));

  // 2. Fine tempo: which exact BPM lines up best with the onsets across the whole excerpt.
  let fine = rough, fineScore = -Infinity;
  for (let bpm = rough - 3; bpm <= rough + 3; bpm += 0.05) {
    const s = combScore(env, fps, bpm);
    if (s > fineScore) { fineScore = s; fine = bpm; }
  }
  if (Math.abs(fine - Math.round(fine)) < 0.15) fine = Math.round(fine); // most music sits on whole numbers

  const confidence = Math.max(0, Math.min(1, (acf[bestLag] / (sum / count) - 1) / 3));
  return { bpm: round1(fine), confidence: round1(confidence * 10) / 10 };
}

/** Bring half- and double-time readings into one band, so 70 sorts next to 140. */
export function foldTempo(bpm, low = 85) {
  if (!bpm) return bpm;
  let b = bpm;
  while (b < low) b *= 2;
  while (b >= low * 2) b /= 2;
  return b;
}

/** Peaks for drawing a waveform: `buckets` values from 0 to 1. */
export function waveformPeaks(pcm, buckets) {
  const out = new Float32Array(buckets);
  const size = pcm.length / buckets;
  let max = 1e-9;
  for (let i = 0; i < buckets; i++) {
    let p = 0;
    const end = Math.min(pcm.length, Math.floor((i + 1) * size));
    for (let j = Math.floor(i * size); j < end; j++) { const v = Math.abs(pcm[j]); if (v > p) p = v; }
    out[i] = p; if (p > max) max = p;
  }
  for (let i = 0; i < buckets; i++) out[i] /= max;
  return out;
}

/**
 * Where the music really starts and ends: skips silence and low noise at both ends.
 * Returns { start, end } in seconds.
 */
export function suggestTrim(pcm, rate) {
  const win = Math.round(rate * 0.05);
  const n = Math.floor(pcm.length / win);
  const dur = pcm.length / rate;
  if (n < 20) return { start: 0, end: dur };
  const rms = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let j = i * win, e = j + win; j < e; j++) s += pcm[j] * pcm[j];
    rms[i] = Math.sqrt(s / win);
  }
  const sorted = Float32Array.from(rms).sort();
  const loud = sorted[Math.floor(n * 0.9)];
  const threshold = loud * 0.08; // about 22 dB under the loud parts
  const span = 10; // the music must hold for half a second
  const held = (i, dir) => {
    if (rms[i] <= threshold) return false;
    let s = 0;
    for (let k = 0; k < span; k++) { const j = i + k * dir; if (j < 0 || j >= n) return false; s += rms[j]; }
    return s / span > threshold;
  };
  let first = 0; while (first < n && !held(first, 1)) first++;
  let last = n - 1; while (last > first && !held(last, -1)) last--;
  let start = Math.max(0, first * 0.05 - 0.05);
  let end = Math.min(dur, (last + 1) * 0.05 + 0.1);
  if (start < 0.3) start = 0;
  if (dur - end < 0.3) end = dur;
  return { start, end };
}

// --- internals

function onsetEnvelope(x, rate, hop) {
  // Split into lows (kick, bass) and highs (snare, hats) with a one-pole filter,
  // measure log energy per frame, keep only rises (onsets).
  const frames = Math.floor(x.length / hop);
  const lo = new Float32Array(frames), hi = new Float32Array(frames);
  const k = Math.exp((-2 * Math.PI * 200) / rate);
  let lp = 0;
  for (let f = 0, i = 0; f < frames; f++) {
    let el = 0, eh = 0;
    for (let e = i + hop; i < e; i++) {
      lp = k * lp + (1 - k) * x[i];
      const h = x[i] - lp;
      el += lp * lp; eh += h * h;
    }
    lo[f] = Math.log1p(1000 * (el / hop));
    hi[f] = Math.log1p(1000 * (eh / hop));
  }
  const flux = new Float32Array(frames);
  for (let f = 1; f < frames; f++) {
    flux[f] = Math.max(0, lo[f] - lo[f - 1]) + 0.7 * Math.max(0, hi[f] - hi[f - 1]);
  }
  // Remove the slow trend (≈0.4 s moving average), keep what pokes above it.
  const w = Math.max(1, Math.round((0.4 * rate) / hop));
  const env = new Float32Array(frames);
  let acc = 0;
  for (let f = 0; f < frames; f++) {
    acc += flux[f];
    if (f >= w) acc -= flux[f - w];
    const mean = acc / Math.min(f + 1, w);
    env[f] = Math.max(0, flux[f] - mean);
  }
  // Unit variance so scores compare across songs.
  let m = 0; for (const v of env) m += v; m /= frames;
  let sd = 0; for (const v of env) sd += (v - m) ** 2; sd = Math.sqrt(sd / frames) || 1;
  for (let f = 0; f < frames; f++) env[f] = (env[f] - m) / sd;
  return env;
}

function combScore(env, fps, bpm) {
  const period = (60 * fps) / bpm;
  let best = -Infinity;
  for (let phase = 0; phase < period; phase += 1) {
    let s = 0, c = 0;
    for (let t = phase; t < env.length - 1; t += period) {
      const i = Math.floor(t), f = t - i;
      s += env[i] * (1 - f) + env[i + 1] * f; c++;
    }
    if (c && s / c > best) best = s / c;
  }
  return best;
}
