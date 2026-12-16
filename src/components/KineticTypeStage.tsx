import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { layoutLineInWorld, type WordVariant } from '../lib/kineticLayout';
import type { ActiveLyricState } from '../lib/lyrics';
import { boostVibrantColor } from '../lib/palette';
import type { FontStyleMode, TrackState } from '../types';
import type { PlaybackClock } from './BouncingBall';

interface KineticTypeStageProps {
  track: TrackState;
  activeLyric: ActiveLyricState | null;
  isInterlude: boolean;
  beatRef: React.RefObject<HTMLDivElement | null>;
  clockRef: React.RefObject<PlaybackClock>;
  spectrumRef: React.RefObject<Uint8Array | null>;
  fontStyle: FontStyleMode;
}

const VOWEL_RE = /[aeiouyаеёиоуыэюя]/i;

interface TypedChar {
  ch: string;
  isEchoVowel: boolean;
}

/**
 * Expands a sustained vocal word into a sequence of characters with repeated vowels
 * so it literally types out like "w e e e e i r d o o o o" while active.
 */
function buildTypedVocalChars(word: string): TypedChar[] {
  const chars = Array.from(word);
  const vowelIndices: number[] = [];
  for (let i = 0; i < chars.length; i++) {
    if (VOWEL_RE.test(chars[i])) vowelIndices.push(i);
  }
  const repeatAt = new Map<number, number>();
  if (vowelIndices.length > 0) {
    const lastV = vowelIndices[vowelIndices.length - 1];
    repeatAt.set(lastV, 3); // e.g. "o" -> "oooo"
    if (vowelIndices.length >= 2) {
      const firstV = vowelIndices[0];
      if (lastV - firstV >= 2) {
        repeatAt.set(firstV, 3); // e.g. "e" -> "eeee"
      }
    }
  }

  const out: TypedChar[] = [];
  for (let i = 0; i < chars.length; i++) {
    out.push({ ch: chars[i], isEchoVowel: false });
    const extra = repeatAt.get(i) ?? 0;
    for (let k = 0; k < extra; k++) {
      out.push({ ch: chars[i], isEchoVowel: true });
    }
  }
  return out;
}

function getViewportScale(): number {
  if (typeof window === 'undefined') return 1;
  const scale = Math.min(window.innerWidth / 1280, window.innerHeight / 720);
  return Number(Math.min(1.3, Math.max(0.45, scale)).toFixed(3));
}

