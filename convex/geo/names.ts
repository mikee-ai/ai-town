/**
 * Pure proper-noun validation helpers — shared by the LLM-output validators in
 * reflect.ts (B1), life.ts (B2) and showbiz.ts (C1). No Convex context: safe to
 * unit test and import anywhere. The rule for the whole town: nothing fabricated —
 * every resident/place name in generated text must exist in real rows.
 */

/** Common English words that legitimately appear capitalized (sentence starts, etc.). */
const COMMON_CAPS = new Set([
  'I', 'I’m', "I'm", 'The', 'A', 'An', 'My', 'Me', 'We', 'He', 'She', 'It', 'They', 'You',
  'Yesterday', 'Today', 'Tomorrow', 'Tonight', 'Morning', 'Afternoon', 'Evening', 'Night',
  'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday',
  'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August',
  'September', 'October', 'November', 'December',
  'North', 'South', 'East', 'West', 'New', 'Old', 'Christmas', 'Halloween', 'Thanksgiving',
  'God', 'Hey', 'Okay', 'Ok', 'Yes', 'No', 'So', 'But', 'And', 'Or', 'If', 'When', 'Why',
  'What', 'Who', 'How', 'There', 'This', 'That', 'Then', 'Now', 'Here', 'Also', 'Still',
  'Maybe', 'Really', 'Actually', 'Honestly', 'Definitely', 'Well', 'Anyway', 'Because',
  'His', 'Her', 'Their', 'Our', 'Its', 'First', 'Last', 'Next', 'Every', 'One', 'Two',
  'Duke', // nickname-ish town words that show up in blurbs
  /* Imperative verbs that legitimately open generated sentences (goals, titles,
   * reflections). Without these the proper-noun filter rejects valid output
   * like "Host a neighborhood cookout" — observed live (B2). */
  'Host', 'Hosts', 'Hosted', 'Hosting', 'Sign', 'Signs', 'Signing', 'Learn', 'Learning',
  'Save', 'Saving', 'Start', 'Starting', 'Finish', 'Finishing', 'Visit', 'Visiting',
  'Open', 'Opening', 'Take', 'Taking', 'Plan', 'Planning', 'Buy', 'Buying', 'Clean',
  'Cleaning', 'Paint', 'Painting', 'Cook', 'Cooking', 'Try', 'Trying', 'Ask', 'Asking',
  'Join', 'Joining', 'Sell', 'Selling', 'Train', 'Training', 'Walk', 'Walking', 'Read',
  'Reading', 'Write', 'Writing', 'Make', 'Making', 'Give', 'Giving', 'Grow', 'Growing',
  'Bike', 'Biking', 'Hike', 'Hiking', 'Fish', 'Fishing', 'Garden', 'Gardening',
  'Volunteer', 'Organize', 'Organizing', 'Repair', 'Fix', 'Fixing', 'Build', 'Building',
  'Find', 'Finding', 'Get', 'Getting', 'Keep', 'Keeping', 'Help', 'Helping', 'Call',
  'Calling', 'Meet', 'Meeting', 'Chat', 'Chatting', 'Talk', 'Talking', 'Prepare',
  'Apply', 'Applying', 'Register', 'Registering', 'Practice', 'Practicing', 'Study',
  'Studying', 'Teach', 'Teaching', 'Coach', 'Coaching', 'Mentor', 'Bake', 'Baking',
  'Grill', 'Grilling', 'Brew', 'Brewing', 'Craft', 'Crafting', 'Design', 'Designing',
  'Sketch', 'Sketching', 'Sculpt', 'Knit', 'Knitting', 'Sew', 'Sewing', 'Quilt',
  'Quilting', 'Run', 'Running', 'Swim', 'Swimming', 'Lift', 'Lifting', 'Stretch',
  'Stretching', 'Meditate', 'Journal', 'Journaling', 'Blog', 'Post', 'Posting',
  'Share', 'Sharing', 'List', 'Listing', 'Pack', 'Packing', 'Move', 'Moving',
  'Restore', 'Restoring', 'Renovate', 'Renovating', 'Landscape', 'Landscaping',
  'Plant', 'Planting', 'Prune', 'Pruning', 'Water', 'Watering', 'Feed', 'Feeding',
  'Rescue', 'Foster', 'Fostering', 'Adopt', 'Adopting', 'Sponsor', 'Sponsoring',
  'Support', 'Supporting', 'Fund', 'Funding', 'Donate', 'Donating', 'Deliver',
  'Delivering', 'Ship', 'Shipping', 'Restock', 'Restocking', 'Schedule', 'Scheduling',
  'Book', 'Booking', 'Reserve', 'Reserving', 'Confirm', 'Confirming', 'Cancel',
  'Renew', 'Renewing', 'Update', 'Updating', 'Upgrade', 'Upgrading', 'Sort', 'Sorting',
  'File', 'Filing', 'Sweep', 'Sweeping', 'Mop', 'Mopping', 'Dust', 'Dusting',
  'Vacuum', 'Scrub', 'Scrubbing', 'Wipe', 'Wiping', 'Polish', 'Polishing', 'Iron',
  'Ironing', 'Fold', 'Folding', 'Mend', 'Mending', 'Patch', 'Patching', 'Tend',
  'Tending', 'Scout', 'Scouting', 'Court', 'Courting', 'Propose', 'Proposing',
  'Retire', 'Retiring', 'Recruit', 'Recruiting', 'Promote', 'Promoting', 'Launch',
  'Launching', 'Pitch', 'Pitching', 'Draft', 'Drafting',
  'Edit', 'Editing', 'Record', 'Recording', 'Perform', 'Performing', 'Rehearse',
  'Rehearsing', 'Audition', 'Auditioning', 'Enter', 'Entering', 'Win', 'Winning',
  'Lose', 'Losing', 'Beat', 'Beating', 'Catch', 'Catching', 'Cast', 'Casting',
  'Choose', 'Choosing', 'Decide', 'Deciding', 'Consider', 'Considering',
  'Expect', 'Expecting', 'Hope', 'Hoping', 'Wish', 'Wishing', 'Dream', 'Dreaming',
  'Remember', 'Remembering', 'Reflect', 'Reflecting', 'Review', 'Reviewing',
  'Check', 'Checking', 'Test', 'Testing', 'Measure', 'Measuring', 'Cut', 'Cutting',
  'Carve', 'Carving', 'Sand', 'Sanding', 'Stain', 'Staining', 'Weld', 'Welding',
  'Survey', 'Surveying', 'Inspect', 'Inspecting', 'Audit', 'Auditing',
  'Break', 'Breaking', 'Pay', 'Paying', 'Ride', 'Riding', 'Drive', 'Driving',
  'Paddle', 'Kayak', 'Sail', 'Sailing', 'Camp', 'Camping', 'Trade', 'Trading',
  'Swap', 'Barter', 'Forage', 'Restart', 'Reboot', 'Refill', 'Revisit',
  'Reconnect', 'Reunite', 'Apologize', 'Apologizing', 'Forgive', 'Forgiving',
  'Thank', 'Thanking', 'Greet', 'Greeting', 'Welcome', 'Welcoming', 'Wave',
  'Waving', 'Honor', 'Honoring', 'Celebrate', 'Celebrating', 'Mourn',
  'Mourning', 'Grieve', 'Grieving', 'Comfort', 'Comforting', 'Console',
  'Consoling', 'Advise', 'Advising', 'Guide', 'Guiding', 'Lead', 'Leading',
  'Serve', 'Serving', 'Guard', 'Guarding', 'Patrol', 'Patrolling',
]);

