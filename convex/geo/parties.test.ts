import { makePartyCode, upsertMember } from './parties';

describe('D2 watch parties (pure helpers)', () => {
  test('makePartyCode: 6 chars, unambiguous alphabet, deterministic with a seeded rand', () => {
    const seeded = () => 0.42;
    const c = makePartyCode(seeded);
    expect(c).toMatch(/^[A-HJ-KM-NP-Z2-9]{6}$/);
    expect(makePartyCode(seeded)).toBe(c);
    expect(makePartyCode()).not.toBe('');
  });

  test('upsertMember joins a new member then heartbeats without duplicating', () => {
    const now = 1000;
    let party = { members: [] as { sessionId: string; handle: string; channelNumber: number; lastSeenAt: number; joinedAt: number }[], added: false };
    party = upsertMember(party.members, { sessionId: 's1', handle: 'Host', channelNumber: 442 }, now);
    expect(party.added).toBe(true);
    expect(party.members).toHaveLength(1);
    party = upsertMember(party.members, { sessionId: 's1', handle: '', channelNumber: 65 }, now + 5000);
    expect(party.added).toBe(false);
    expect(party.members).toHaveLength(1);
    expect(party.members[0].channelNumber).toBe(65);
    expect(party.members[0].lastSeenAt).toBe(6000);
    expect(party.members[0].handle).toBe('Host'); // empty handle keeps prior one
  });

  test('upsertMember caps the room at 12 guests', () => {
    let members: { sessionId: string; handle: string; channelNumber: number; lastSeenAt: number; joinedAt: number }[] = [];
    for (let i = 0; i < 12; i++) {
      const r = upsertMember(members, { sessionId: `s${i}`, handle: `G${i}`, channelNumber: 1 }, 1000 + i);
      members = r.members;
      expect(r.added).toBe(true);
    }
    const overflow = upsertMember(members, { sessionId: 'sX', handle: 'Late', channelNumber: 1 }, 9999);
    expect(overflow.added).toBe(false);
    expect(overflow.members).toHaveLength(12);
  });
});
