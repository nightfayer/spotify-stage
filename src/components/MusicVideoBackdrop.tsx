import { memo, useEffect, useRef, useState } from 'react';

interface MusicVideoBackdropProps {
  videoUrl: string | null;
  isPlaying: boolean;
  mode: 'type-dark' | 'type-inverted' | 'webgl';
  tintColor: string;
}

/**
 * Subtle, atmospheric official music video layer rendered behind lyrics.
 * Automatically syncs play/pause with Spotify playback and fades in smoothly once buffered.
 */
export const MusicVideoBackdrop = memo(function MusicVideoBackdrop({
  videoUrl,
  isPlaying,
  mode,
  tintColor,
}: MusicVideoBackdropProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [readyUrl, setReadyUrl] = useState<string | null>(null);

  const isReady = Boolean(videoUrl && readyUrl === videoUrl);

  useEffect(() => {
    const el = videoRef.current;
    if (!el || !videoUrl) return;
    if (isPlaying) {
      const p = el.play();
      if (p && typeof p.catch === 'function') {
        p.catch(() => {
          // Ignore autoplay restriction errors until next user gesture
        });
      }
    } else {
      el.pause();
    }
  }, [isPlaying, videoUrl, isReady]);

  if (!videoUrl) return null;

  return (
    <div
      className={`mv-backdrop mv-mode-${mode} ${isReady ? 'is-ready' : ''}`}
      style={{ '--mv-tint': tintColor } as React.CSSProperties}
      aria-hidden="true"
    >
      <video
        ref={videoRef}
        key={videoUrl}
        className="mv-video"
        src={videoUrl}
        muted
        loop
        playsInline
        autoPlay={isPlaying}
        preload="auto"
        onCanPlay={() => setReadyUrl(videoUrl)}
        onError={() => setReadyUrl(null)}
      />
      <div className="mv-scrim" />
    </div>
  );
});
