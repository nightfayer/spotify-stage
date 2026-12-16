import { cleanTrackTitle, normalizeForMatch } from './lyrics';

export type MusicVideoSource =
  | {
      kind: 'video';
      url: string;
      trackName: string;
      artistName: string;
    }
  | {
      kind: 'youtube';
      videoId: string;
      trackName: string;
      artistName: string;
    };

interface ItunesVideoItem {
  artistName?: string;
  trackName?: string;
  previewUrl?: string;
  kind?: string;
}

interface ItunesSearchResponse {
  resultCount?: number;
  results?: ItunesVideoItem[];
}

export interface YoutubeSearchItem {
  id?: { videoId?: string };
  snippet?: {
    title?: string;
    channelTitle?: string;
  };
}

interface YoutubeSearchResponse {
  items?: YoutubeSearchItem[];
}

const YT_KEY_STORAGE = 'spotify_stage_yt_api_key_v1';

export function getStoredYoutubeApiKey(): string {
  try {
    return localStorage.getItem(YT_KEY_STORAGE)?.trim() ?? '';
  } catch {
    return '';
  }
}

export function saveYoutubeApiKey(key: string): void {
  try {
    const clean = key.trim();
    if (clean) localStorage.setItem(YT_KEY_STORAGE, clean);
    else localStorage.removeItem(YT_KEY_STORAGE);
  } catch {
    // Ignore storage errors
  }
}

const videoCache = new Map<string, MusicVideoSource[]>();

function artistMatchesVideo(spotifyArtist: string, candidateText: string): boolean {
  const normCand = normalizeForMatch(candidateText);
  if (!normCand) return false;

  const parts = spotifyArtist
    .split(/,|&|\bx\b|\bfeat\.?\b|\bft\.?\b|\bпри уч\.?\b/i)
    .map((p) => normalizeForMatch(p))
    .filter((p) => p.length >= 2);

  if (parts.length === 0) return false;
  return parts.some((p) => normCand.includes(p) || p.includes(normCand));
}

export function pickBestMusicVideo(
  results: ItunesVideoItem[],
  spotifyArtist: string,
  cleanedTitle: string
): MusicVideoSource | null {
  const normTitle = normalizeForMatch(cleanedTitle);
  if (!normTitle) return null;

  let best: { item: MusicVideoSource; score: number } | null = null;

  for (const item of results) {
    if (!item.previewUrl || !item.artistName || !item.trackName) continue;
    if (!artistMatchesVideo(spotifyArtist, item.artistName)) continue;

    const normItemTitle = normalizeForMatch(cleanTrackTitle(item.trackName));
    if (!normItemTitle) continue;

    const exact = normItemTitle === normTitle;
    const contains =
      normItemTitle.includes(normTitle) || normTitle.includes(normItemTitle);
    if (!exact && !contains) continue;

    let score = exact ? 100 : 65;
    if (/1920w|1280w|720p/i.test(item.previewUrl)) score += 10;
    if (/\bofficial\b/i.test(item.trackName)) score += 5;

    if (!best || score > best.score) {
      best = {
        score,
        item: {
          kind: 'video',
          url: item.previewUrl,
          trackName: item.trackName,
          artistName: item.artistName,
        },
      };
    }
  }

  return best ? best.item : null;
}

const UNWANTED_YT_RE = /\b(karaoke|instrumental|cover|reaction|8d audio|slowed|reverb|nightcore|sped up|tutorial|piano|guitar|live)\b/i;

export function pickBestYoutubeVideo(
  items: YoutubeSearchItem[],
  spotifyArtist: string,
  cleanedTitle: string
): MusicVideoSource | null {
  const normTitle = normalizeForMatch(cleanedTitle);
  if (!normTitle) return null;

  let best: { item: MusicVideoSource; score: number } | null = null;

  for (const item of items) {
    const videoId = item.id?.videoId;
    const rawTitle = item.snippet?.title ?? '';
    const channel = item.snippet?.channelTitle ?? '';
    if (!videoId || !rawTitle) continue;

    if (UNWANTED_YT_RE.test(rawTitle) && !UNWANTED_YT_RE.test(cleanedTitle)) {
      continue;
    }

    const normYtTitle = normalizeForMatch(rawTitle);
    const hasTitle = normYtTitle.includes(normTitle);
    const hasArtist =
      artistMatchesVideo(spotifyArtist, rawTitle) ||
      artistMatchesVideo(spotifyArtist, channel);

    if (!hasTitle || !hasArtist) continue;

    let score = 60;
    if (/official\s+(music\s+)?video|официальный\s+клип|премьера\s+клипа/i.test(rawTitle)) {
      score += 35;
    } else if (/official/i.test(rawTitle)) {
      score += 15;
    }
    if (/vevo|topic|official/i.test(channel) || artistMatchesVideo(spotifyArtist, channel)) {
      score += 20;
    }
    if (/lyric|audio|текст/i.test(rawTitle)) {
      score -= 25;
    }

    if (!best || score > best.score) {
      best = {
        score,
        item: {
          kind: 'youtube',
          videoId,
          trackName: rawTitle,
          artistName: channel || spotifyArtist,
        },
      };
    }
  }

  return best ? best.item : null;
}

