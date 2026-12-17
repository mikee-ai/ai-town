import { describe, expect, test } from 'bun:test';
import { signSlotToken, verifySlotToken } from './slotToken';

const SECRET = 'test-slot-secret';
const NOW = 1_700_000_000_000;

const CLAIMS = {
  placementKind: 'ticker',
  hubSlug: 'asheville',
  viewerKey: 'v_abc123',
  campaignId: 'camp1',
  creativeId: 'crea1',
  costMicros: 480,
};

describe('slot token', () => {
  test('a signed token verifies and returns its claims', async () => {
    const token = await signSlotToken(SECRET, CLAIMS, NOW);
    const verified = await verifySlotToken(SECRET, token, NOW + 60_000);
    expect(verified).toMatchObject(CLAIMS);
    expect(verified?.v).toBe(1);
    expect(verified?.nonce).toBeTruthy();
  });

  test('a tampered payload is rejected', async () => {
    const token = await signSlotToken(SECRET, CLAIMS, NOW);
    const [, payloadHex, sig] = token.split('.');
    const forged = JSON.parse(new TextDecoder().decode(Buffer.from(payloadHex, 'hex')));
    forged.costMicros = 999_999;
    const forgedHex = Buffer.from(JSON.stringify(forged)).toString('hex');
    expect(await verifySlotToken(SECRET, `v1.${forgedHex}.${sig}`, NOW)).toBeNull();
  });

  test('a token signed with another secret is rejected', async () => {
    const token = await signSlotToken('other-secret', CLAIMS, NOW);
    expect(await verifySlotToken(SECRET, token, NOW)).toBeNull();
  });

  test('an expired token is rejected', async () => {
    const token = await signSlotToken(SECRET, CLAIMS, NOW);
    expect(await verifySlotToken(SECRET, token, NOW + 11 * 60 * 1000)).toBeNull();
  });

  test('malformed tokens are rejected', async () => {
    expect(await verifySlotToken(SECRET, 'garbage', NOW)).toBeNull();
    expect(await verifySlotToken(SECRET, 'v1.zzz.abc', NOW)).toBeNull();
    expect(await verifySlotToken(SECRET, '', NOW)).toBeNull();
  });
});
