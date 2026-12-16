import type { LyricLine, LyricWordTiming } from '../types';

const LRC_TAG_RE = /\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
const ENHANCED_WORD_TAG_RE = /<(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?>/g;
const VOWEL_GROUP_RE = /[aeiouyаеёиоуыэюя]+/gi;

function parseTimestampMs(minStr: string, secStr: string, rawFrac?: string): number {
  const minutes = Number(minStr);
  const seconds = Number(secStr);
  const fracStr = rawFrac ?? '0';
  const frac =
    fracStr.length === 1
      ? Number(fracStr) * 100
      : fracStr.length === 2
        ? Number(fracStr) * 10
        : Number(fracStr);
  return minutes * 60_000 + seconds * 1000 + frac;
}

function parseEnhancedWords(rawBody: string, lineTimeMs: number): {
  text: string;
  words?: LyricWordTiming[];
} {
  ENHANCED_WORD_TAG_RE.lastIndex = 0;
  if (!ENHANCED_WORD_TAG_RE.test(rawBody)) {
    return { text: rawBody.trim() };
  }

  ENHANCED_WORD_TAG_RE.lastIndex = 0;
  const timedWords: LyricWordTiming[] = [];
  let cursor = 0;
  let currentTimeMs = lineTimeMs;
  let match: RegExpExecArray | null;

  const pushSegment = (segment: string, startMs: number) => {
    const tokens = segment.trim().split(/\s+/).filter(Boolean);
    for (const token of tokens) {
      timedWords.push({ timeMs: startMs, text: token });
    }
  };

  while ((match = ENHANCED_WORD_TAG_RE.exec(rawBody)) !== null) {
    if (match.index > cursor) {
      pushSegment(rawBody.slice(cursor, match.index), currentTimeMs);
    }
    currentTimeMs = parseTimestampMs(match[1], match[2], match[3]);
    cursor = match.index + match[0].length;
  }

  if (cursor < rawBody.length) {
    pushSegment(rawBody.slice(cursor), currentTimeMs);
  }

  const cleanText = timedWords.map((w) => w.text).join(' ');
  return {
    text: cleanText,
    words: timedWords.length > 0 ? timedWords : undefined,
  };
}

export function parseLrc(lrcText: string): LyricLine[] {
  const lines: LyricLine[] = [];

  for (const rawLine of lrcText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    const timestamps: number[] = [];
    let match: RegExpExecArray | null;
    LRC_TAG_RE.lastIndex = 0;
    while ((match = LRC_TAG_RE.exec(trimmed)) !== null) {
      timestamps.push(parseTimestampMs(match[1], match[2], match[3]));
    }

    if (timestamps.length === 0) continue;
    const rawBody = trimmed.replace(LRC_TAG_RE, '').trim();
    if (!rawBody) continue;

    const firstTimeMs = timestamps[0];
    const parsedBody = parseEnhancedWords(rawBody, firstTimeMs);
    if (!parsedBody.text) continue;

    for (const timeMs of timestamps) {
      if (parsedBody.words) {
        const delta = timeMs - firstTimeMs;
        lines.push({
          timeMs,
          text: parsedBody.text,
          words: parsedBody.words.map((w) => ({
            timeMs: Math.max(0, w.timeMs + delta),
            text: w.text,
          })),
        });
      } else {
        lines.push({ timeMs, text: parsedBody.text });
      }
    }
  }

  return lines.sort((a, b) => a.timeMs - b.timeMs);
}

const CYR_TO_LAT: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z',
  и: 'i', й: 'i', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r',
  с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch',
  ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
};

/**
 * Normalizes Cyrillic & Latin strings to a common lowercase ASCII form so
 * Spotify Latinized Russian artists ("Skriptonit", "KINO", "Basta") match
 * Cyrillic LRCLIB entries ("Скриптонит", "Кино", "Баста").
 */
