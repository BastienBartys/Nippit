// ai.js — asks Claude (through the artifact's `sample` capability) to identify songs
// from their names and fill in tags. Claude can't hear the audio: BPM always comes
// from bpm.js, and album/year are only filled when Claude is sure.

export const GENRES = [
  'Hip-Hop', 'R&B', 'Pop', 'Rock', 'Indie', 'Electronic', 'House', 'Techno', 'Drum & Bass', 'Dubstep',
  'Jazz', 'Soul', 'Funk', 'Disco', 'Classical', 'Soundtrack', 'Latin', 'Reggaeton', 'Afrobeats', 'Reggae',
  'Country', 'Folk', 'Metal', 'Punk', 'Ambient', 'Lo-fi', 'K-Pop', 'J-Pop', 'World',
];

export const AI_FIELDS = ['artist', 'title', 'album', 'year', 'genre', 'style', 'mood'];

const BATCH = 20;

/** Returns [{ id, artist, title, album, year, genre, style, mood, confidence }]. */
export async function suggestTags(sample, tracks, onProgress) {
  const results = [];
  for (let i = 0; i < tracks.length; i += BATCH) {
    const batch = tracks.slice(i, i + BATCH);
    const input = batch.map((t, k) => ({
      i: k,
      file: t.name,
      title: t.title || null,
      artist: t.artist || null,
      album: t.album || null,
      year: t.year || null,
      genre: t.genre || null,
      minutes: t.duration ? +(t.duration / 60).toFixed(1) : null,
    }));
    const prompt = `You are a meticulous music librarian. Identify each song from its file name and existing tags, then return clean metadata.

Rules:
- artist: the main artist only, correctly capitalised. Featured artists go in the title as "(feat. Name)".
- title: the song title only. Remove noise such as "Official Video", "Lyrics", "HD", channel names, "VEVO", "- Topic", file numbering.
- album and year: the original release the song first appeared on. Fill them only if you are certain; otherwise null. Never guess.
- genre: exactly one of: ${GENRES.join(', ')}.
- style: a more specific sub-genre or type of beat, 1 to 3 lowercase words (for example "trap", "boom bap", "melodic house", "city pop").
- mood: 1 or 2 lowercase words (for example "dark", "euphoric", "chill", "melancholic").
- confidence: 0 to 1, how sure you are that you identified the right recording.
- If you can't identify a song, keep its existing values, fill only what the name makes obvious, and set confidence below 0.4.

Tracks:
${JSON.stringify(input)}

Answer with only a JSON array, one object per track, with the keys: i, artist, title, album, year, genre, style, mood, confidence.`;

    const res = await sample(prompt, { modelTier: 'default' });
    const parsed = parseArray(res?.text ?? res);
    for (const r of parsed) {
      const t = batch[r?.i];
      if (!t) continue;
      const clean = { id: t.id, confidence: Math.max(0, Math.min(1, Number(r.confidence) || 0)) };
      for (const f of AI_FIELDS) clean[f] = r[f] == null ? null : String(r[f]).trim();
      if (clean.year && !/^\d{4}$/.test(clean.year)) clean.year = null;
      if (clean.genre && !GENRES.includes(clean.genre)) clean.genre = GENRES.find((g) => g.toLowerCase() === clean.genre.toLowerCase()) || clean.genre;
      results.push(clean);
    }
    onProgress?.(Math.min(i + BATCH, tracks.length), tracks.length);
  }
  return results;
}

function parseArray(text) {
  const s = String(text || '').replace(/```(?:json)?/g, '');
  const a = s.indexOf('['), b = s.lastIndexOf(']');
  if (a < 0 || b <= a) throw new Error('Claude answered in an unexpected format. Try again.');
  return JSON.parse(s.slice(a, b + 1));
}
