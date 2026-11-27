/** Profile URL for a stored social handle, or an explicit URL when one was saved. */
const BASES: Record<string, string> = {
  X: 'https://x.com/',
  Twitter: 'https://x.com/',
  Instagram: 'https://instagram.com/',
  Facebook: 'https://facebook.com/',
  TikTok: 'https://tiktok.com/@',
  LinkedIn: 'https://linkedin.com/in/',
  YouTube: 'https://youtube.com/@',
  Threads: 'https://threads.net/@',
  Bluesky: 'https://bsky.app/profile/',
};

export function resolveSocialUrl(network: string, handle: string, url?: string): string | null {
  const explicit = (url ?? '').trim();
  if (explicit) return /^https?:\/\//i.test(explicit) ? explicit : `https://${explicit}`;
  const h = handle.trim().replace(/^@+/, '');
  const base = BASES[network];
  if (!base || !h) return null;
  return `${base}${h}`;
}
