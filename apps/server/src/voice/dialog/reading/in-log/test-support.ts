/*
 * What a call has read of its bill by itself, told apart from everything else it has said
 * (docs/FEATURES.md, F03). For the tests of whole calls that are about something else: they leave
 * out of what they compare the items that are read as they are scanned.
 *
 * The lines are known by the log of the call and not by their words: every line that was sent leaves
 * one record there, in order, with its priority and never its text (`session/queue/`). So a total
 * that the caller asked for is never taken for the one that is read out, though they sound the same.
 *
 * Leaving lines out must not hide one that came between a question and its yes. So this fails when the
 * log holds one: after a line of the consent gate, which speaks only while a confirmation is pending,
 * and before that confirmation was answered, or ended with nothing sent.
 */

type LogRecord = Readonly<Record<string, unknown>>;

/** For each line that a call has sent, oldest first, whether it was one of the reading. */
export function linesOfTheReading(records: readonly LogRecord[], call: string): readonly boolean[] {
  const flags: boolean[] = [];
  let asked = false;
  for (const { call: of, event, priority, gate } of records) {
    if (of !== call) continue;
    if (event === 'consentGiven' || event === 'confirmationEnded') asked = false;
    if (event !== 'speechSent') continue;
    const read = priority === 'reading';
    if (read && asked) {
      throw new Error('A line of the reading was sent between a question and its answer.');
    }
    if (gate === true) asked = true;
    flags.push(read);
  }
  return flags;
}

/** What a call said, in two parts, each in order. */
export interface SaidApart {
  readonly said: readonly string[];
  readonly read: readonly string[];
}

/** `lines` is everything the call has said, from its first line on. */
export function apartFromTheReading(
  records: readonly LogRecord[],
  call: string,
  lines: readonly string[],
): SaidApart {
  const flags = linesOfTheReading(records, call);
  if (flags.length < lines.length) throw new Error('The log lacks a line that the call has said.');
  return {
    said: lines.filter((_, at) => flags[at] === false),
    read: lines.filter((_, at) => flags[at] === true),
  };
}
