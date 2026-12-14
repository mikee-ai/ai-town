export interface ChannelSocialMetaInput {
  channelNumber: number;
  name: string;
  age: number;
  role: string;
  archetype: string;
  townName: string;
  activity: string;
  location: string;
  weather?: string | null;
}

function upsertMeta(attr: 'name' | 'property', key: string, content: string) {
  if (typeof document === 'undefined') return;
  let el = document.head.querySelector(`meta[${attr}="${key}"]`) as HTMLMetaElement | null;
  if (!el) {
    el = document.createElement('meta');
    el.setAttribute(attr, key);
    document.head.appendChild(el);
  }
  el.setAttribute('content', content);
}

/**
 * Dynamically updates document.title and Open Graph / Twitter meta tags
 * for the currently tuned channel, its character, and live activity/location.
 */
export function updateChannelSocialMeta(input: ChannelSocialMetaInput) {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  const chPad = String(input.channelNumber).padStart(4, '0');
  const title = `${input.name} (CH ${chPad}) — ${input.activity} in ${input.townName} | AI Town TV`;
  const desc = `${input.name} (${input.age}, ${input.role}) is currently ${input.activity} at ${input.location} in ${input.townName}${input.weather ? ` (${input.weather})` : ''}. Watch live on AI Town TV.`;
  const origin = window.location.origin;
  const pageUrl = `${origin}/?ch=${input.channelNumber}`;
  const ogImage = `${origin}/og-card/${input.channelNumber}.png`;

  document.title = title;
  upsertMeta('name', 'description', desc);
  upsertMeta('property', 'og:type', 'profile');
  upsertMeta('property', 'og:site_name', 'AI Town TV · Carolinas');
  upsertMeta('property', 'og:title', title);
  upsertMeta('property', 'og:description', desc);
  upsertMeta('property', 'og:url', pageUrl);
  upsertMeta('property', 'og:image', ogImage);
  upsertMeta('property', 'og:image:alt', title);
  upsertMeta('name', 'twitter:card', 'summary_large_image');
  upsertMeta('name', 'twitter:title', title);
  upsertMeta('name', 'twitter:description', desc);
  upsertMeta('name', 'twitter:image', ogImage);
}
