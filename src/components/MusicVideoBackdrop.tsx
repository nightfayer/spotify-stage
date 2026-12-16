import { memo, useEffect, useRef, useState } from 'react';
import type { MusicVideoSource } from '../lib/musicVideo';

interface MusicVideoBackdropProps {
  videos: MusicVideoSource[];
  isPlaying: boolean;
  mode: 'type-dark' | 'type-inverted' | 'webgl';
  tintColor: string;
  onActiveSourceChange?: (source: MusicVideoSource | null) => void;
}

/**
 * Subtle, atmospheric official music video layer rendered behind lyrics.
 * Tries candidates in order (YouTube -> iTunes HD) and automatically falls back
 * to iTunes if a YouTube embed is blocked, unembeddable, unavailable, or times out.
 */
export const MusicVideoBackdrop = memo(function MusicVideoBackdrop({
  videos,
  isPlaying,
  mode,
  tintColor,
  onActiveSourceChange,
}: MusicVideoBackdropProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [activeIdx, setActiveIdx] = useState(0);
  const [readyKey, setReadyKey] = useState<string | null>(null);

  // Reset to first candidate whenever the track's candidate list changes
  const listSignature = videos
    .map((v) => (v.kind === 'video' ? `v:${v.url}` : `yt:${v.videoId}`))
    .join('|');
  useEffect(() => {
    setActiveIdx(0);
    setReadyKey(null);
  }, [listSignature]);

  const video = videos[activeIdx] ?? null;
  const hasFallback = activeIdx + 1 < videos.length;
  const sourceKey = video
    ? video.kind === 'video'
      ? `v:${video.url}`
      : `yt:${video.videoId}`
    : null;
  const isReady = Boolean(sourceKey && readyKey === sourceKey);

  useEffect(() => {
    onActiveSourceChange?.(video);
  }, [onActiveSourceChange, video]);

  // Sync play/pause for direct <video> stream (iTunes HD)
  useEffect(() => {
    if (!video || video.kind !== 'video') return;
    const el = videoRef.current;
    if (!el) return;
    if (isPlaying) {
      const p = el.play();
      if (p && typeof p.catch === 'function') {
        p.catch(() => {
          // Ignore autoplay restriction until user gesture
        });
      }
    } else {
      el.pause();
    }
  }, [isPlaying, video, isReady]);

  // Listen to YouTube IFrame API messages to detect playback vs errors/unavailability
  useEffect(() => {
    if (!video || video.kind !== 'youtube' || !sourceKey) return;

    let playingConfirmed = false;
    let settled = false;

    const triggerFallback = () => {
      if (settled) return;
      settled = true;
      setReadyKey(null);
      setActiveIdx((prev) => prev + 1);
    };

    const onMessage = (event: MessageEvent) => {
      if (
        typeof event.origin === 'string' &&
        !event.origin.includes('youtube.com') &&
        !event.origin.includes('youtube-nocookie.com')
      ) {
        return;
      }
      let payload: unknown = event.data;
      if (typeof payload === 'string') {
        try {
          payload = JSON.parse(payload);
        } catch {
          return;
        }
      }
      if (!payload || typeof payload !== 'object') return;
      const msg = payload as {
        event?: string;
        info?: number | { playerState?: number; errorCode?: number };
      };

      // Official YouTube IFrame API error event (codes 2, 5, 100, 101, 150 = unavailable / unembeddable)
      if (msg.event === 'onError') {
        triggerFallback();
        return;
      }

      if (msg.event === 'infoDelivery' && msg.info && typeof msg.info === 'object') {
        if (typeof msg.info.errorCode === 'number' && msg.info.errorCode > 0) {
          triggerFallback();
          return;
        }
        // playerState === 1 means YouTube video is actually playing
        if (msg.info.playerState === 1) {
          playingConfirmed = true;
          setReadyKey(sourceKey);
        }
      }
    };

    window.addEventListener('message', onMessage);

    // If YouTube fails to start playing within 6s (e.g. blocked network or silent embed restriction),
    // seamlessly fall back to iTunes HD
    const timeoutId = window.setTimeout(() => {
      if (!playingConfirmed && isPlaying && hasFallback) {
        triggerFallback();
      }
    }, 6000);

    return () => {
      window.removeEventListener('message', onMessage);
      window.clearTimeout(timeoutId);
    };
  }, [hasFallback, isPlaying, sourceKey, video]);

  // Sync play/pause for YouTube IFrame via official postMessage API
  useEffect(() => {
    if (!video || video.kind !== 'youtube' || !isReady) return;
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    const sendCmd = (func: string) => {
      win.postMessage(JSON.stringify({ event: 'command', func, args: [] }), '*');
    };
    sendCmd('mute');
    sendCmd(isPlaying ? 'playVideo' : 'pauseVideo');
  }, [isPlaying, video, isReady]);

  if (!video || !sourceKey) return null;

  const originParam =
    typeof window !== 'undefined' && window.location.origin
      ? `&origin=${encodeURIComponent(window.location.origin)}`
      : '';
  const ytSrc =
    video.kind === 'youtube'
      ? `https://www.youtube-nocookie.com/embed/${encodeURIComponent(video.videoId)}?autoplay=${isPlaying ? 1 : 0}&mute=1&controls=0&disablekb=1&fs=0&iv_load_policy=3&modestbranding=1&rel=0&playsinline=1&loop=1&playlist=${encodeURIComponent(video.videoId)}&enablejsapi=1${originParam}`
      : null;

  return (
    <div
      className={`mv-backdrop mv-mode-${mode} ${isReady ? 'is-ready' : ''}`}
      style={{ '--mv-tint': tintColor } as React.CSSProperties}
      aria-hidden="true"
    >
      {video.kind === 'video' ? (
        <video
          ref={videoRef}
          key={sourceKey}
          className="mv-video"
          src={video.url}
          muted
          loop
          playsInline
          autoPlay={isPlaying}
          preload="auto"
          onCanPlay={() => setReadyKey(sourceKey)}
          onError={() => {
            setReadyKey(null);
            setActiveIdx((prev) => prev + 1);
          }}
        />
      ) : (
        <iframe
          ref={iframeRef}
          key={sourceKey}
          className="mv-iframe"
          src={ytSrc ?? undefined}
          title={video.trackName}
          allow="autoplay; encrypted-media; picture-in-picture"
          tabIndex={-1}
          onLoad={() => {
            const win = iframeRef.current?.contentWindow;
            if (win) {
              win.postMessage(JSON.stringify({ event: 'listening' }), '*');
              win.postMessage(JSON.stringify({ event: 'command', func: 'mute', args: [] }), '*');
              if (isPlaying) {
                win.postMessage(JSON.stringify({ event: 'command', func: 'playVideo', args: [] }), '*');
              }
            }
            // If there is no fallback, reveal immediately; otherwise wait for playerState === 1
            if (!hasFallback) {
              setReadyKey(sourceKey);
            }
          }}
          onError={() => {
            setReadyKey(null);
            setActiveIdx((prev) => prev + 1);
          }}
        />
      )}
      <div className="mv-scrim" />
    </div>
  );
});
