import { useEffect, useState } from 'react';

/**
 * FaceImage — the resident's unique AI-generated face (thispersondoesnotexist),
 * served from /faces/{channelNumber}.jpg. Falls back to the initial avatar
 * (colored circle) if the face file doesn't exist yet.
 */
export default function FaceImage({
  channelNumber,
  fallback,
  color,
  size,
  className,
  style,
}: {
  channelNumber: number;
  fallback: string;
  color?: string;
  size?: number;
  className?: string;
  style?: React.CSSProperties;
}) {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
  }, [channelNumber]);
  const hasExplicitSize = size != null;
  const fallbackSizeStyle = hasExplicitSize
    ? { width: size, height: size, minWidth: size, minHeight: size, fontSize: Math.round(size / 2.4) }
    : {};
  const imgSizeStyle = hasExplicitSize
    ? { width: size, height: size, minWidth: size, minHeight: size }
    : !className
      ? { width: 44, height: 44, minWidth: 44, minHeight: 44 }
      : {};

  if (failed) {
    return (
      <div
        className={className ?? 'geo-avatar'}
        style={{
          background: color,
          aspectRatio: '1 / 1',
          flexShrink: 0,
          ...fallbackSizeStyle,
          ...style,
        }}
      >
        {fallback}
      </div>
    );
  }
  return (
    <img
      src={`/faces/${channelNumber}.jpg`}
      alt={fallback}
      className={className}
      loading="lazy"
      onError={() => setFailed(true)}
      style={{
        display: 'block',
        aspectRatio: '1 / 1',
        borderRadius: 10,
        objectFit: 'cover',
        objectPosition: 'center 20%',
        flexShrink: 0,
        background: color,
        ...imgSizeStyle,
        ...style,
      }}
    />
  );
}
