import {
  ambientExchange,
  buildBubbleFrame,
  chatLineTimings,
  chatPlayback,
  type BubbleActor,
  type BubbleChat,
  type BubbleScene,
} from './chatter';

const scene: BubbleScene = { kind: 'cafe', minuteOfDay: 12 * 60, tempF: 71, isRaining: false };

const actors: BubbleActor[] = [
  { channelNumber: 110, name: 'Ruth Abernathy', x: 120, y: 220, isMain: true, showBubble: true },
  { channelNumber: 210, name: 'Marcus Idlett', x: 168, y: 228, isMain: false, showBubble: true },
  { channelNumber: 310, name: 'Etta Pell', x: 420, y: 240, isMain: false, showBubble: true },
];

const chat: BubbleChat = {
  _id: 'chat-1',
  names: ['Ruth Abernathy', 'Marcus Idlett'],
  transcript: [
    { speaker: 'Ruth Abernathy', text: 'You got the last one.' },
    { speaker: 'Marcus Idlett', text: 'I did. Sorry.' },
  ],
};

describe('chat playback', () => {
  test('durations stay inside the readable band and blank lines are skipped', () => {
    const timings = chatLineTimings({
      ...chat,
      transcript: [
        { speaker: 'Ruth Abernathy', text: '  Short.  ' },
        { speaker: 'Marcus Idlett', text: '   ' },
        { speaker: 'Marcus Idlett', text: 'x'.repeat(80) },
      ],
    });
    expect(timings).toHaveLength(2);
    expect(timings[0].text).toBe('Short.');
    expect(timings[0].endMs - timings[0].startMs).toBeGreaterThanOrEqual(2400);
    expect(timings[1].endMs - timings[1].startMs).toBeLessThanOrEqual(5600);
    expect(timings[1].startMs).toBeGreaterThan(timings[0].endMs);
  });

  test('plays line by line, holds through the gap, then ends', () => {
    expect(chatPlayback(chat, 0, 0)?.speaker).toBe('Ruth Abernathy');
    expect(chatPlayback(chat, 0, 2500)?.speaker).toBe('Ruth Abernathy');
    expect(chatPlayback(chat, 0, 3200)?.speaker).toBe('Marcus Idlett');
    expect(chatPlayback(chat, 0, 7000)).toBeNull();
  });
});

describe('buildBubbleFrame', () => {
  test('a visible transcript puts the current line over the speaker and voices both sides', () => {
    const first = buildBubbleFrame({ actors, chat, chatStartedAtMs: 0, nowMs: 0, scene });
    expect(first.bubbles.get(110)?.text).toBe('You got the last one.');
    expect(first.bubbles.get(110)?.source).toBe('chat');
    expect(first.voiceLine?.channelNumber).toBe(110);
    expect(first.talking.has(110)).toBe(true);
    expect(first.talking.has(210)).toBe(true);

    const second = buildBubbleFrame({ actors, chat, chatStartedAtMs: 0, nowMs: 3200, scene });
    expect(second.bubbles.get(210)?.text).toBe('I did. Sorry.');
    expect(second.bubbles.has(110)).toBe(false);
    expect(second.voiceLine?.channelNumber).toBe(210);
  });

  test('the listener stays out of ambient pairings while the transcript plays', () => {
    const frame = buildBubbleFrame({ actors, chat, chatStartedAtMs: 0, nowMs: 0, scene });
    expect(frame.bubbles.size).toBe(1);
    expect(frame.bubbles.has(210)).toBe(false);
  });

  test('after the transcript ends, ambient conversation resumes', () => {
    const frame = buildBubbleFrame({ actors, chat, chatStartedAtMs: 0, nowMs: 20_000, scene });
    expect(frame.bubbles.size).toBeGreaterThan(0);
    expect([...frame.bubbles.values()].every((line) => line.source !== 'chat')).toBe(true);
  });

  test('an invisible speaker does not fabricate a bubble', () => {
    const frame = buildBubbleFrame({
      actors,
      chat: {
        ...chat,
        names: ['Ruth Abernathy', 'Someone Else'],
        transcript: [
          { speaker: 'Ruth Abernathy', text: 'You got the last one.' },
          { speaker: 'Someone Else', text: 'I did. Sorry.' },
        ],
      },
      chatStartedAtMs: 0,
      nowMs: 3200,
      scene,
    });
    expect([...frame.bubbles.values()].every((line) => line.source !== 'chat')).toBe(true);
    expect(frame.voiceLine).toBeNull();
  });
});

describe('ambient exchanges', () => {
  test('two nearby chatting actors trade the two halves of one exchange', () => {
    const pairSeed = 110 * 7919 + 210 * 104729;
    const exchange = ambientExchange(scene, pairSeed, 0);

    const first = buildBubbleFrame({ actors, chat: null, chatStartedAtMs: null, nowMs: 0, scene });
    expect(first.bubbles.get(110)?.text).toBe(exchange[0]);
    expect(first.bubbles.get(110)?.source).toBe('ambient');
    expect(first.voiceLine?.channelNumber).toBe(110);
    expect(first.talking.has(110)).toBe(true);
    expect(first.talking.has(210)).toBe(true);

    const second = buildBubbleFrame({ actors, chat: null, chatStartedAtMs: null, nowMs: 5200, scene });
    expect(second.bubbles.get(210)?.text).toBe(exchange[1]);
    expect(second.bubbles.get(210)?.source).toBe('ambient');
    expect(second.voiceLine?.channelNumber).toBe(210);
  });

  test('a loner reads as a phone call instead of a silent bubble', () => {
    const solo = buildBubbleFrame({
      actors: [actors[0]],
      chat: null,
      chatStartedAtMs: null,
      nowMs: 0,
      scene,
    });
    expect(solo.bubbles.get(110)?.source).toBe('solo');
    expect(solo.voiceLine?.channelNumber).toBe(110);
    expect(solo.talking.has(110)).toBe(true);
    expect(solo.bubbles.get(110)?.text.length).toBeLessThan(80);
  });

  test('the star pairs with a quiet neighbour even when neither has a chat pose', () => {
    const quiet = [
      { ...actors[0], showBubble: false },
      { ...actors[1], showBubble: false },
    ];
    const frame = buildBubbleFrame({ actors: quiet, chat: null, chatStartedAtMs: null, nowMs: 0, scene });
    expect(frame.bubbles.size).toBe(1);
    expect(frame.talking.has(110)).toBe(true);
    expect(frame.talking.has(210)).toBe(true);
  });

  test('two quiet neighbours still talk', () => {
    const quiet = [
      { ...actors[1], showBubble: false },
      { ...actors[2], showBubble: false },
    ];
    const frame = buildBubbleFrame({ actors: quiet, chat: null, chatStartedAtMs: null, nowMs: 0, scene });
    expect(frame.bubbles.size).toBe(1);
    expect(frame.talking.has(210)).toBe(true);
    expect(frame.talking.has(310)).toBe(true);
  });

  test('all generated lines are short enough for a bubble', () => {
    for (let i = 0; i < 200; i++) {
      const [a, b] = ambientExchange(scene, i * 31, i);
      expect(a.length).toBeLessThan(90);
      expect(b.length).toBeLessThan(90);
    }
  });
});