export function normalizeForMatch(input: string): string {
  let out = '';
  for (const ch of input.toLowerCase()) {
    out += CYR_TO_LAT[ch] ?? ch;
  }
  return out
    .replace(/ee/g, 'i')
    .replace(/oo/g, 'u')
    .replace(/c(?=[ei])/g, 's')
    .replace(/c/g, 'k')
    .replace(/x/g, 'ks')
    .replace(/y/g, 'i')
    .replace(/kh/g, 'h')
    .replace(/([a-z])\1+/g, '$1')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function artistMatches(spotifyArtist: string, candidateArtist: string): boolean {
  const normCand = normalizeForMatch(candidateArtist);
  if (!normCand) return false;

  // Split multi-artist credits ("Miyagi & Эндшпиль", "Баста, Скриптонит", "A x B")
  const parts = spotifyArtist
    .split(/,|&|\bx\b|\bfeat\.?\b|\bft\.?\b|\bпри уч\.?\b/i)
    .map((p) => normalizeForMatch(p))
    .filter((p) => p.length >= 2);

  if (parts.length === 0) return false;
  return parts.some((p) => normCand.includes(p) || p.includes(normCand));
}

interface LrcLibItem {
  trackName?: string;
  artistName?: string;
  duration?: number;
  syncedLyrics?: string | null;
  plainLyrics?: string | null;
}

function pickBestResult(
  results: LrcLibItem[],
  spotifyArtist: string,
  cleanedTitle: string,
  durationSec: number
): { syncedLyrics: string | null; plainLyrics: string | null } {
  const normTitle = normalizeForMatch(cleanedTitle);

  const scoreItem = (item: LrcLibItem): number => {
    const durDiff = Math.abs((item.duration ?? durationSec) - durationSec);
    const hasArtist = item.artistName ? artistMatches(spotifyArtist, item.artistName) : false;
    const normItemTitle = item.trackName ? normalizeForMatch(cleanTrackTitle(item.trackName)) : '';
    const titleExact = normTitle.length > 0 && normItemTitle === normTitle;
    const titleContains =
      normTitle.length > 0 &&
      (normItemTitle.includes(normTitle) || normTitle.includes(normItemTitle));

    // Always require artist match so unrelated songs sharing a common title (e.g. "Риски") never bleed in
    if (!hasArtist) return -1;
    if (!titleExact && !titleContains) return -1;
    if (durDiff > 18) return -1;

    let score = 50;
    if (titleExact) score += 30;
    else if (titleContains) score += 15;
    if (durDiff <= 2) score += 25;
    else if (durDiff <= 5) score += 15;
    else if (durDiff <= 10) score += 5;
    return score;
  };

  const scored = results
    .map((item) => ({ item, score: scoreItem(item) }))
    .filter((x) => x.score >= 30)
    .sort((a, b) => b.score - a.score);

  const bestSynced = scored.find(
    (x) => typeof x.item.syncedLyrics === 'string' && x.item.syncedLyrics.trim().length > 0
  );
  if (bestSynced?.item.syncedLyrics) {
    return { syncedLyrics: bestSynced.item.syncedLyrics, plainLyrics: null };
  }

  const bestPlain = scored.find(
    (x) => typeof x.item.plainLyrics === 'string' && x.item.plainLyrics.trim().length > 0
  );
  return { syncedLyrics: null, plainLyrics: bestPlain?.item.plainLyrics ?? null };
}

const lyricsCache = new Map<string, LyricLine[]>();

export function cleanTrackTitle(raw: string): string {
  return raw
    .replace(/\s*\((?:feat\.?|ft\.?|with|при уч\.?|remaster(?:ed)?|live|acoustic|deluxe|radio edit|bonus track|version|edit|mono|stereo)[^)]*\)/gi, '')
    .replace(/\s*\[[^\]]*(?:remaster|live|edit|feat|ft|version|deluxe)[^\]]*\]/gi, '')
    .replace(/\s+-\s+(?:\d{4}\s+)?(?:remaster(?:ed)?|single version|radio edit|live|acoustic|mono|stereo).*$/i, '')
    .trim();
}

/**
 * Fallback when LRCLIB only has unsynced plainLyrics: evenly distributes non-empty lines
 * across the playable body of the track so the screen never stays blank.
 */
export function buildPlainLyrics(plainText: string, durationMs: number): LyricLine[] {
  const rawLines = plainText
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !/^\[.*\]$/.test(l));
  if (rawLines.length === 0) return [];

  const safeDuration = Math.max(30_000, durationMs);
  const startMs = Math.round(safeDuration * 0.06);
  const endMs = Math.round(safeDuration * 0.92);
  const stepMs = (endMs - startMs) / rawLines.length;

  return rawLines.map((text, idx) => ({
    timeMs: Math.round(startMs + idx * stepMs),
    text,
  }));
}

