/*
 * Every line the typed caller prints carries one label, so that no line of its output can be
 * taken for a real phone call.
 */

/** The label at the start of every line the typed caller prints. */
export const MOCK_CALL_LABEL = '[mock call]';

/** Where printed text goes: standard output, standard error, or a test's capture. */
export interface TextSink {
  write(text: string): unknown;
}

/** The text with the label at the start of each of its lines, ending in a newline. */
export function labelLines(text: string): string {
  return text
    .split(/\r\n|\r|\n/)
    .map((line) => (line.length === 0 ? MOCK_CALL_LABEL : `${MOCK_CALL_LABEL} ${line}`))
    .join('\n')
    .concat('\n');
}

/** Writes the text to the sink with every line labelled. */
export function printLabelled(sink: TextSink, text: string): void {
  sink.write(labelLines(text));
}
