import { useEffect, useState } from 'react';
import { formatGpsPair, openStreetMapUrl } from '../../convex/geo/locationHistoryLogic';
import FaceImage from './FaceImage';
import { formatCh } from './types';

export interface ProfileCardProps {
  channelNumber: number;
  name: string;
  age: number;
  role: string;
  archetype: string;
  color: string;
  traits: string[];
  townName: string;
  activity: string;
  location: string;
  lat?: number;
  lng?: number;
  address?: string;
  walkedMeters?: number;
  bearingLabel?: string;
  localTime?: string;
  weather?: string | null;
  onClose: () => void;
}

export default function ProfileCard({
  channelNumber,
  name,
  age,
  role,
  archetype,
  color,
  traits,
  townName,
  activity,
  location,
  lat,
  lng,
  address,
  walkedMeters,
  bearingLabel,
  localTime,
  weather,
  onClose,
}: ProfileCardProps) {
  const [copied, setCopied] = useState(false);
  const [copyErr, setCopyErr] = useState<string | null>(null);
  const shareUrl =
    typeof window !== 'undefined' ? `${window.location.origin}/?ch=${channelNumber}` : `/?ch=${channelNumber}`;
  const shareTitle = `${name} (${formatCh(channelNumber)}): ${activity} in ${townName}`;
  const shareText = `${name} (${age}, ${role}) is currently ${activity} at ${location} in ${townName}. Watch live on AI Town TV:`;

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const handleCopy = async () => {
    try {
      setCopyErr(null);
      await navigator.clipboard.writeText(shareUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopyErr('Clipboard blocked; copy URL from address bar.');
    }
  };

  const handleNativeShare = async () => {
    if (typeof navigator !== 'undefined' && navigator.share) {
      try {
        await navigator.share({ title: shareTitle, text: shareText, url: shareUrl });
      } catch {
        /* user cancelled */
      }
    } else {
      await handleCopy();
    }
  };

  return (
    <div className="tv-profile-backdrop" onClick={onClose} role="dialog" aria-modal="true" aria-label={`${name} profile card`}>
      <div
        className="tv-profile-card"
        style={{ '--card-accent': color || '#d8ff3e' } as React.CSSProperties}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="tv-profile-top">
          <div className="tv-profile-badges">
            <span className="tv-profile-ch">
              <span className="tv-profile-live-dot" />
              {formatCh(channelNumber)} · LIVE
            </span>
            <span className="tv-profile-arch">{archetype.replace(/_/g, ' ')}</span>
          </div>
          <button type="button" className="tv-profile-close" onClick={onClose} aria-label="Close profile card">
            ✕
          </button>
        </div>

        <div className="tv-profile-hero">
          <div className="tv-profile-avatar">
            <FaceImage
              channelNumber={channelNumber}
              fallback={name.slice(0, 2).toUpperCase()}
              color={color}
              className="tv-profile-face"
            />
          </div>
          <div className="tv-profile-id">
            <h2 className="tv-profile-name">{name}</h2>
            <div className="tv-profile-role">
              {role} · Age {age}
            </div>
            <div className="tv-profile-traits">
              {traits.slice(0, 4).map((t) => (
                <span key={t} className="tv-profile-trait">
                  {t}
                </span>
              ))}
            </div>
          </div>
        </div>

        <div className="tv-profile-status-box">
          <div className="tv-profile-status-kicker">LIVE ON AIR</div>
          <div className="tv-profile-activity">{activity}</div>
          <div className="tv-profile-location">
            {location} · {townName}
            {localTime ? ` · ${localTime}` : ''}
            {weather ? ` · ${weather}` : ''}
          </div>
          {lat !== undefined && lng !== undefined ? (
            <div className="mono" style={{ fontSize: 11, marginTop: 5, color: 'var(--accent)' }}>
              GPS {formatGpsPair(lat, lng, 6)}
              {address ? ` · ${address}` : ''}
              {walkedMeters !== undefined ? ` · ${walkedMeters.toLocaleString()}m` : ''}
              {bearingLabel ? ` (${bearingLabel})` : ''} ·{' '}
              <a
                href={openStreetMapUrl(lat, lng)}
                target="_blank"
                rel="noreferrer"
                style={{ color: 'inherit', textDecoration: 'underline' }}
              >
                OpenStreetMap ↗
              </a>
            </div>
          ) : null}
        </div>

        <div className="tv-profile-actions">
          <button type="button" className="tv-profile-btn primary" onClick={handleNativeShare}>
            Share Channel
          </button>
          <button type="button" className="tv-profile-btn" onClick={handleCopy}>
            {copied ? '✓ Link Copied' : 'Copy Link'}
          </button>
        </div>
        {copyErr ? (
          <div className="geo-hint" style={{ color: '#f08c7a', marginTop: 6 }}>
            {copyErr}
          </div>
        ) : null}
      </div>
    </div>
  );
}
