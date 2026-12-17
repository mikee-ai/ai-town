import { useEffect, useMemo, useRef } from 'react';
import { makeFunctionReference } from 'convex/server';
import { useQuery } from 'convex/react';

/**
 * A sponsored slot for a surface (ticker, bumper, lower third).
 *
 * The query previews the winner; the mutation bills it exactly once per browser
 * session per slot. That split keeps a React re-render from charging an
 * advertiser again for the same painted line.
 */

export type Sponsorship = {
  creativeId: string;
  headline: string;
  body: string;
  ctaLabel: string;
  ctaUrl: string;
  accentColor: string;
  label: string;
};

type CreativeOut = {
  headline: string;
  body: string;
  ctaLabel: string;
  ctaUrl: string;
  accentColor: string;
};

type PreviewOut =
  | {
      ok: true;
      creativeId: string;
      slotToken: string;
      label: string;
      creative: CreativeOut;
    }
  | { ok: false; reason: string };

const previewRef = makeFunctionReference<'query', Record<string, unknown>, PreviewOut>(
  'ads/serve:slotPreview',
);

function viewerKey(): string {
  if (typeof window === 'undefined') return 'server';
  const existing = localStorage.getItem('aitown_ads_viewer');
  if (existing) return existing;
  const fresh = `v_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
  localStorage.setItem('aitown_ads_viewer', fresh);
  return fresh;
}

/** Placements the viewer has already been billed for, this session. */
function billedKey(kind: string, hubSlug: string): string {
  return `aitown_ads_billed:${kind}:${hubSlug}`;
}

/** Record a click on a paid creative for the current viewer (cpc billing). */
export function trackSponsorClick(creativeId: string): void {
  if (typeof window === 'undefined') return;
  void fetch('/api/ads/click', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      creativeId,
      // The click only counts if this viewer saw the creative.
      viewerKey: localStorage.getItem('aitown_ads_viewer') || 'anonymous',
    }),
  }).catch(() => undefined);
}

function toSponsorship(preview: Extract<PreviewOut, { ok: true }>): Sponsorship {
  const { creative } = preview;
  return {
    creativeId: preview.creativeId,
    label: preview.label,
    headline: creative.headline,
    body: creative.body,
    ctaLabel: creative.ctaLabel,
    ctaUrl: creative.ctaUrl,
    accentColor: creative.accentColor,
  };
}

export function useSponsorship(
  placementKind: 'ticker' | 'tv_bumper' | 'lower_third' | 'feed_post' | 'venue_sign' | 'billboard',
  hubSlug: string,
  options: { enabled?: boolean; placeId?: string } = {},
): Sponsorship | null {
  const enabled = options.enabled ?? true;
  const client = useMemo(() => ({ viewerKey: viewerKey() }), []);
  const painted = useRef(new Map<string, Sponsorship>());
  const slotKey = `${placementKind}:${hubSlug}`;
  const preview = useQuery(
    previewRef,
    enabled && hubSlug
      ? { placementKind, hubSlug, viewerKey: client.viewerKey }
      : 'skip',
  );
  useEffect(() => {
    if (!enabled || !hubSlug || !preview || !preview.ok) return;
    painted.current.set(slotKey, toSponsorship(preview));
    const key = billedKey(placementKind, hubSlug);
    // One painted surface bills one creative per session. A later query winner
    // for the same slot must not bill again, or one bumper can charge two
    // creatives. A failed serve clears the flag and never breaks the show.
    if (sessionStorage.getItem(key)) return;
    sessionStorage.setItem(key, '1');
    void fetch('/api/ads/serve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        placementKind,
        hubSlug,
        placeId: options.placeId,
        viewerKey: client.viewerKey,
        // Billing needs the preview's signed slot token; a bare key cannot bill.
        slotToken: preview.slotToken,
      }),
    }).catch(() => {
      sessionStorage.removeItem(key);
    });
  }, [enabled, hubSlug, slotKey, placementKind, preview, client.viewerKey, options.placeId]);

  if (!enabled || !hubSlug) return null;
  if (preview && preview.ok) return toSponsorship(preview);
  // Once this slot has painted in the session, keep that creative on screen
  // when the billed impression makes the live preview hit the frequency cap.
  return painted.current.get(slotKey) ?? null;
}
