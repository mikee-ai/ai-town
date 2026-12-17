import { trackSponsorClick, type Sponsorship } from './useSponsorship';

/**
 * A paid billboard (town panel) or sponsored feed post (network feed). It is
 * labelled SPONSORED, and a click is reported so a cpc campaign can be billed.
 */
export default function SponsoredCard({
  sponsor,
  variant,
}: {
  sponsor: Sponsorship;
  variant: 'billboard' | 'feed';
}) {
  return (
    <div
      className={`sponsored-card sponsored-${variant}`}
      role="note"
      aria-label="Sponsored"
      style={{ borderLeftColor: sponsor.accentColor }}
    >
      <span className="sponsored-tag mono">{sponsor.label}</span>
      <span className="sponsored-head">{sponsor.headline}</span>
      {sponsor.body ? <span className="sponsored-body">{sponsor.body}</span> : null}
      <a
        className="sponsored-cta mono"
        href={sponsor.ctaUrl}
        target="_blank"
        rel="noopener noreferrer nofollow sponsored"
        style={{ borderColor: sponsor.accentColor, color: sponsor.accentColor }}
        onClick={() => trackSponsorClick(sponsor.creativeId)}
      >
        {sponsor.ctaLabel}
      </a>
    </div>
  );
}
