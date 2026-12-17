# ADR 0029: "Until bedtime" is not offered while bedtime is in force, and "until tomorrow" is the next 07:00

Status: proposed, 3 December 2026.

## Context

The deploy gate failed on a property test in `@family-time/domain` ("every override duration ends in the future, within a day and a half"). The counterexample was a school night at exactly bedtime: Monday 20 July 2026, 20:30 BST (`2026-07-20T19:30:00.000Z`), with "until bedtime" (fast-check seed -48107134, path "401").

- `nextBedtime` returned the first bed block starting at or after now, which at exactly bedtime is now itself. `overrideWindow` passed it on as the end: an override that ended the moment it began.
- Only the first millisecond failed the test, but the choice made no sense all through bedtime. From a millisecond after 20:30 to 06:59, "until bedtime" meant the next night's bedtime, about a day away.
  - For an Allow that cannot run through bedtime anyway (it does not override it), so it meant a day of Allow starting the next morning.
  - For a Block or a Pause it meant a whole day of either.
  - Nobody choosing "until bedtime" at bedtime means any of that.
- The sheets offered "Until bedtime" at every hour. Pause offered only 30 minutes, 1 hour and Until bedtime.
- "Until tomorrow" was always the next day's 07:00. At 01:00 that is 30 hours away, not this morning.
- The property test drew random whole minutes from nine months, so it hit the exact first minute of a bedtime only by luck. That is why the bug surfaced on the server's run and not before.

## Decision

1. **"Until bedtime" is refused while bedtime is in force**: from the first millisecond of a bed block until the millisecond it ends.
   - `overrideWindow` returns either a window, whose end is always strictly after now, or a refusal (`{ ok: false, code: 'already_bedtime', message }`), never an end equal to now. The types make every caller deal with it.
   - The refusal's sentence names when bedtime ends and what to choose instead: "It's already bedtime, until Tue 07:00, so "until bedtime" would end straight away. Choose 30 minutes, 1 hour or Until tomorrow instead."
   - Outside bedtime, "until bedtime" is the next bedtime, which is then always still to come. With no bedtime in the next two days it falls back to the next morning, as before.
2. **Where it is refused**:
   - **The sheets**: `durationOptions` leaves "Until bedtime" off the Allow, Block and Pause sheets while bedtime is in force, so in bedtime the Pause sheet offers 30 minutes and 1 hour. The parent app already shows only what the server sends.
   - **The api**: it refuses the request with a 400 and the sentence, not a 500, through the same `ControlError` as Control's other refusals.
   - **AI and MCP**: a proposal for "until bedtime" in bedtime is refused before a card exists, and the MCP tools check before they ask anyone to confirm. A card made earlier and approved after bedtime has started is refused at the tap, with the same sentence.
   - **The command line**: it prints the sentence too.
3. **"Until tomorrow" is the next 07:00** after now: this morning from midnight to 06:59, tomorrow morning from 07:00 exactly. It is never more than 24 hours away. It still runs through bedtime for an Allow, because the parent chose it.
4. **The notes on the Allow sheet** ("Runs into wind-down", "Runs through wind-down", "Runs through bedtime") look ahead only, as before, and that is now written down and tested.
   - A choice that ends exactly as wind-down starts gets no note; one that ends a millisecond later does.
   - Once wind-down has started, there is no wind-down note, because Control's headline already says "Wind-down now".
5. **The property tests** now draw half their instants from a list of boundaries, so every run tries them, not just a lucky one:
   - every schedule boundary on every day from March to November, with midnight and 07:00;
   - both 2026 clock changes;
   - each exactly and a millisecond either side.
   
   The duration property states the rule: every offered choice ends strictly in the future, within 36 hours, and "until bedtime" is refused exactly when bedtime is in force. Whether bedtime is in force is read from the engine's own decision, not from the code under test. A second property checks the sheets the same way. Every property runs from one printed seed; `FC_SEED` and `FC_PATH` replay one.

## Rejected

- **The next night's bedtime** (making `>=` into `>`): it passes the test, but means a whole day of Block or Pause, or a day of Allow starting tomorrow morning, which the parent did not ask for.
- **Clamping the end** to a minute from now, or to the end of the current bed block:
  - The first is an override that does nothing.
  - The second is "until tomorrow" under another name, with a label that says something else. For an Allow it would also do nothing, since an Allow without "runs through bedtime" cannot beat bedtime.
- **Offering "Until bedtime" but greyed out**: the sheet shows only what can be chosen, and the refusal sentence covers anything that asks anyway.
- **"Until tomorrow" as always the next day's 07:00**: at 01:00 a parent saying "until tomorrow" means this morning, not 30 hours on.

## Consequences

- At bedtime the Pause sheet offers two choices, not three. "Until I resume" stays where it was.
- Old AI or MCP cards for "until bedtime", approved after bedtime has started, are declined with the sentence rather than applied for a day.
- The boundary instants make the property tests a little slower and much more thorough. A failure prints its seed, so it can be replayed exactly.