/** Pull capitalized word-like tokens out of text (title-cased words count as proper-noun candidates). */
export function properTokens(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\b[A-Z][a-z’'\-]{1,24}\b/g)) out.push(m[0]);
  return out;
}

export type KnownNames = {
  /** Full resident names of the hub ("Duke Ellington"). */
  people: string[];
  /** `withName` values from memories (already people, but be lenient). */
  withNames?: string[];
  /** Memory placeName values + hub.places names. */
  places: string[];
  /** Hub/town, city and state labels. */
  labels?: string[];
};

/** Build the set of lowercased first/last name tokens that are REAL in this hub. */
export function knownTokenSet(known: KnownNames): Set<string> {
  // Normalize the whitelist to lowercase — lookups are lowercase, and storing
  // Title-Case entries made the whole COMMON_CAPS set inert (observed live: B2
  // goals rejected for sentence-initial verbs like "Host").
  const set = new Set<string>();
  for (const w of COMMON_CAPS) set.add(w.toLowerCase());
  const addAll = (s: string) => {
    const t = s.trim();
    if (!t) return;
    set.add(t.toLowerCase());
    for (const part of t.split(/\s+/)) set.add(part.toLowerCase().replace(/[^a-z’'\-]/g, ''));
  };
  for (const n of known.people) addAll(n);
  for (const n of known.withNames ?? []) addAll(n);
  for (const p of known.places) addAll(p);
  for (const l of known.labels ?? []) addAll(l);
  return set;
}

/**
 * Validate generated text: return list of proper-noun tokens that are NOT real
 * names/places of the hub. Empty array = safe. Callers should reject (or strip)
 * text with unknowns so nothing invented survives.
 */
export function unknownNameTokens(text: string, known: KnownNames): string[] {
  const ok = knownTokenSet(known);
  const unknown = new Set<string>();
  for (const tok of properTokens(text)) {
    const low = tok.toLowerCase().replace(/[^a-z’'\-]/g, '');
    if (!low) continue;
    if (ok.has(low) || ok.has(`${low}’s`) || ok.has(`${low}'s`)) continue;
    unknown.add(tok);
  }
  return [...unknown];
}

/** Remove possessives + the sentence fragments around unknown names, or return null if unusable. */
export function stripUnknownSentences(text: string, known: KnownNames): string | null {
  const bad = unknownNameTokens(text, known);
  if (!bad.length) return text;
  const pattern = new RegExp(
    `[^.!?]*(?:\\b(?:${bad.map(escapeRe).join('|')})\\b)[^.!?]*[.!?]?`,
    'g',
  );
  const cleaned = text.replace(pattern, '').replace(/\s{2,}/g, ' ').trim();
  if (!cleaned || cleaned.length < 12) return null;
  return cleaned.replace(/\s+[.!?]/g, '.');
}

function escapeRe(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
