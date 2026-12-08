# DL-S4 — The midnight and pre-dawn seam must not invent blocks

**Status:** open · **Blocked by:** DL-S3 · **Order:** 2
**Owns:** `convex/geo/geometry.ts` (`dayScheduleFor`, `statusAt`),
`convex/geo/living.test.ts`
**Reads first:** `convex/geo/geometry.ts` (`dayShift`, `dayScheduleFor`, `statusAt`),
`convex/geo/dayPlan.ts` (`buildDayPlan`, `NIGHT_DUTIES`), this index's
"Raw clock vs viewer clock" note

## What the live rows show

Two different branches create the pre-dawn seam. They are easy to confuse; the
acceptance checks distinguish them.

1. **`dayScheduleFor`'s first-home branch.** It sets every first home stop to
   `arrive = 0` and floors its departure at 180:

```ts
if (isFirst && stop.kind === 'home') {
  stop.arrive = 0;
  stop.depart = Math.max(180, Math.min(900, stop.depart + dowMorningOffset));
  cursor = stop.depart;
  continue;
}
```

   On day 36 this makes Etta Leigh (idx 3, `dayShift -14`) show
   `a bottle warming, the hallway light on` from **00:00**, although the raw duty
   window begins at 01:00. Sawyer Zimmerman (idx 4, `dayShift -11`) shows the
   kitchen-light phrase from **00:00**, although his raw window begins at 00:40.
   Their raw plans already start with a home stop, so `statusAt`'s pre-dawn fallback
   is never reached for them.

2. **`statusAt`'s pre-dawn fallback.** When `shifted < day[0].arrive`, it returns
   `day[0].activity` if the first stop is home. That branch only fires when the first
   stop is **not** home (or after the fix below, when the first home window starts
   later than midnight). It must not narrate the first duty activity before its
   window.

3. **The first-stop push.** For a first stop that starts at 00:00, `dayScheduleFor`
   computes `Math.max(cursor + 6, ...)`, so the stop arrives at 00:06. Ivy Curry
   (idx 2, `dayShift +15`) gets a **six-minute home "sleeping" block at
   00:15–00:21** between two work blocks at Over Easy Cafe.

Live reference (`residentDay`, Asheville, day 36, `atMinute: 51900`):

```
idx 2  00:00-00:15 at Over Easy Cafe   working the floor...
       00:15-00:21 home               sleeping             <- six-minute hole
       00:21-02:01 at Over Easy Cafe   stacking stools...
idx 3  00:00-02:46 home               a bottle warming...  <- window starts 01:00 raw
idx 4  00:00-04:21 home               the kitchen light... <- window starts 00:40 raw
```

## What to change

1. **`dayScheduleFor`, first stop only.** Capture the raw first stop before the loop:

```ts
const firstRaw = rawBase[0];
const lastRaw = rawBase[rawBase.length - 1];
```

   Replace the first-home branch with:

```ts
if (isFirst && stop.kind === 'home') {
  const rawArrive = firstRaw?.arrive ?? 0;
  if (rawArrive > 0) {
    // A night-duty window that begins after midnight keeps its real start.
    stop.arrive = rawArrive;
    stop.depart = Math.max(rawArrive + 1, stop.depart + dowMorningOffset);
  } else {
    stop.arrive = 0;
    stop.depart = Math.max(180, Math.min(900, stop.depart + dowMorningOffset));
  }
  cursor = stop.depart;
  continue;
}
```

   After the loop, prepend the carried-over block so midnight still has an owner:

```ts
const carry =
  firstRaw?.kind === 'home' && firstRaw.arrive > 0
    ? {
        ...(lastRaw?.kind === 'home' ? lastRaw : firstRaw),
        arrive: 0,
        depart: firstRaw.arrive,
        leg: -1,
      }
    : null;
const out = carry ? [carry, ...cloned] : cloned;
return out.filter((s) => s.depart > s.arrive);
```

   The carry must use the **last home stop's** activity (the chair / television
   phrase), never the first duty activity.

2. **First non-home stop at 00:00.** In the normal branch, change:

```ts
const nextArrive = samePlace
  ? cursor
  : Math.max(cursor + walkGap, stop.arrive + (i === 1 ? dowMorningOffset : punctShift));
```

   to special-case the true first stop:

```ts
const nextArrive =
  i === 0 && stop.arrive === 0
    ? 0
    : samePlace
      ? cursor
      : Math.max(cursor + walkGap, stop.arrive + (i === 1 ? dowMorningOffset : punctShift));
```

   Only the first stop is affected; all later walk gaps stay as they are.

3. **`statusAt`, pre-dawn branch.** Replace the activity expression:

```ts
activity:
  day[0].kind === 'home'
    ? day[0].activity
    : 'sleeping',
```

   with the **last stop's** activity when the last stop is home:

```ts
const last = day[day.length - 1];
activity: last?.kind === 'home' ? last.activity : 'sleeping',
```

   Keep `since: 0`, `until: day[0].arrive`.

4. Add a Jest test to `convex/geo/living.test.ts` named
   `midnight continues the previous day's last block`:
   - for `idx 0..107`, `day 1..6` (skip day 0, which returns the raw plan by design);
   - build the same schedule the existing self-walk test builds;
   - `const first = dayScheduleFor(agent, day)`;
   - use the raw first stop (`agent.day` or `agent.weekendDay`, matching the day) for
     the condition: if `raw[0].arrive > 0`, assert `statusAt(agent, 0, day)` equals
     `statusAt(agent, 1425, day)` in `state`, `placeName` and `activity` (the last
     stop runs to 1440). Do **not** test `first[0].arrive`: after the fix, `first[0]`
     is the prepended carry block and starts at 0, which would skip the very cases
     this test exists for;
   - for `idx 2`, day 36 specifically, assert no block returned by `statusAt`
     between viewer minutes 0 and 30 has `state === 'home'` and
     `activity === 'sleeping'`.

## Deterministic vs tiny LLM

**Deterministic:** the entire fix. Times and activities come from the persisted plan;
no model call is involved, and the test runs offline.

**Tiny LLM:** none. `pulseResidents` can later write a thought over the continued
block, but it must not choose whether the block exists.

## Acceptance

```bash
cd /Users/mikee/ai-town
export PATH=/tmp/node22/bin:$PATH

node_modules/.bin/convex run geo/verify:residentDay '{"hubSlug":"asheville","idx":2,"atMinute":51900}'
node_modules/.bin/convex run geo/verify:residentDay '{"hubSlug":"asheville","idx":3,"atMinute":51900}'
node_modules/.bin/convex run geo/verify:residentDay '{"hubSlug":"asheville","idx":4,"atMinute":51900}'

TMPDIR=/tmp NODE_OPTIONS=--experimental-vm-modules node_modules/.bin/jest \
  convex/geo/living.test.ts src/geo/__tests__/characterStoriesAndDayLife.test.ts \
  --runInBand --no-cache
```

Required:

- idx 2: no `home` / `sleeping` block in 00:00–00:30; work runs from 00:00 to about
  02:00 (the tail plus the first duty window).
- idx 3: 00:00–00:46 is the previous day's last home activity (the chair), **not**
  `a bottle warming, the hallway light on`; the bottle first appears at the
  duty-window boundary, about 00:46 with the day-36 shift.
- idx 4: 00:00–00:29 is the previous day's last home activity
  (`in the chair, not quite watching the television`), **not** the kitchen-light
  phrase; the kitchen light starts at about 00:29.
- idx 6: no regression; the 00:00–00:02 work tail may remain, because it is the real
  end of the previous shift. It must still be the same activity as 23:59.
- Jest: both suites pass, including the new test; the existing self-walk and
  duplicate-row guards stay green.
- `planAudit` for day 36 is unchanged on `selfWalks: 0`, `homeGapPairs: 0`,
  `adjacentHomeGaps: 0`, `adjacentHomeOverlaps: 0`.

## Do not

- Do not delete the 00:00–00:02 Denise tail by moving her shift. It is a real shift
  end; the seam fix must preserve it.
- Do not apply the last-stop fallback when `day[0].arrive === 0`; that would reorder
  the two midnight duty windows for slots 0/1.
- Do not change `dayShift` to hide the seam.
- Do not use the first home stop's own activity for the carry; that is the borrowed
  activity this brief removes.