async function fetchJsonWithTimeout<T>(
  url: string,
  signal?: AbortSignal,
  timeoutMs = 4000
): Promise<T | null> {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      controller.abort();
    } else {
      signal.addEventListener('abort', onParentAbort, { once: true });
    }
  }
  const timer = globalThis.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return null;
    // Keep timeout active while streaming the JSON body so stalled responses abort cleanly
    return (await res.json()) as T;
  } catch {
    return null;
  } finally {
    globalThis.clearTimeout(timer);
    signal?.removeEventListener('abort', onParentAbort);
  }
}

async function queryLrcGet(
  params: URLSearchParams,
  signal?: AbortSignal
): Promise<LrcLibItem | null> {
  return fetchJsonWithTimeout<LrcLibItem>(
    `https://lrclib.net/api/get?${params.toString()}`,
    signal,
    4000
  );
}

async function queryLrcSearch(params: URLSearchParams, signal?: AbortSignal): Promise<LrcLibItem[]> {
  const data = await fetchJsonWithTimeout<unknown>(
    `https://lrclib.net/api/search?${params.toString()}`,
    signal,
    3500
  );
  return Array.isArray(data) ? (data as LrcLibItem[]) : [];
}

async function queryLyricsOvh(
  artist: string,
  title: string,
  signal?: AbortSignal
): Promise<string | null> {
  const url = `https://api.lyrics.ovh/v1/${encodeURIComponent(artist)}/${encodeURIComponent(title)}`;
  const data = await fetchJsonWithTimeout<{ lyrics?: string }>(url, signal, 4000);
  if (typeof data?.lyrics === 'string' && data.lyrics.trim().length > 0) {
    return data.lyrics;
  }
  return null;
}

export async function fetchSyncedLyrics(
  artist: string,
  title: string,
  durationMs: number,
  signal?: AbortSignal
): Promise<LyricLine[]> {
  const cleanArtist = artist.split(',')[0].trim();
  const cleanedTitle = cleanTrackTitle(title) || title;
  const durationSec = Math.round(durationMs / 1000);
  const cacheKey = `${cleanArtist.toLowerCase()}::${title.toLowerCase()}::${durationSec}`;
  const cached = lyricsCache.get(cacheKey);
  if (cached) return cached;

  try {
    let fallbackPlain: string | null = null;

    // 1. Fast exact lookup via /api/get (with duration, then without duration / cleaned title)
    const getAttempts: URLSearchParams[] = [
      new URLSearchParams({
        artist_name: cleanArtist,
        track_name: title,
        duration: String(durationSec),
      }),
      new URLSearchParams({
        artist_name: cleanArtist,
        track_name: cleanedTitle,
      }),
    ];

    for (const getParams of getAttempts) {
      if (signal?.aborted) return [];
      const data = await queryLrcGet(getParams, signal);
      if (!data) continue;
      if (typeof data.syncedLyrics === 'string' && data.syncedLyrics.trim()) {
        const parsed = parseLrc(data.syncedLyrics);
        if (parsed.length > 0) {
          lyricsCache.set(cacheKey, parsed);
          return parsed;
        }
      }
      if (!fallbackPlain && typeof data.plainLyrics === 'string' && data.plainLyrics.trim()) {
        fallbackPlain = data.plainLyrics;
      }
    }

    // 2. Run LRCLIB searches & lyrics.ovh fallback IN PARALLEL (max ~3.5s total instead of 14s sequential)
    if (!signal?.aborted) {
      const allArtists = artist
        .split(/,|&|\bx\b/i)
        .map((a) => a.trim())
        .filter(Boolean);

      const searchPromises: Promise<LrcLibItem[]>[] = [
        queryLrcSearch(
          new URLSearchParams({ artist_name: cleanArtist, track_name: cleanedTitle }),
          signal
        ),
        queryLrcSearch(new URLSearchParams({ q: `${cleanArtist} ${cleanedTitle}` }), signal),
      ];
      if (allArtists.length > 1) {
        searchPromises.push(
          queryLrcSearch(new URLSearchParams({ q: `${allArtists[1]} ${cleanedTitle}` }), signal)
        );
      }

      const [searchBatches, ovhPlain] = await Promise.all([
        Promise.all(searchPromises),
        fallbackPlain ? Promise.resolve(null) : queryLyricsOvh(cleanArtist, cleanedTitle, signal),
      ]);

      const combinedResults = searchBatches.flat();
      if (combinedResults.length > 0) {
        const picked = pickBestResult(combinedResults, artist, cleanedTitle, durationSec);
        if (picked.syncedLyrics) {
          const parsed = parseLrc(picked.syncedLyrics);
          if (parsed.length > 0) {
            lyricsCache.set(cacheKey, parsed);
            return parsed;
          }
        }
        if (!fallbackPlain && picked.plainLyrics) {
          fallbackPlain = picked.plainLyrics;
        }
      }

      if (!fallbackPlain && ovhPlain) {
        fallbackPlain = ovhPlain;
      }
    }

    if (fallbackPlain) {
      const synthetic = buildPlainLyrics(fallbackPlain, durationMs);
      lyricsCache.set(cacheKey, synthetic);
      return synthetic;
    }

    return [];
  } catch {
    return [];
  }
}