export const KineticTypeStage = memo(function KineticTypeStage({
  track,
  activeLyric,
  isInterlude,
  beatRef,
  clockRef,
  spectrumRef,
  fontStyle,
}: KineticTypeStageProps) {
  const topProgressFillRef = useRef<HTMLDivElement | null>(null);
  const eqBarRefs = useRef<(HTMLSpanElement | null)[]>([]);
  const liveRibbonRefs = useRef<(HTMLSpanElement | null)[]>([]);
  const stageLocalRef = useRef<HTMLDivElement | null>(null);
  const pointerTargetRef = useRef<{ x: number; y: number; activeAt: number }>({
    x: 0,
    y: 0,
    activeAt: 0,
  });
  const [fontsLoadedTick, setFontsLoadedTick] = useState(0);
  const [viewportScale, setViewportScale] = useState(getViewportScale);

  // Unified 60+ FPS GPU-composited audio-reactive driver:
  // 1) Variable font morphing (wght + wdth from live FFT bass/energy)
  // 2) Vocal mid-band bloom & Section Drop Overdrive (--vocal-glow, --drop-drive)
  // 3) Live 24-bar thin FFT ribbon during lyrics + 16-bar mirrored FFT during interludes
  // 4) Interactive 3D mouse parallax + autonomous ambient camera breathing
  useEffect(() => {
    const onPointerMove = (e: PointerEvent) => {
      const nx = (e.clientX / Math.max(1, window.innerWidth) - 0.5) * 2;
      const ny = (e.clientY / Math.max(1, window.innerHeight) - 0.5) * 2;
      pointerTargetRef.current = { x: nx, y: ny, activeAt: performance.now() };
    };
    window.addEventListener('pointermove', onPointerMove, { passive: true });

    let rafId = 0;
    let lastNowMs = performance.now();
    let smoothTiltX = 0;
    let smoothTiltY = 0;
    let smoothBass = 0;
    let smoothVocal = 0;
    let sustainTimerMs = 0;
    let smoothSustain = 0;
    let smoothDrop = 0;
    let lastWght = -1;
    let lastWdth = -1;

    const step = (nowMs: number) => {
      rafId = requestAnimationFrame(step);
      if (document.hidden) return;
      const dtMs = Math.min(50, Math.max(1, nowMs - lastNowMs));
      lastNowMs = nowMs;

      const spec = spectrumRef.current;
      let rawBass = 0;
      let rawVocal = 0;

      if (spec && spec.length >= 64) {
        let bassSum = 0;
        for (let i = 0; i < 6; i++) bassSum += spec[i];
        rawBass = bassSum / (6 * 255);

        let vocalSum = 0;
        for (let i = 8; i < 28; i++) vocalSum += spec[i];
        rawVocal = vocalSum / (20 * 255);

        if (isInterlude) {
          for (let i = 0; i < 16; i++) {
            const bar = eqBarRefs.current[i];
            if (!bar) continue;
            const distFromCenter = Math.abs(i - 7.5) / 7.5;
            const binIdx = Math.min(63, Math.floor(distFromCenter * 44));
            const amp = spec[binIdx] / 255;
            bar.style.transform = `scaleY(${(0.14 + amp * 1.35).toFixed(3)})`;
          }
        } else {
          for (let i = 0; i < 24; i++) {
            const bar = liveRibbonRefs.current[i];
            if (!bar) continue;
            const distFromCenter = Math.abs(i - 11.5) / 11.5;
            const binIdx = Math.min(63, Math.floor(distFromCenter * 50));
            const amp = spec[binIdx] / 255;
            bar.style.transform = `scaleY(${(0.12 + amp * 1.45).toFixed(3)})`;
          }
        }
      }

      // Fast attack, smooth musical release for variable axes & drop overdrive
      smoothBass += (rawBass - smoothBass) * (rawBass > smoothBass ? 0.35 : 0.14);
      smoothVocal += (rawVocal - smoothVocal) * (rawVocal > smoothVocal ? 0.3 : 0.14);

      // Vocal Sustain detector: uses smoothed mid-band energy so vibrato doesn't reset the hold timer
      if (smoothVocal > 0.16) {
        sustainTimerMs = Math.min(1400, sustainTimerMs + dtMs);
      } else {
        sustainTimerMs = Math.max(0, sustainTimerMs - dtMs * 2.2);
      }
      const fftSustain = sustainTimerMs > 180 ? Math.min(1, (sustainTimerMs - 180) / 520) : 0;
      smoothSustain += (fftSustain - smoothSustain) * (fftSustain > smoothSustain ? 0.25 : 0.12);

      const dropTarget = smoothBass > 0.56 ? Math.min(1, (smoothBass - 0.52) * 2.6) : 0;
      smoothDrop += (dropTarget - smoothDrop) * (dropTarget > smoothDrop ? 0.32 : 0.08);

      // Interactive mouse 3D tilt (±3.2°) with fallback to gentle autonomous breathing after 4s idle
      const ptr = pointerTargetRef.current;
      const idle = nowMs - ptr.activeAt > 4000;
      const targetX = idle ? Math.sin(nowMs * 0.00055) * 0.45 : ptr.x;
      const targetY = idle ? Math.cos(nowMs * 0.00042) * 0.35 : ptr.y;
      smoothTiltX += (targetX - smoothTiltX) * 0.08;
      smoothTiltY += (targetY - smoothTiltY) * 0.08;

      const stage = stageLocalRef.current;
      if (stage) {
        const wght = Math.round(580 + smoothBass * 310);
        // Stretch width axis aggressively up to 151 on sustained vocal notes
        const wdth = Math.min(151, Math.round(92 + smoothBass * 20 + smoothVocal * 10 + smoothSustain * 48));
        if (Math.abs(wght - lastWght) >= 4) {
          lastWght = wght;
          stage.style.setProperty('--vf-wght', String(wght));
        }
        if (Math.abs(wdth - lastWdth) >= 1) {
          lastWdth = wdth;
          stage.style.setProperty('--vf-wdth', String(wdth));
        }
        stage.style.setProperty('--vocal-glow', smoothVocal.toFixed(3));
        stage.style.setProperty('--vocal-sustain', smoothSustain.toFixed(3));
        stage.style.setProperty('--drop-drive', smoothDrop.toFixed(3));
        stage.style.setProperty('--tilt-x', `${(smoothTiltX * 3.2).toFixed(2)}deg`);
        stage.style.setProperty('--tilt-y', `${(-smoothTiltY * 2.6).toFixed(2)}deg`);
      }
    };

    rafId = requestAnimationFrame(step);
    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener('pointermove', onPointerMove);
    };
  }, [isInterlude, spectrumRef]);

  // Re-measure word widths once web fonts (Manrope / Playfair / Rubik) finish loading
  useEffect(() => {
    let cancelled = false;
    void document.fonts?.ready.then(() => {
      if (!cancelled) setFontsLoadedTick((n) => n + 1);
    });
    const onResize = () => setViewportScale(getViewportScale());
    window.addEventListener('resize', onResize, { passive: true });
    return () => {
      cancelled = true;
      window.removeEventListener('resize', onResize);
    };
  }, []);

  // Smooth 60+ FPS GPU-composited top progress bar driven directly from clockRef
  useEffect(() => {
    let rafId = 0;
    let lastRatioStr = '';
    const duration = Math.max(1, track.durationMs);
    const tick = () => {
      rafId = requestAnimationFrame(tick);
      if (document.hidden) return;
      const fill = topProgressFillRef.current;
      if (!fill) return;
      const clock = clockRef.current;
      const liveMs = clock.isPlaying
        ? clock.progressMs + (performance.now() - clock.updatedAt)
        : clock.progressMs;
      const ratioStr = Math.min(1, Math.max(0, liveMs / duration)).toFixed(4);
      if (ratioStr !== lastRatioStr) {
        lastRatioStr = ratioStr;
        fill.style.transform = `scaleX(${ratioStr})`;
      }
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [clockRef, track.durationMs]);

  const lineIndex = activeLyric ? activeLyric.index : 0;
  const words = useMemo(() => {
    if (activeLyric && activeLyric.words.length > 0) return activeLyric.words;
    return track.title.split(/\s+/).filter(Boolean);
  }, [activeLyric, track.title]);

  const placedWords = useMemo(() => {
    void fontsLoadedTick;
    return layoutLineInWorld(words, lineIndex, track.id);
  }, [fontsLoadedTick, lineIndex, track.id, words]);

  const activeWordIdx = activeLyric
    ? Math.min(placedWords.length - 1, Math.max(0, activeLyric.activeWordIndex))
    : placedWords.length - 1;

  const focusWord = placedWords[activeWordIdx] ?? placedWords[0];

  // Seamless cross-line continuity: keep the outgoing line's last word whipping away for 250ms
  const lineKey = `${track.id}-${lineIndex}`;
  const [exitingEcho, setExitingEcho] = useState<{
    key: string;
    word: string;
    variant: WordVariant;
    fontSize: number;
  } | null>(null);
  const prevLineRef = useRef<{
    key: string;
    word: string;
    variant: WordVariant;
    fontSize: number;
  }>({
    key: lineKey,
    word: focusWord?.word ?? '',
    variant: focusWord?.variant ?? 'solid',
    fontSize: focusWord?.fontSize ?? 80,
  });

  useEffect(() => {
    if (prevLineRef.current.key !== lineKey) {
      const leaving = prevLineRef.current;
      if (leaving.word) {
        setExitingEcho(leaving);
        const t = window.setTimeout(() => setExitingEcho(null), 260);
        prevLineRef.current = {
          key: lineKey,
          word: focusWord?.word ?? '',
          variant: focusWord?.variant ?? 'solid',
          fontSize: focusWord?.fontSize ?? 80,
        };
        return () => window.clearTimeout(t);
      }
    }
    if (focusWord) {
      prevLineRef.current = {
        key: lineKey,
        word: focusWord.word,
        variant: focusWord.variant,
        fontSize: focusWord.fontSize,
      };
    }
  }, [focusWord, lineKey]);

  const vibrantPrimary = useMemo(
    () => boostVibrantColor(track.palette.primary),
    [track.palette.primary]
  );

  // High-contrast After Effects color inversion flip every 2 lines (Dark/Color <-> Color/Black)
  const isInverted = !isInterlude && Math.floor(lineIndex / 2) % 2 === 1;
  const isPhraseEndPullBack = placedWords.length >= 3 && activeWordIdx === placedWords.length - 1;
  const isShortHook = placedWords.length <= 2;

  // Trigger razor-sharp AE diagonal shutter wipe whenever Dark <-> Color inversion flips
  const prevInvertedRef = useRef(isInverted);
  const [wipeTick, setWipeTick] = useState(0);
  useEffect(() => {
    if (prevInvertedRef.current !== isInverted) {
      prevInvertedRef.current = isInverted;
      setWipeTick((n) => n + 1);
    }
  }, [isInverted]);

  // Pick at most ONE solid non-hero accent word per line for the editorial Highlight Marker Sweep
  const highlightWordIdx = useMemo(() => {
    if (placedWords.length < 3) return -1;
    const punctIdx = placedWords.findIndex(
      (w) => !w.isHero && w.variant === 'solid' && /[!?]$/.test(w.word)
    );
    if (punctIdx >= 0) return punctIdx;
    const candidate = placedWords.find((w) => !w.isHero && w.variant === 'solid' && w.wordIndex > 0);
    return candidate ? candidate.wordIndex : -1;
  }, [placedWords]);

  const cameraStyle = useMemo(() => {
    const baseZoom = focusWord ? focusWord.zoom * viewportScale : viewportScale;
    const finalZoom = isPhraseEndPullBack ? baseZoom * 0.88 : baseZoom;
    return {
      '--cam-x': focusWord ? focusWord.x : 0,
      '--cam-y': focusWord ? focusWord.y : 0,
      '--cam-rot': focusWord ? focusWord.rot : 0,
      '--cam-zoom': Number(finalZoom.toFixed(3)),
    } as React.CSSProperties;
  }, [focusWord, isPhraseEndPullBack, viewportScale]);

  const lineNumLabel = String(lineIndex + 1).padStart(2, '0');
  const showFloatingCover = !isInterlude && Boolean(track.coverUrl) && lineIndex % 2 === 0;
  const coverCornerCls = lineIndex % 4 === 0 ? 'pos-top-left' : 'pos-bottom-right';

  return (
    <div
      ref={(node) => {
        stageLocalRef.current = node;
        if (beatRef) {
          beatRef.current = node;
        }
      }}
      className={`reels-type-stage ae-canvas-stage font-${fontStyle} ${isInverted ? 'is-inverted' : 'is-dark'}`}
      style={
        {
          '--reel-primary': vibrantPrimary,
          '--reel-secondary': track.palette.secondary,
          '--reel-accent': track.palette.accent,
          '--reel-bg': track.palette.background,
        } as React.CSSProperties
      }
    >
      {/* Digital Vagueness atmospheric light bleed (dark frames only, parallax-coupled) */}
      {!isInverted && <div className="ae-ambient-glow" style={cameraStyle} aria-hidden="true" />}

      {/* Razor-thin top progress hairline */}
      <div className="reels-top-progress" aria-hidden="true">
        <div ref={topProgressFillRef} className="reels-top-progress-fill" />
      </div>

      {/* AE Diagonal Shutter Wipe Cut on Dark <-> Color inversion flips */}
      {wipeTick > 0 && <div key={`wipe-${wipeTick}`} className="ae-color-wipe" aria-hidden="true" />}

      {/* Subtle Editorial Viewfinder Crosshairs, Parallax Line Number & Mixed-Media Floating Cover */}
      {!isInterlude && (
        <div className="ae-parallax-backdrop" style={cameraStyle} aria-hidden="true">
          <span className="ae-watermark-num">{lineNumLabel}</span>
          {showFloatingCover && track.coverUrl && (
            <div className={`ae-floating-cover ${coverCornerCls}`}>
              <img src={track.coverUrl} alt="" crossOrigin="anonymous" referrerPolicy="no-referrer" />
            </div>
          )}
          <span className="ae-viewfinder-mark top-left">+</span>
          <span className="ae-viewfinder-mark top-right">LN // {lineNumLabel}</span>
          <span className="ae-viewfinder-mark bottom-left">+</span>
          <span className="ae-viewfinder-mark bottom-right">+</span>
        </div>
      )}

      {/* Signature Intro / Interlude Pulsing Circle + Live 16-Bar FFT Ribbon OR Continuous 2D Camera */}
      {isInterlude ? (
        <div className="ae-intro-circle-wrap" aria-hidden="true">
          <span className="ae-intro-circle" />
          <div className="ae-interlude-eq">
            {Array.from({ length: 16 }).map((_, idx) => (
              <span
                key={idx}
                ref={(el) => {
                  eqBarRefs.current[idx] = el;
                }}
                className="ae-interlude-bar"
              />
            ))}
          </div>
        </div>
      ) : (
        <div className="ae-camera-viewport" key={`line-${lineKey}`}>
          {exitingEcho && (
            <div
              className={`ae-line-echo variant-${exitingEcho.variant}`}
              key={`echo-${exitingEcho.key}`}
              style={{ '--wsize': `${exitingEcho.fontSize}px` } as React.CSSProperties}
              aria-hidden="true"
            >
              <span className="ae-world-word-text">{exitingEcho.word}</span>
            </div>
          )}
          <div className="ae-camera-rig" style={cameraStyle}>
            {placedWords.map((item) => {
              const isActive = item.wordIndex === activeWordIdx;
              const age = activeWordIdx - item.wordIndex;
              const hasPunctuation = /[!?]$/.test(item.word);
              const hasHighlight = item.wordIndex === highlightWordIdx;
              // Detect elongated / sustained vocal words via:
              // 1) explicit stretched spelling ("beliiiiieve", "meeeee", "даааа", "...")
              // 2) generous time-per-word (>= 520ms) OR final sustained word of a >= 3.2s phrase
              const hasStretchedSpelling = /([a-zA-Zа-яА-ЯёЁ])\1{2,}|\.{2,}|…/.test(item.word);
              const lineDurMs = activeLyric ? activeLyric.lineDurationMs : 0;
              const avgWordMs = lineDurMs / Math.max(1, placedWords.length);
              const isLastWord = item.wordIndex === placedWords.length - 1;
              const isVocalStretch =
                hasStretchedSpelling ||
                (avgWordMs >= 520 && (item.isHero || isLastWord)) ||
                (lineDurMs >= 3200 && isLastWord);
              // Selectively trigger expressive letter-by-letter reveals on standout moments:
              // short 1-2 word hooks, accent punctuation words, or hero words on alternating lines
              const isLetterMoment =
                isShortHook ||
                hasPunctuation ||
                isVocalStretch ||
                (item.isHero && lineIndex % 2 === 0);
              const useLetterSplit =
                isLetterMoment && item.word.length >= 2 && item.word.length <= 14;
              const typedVocalChars =
                isVocalStretch && useLetterSplit ? buildTypedVocalChars(item.word) : null;
              const letterStyleIdx = (lineIndex + item.wordIndex) % 4;
              const letterStyleCls = useLetterSplit
                ? letterStyleIdx === 0
                  ? 'letter-fx-wave'
                  : letterStyleIdx === 1
                    ? 'letter-fx-elastic'
                    : letterStyleIdx === 2
                      ? 'letter-fx-flip'
                      : 'letter-fx-type'
                : '';
              const showEchoClones = isActive && (item.isHero || isShortHook || isVocalStretch);
              const stateCls = isActive
                ? 'is-active'
                : age === 1
                  ? 'is-spoken'
                  : age > 1
                    ? 'is-spoken-far'
                    : 'is-upcoming';
              return (
                <div
                  key={item.id}
                  className={`ae-world-word variant-${item.variant} ${stateCls} ${hasPunctuation ? 'has-accent-mark' : ''} ${hasHighlight ? 'has-highlight-sweep' : ''} ${isVocalStretch ? 'is-vocal-stretch' : ''} ${useLetterSplit ? `has-letter-split ${letterStyleCls}` : ''}`}
                  style={
                    {
                      '--wx': `${item.x}px`,
                      '--wy': `${item.y}px`,
                      '--wrot': `${item.rot}deg`,
                      '--wsize': `${item.fontSize}px`,
                    } as React.CSSProperties
                  }
                >
                  {isShortHook && isActive && (
                    <span className="ae-hook-ring" key={`ring-${item.id}`} aria-hidden="true" />
                  )}
                  {showEchoClones && (
                    <>
                      <span className="ae-word-clone clone-up" key={`cu-${item.id}`} aria-hidden="true">
                        {item.word}
                      </span>
                      <span className="ae-word-clone clone-down" key={`cd-${item.id}`} aria-hidden="true">
                        {item.word}
                      </span>
                    </>
                  )}
                  <span className="ae-world-word-text">
                    {typedVocalChars
                      ? typedVocalChars.map((tc, idx) => (
                          <span
                            key={idx}
                            className={`ae-letter-mask ${tc.isEchoVowel ? 'is-echo-vowel-mask' : ''}`}
                          >
                            <span
                              className={`ae-letter ae-vocal-typed-char ${tc.isEchoVowel ? 'is-echo-vowel' : ''}`}
                              style={{ '--li': idx } as React.CSSProperties}
                            >
                              {tc.ch}
                            </span>
                          </span>
                        ))
                      : useLetterSplit
                        ? Array.from(item.word).map((ch, idx) => (
                            <span key={idx} className="ae-letter-mask">
                              <span
                                className="ae-letter"
                                style={{ '--li': idx } as React.CSSProperties}
                              >
                                {ch}
                              </span>
                            </span>
                          ))
                        : item.word}
                  </span>
                </div>
              );
            })}
          </div>
          {/* Ultra-thin live 24-bar FFT spectrum ribbon active during vocals */}
          <div className="ae-live-ribbon" aria-hidden="true">
            {Array.from({ length: 24 }).map((_, idx) => (
              <span
                key={idx}
                ref={(el) => {
                  liveRibbonRefs.current[idx] = el;
                }}
                className="ae-live-ribbon-bar"
              />
            ))}
          </div>
        </div>
      )}
    </div>
  );
});
