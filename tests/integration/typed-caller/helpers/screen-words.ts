/*
 * What the terminal of a typed call prints, written out here and not imported from it, so that a
 * changed word, mark or order is seen. The words of the call itself are those of every staffed and
 * solo call (staffed/helpers/words.ts and solo/helpers/words.ts): a typed call says the same.
 */

/** The label every printed line has (docs/DEMO_PLAN.md: a typed call is never called a real one). */
export const LABEL = '[mock call]';

const printed = (text: string): string => `${LABEL} ${text}`;

/**
 * Lines of the agent as they are printed: one sentence at a time, and every sentence but the last
 * of its line says that more is to come.
 */
export function agent(...lines: readonly string[]): string[] {
  return lines.flatMap((line) => {
    const sentences = line.split(/(?<=[.?!]) /u);
    return sentences.map((sentence, index) =>
      printed(`Agent: ${sentence}${index < sentences.length - 1 ? ' (more)' : ''}`),
    );
  });
}

/** Keys typed while nothing of the agent was still to be shown. */
export const pressed = (keys: string): string => printed(`You pressed: ${[...keys].join(' ')}`);
/** Keys typed while a line of the agent was not yet shown to its end. */
export const pressedEarly = (keys: string): string =>
  `${pressed(keys)} (the agent had not finished)`;
export const said = (words: string): string => printed(`You said: ${words}`);

export const HUNG_UP = printed('You hung up.');
export const END_OF_INPUT = [printed('End of input.'), HUNG_UP];
export const AGENT_ENDED = printed('The agent ended the call.');
export const SERVER_STOPPED = printed('The server stopped, so the call is over.');
export const CONNECTION_LOST = printed(
  'The connection to the server was lost, so the call is over.',
);

/*
 * Sentences a person types. Each is one of docs/DEMO_PLAN.md, sections 2 and 3.
 */

export const HOW_MANY = 'How many coffees?';
export const MAKE_IT_ONE = 'Ask them to make it one.';
export const CHECK_RICE = 'Ask them to check the rice discount.';

/** The sentence that starts a solo demo (docs/DEMO_PLAN.md, section 2, step 2). */
export const SOLO_STARTED =
  'This is a solo demo, and the cashier is simulated. Ask about your bill, for example, how many coffees, or press 0 for help.';
/** The closing words of a solo demo (docs/DEMO_PLAN.md, section 2, step 10). */
export const SOLO_FINISHED =
  'The solo demo is finished, so this call will end now. Thank you, and goodbye.';
