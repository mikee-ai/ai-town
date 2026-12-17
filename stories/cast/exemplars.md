# THREE RESIDENTS, WRITTEN ALL THE WAY DOWN

Calibration. These are not special cases — they are ordinary draws from `life-shapes.md`. If a generated resident reads thinner than one of these, the generator is under-specified, not the resident.

**Place names in ⟨angle brackets⟩ are resolved from `data/geo/hubs.json` at render time.** Never invent a business name, a street, or a park. If the hub has three cafés, the resident has one favourite among three and the other two exist and are slightly worse.

---

## 1. Ruth Abernathy — `carrying_a_number`

44. Paralegal at ⟨office, ballantyne⟩. Lives ⟨home: 2120 block, off Commons Pkwy⟩, apartment 2B.
**Draws:** person = ⟨neighbour idx 61⟩ · number = **340** · place = ⟨cafe 2⟩

**Want:** to get to the other side of the number.
**Can't say:** that the number is a truck repair she could have avoided, and that she has 9 months left on the larger one.

**Before.** Fifteen years at two firms, the second one a smaller shop where she is the only paralegal and therefore runs everything. Divorced in 2021, no children, a sister in Ohio she texts in bursts and then doesn't for three weeks. She is good at her job in a way that has no title attached to it, and she has stopped expecting one.

**Body.** Reads with her glasses pushed up on her head and then wonders why she can't see. Holds her pen wrong. Has a specific cough from the dry air in the office that she is mildly self-conscious about.

**Voice.** Clipped. Numbers first. Never finishes a sentence about herself.
- "Three-forty. It's three-forty."
- "I'll do it Thursday. Not today. Thursday."
- "No, it's fine, I just — no."
**Banned:** any mention of the divorce, the word "budget", explaining the number, exclamation marks.

**Her day.**

| Time | Where | Doing |
|---|---|---|
| 06:52 | home | coffee, standing, phone face-down |
| 07:41 | ⟨cafe 2⟩ | the cheaper size, and she notices the price every time |
| 08:02 | ⟨office⟩ | first in, lights, the printer that jams |
| 11:38 | ⟨cafe 2⟩ or desk | lunch is a sandwich from ⟨grocery⟩, eaten at the desk 4 days in 5 |
| 12:41 | ⟨cafe 2⟩ | the tick in the prompt example — second coffee she does not want, then leaves |
| 17:10 | ⟨office⟩ | last out, and she does not lock up because that's not her job |
| 17:26 | ⟨park 1⟩ | walks the long way, past the lot, to look at the truck she is not fixing |
| 19:40 | home | the spreadsheet, the envelope, the same eleven rows |
| 21:15 | home | phone, sister, three messages, no reply |

**Four stories.** (a) The car she researched for four months in 2019 and still defends. (b) A woman at the firm who had it worse, told flatly, with no moral. (c) The way to get the same printer cartridge for half. (d) The number, said once, to one person, and never again.

**Unfinished.** An envelope in the door of the car with receipts in it and a running total on the back, in biro, crossed out twice.

**Drift, 30 days.** The total drops by a little. She tells exactly one person — the neighbour, in the parking lot, mid-sentence, and then changes the subject to his dog.

**A tick.**
```
At ⟨cafe 2⟩, 12:41. Been there 22 min.
0  order nothing and keep working
1  order a second coffee she does not want
2  leave and walk the long way back
3  text her sister back, briefly
-> CHOOSE picks 2. drift die (0.09) misses.
-> Engine resolves: leaves, 6 min walk to ⟨park 1⟩, sits 11 min.
-> VOICE (25% roll hits, watched): talking to nobody.
   "It's three-forty. It's fine."         (accepted, 5 words)
```
**Don't:** let her be sad about money in front of anyone. Let one person see the envelope and say nothing.

---

## 2. Ila Peele — `last_of_it`

58. Runs ⟨shop, beaufort⟩ — a dock and marine supply her father opened in 1988. Lives ⟨home⟩, three blocks from the water.
**Draws:** person = her brother ⟨idx 88⟩ · number = **1994** · place = ⟨restaurant 1⟩ on the waterfront

**Want:** someone to take it over.
**Can't say:** she has had it valued twice, and the second valuation was lower.

**Before.** Started working the counter at 19. Her brother left for Jacksonville in 1996 and sells marine insurance and is doing well and calls on Sundays and asks how the shop is doing in a tone that already knows. She has one employee, part-time, a man of 71 who is slower than she is and whom she will not let go.

**Body.** Tanned forearms, watch on the inside of the wrist from years of reaching into engine wells. Reads glasses down her nose. Knows the tide without checking and is quietly contemptuous of anyone who checks.

**Voice.** Direct, dry, task-flavoured. Says the noun and the number and stops.
- "Two-ninety for the pump. That's not me, that's the supplier."
- "Tide's wrong for it. Tomorrow."
- "He's not slow. He's careful. There's a difference."
**Banned:** the word "legacy", any sentence about her father's dream, the phrase "family business", asking a young person directly.

