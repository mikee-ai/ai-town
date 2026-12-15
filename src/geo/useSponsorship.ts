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
  campaignId: string;
  creativeId: string;
  headline: string;
  body: string;
  ctaLabel: string;
  ctaUrl: string;
  accentColor: string;
  productName: string;
  label: string;
};

type CreativeOut = {
  headline: string;
  body: string;
  ctaLabel: string;
  ctaUrl: string;
  accentColor: string;
  productName: string;
};

type PreviewOut =
  | {
      ok: true;
      campaignId: string;
      creativeId: string;
      slotToken: string;
      label: string;
      creative: CreativeOut;
    }
  | { ok: false; reason: string };

const previewRef = makeFunctionReference<'query', Record<string, unknown>, PreviewOut>(
  'ads/serve:slotPreview',
);
const serveRef = makeFunctionReference<'mutation', Record<string, unknown>, unknown>(
  'ads/serve:serveSlot',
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

export function useSponsorship(
  placementKind: 'ticker' | 'tv_bumper' | 'lower_third' | 'feed_post' | 'venue_sign' | 'billboard',
  hubSlug: string,
  options: { enabled?: boolean; placeId?: string } = {},
): Sponsorship | null {
  const enabled = options.enabled ?? true;
  const client = useMemo(() => ({ viewerKey: viewerKey() }), []);
  const preview = useQuery(
    previewRef,
    enabled && hubSlug
      ? { placementKind, hubSlug, viewerKey: client.viewerKey }
      : 'skip',
  );
  const lastBilled = useRef<string>('');

  useEffect(() => {
    if (!enabled || !preview || !preview.ok) return;
    if (typeof window === 'undefined') return;
    const key = billedKey(placementKind, hubSlug);
    // One painted surface bills exactly one creative per session. Once this
    // slot has billed, later query winners in the same session must not bill
    // again, or one bumper can charge two creatives.
    if (sessionStorage.getItem(key)) return;
    if (lastBilled.current) return;
    lastBilled.current = preview.campaignId;
    sessionStorage.setItem(key, preview.campaignId);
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
      // A failed impression must never break the show; it simply is not billed.
      lastBilled.current = '';
      sessionStorage.removeItem(key);
    });
  }, [enabled, hubSlug, placementKind, preview, client.viewerKey, options.placeId]);

  if (!enabled || !preview || !preview.ok) return null;
  // The preview nests the creative; the surfaces read flat fields.
  const { creative } = preview;
  return {
    campaignId: preview.campaignId,
    creativeId: preview.creativeId,
    label: preview.label,
    headline: creative.headline,
    body: creative.body,
    ctaLabel: creative.ctaLabel,
    ctaUrl: creative.ctaUrl,
    accentColor: creative.accentColor,
    productName: creative.productName,
  };
}
