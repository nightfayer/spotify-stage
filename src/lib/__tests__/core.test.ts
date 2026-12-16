import { describe, expect, it } from 'vitest';
import { boxesOverlap, layoutLineInWorld } from '../kineticLayout';
import {
  buildPlainLyrics,
  cleanTrackTitle,
  computeWordBoundariesMs,
  getActiveLyricState,
  isInstrumentalGap,
  normalizeForMatch,
  parseLrc,
  reconcilePlaybackClock,
} from '../lyrics';
import { pickBestMusicVideo, pickBestYoutubeVideo } from '../musicVideo';
import {
  boostVibrantColor,
  deriveCoverTheme,
  ensureReadablePalette,
  resolveBiomeForGenres,
} from '../palette';

describe('lyrics utilities', () => {
  it('parses synced LRC lines including multi-timestamp choruses and 1-digit minutes', () => {
    const lrc = `
      [00:12.50][01:05.00] Припев строки
      [0:05.125] First line
      [00:15.00]
    `;
    const parsed = parseLrc(lrc);
    expect(parsed).toEqual([
      { timeMs: 5125, text: 'First line' },
      { timeMs: 12500, text: 'Припев строки' },
      { timeMs: 65000, text: 'Припев строки' },
    ]);
  });

  it('transliterates Cyrillic artists to match Latinized Spotify names', () => {
    expect(normalizeForMatch('Скриптонит')).toBe(normalizeForMatch('Skriptonit'));
    expect(normalizeForMatch('Кино')).toBe(normalizeForMatch('KINO'));
    expect(normalizeForMatch('Баста')).toBe(normalizeForMatch('Basta'));
    expect(normalizeForMatch('Егор Крид')).toBe(normalizeForMatch('Egor Kreed'));
  });

  it('cleans remaster, feat, and radio edit suffixes from track titles', () => {
    expect(cleanTrackTitle('Bohemian Rhapsody - Remastered 2011')).toBe('Bohemian Rhapsody');
    expect(cleanTrackTitle('Starboy (feat. Daft Punk) [Radio Edit]')).toBe('Starboy');
    expect(cleanTrackTitle('Dreams - 2004 Remaster')).toBe('Dreams');
  });

  it('finds active line and word index via binary search', () => {
    const lines = [
      { timeMs: 1000, text: 'Hello bright world' },
      { timeMs: 4000, text: 'Next verse here' },
    ];
    const state = getActiveLyricState(lines, 2500);
    expect(state).not.toBeNull();
    expect(state?.index).toBe(0);
    expect(state?.nextText).toBe('Next verse here');
    expect(state?.words).toEqual(['Hello', 'bright', 'world']);
    expect(state?.activeWordIndex).toBeGreaterThanOrEqual(1);
  });

  it('detects intro and mid-track instrumental gaps for beat dots', () => {
    const lines = [
      { timeMs: 8000, text: 'First verse' },
      { timeMs: 22000, text: 'After instrumental break' },
    ];
    expect(isInstrumentalGap(lines, 2000)).toBe(true);
    expect(isInstrumentalGap(lines, 7800)).toBe(false);
    expect(isInstrumentalGap(lines, 9000)).toBe(false);
    expect(isInstrumentalGap(lines, 15000)).toBe(true);
    expect(isInstrumentalGap(lines, 21700)).toBe(false);
  });

  it('distributes plainLyrics across playable track duration', () => {
    const lines = buildPlainLyrics('[Verse 1]\nLine one\n\nLine two\nLine three', 100_000);
    expect(lines).toHaveLength(3);
    expect(lines[0].timeMs).toBe(6000);
    expect(lines[2].timeMs).toBeGreaterThan(lines[1].timeMs);
    expect(lines[2].timeMs).toBeLessThan(92_000);
  });

  it('parses Enhanced LRC <mm:ss.xx> word timestamps and selects exact active words', () => {
    const enhanced = '[00:10.00] <00:10.00>I <00:10.40>feel <00:11.80>alive\n[00:14.00] Next line';
    const parsed = parseLrc(enhanced);
    expect(parsed).toHaveLength(2);
    expect(parsed[0].text).toBe('I feel alive');
    expect(parsed[0].words).toEqual([
      { timeMs: 10_000, text: 'I' },
      { timeMs: 10_400, text: 'feel' },
      { timeMs: 11_800, text: 'alive' },
    ]);

    expect(getActiveLyricState(parsed, 10_200)?.activeWordIndex).toBe(0);
    expect(getActiveLyricState(parsed, 10_500)?.activeWordIndex).toBe(1);
    expect(getActiveLyricState(parsed, 11_750)?.activeWordIndex).toBe(1);
    expect(getActiveLyricState(parsed, 11_850)?.activeWordIndex).toBe(2);
  });

  it('weights word durations by syllables and punctuation instead of equal splits', () => {
    const line = { timeMs: 1000, text: 'I am unforgettable, yes' };
    const words = line.text.split(' ');
    const bounds = computeWordBoundariesMs(line, words, 4200);
    expect(bounds).toHaveLength(5);

    const shortWordDur = bounds[1] - bounds[0]; // "I"
    const longWordDur = bounds[3] - bounds[2]; // "unforgettable,"
    expect(longWordDur).toBeGreaterThan(shortWordDur * 2.5);
  });

  it('caps singing duration on short lines before long instrumental pauses', () => {
    const line = { timeMs: 10_000, text: 'Hey, stop now' };
    const words = line.text.split(' ');
    const bounds = computeWordBoundariesMs(line, words, 16_000);
    const totalSungMs = bounds[bounds.length - 1] - bounds[0];
    // 3 short words before a 6s gap should finish naturally (< 2.5s), not crawl for 5s
    expect(totalSungMs).toBeLessThan(2600);
    expect(totalSungMs).toBeGreaterThan(900);
  });

  it('reconciles Spotify playback clock via PLL (filters jitter, pulls drift, snaps seeks)', () => {
    const base = { progressMs: 10_000, updatedAt: 1000, isPlaying: true };

    // Small network jitter (+100ms): gentle 15% correction
    const jitter = reconcilePlaybackClock(base, { progressMs: 12_100, sampledAt: 3000, isPlaying: true }, false);
    expect(jitter.progressMs).toBeCloseTo(12_015, 0);

    // Moderate drift (+600ms): smooth 45% pull
    const moderate = reconcilePlaybackClock(base, { progressMs: 12_600, sampledAt: 3000, isPlaying: true }, false);
    expect(moderate.progressMs).toBeCloseTo(12_270, 0);

    // Large manual seek (+5000ms): instant snap
    const seek = reconcilePlaybackClock(base, { progressMs: 17_000, sampledAt: 3000, isPlaying: true }, false);
    expect(seek.progressMs).toBe(17_000);

    // Track change: instant snap
    const nextTrack = reconcilePlaybackClock(base, { progressMs: 250, sampledAt: 3000, isPlaying: true }, true);
    expect(nextTrack.progressMs).toBe(250);
  });
});

