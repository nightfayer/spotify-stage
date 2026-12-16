import { memo, useEffect, useRef, useState } from 'react';
import type { MusicVideoSource } from '../lib/musicVideo';

interface MusicVideoBackdropProps {
  video: MusicVideoSource | null;
  isPlaying: boolean;
  mode: 'type-dark' | 'type-inverted' | 'webgl';
  tintColor: string;
}

/**
 * Subtle, atmospheric official music video layer rendered behind lyrics.
 * Supports both direct HD video streams (iTunes) and official YouTube IFrame embeds.
 */
export const MusicVideoBackdrop = memo(function MusicVideoBackdrop({
  video,
  isPlaying,
  mode,
  tintColor,
}: MusicVideoBackdropProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [readyKey, setReadyKey] = useState<string | null>(null);

  const sourceKey = video
    ? video.kind === 'video'
      ? `v:${video.url}`
      : `yt:${video.videoId}`
    : null;
  const isReady = Boolean(sourceKey && readyKey === sourceKey);

  // Sync play/pause for direct <video> stream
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

  const ytSrc =
    video.kind === 'youtube'
      ? `https://www.youtube-nocookie.com/embed/${encodeURIComponent(video.videoId)}?autoplay=${isPlaying ? 1 : 0}&mute=1&controls=0&disablekb=1&fs=0&iv_load_policy=3&modestbranding=1&rel=0&playsinline=1&loop=1&playlist=${encodeURIComponent(video.videoId)}&enablejsapi=1`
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
          onError={() => setReadyKey(null)}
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
            setReadyKey(sourceKey);
          }}
        />
      )}
      <div className="mv-scrim" />
    </div>
  );
});
