/**
 * A signed slot token ties a billing call to the auction that picked the winner.
 *
 * The preview query signs the winning creative, cost and viewer. `serveSlot`
 * refuses any serve whose claims differ, so a caller cannot bill a campaign the
 * auction never picked, or at a price it never set. The token also expires
 * after ten minutes, so a preview cannot be saved and replayed later.
 */

export type SlotTokenClaims = {
  v: 1;
  placementKind: string;
  hubSlug: string;
  viewerKey: string;
  campaignId: string;
  creativeId: string;
  costMicros: number;
  nonce: string;
  exp: number;
};

export const SLOT_TOKEN_TTL_MS = 10 * 60 * 1000;

const text = new TextEncoder();

function toHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function fromHex(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

async function hmacHex(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    text.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, text.encode(data));
  return toHex(new Uint8Array(sig));
}

export async function signSlotToken(
  secret: string,
  claims: Omit<SlotTokenClaims, 'v' | 'nonce' | 'exp'>,
  nowMs: number,
  nonce?: string,
): Promise<string> {
  const payload: SlotTokenClaims = {
    v: 1,
    ...claims,
    nonce: nonce ?? toHex(crypto.getRandomValues(new Uint8Array(8))),
    exp: nowMs + SLOT_TOKEN_TTL_MS,
  };
  const payloadHex = toHex(text.encode(JSON.stringify(payload)));
  return `v1.${payloadHex}.${await hmacHex(secret, payloadHex)}`;
}

export async function verifySlotToken(
  secret: string,
  token: string,
  nowMs: number,
): Promise<SlotTokenClaims | null> {
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return null;
  const [, payloadHex, sig] = parts;
  if (!/^[0-9a-f]*$/.test(payloadHex) || payloadHex.length % 2 !== 0) return null;

  const expected = await hmacHex(secret, payloadHex);
  if (expected.length !== sig.length) return null;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i);
  if (diff !== 0) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(fromHex(payloadHex)));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const c = parsed as SlotTokenClaims;
  if (c.v !== 1 || typeof c.exp !== 'number' || nowMs > c.exp) return null;
  if (!c.placementKind || !c.hubSlug || !c.viewerKey || !c.campaignId || !c.creativeId)
    return null;
  if (typeof c.costMicros !== 'number' || !c.nonce) return null;
  return c;
}