describe('palette utilities', () => {
  it('lifts dark colors and darkens bright backgrounds for readability', () => {
    const safe = ensureReadablePalette({
      primary: '#050508',
      secondary: '#0a0a0f',
      accent: '#101018',
      background: '#f5f5f5',
    });
    expect(safe.background).not.toBe('#f5f5f5');
    expect(safe.primary).not.toBe('#050508');
    expect(safe.accent).not.toBe('#101018');
  });

  it('boosts desaturated or gray colors for vivid inverted Type backdrops', () => {
    const vivid = boostVibrantColor('#808080');
    expect(vivid).toMatch(/^#[0-9a-f]{6}$/i);
    expect(vivid.toLowerCase()).not.toBe('#808080');
  });

  it('derives monochrome cover theme without forcing artificial neon colors', () => {
    const mono = deriveCoverTheme({
      primary: '#8a827b',
      secondary: '#6b6560',
      accent: '#d8d2cc',
      background: '#141210',
    });
    expect(mono.isMonochrome).toBe(true);
    expect(mono.invertedInk).toMatch(/^#[0-9a-f]{6}$/i);
    // Monochrome inverted backdrop should stay neutral/warm paper, not neon pink
    const r = parseInt(mono.invertedBg.slice(1, 3), 16);
    const g = parseInt(mono.invertedBg.slice(3, 5), 16);
    const b = parseInt(mono.invertedBg.slice(5, 7), 16);
    expect(Math.max(r, g, b) - Math.min(r, g, b)).toBeLessThan(35);
  });

  it('derives chromatic cover theme with WCAG-safe inverted ink contrast', () => {
    const darkCrimson = deriveCoverTheme({
      primary: '#991b1b',
      secondary: '#7f1d1d',
      accent: '#fbbf24',
      background: '#120406',
    });
    expect(darkCrimson.isMonochrome).toBe(false);
    expect(darkCrimson.invertedInk).toBe('#f8f8fa');

    const brightYellow = deriveCoverTheme({
      primary: '#fde047',
      secondary: '#f59e0b',
      accent: '#fef08a',
      background: '#141205',
    });
    expect(brightYellow.isMonochrome).toBe(false);
    expect(brightYellow.invertedInk).toBe('#09090b');
  });

  it('matches official music videos strictly by artist and title (including Cyrillic/Latin)', () => {
    const results = [
      {
        artistName: 'Egor Kreed',
        trackName: 'Другая песня',
        previewUrl: 'https://video.example/other.m4v',
      },
      {
        artistName: 'Egor Kreed',
        trackName: 'Невеста (Official Video)',
        previewUrl: 'https://video.example/nevesta.1920w.m4v',
      },
    ];
    const picked = pickBestMusicVideo(results, 'Егор Крид', 'Невеста');
    expect(picked?.kind).toBe('video');
    if (picked?.kind === 'video') {
      expect(picked.url).toBe('https://video.example/nevesta.1920w.m4v');
    }

    const miss = pickBestMusicVideo(results, 'Егор Крид', 'Риски');
    expect(miss).toBeNull();
  });

  it('picks official YouTube music video and rejects karaoke/covers/lyric uploads', () => {
    const ytItems = [
      {
        id: { videoId: 'karaoke123' },
        snippet: { title: 'Faouzia - WEIRDO (Karaoke Instrumental)', channelTitle: 'SingAlong' },
      },
      {
        id: { videoId: 'lyric456' },
        snippet: { title: 'Faouzia - WEIRDO (Official Lyric Video)', channelTitle: 'Faouzia' },
      },
      {
        id: { videoId: 'mv789' },
        snippet: { title: 'Faouzia - WEIRDO (Official Music Video)', channelTitle: 'Faouzia' },
      },
    ];
    const picked = pickBestYoutubeVideo(ytItems, 'Faouzia', 'WEIRDO');
    expect(picked).toEqual({
      kind: 'youtube',
      videoId: 'mv789',
      trackName: 'Faouzia - WEIRDO (Official Music Video)',
      artistName: 'Faouzia',
    });
  });

  it('maps genres to appropriate default biomes', () => {
    expect(resolveBiomeForGenres(['lo-fi', 'chill'])).toBe('pixel-horizon');
    expect(resolveBiomeForGenres(['metal', 'rock'])).toBe('pixel-plasma');
    expect(resolveBiomeForGenres(['synthwave', 'techno'])).toBe('pixel-tunnel');
    expect(resolveBiomeForGenres(['classical'])).toBe('pixel-kaleido');
  });
});

describe('kinetic 2D camera layout (zero overlap guarantee)', () => {
  it('places short and long English & Russian lines with zero AABB collisions across all rotation patterns', () => {
    const sampleLines = [
      ['tell', 'me', 'what', 'you', 'want', 'what', 'you', 'like'],
      ['я', 'чувствую', 'прикосновение', 'бесконечности', 'в', 'этой', 'ночи'],
      ['im', 'a', 'little', 'curious', 'too!'],
      ['невероятно', 'громкий', 'припев', 'разрывает', 'тишину', 'вокруг', 'нас'],
    ];

    for (let lineIdx = 0; lineIdx < 12; lineIdx++) {
      const words = sampleLines[lineIdx % sampleLines.length];
      const placed = layoutLineInWorld(words, lineIdx, 'test-track');
      expect(placed).toHaveLength(words.length);

      for (let i = 0; i < placed.length; i++) {
        for (let j = i + 1; j < placed.length; j++) {
          expect(
            boxesOverlap(placed[i].box, placed[j].box, 0),
            `Overlap detected on line ${lineIdx} between "${placed[i].word}" and "${placed[j].word}"`
          ).toBe(false);
        }
      }
    }
  });
});
