import { createSeededRandom } from '@hear-my-cart/domain/kernel';
import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createLineCapture, createLogger } from '../../logging/index.js';
import { loadCatalog } from '../../services/index.js';
import { SOLO_STARTED } from '../../voice/dialog/controller/words.js';
import { draftEndedText } from '../../voice/dialog/draft/spoken.js';
import { sessionPrompts } from '../../voice/templates/index.js';
import { queryAnswer, requestStatusAnswer } from '../../voice/templates/query/index.js';
import { draftReadback } from '../../voice/templates/readback/index.js';
import { welcome } from '../../voice/templates/welcome.js';
import { createDemoFacades } from './facades.js';
import { MOCK_CALL_LABEL } from './label.js';
import { START_MS, agentLine as agent, labelled, runOnFakeClock } from './test-support.js';

/*
 * A typed call through the full conversation (the default configuration: VOICE_FLOW=full, the
 * local intent provider and the fail-closed playback tracker), with typed lines and no terminal.
 */

/**
 * What the templates say over a demo basket of their own: the same sample, so the same facts. The
 * words name no identifier, so they are the words the typed call must say.
 */
function demoWords() {
  const scheduler = createFakeScheduler(START_MS);
  const facades = createDemoFacades({
    catalog: loadCatalog(),
    clock: scheduler,
    scheduler,
    random: createSeededRandom(29),
    logger: createLogger({ level: 'silent', destination: createLineCapture().destination }),
  });
  facades.session.startSolo();
  const view = facades.query.view();
  if (!view.available) throw new Error('the demo basket is not available');
  const coffee = view.lines.find((line) => line.item.name === 'Instant coffee');
  if (coffee === undefined) throw new Error('the demo basket has no instant coffee');
  const made = facades.draft.create(coffee.lineId, { kind: 'setQuantity', quantity: 1 });
  if (!made.ok) throw new Error(`the demo draft was refused: ${made.error}`);
  const cancelled = draftEndedText('cancelled', coffee.item);
  if (cancelled === null) throw new Error('a cancelled draft has no words');
  return {
    answer: queryAnswer(view, { field: 'quantity', lineId: coffee.lineId }),
    readback: draftReadback(made.value),
    cancelled,
    noRequest: requestStatusAnswer(null, view),
  };
}

describe('a typed call through the full conversation', () => {
  it('[F10] the solo demo answers from the demo basket, reads a change back, and a 1 after the readback sends nothing', async () => {
    const words = demoWords();
    // The register's fact from the demo basket, and the change read back with the item and both
    // quantities.
    expect(words.answer).toBe('Instant coffee. Two packets are on the register.');
    expect(words.readback).toContain('Instant coffee');
    expect(words.readback).toContain('change two packets to one');

    const typed = [
      '/1',
      'how many instant coffees',
      'make the instant coffee one',
      '/1',
      '/2',
      '/6',
    ];
    const { code, out, err, input, scheduler } = await runOnFakeClock({}, typed);
    expect(code).toBe(0);
    expect(input.taken()).toBe(typed.length);

    const lines = out.lines();
    const greeting = lines.indexOf(agent(welcome()));
    expect(greeting).toBeGreaterThan(0);
    expect(lines.slice(greeting)).toEqual([
      agent(welcome()),
      labelled('You pressed: 1'),
      agent(SOLO_STARTED),
      labelled('You said: how many instant coffees'),
      agent(words.answer),
      labelled('You said: make the instant coffee one'),
      agent(words.readback),
      // With no report that the readback finished playing, the 1 sends nothing: the caller hears
      // so, and the readback again.
      labelled('You pressed: 1'),
      agent(sessionPrompts.consentUncertain()),
      agent(words.readback),
      labelled('You pressed: 2'),
      agent(words.cancelled),
      // No request exists: the status key says none was sent.
      labelled('You pressed: 6'),
      agent(words.noRequest),
      labelled('End of input.'),
      labelled('You hung up.'),
    ]);
    expect(words.noRequest).toBe('You have not sent a request on this call.');

    for (const line of lines) expect(line.startsWith(MOCK_CALL_LABEL)).toBe(true);
    expect(err.text()).toBe('');
    expect(scheduler.pendingCount()).toBe(0);
  });
});