export interface ActiveLyricState {
  index: number;
  text: string;
  prev2Text: string | null;
  prevText: string | null;
  nextText: string | null;
  next2Text: string | null;
  words: string[];
  activeWordIndex: number;
  lineStartMs: number;
  lineDurationMs: number;
  /** Per-word start/end timestamps in ms (length === words.length + 1) */
  wordBoundariesMs: number[];
}

/**
 * Estimates relative spoken/sung duration weight for a word using syllable count,
 * character length, elongated vowels, and trailing punctuation pauses.
 */
export function estimateWordWeight(word: string): number {
  const clean = word.replace(/[^a-zA-Zа-яА-ЯёЁ0-9]/g, '');
  const vowelMatches = clean.match(VOWEL_GROUP_RE);
  const syllables = vowelMatches ? vowelMatches.length : Math.max(1, Math.ceil(clean.length / 3));

  let weight = syllables * 0.72 + clean.length * 0.14 + 0.35;

  // Elongated spelling ("beliiiiieve", "даааа") naturally holds longer
  if (/([a-zA-Zа-яА-ЯёЁ])\1{2,}/.test(word)) {
    weight += 0.8;
  }

  // Trailing punctuation indicates a breath or phrase pause
  if (/[.!?…]+$/.test(word)) {
    weight += 0.85;
  } else if (/[,;:—–-]+$/.test(word)) {
    weight += 0.65;
  }

  return weight;
}

/**
 * Computes per-word start/end boundaries (length = words.length + 1) in ms.
 * Uses Enhanced LRC word timestamps when available; otherwise distributes time
 * by syllable/punctuation weight with a natural singing-rate cap before long pauses.
 */
export function computeWordBoundariesMs(
  line: LyricLine,
  words: string[],
  nextLineTimeMs: number
): number[] {
  const count = words.length;
  if (count === 0) return [line.timeMs];

  const rawGap = Math.max(600, nextLineTimeMs - line.timeMs);

  // 1. Exact Enhanced LRC per-word timestamps (<mm:ss.xx>)
  if (line.words && line.words.length === count) {
    const boundaries = new Array<number>(count + 1);
    for (let i = 0; i < count; i++) {
      const t = line.words[i].timeMs;
      boundaries[i] = i === 0 ? t : Math.max(boundaries[i - 1] + 40, t);
    }
    const lastWeightMs = Math.max(320, estimateWordWeight(words[count - 1]) * 260);
    const maxEnd = Math.max(boundaries[count - 1] + 220, nextLineTimeMs - 60);
    boundaries[count] = Math.min(maxEnd, boundaries[count - 1] + lastWeightMs);
    return boundaries;
  }

  // 2. Syllable & punctuation-weighted timing + natural singing-rate cap
  const weights = words.map(estimateWordWeight);
  const totalWeight = weights.reduce((acc, w) => acc + w, 0);

  // Cap singing duration so short lines before a 4-6s pause don't crawl in slow motion
  const naturalCapMs = Math.max(950, totalWeight * 340);
  const activeDurationMs = Math.min(Math.max(650, rawGap * 0.88), naturalCapMs, 6500);

  const boundaries = new Array<number>(count + 1);
  let cursor = line.timeMs;
  boundaries[0] = cursor;
  for (let i = 0; i < count; i++) {
    cursor += activeDurationMs * (weights[i] / totalWeight);
    boundaries[i + 1] = cursor;
  }
  return boundaries;
}

