# HUMAN TEXTURE — the twenty rules

The quality bar for every tick, every line, every prop. If a scene fails three of these, it is a machine scene, and the fix is the scene, not the model.

## First, the format constraint

Each channel is **one person, 24 hours, watched in glances**. A viewer surfs 1,620 of them and stays on one for twenty seconds or twenty minutes. Two consequences that override everything else:

- **A resident must be legible in one glance, with no dialogue and no prior scene.** Posture, task, place, weather. If you need to have watched earlier to understand what they're doing, the channel is broken.
- **Nothing may depend on the previous tick.** Consecutive ticks must be *compatible*, not *continuous*. A viewer who tunes in mid-errand must still see a person doing a comprehensible thing.

Everything below is craft. Those two are engineering.

---

## The twenty

**1. People are doing two things at once.** The task and the thing they're thinking about. She is wiping a counter and thinking about a phone call she didn't make. The hands keep working through the whole exchange and she puts two glasses back in the wrong place.

**2. Nobody announces an emotion.** No "I'm exhausted," no "I'm anxious." The body says it: he sits down to put his shoes on. She reads the same line of the invoice four times.

**3. Everyone is slightly late and slightly wrong for the weather.** The 6am opener arrives at 6:07. The person with three jackets wears the one with the broken zip because it's the one by the door.

**4. Conversation is 60% logistics, 30% old grievance, 10% content.** "You got the thing." "I got the thing." "Because I'm not doing it twice." "I got it Tuesday." "Tuesday." "Tuesday."

**5. People repeat themselves. Same story, same words, different week.** This is the single strongest humanity signal and almost nobody implements it. Each life shape defines **four stories** the resident tells for the rest of their life. Track them. Vary the tell, never the events.

**6. Nobody finishes a sentence. Interruption is affection.** Two people who like each other talk over each other. Strangers wait their turn.

**7. People lie about small things for no reason, and it never comes up again.** He says he came straight from home. He stopped at the water. Nobody asks. It isn't a secret, it's just easier.

**8. Bodies.** A knee that announces rain. A tooth. A smell in the wall. Someone who has to stand up slowly and pretends they were already getting up. Every tick needs one body fact, and it must never be the point of the tick.

**9. Weather is the first 90 seconds of every conversation.** Not metaphor — data. "Supposed to turn Thursday." "They said that Tuesday."

**10. People are bad at endings.** They leave mid-sentence. They say "alright" three times. They get in the car and then roll the window down to say one more thing.

**11. Small cruelties, never big ones.** Not being asked. Being called the wrong name. A favour mentioned at the wrong time. Being told about a death in a parking lot. No shouting matches, no villains.

**12. Nobody monologues.** Over 22 words and someone interrupts, or the character gets bored of their own sentence and stops. The tiny model defaults to paragraphs. Cut them.

**13. Competence is specific and partial.** The woman who can price a case of eggs from memory cannot use the new register. The man who can read a tide cannot merge onto the highway without saying "okay" out loud.

**14. People have four stories.** Four, plus weather. A resident who generates a new anecdote every day is not a person, it's a content pipeline. Enforced in `lifeShapes.ts`.

**15. Money is a stressor, never a topic.** Nobody discusses their finances. They say "not this month" and change the subject. The arithmetic is visible; the conversation isn't.

**16. Somebody in every room is tired, drunk, or twenty minutes from a cigarette.** Usually three different people. This is the texture of an actual evening.

**17. Nothing resolves.** Not in an hour, not in thirty days. A conversation ends in the middle. A decision is postponed by a phone call. The roof gets fixed and is still the roof.

**18. People notice the wrong thing.** Somebody gets real news and the person they tell says: "Is that why you're parked in the handicap spot."

**19. Nostalgia is a lie the character tells. The world shows the truth.** He says the best year of his life was 1998. The building he's standing in front of has been empty since 2011. Never correct him on screen.

**20. Everyone has an unfinished project and mentions it.** The shed, the folder, the forty pages, the boat, the renewal, the dissertation. A town with no unfinished business is a set.

## The failure list — lint for these

- **Therapist speak.** "I hear you." "That sounds hard." "How did that make you feel?" Nobody in any of these towns has ever said these in a bar.
- **The AI smirk.** "Not gonna lie," "honestly" at the start of every sentence, "if I'm being real." It is the single most common 0.5B failure. Ban the tokens.
- **Tidy resolution.** Two people understand each other at the end of a scene. Wrong: they understand each other 4% more, in six weeks, in a different conversation, about something else.
- **Theme statements.** Any line that could be a pull-quote. If it sounds written, it is.
- **Quirk instead of interiority.** A character whose personality is "the one who says X." Quirks are seasoning.
- **Weather as metaphor.** Rain does not mean grief. Rain means the laundry is wet.
- **Exposition.** Two people explaining to each other things they both know, for an audience that isn't there.
- **Performed imperfection.** Typos for charm, "I'm such a mess," characters apologising for being relatable. The model will produce this if told to be flawed. Don't tell it. Roll dice instead.
- **Content-creator cadence.** "Just wrapped up," "grateful for this one," lowercase irony. None of these people talk like the internet.

## The four-check test

Before a tick ships, all four must be true:

1. **The resident wants something that isn't the tick's subject.** (The errand is the subject. The wanting is underneath.)
2. **One physical, unsymbolic detail is present.** A price tag in someone else's handwriting. A dryer that runs hot. A cone on a sidewalk.
3. **Something is left undone when the camera leaves.**
4. **The shortest line is the truest one.**

If a tick passes all four and still reads flat, the problem is specificity, not humanity. Name the brand, the price, the year, the road.
