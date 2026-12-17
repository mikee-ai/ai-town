# THE DAY

The stream runs 24/7 on real Eastern time. The schedule system does not currently run 24/7, and that is the largest single reason the town reads as a diorama rather than a place.

## What the code does now

From `schedules.ts` and `geometry.ts`:

- `wakeWeek` is jittered per archetype: early_craft 05:40–06:45, office_day 06:35–07:45, community_roamer 06:55–08:15, evening_service 10:00–11:30.
- Every timeline is capped: last stop departs at 23:15 (or 23:48 for evening_service), home at 23:56, schedules end at 24:00.
- `statusAt` then returns `sleeping` for the whole remainder, and `baselineVitals` supplies canned `deep_sleep` activities — "fast asleep tucked under the duvet", "sleeping deeply with the nightstand dimmed".
- `buildRichSchedules` produces exactly two timelines: weekday and weekend. Monday and Wednesday are identical. Nothing changes with the season. `dayShift` adds a small per-resident offset and nothing else.

**Net effect:** between roughly midnight and 5am, all 1,620 channels are showing one of three canned lines about a duvet. That is why the rig carries a separate night music stream. The town is asleep because the generator is asleep, not because people are.

## The fix: the night population

A town of 108 has about **7 people awake at 3am**, and they are the most interesting people in it. Assign by `idx % 108` so it is stable:

| Share | Who | What they are doing at 03:00 |
|---|---|---|
| 2 | **Third shift** — hospital, warehouse, bakery prep, plant | At work, or on a 02:40 lunch, or driving home at 07:10 |
| 1 | **Closing out** — bar, restaurant, kitchen | Wiping down at 01:40, sitting in a car at 02:10, not going home yet |
| 1 | **New parent** | Awake in segments, 40 minutes at a time, in a dim room |
| 1 | **Insomniac** | Not doing anything. Kitchen light, phone, a chair. This is the channel that proves the town is real |
| 1 | **The early one** — baker, angler, hunter, market manager | Awake at 03:20 by choice, and superior about it |
| 1 | **The one working two jobs** | Shift ends at 23:00, second one starts at 06:00, and the gap is not sleep |

Rules for night channels:
- **No dialogue after 01:00 unless both people are already awake.** A phone call, a 24-hour diner, a hospital corridor.
- **The activity strings must be physical and small.** "sitting on the kitchen floor with the fridge open" beats any sentence containing the word "reflecting".
- **Never sad.** Night is not automatically melancholy. One person is happily rewiring a lamp at 2am.
- **The night recounts.** Whatever happens at 3am is available as a memory the next afternoon, and the resident is tired in a way the vitals already model.

## The 24-hour spine

Not a schedule — a filter. Any tick must be *plausible at that hour*, and each hour has a different loudness.

| Hour | Town | Who is out |
|---|---|---|
| 00–02 | Bars emptying. One kitchen still clattering. | closing staff, the ones who don't want to go home |
| 02–04 | The mill/hospital/bakery shift. A single car. Lights in three windows. | third shift, new parents, the insomniac |
| 04–05 | Deliveries. A truck idling with its hazards on. | bakers, stockers, anglers |
| 05–06 | First coffee. The gym. The only hour with no traffic and no excuse. | early_craft, runners |
| 06–08 | **The commute hour.** The loudest 90 minutes of the day in every hub. | everyone with a start time |
| 08–10 | The quiet after. Cafés with laptops. Dog walkers. | parents after drop-off, freelancers, retirees |
| 10–12 | Errands. The queue is the social life. | retail, trades, anyone between jobs |
| 12–13 | **Lunch. Two rushes: 11:40 and 12:20.** Book a place or don't get a seat. | all |
| 13–15 | The dead hour. Nobody admits to napping. | students, service workers on split shift |
| 15–17 | Schools out. The second loudest hour. Parking lots. | teens, parents, coaches |
| 17–19 | **Dinner and the only real social window on a weekday.** | couples, families, the bar regulars |
| 19–21 | Leagues, classes, meetings, the second shift of the evening. | organised people |
| 21–23 | The ones who stay out. Smaller rooms, louder. | bar staff, regulars, the recently single |
| 23–00 | Closing. The walk to the car. The phone check. | everyone leaving, alone |

## The week

Give each resident a fixed weekly anchor — one thing that happens on one day and makes that day different. Without it, seven identical days.

- **Monday:** the meeting nobody wants. Civic meetings are the first Monday.
- **Tuesday:** league night. Bowling, trivia, a run club. Same people, same seats.
- **Wednesday:** the midweek visit — a parent, a church group, a child's practice. In many lives this is the only scheduled obligation with someone else's name on it.
- **Thursday:** the errand day, and the day people are most willing to do something after work.
- **Friday:** the loudest evening. Fish fry, bar, the one night a week somebody is expected somewhere.
- **Saturday:** the day with a shape of its own — market in the morning, yard work, a drive, and a decision about the evening made at 4pm.
- **Sunday:** two populations. Church and lunch, or a slow morning and dread by 6pm. Both are real and both are visible from the street.

## The month and the season

The Carolinas are not one climate. Asheville has a winter; Beaufort has a hurricane season; Columbia has July, which is a different country.

- **Jan–Feb:** the coldest, quietest weeks. Asheville gets ice. Everything is indoors and everybody is slightly irritable. The best writing in the project happens here and almost nobody wants to do it.
- **Mar–Apr:** azaleas in Summerville, pollen everywhere, the first warm Saturday when every patio is full and everyone is sunburnt.
- **May:** the last comfortable month before the heat. Weddings. Graduations. Traffic increases.
- **Jun–Aug:** heat as logistics. Charleston floods on an afternoon storm. Nobody walks anywhere at 2pm who has a choice. The lake towns fill up.
- **Sep:** hurricane season peaks. Three days of everyone tracking a cone, then it misses, then nobody mentions it again.
- **Oct–Nov:** the best months. Every outdoor table taken. Something with a school and a Friday night.
- **Dec:** the light goes at 5:10 and the towns go indoors. The one month when the same ten songs are acceptable.

## Tick rules

- **A tick is 3–8 minutes of town time.** Long enough that the viewer sees change; short enough that nothing important finishes.
- **At least 40% of ticks produce no feed item** (no post, no SMS, no diary). See the silence budget.
- **Dialogue density: one line per resident per 5–9 minutes of watched time.** Unwatched residents do not need to speak at all.
- **The hour, not the mood, decides the loudness.** A cheerful man at 3am is quiet. An angry man at 3am is quieter.
