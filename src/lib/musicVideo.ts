import { cleanTrackTitle, normalizeForMatch } from './lyrics';

export interface MusicVideoInfo {
  url: string;
  trackName: string;
  artistName: string;
}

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

const videoCache = new Map<string, MusicVideoInfo | null>();

function artistMatchesVideo(spotifyArtist: string, candidateArtist: string): boolean {
  const normCand = normalizeForMatch(candidateArtist);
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
): MusicVideoInfo | null {
  const normTitle = normalizeForMatch(cleanedTitle);
  if (!normTitle) return null;

  let best: { item: MusicVideoInfo; score: number } | null = null;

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
          url: item.previewUrl,
          trackName: item.trackName,
          artistName: item.artistName,
        },
      };
    }
  }

  return best ? best.item : null;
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

  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = globalThis.setTimeout(() => controller.abort(), 3800);

  try {
    const res = await fetch(`https://itunes.apple.com/search?${params.toString()}`, {
      signal: controller.signal,
    });
    if (!res.ok) return [];
    const data = (await res.json()) as ItunesSearchResponse;
    return Array.isArray(data.results) ? data.results : [];
  } catch {
    return [];
  } finally {
    globalThis.clearTimeout(timer);
    signal?.removeEventListener('abort', onParentAbort);
  }
}

/**
 * Fetches an official HD music video preview (.m4v/.mp4) for the given track via iTunes Search API.
 * Strictly verifies both artist and track title match so unrelated clips never play.
 */
export async function fetchOfficialMusicVideo(
  artist: string,
  title: string,
  signal?: AbortSignal
): Promise<MusicVideoInfo | null> {
  const cleanArtist = artist.split(',')[0].trim();
  const cleanedTitle = cleanTrackTitle(title) || title;
  if (!cleanArtist || !cleanedTitle) return null;

  const cacheKey = `${cleanArtist.toLowerCase()}::${cleanedTitle.toLowerCase()}`;
  if (videoCache.has(cacheKey)) {
    return videoCache.get(cacheKey) ?? null;
  }

  const term = `${cleanArtist} ${cleanedTitle}`;
  const hasCyrillic = /[а-яА-ЯёЁ]/.test(term);

  // Query US + RU in parallel when Cyrillic is present, otherwise US first with RU fallback
  if (hasCyrillic) {
    const [usResults, ruResults] = await Promise.all([
      queryItunesVideos(term, null, signal),
      queryItunesVideos(term, 'RU', signal),
    ]);
    if (signal?.aborted) return null;
    const picked = pickBestMusicVideo([...ruResults, ...usResults], artist, cleanedTitle);
    videoCache.set(cacheKey, picked);
    return picked;
  }

  const usResults = await queryItunesVideos(term, null, signal);
  if (signal?.aborted) return null;
  const pickedUs = pickBestMusicVideo(usResults, artist, cleanedTitle);
  if (pickedUs) {
    videoCache.set(cacheKey, pickedUs);
    return pickedUs;
  }

  const ruResults = await queryItunesVideos(term, 'RU', signal);
  if (signal?.aborted) return null;
  const pickedRu = pickBestMusicVideo(ruResults, artist, cleanedTitle);
  videoCache.set(cacheKey, pickedRu);
  return pickedRu;
}