export interface ClockState {
  progressMs: number;
  updatedAt: number;
  isPlaying: boolean;
}

/**
 * Phase-Locked Loop (PLL) clock reconciliation for Spotify polling:
 * - Track change, first sync, or play/pause toggle -> snap immediately
 * - Drift >= 1500ms (manual seek) -> snap immediately
 * - Drift 180..1500ms -> smooth pull (45%) to eliminate abrupt lyric jumps
 * - Drift < 180ms (network jitter) -> gentle 15% correction for rock-steady timing
 */
export function reconcilePlaybackClock(
  prev: ClockState,
  snapshot: { progressMs: number; sampledAt: number; isPlaying: boolean },
  trackChanged: boolean
): ClockState {
  if (trackChanged || prev.updatedAt <= 0 || prev.isPlaying !== snapshot.isPlaying) {
    return {
      progressMs: Math.max(0, snapshot.progressMs),
      updatedAt: snapshot.sampledAt,
      isPlaying: snapshot.isPlaying,
    };
  }

  const predictedMs = prev.isPlaying
    ? prev.progressMs + (snapshot.sampledAt - prev.updatedAt)
    : prev.progressMs;
  const driftMs = snapshot.progressMs - predictedMs;
  const absDrift = Math.abs(driftMs);

  let correctedMs: number;
  if (absDrift >= 1500) {
    correctedMs = snapshot.progressMs;
  } else if (absDrift >= 180) {
    correctedMs = predictedMs + driftMs * 0.45;
  } else {
    correctedMs = predictedMs + driftMs * 0.15;
  }

  return {
    progressMs: Math.max(0, correctedMs),
    updatedAt: snapshot.sampledAt,
    isPlaying: snapshot.isPlaying,
  };
}

/**
 * Returns true when playback is in an intro (>3.5s before first line) or
 * an instrumental interlude gap between vocal lines (for Apple Music Sing-style beat dots).
 */
export function isInstrumentalGap(lines: LyricLine[], progressMs: number): boolean {
  if (lines.length === 0) return false;

  const firstTime = lines[0].timeMs;
  if (progressMs < firstTime) {
    return firstTime >= 3500 && firstTime - progressMs > 600;
  }

  let lo = 0;
  let hi = lines.length - 1;
  let activeIdx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].timeMs <= progressMs) {
      activeIdx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  if (activeIdx === -1 || activeIdx + 1 >= lines.length) return false;
  const current = lines[activeIdx];
  const next = lines[activeIdx + 1];
  const gap = next.timeMs - current.timeMs;
  if (gap < 7500) return false;

  const elapsed = progressMs - current.timeMs;
  const remaining = next.timeMs - progressMs;
  return elapsed > 4800 && remaining > 650;
}

export function getActiveLyricState(
  lines: LyricLine[],
  progressMs: number
): ActiveLyricState | null {
  if (lines.length === 0) return null;

  // Binary search for the latest line with timeMs <= progressMs
  let lo = 0;
  let hi = lines.length - 1;
  let activeIdx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].timeMs <= progressMs) {
      activeIdx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  if (activeIdx === -1) return null;

  const current = lines[activeIdx];
  const nextTime = lines[activeIdx + 1]?.timeMs ?? current.timeMs + 4500;
  const span = Math.max(800, Math.min(6000, nextTime - current.timeMs));

  const words = current.text.split(/\s+/).filter(Boolean);
  const wordBoundariesMs = computeWordBoundariesMs(current, words, nextTime);

  let activeWordIndex = 0;
  for (let i = 0; i < words.length; i++) {
    if (progressMs >= wordBoundariesMs[i]) {
      activeWordIndex = i;
    } else {
      break;
    }
  }

  return {
    index: activeIdx,
    text: current.text,
    prev2Text: activeIdx > 1 ? lines[activeIdx - 2].text : null,
    prevText: activeIdx > 0 ? lines[activeIdx - 1].text : null,
    nextText: activeIdx + 1 < lines.length ? lines[activeIdx + 1].text : null,
    next2Text: activeIdx + 2 < lines.length ? lines[activeIdx + 2].text : null,
    words,
    activeWordIndex,
    lineStartMs: current.timeMs,
    lineDurationMs: span,
    wordBoundariesMs,
  };
}