async function fetchJsonTimeout<T>(url: string, signal?: AbortSignal, timeoutMs = 3800): Promise<T | null> {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = globalThis.setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  } finally {
    globalThis.clearTimeout(timer);
    signal?.removeEventListener('abort', onParentAbort);
  }
}

async function queryItunesVideos(
  term: string,
  country: string | null,
  signal?: AbortSignal
): Promise<ItunesVideoItem[]> {
  const params = new URLSearchParams({
    term,
    entity: 'musicVideo',
    limit: '6',
  });
  if (country) {
    params.set('country', country);
  }
  const data = await fetchJsonTimeout<ItunesSearchResponse>(
    `https://itunes.apple.com/search?${params.toString()}`,
    signal
  );
  return Array.isArray(data?.results) ? data.results : [];
}

async function queryYoutubeVideos(
  cleanArtist: string,
  cleanedTitle: string,
  apiKey: string,
  signal?: AbortSignal
): Promise<YoutubeSearchItem[]> {
  const params = new URLSearchParams({
    part: 'snippet',
    type: 'video',
    videoCategoryId: '10',
    videoEmbeddable: 'true',
    maxResults: '5',
    q: `${cleanArtist} ${cleanedTitle} official music video`,
    key: apiKey,
  });
  const data = await fetchJsonTimeout<YoutubeSearchResponse>(
    `https://www.googleapis.com/youtube/v3/search?${params.toString()}`,
    signal,
    4200
  );
  return Array.isArray(data?.items) ? data.items : [];
}

async function searchItunesBest(
  artist: string,
  cleanArtist: string,
  cleanedTitle: string,
  signal?: AbortSignal
): Promise<MusicVideoSource | null> {
  const term = `${cleanArtist} ${cleanedTitle}`;
  const hasCyrillic = /[а-яА-ЯёЁ]/.test(term);

  if (hasCyrillic) {
    const [usResults, ruResults] = await Promise.all([
      queryItunesVideos(term, null, signal),
      queryItunesVideos(term, 'RU', signal),
    ]);
    if (signal?.aborted) return null;
    return pickBestMusicVideo([...ruResults, ...usResults], artist, cleanedTitle);
  }

  const usResults = await queryItunesVideos(term, null, signal);
  if (signal?.aborted) return null;
  const pickedUs = pickBestMusicVideo(usResults, artist, cleanedTitle);
  if (pickedUs) return pickedUs;

  const ruResults = await queryItunesVideos(term, 'RU', signal);
  if (signal?.aborted) return null;
  return pickBestMusicVideo(ruResults, artist, cleanedTitle);
}

/**
 * Fetches ordered official music video candidates for the given track:
 * 1) YouTube Data API v3 (full official MV when API key is configured)
 * 2) Apple iTunes Music Video API (1080p .m4v) as automatic fallback if YouTube
 *    is unavailable, blocked, unembeddable, or no key is set.
 */
export async function fetchOfficialMusicVideos(
  artist: string,
  title: string,
  signal?: AbortSignal,
  youtubeApiKey?: string
): Promise<MusicVideoSource[]> {
  const cleanArtist = artist.split(',')[0].trim();
  const cleanedTitle = cleanTrackTitle(title) || title;
  if (!cleanArtist || !cleanedTitle) return [];

  const ytKey = youtubeApiKey?.trim() ?? '';
  const cacheKey = `${cleanArtist.toLowerCase()}::${cleanedTitle.toLowerCase()}::${ytKey ? 'yt' : 'it'}`;
  const cached = videoCache.get(cacheKey);
  if (cached) return cached;

  const candidates: MusicVideoSource[] = [];

  if (ytKey) {
    const [ytItems, itunesPick] = await Promise.all([
      queryYoutubeVideos(cleanArtist, cleanedTitle, ytKey, signal),
      searchItunesBest(artist, cleanArtist, cleanedTitle, signal),
    ]);
    if (signal?.aborted) return [];

    const ytPick = pickBestYoutubeVideo(ytItems, artist, cleanedTitle);
    if (ytPick) candidates.push(ytPick);
    if (itunesPick) candidates.push(itunesPick);
  } else {
    const itunesPick = await searchItunesBest(artist, cleanArtist, cleanedTitle, signal);
    if (signal?.aborted) return [];
    if (itunesPick) candidates.push(itunesPick);
  }

  videoCache.set(cacheKey, candidates);
  return candidates;
}