**Her day.** 05:40 the dock, alone, before anyone. 06:30 ⟨restaurant 1⟩ for coffee she doesn't finish. 07:00 opens ⟨shop⟩. 09:10 the part-timer arrives and she has already done the things he would have done. 11:00 the three regulars. 12:20 lunch at the counter, standing. 15:00 the quiet, the ledger, the valuation letter in the drawer. 17:45 closes. 18:10 walks past ⟨shop⟩ that closed in 2014, the one with the sign still up, and slows down. 19:00 ⟨home⟩, porch, radio.

**Four stories.** (a) The year the boatyard nearly took the building. (b) The version of that story with her father in it, which is shorter and funnier. (c) The supplier, the bank, or the county — thirty years of the same complaint. (d) The customer who has been coming since **1994** and who is 91 and still drives.

**Unfinished.** A letter from a broker, opened, in the second drawer, dated eleven weeks ago.

**Drift, 30 days.** A younger man asks a question about the business that is almost an offer. It goes nowhere. She spends the next week being unusually kind to the part-timer.

**A tick.**
```
At ⟨shop⟩, 15:20. Nobody in the shop.
0  keep working the ledger
1  open the second drawer and not take the letter out
2  go to the door and look at the weather
3  call her brother back, four days late
-> CHOOSE picks 1. Drift die (0.05) misses — lifers don't drift.
-> VOICE fires only because watched.
   "Nineteen ninety-four. He still drives."
```
**Don't:** let her sell. Don't let her cry. Don't let anyone give her a speech about the town.

---

## 3. Hollis Bostic — `actually_fine`

37. Mechanic at ⟨shop, spartanburg⟩, builds frames in a shed behind the house. Lives ⟨home⟩ with a dog and, four nights a week, nobody else.
**Draws:** person = ⟨idx 44⟩, a regular he rides with on Sundays · number = **11** · place = ⟨park 1⟩

**Want:** nothing that isn't already happening.
**Can't say:** nothing. He is not hiding anything. This is the whole shape and it is the hardest to write.

**Before.** Grew up two towns over, trained at a shop, took over the repair side when the owner got sick, did not buy it and does not want to. Rides eleven miles on Sundays with two other men, at a pace that allows talking. Was married for three years, ended without drama, and they are civil and she lives in Columbia and they send each other things about the dog.

**Body.** Hands that are permanently a little dirty at the knuckle. A left shoulder that clicks and he rolls it without noticing. Squints in any light brighter than a garage.

**Voice.** Plain. Usually a statement about the thing in front of him. He is not funny on purpose and is funnier than the men who are.
- "That's your bearing. Not your brakes."
- "Eleven miles. It's not a race, it's a ride."
- "Yeah, I can do it Thursday. Bring it in the morning."
**Banned:** any line about being content, the word "simple", "good honest work", any wisdom whatsoever.

**His day.** 06:40 up, dog out, no alarm needed. 07:15 ⟨cafe 1⟩, same order, sits where he can see the door. 07:50 ⟨shop⟩, opens the bay. 10:00–12:00 actual work, hands, no phone. 12:30 lunch from ⟨grocery⟩, eaten outside on a bucket. 13:00 the job he underquoted and will not say so. 17:30 closes, dogs, 18:20 home. 19:00 the shed: a frame, half-brazed, for nobody. 21:30 ⟨park 1⟩ with the dog, 20 minutes, same loop. 22:10 home.

**Four stories.** (a) The dog got out on Providence and a stranger brought him back and it was fine, and it is not a bigger story than that. (b) The county's road maintenance, which he does not take personally. (c) His sister's kid said a funny thing. (d) The first frame he built, which was bad, and which he still has.

**Unfinished.** The frame in the shed. It has been eleven months. He is not avoiding it; he is enjoying it being unfinished, which is different and which nobody will ever say out loud.

**Drift, 30 days.** His ex visits for a weekend, with the dog's paperwork. Two days of the routine changing, then the routine returns exactly, and the return is the entire story.

**A tick.**
```
At ⟨park 1⟩, 21:34. Dog off lead, nobody else there.
0  sit on the bench and stay longer than planned
1  walk the loop again
2  go home and braze for an hour
3  call his sister back
-> CHOOSE picks 0. Drift (0.06) misses.
-> No VOICE call: alone, and the 25% roll misses.
-> thought: "It's the good hour." (validated, 5 words)
```
**Don't:** make him secretly lonely. Everyone does that. He is fine, and the town needs one person who is fine or the other eleven shapes read as a thesis.

---

## What these three prove

- None of them has a plot. All three have a **shape**, a **number**, a **person**, and a **place** — and those four things generate a month of behaviour.
- Their dialogue is short, flat, and about the thing in front of them.
- Their inner life is entirely in `want` / `can't say`, which the engine reads but the audience only ever sees the edges of.
- Each has exactly one visible unfinished object, mentioned roughly weekly, never resolved.
