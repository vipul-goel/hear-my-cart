import { INTENT_FAILURES, INTENT_KINDS } from '@hear-my-cart/contracts';
import { toPaise, type Paise } from '@hear-my-cart/domain/money';
import { describe, expect, it } from 'vitest';

import {
  PROBE_CONSENT_RESULTS,
  fullFlowUnavailable,
  probeAmountUnavailable,
  probeAskAgain,
  probeConsentReadback,
  probeConsentResult,
  probeGoodbye,
  probeGreeting,
  probeNotUnderstood,
  probePaused,
  probeReadbackStopped,
  probeResumed,
  probeSampleTotal,
  probeUnderstood,
} from './probe.js';

function p(value: number): Paise {
  const result = toPaise(value);
  if (!result.ok) throw new Error(`not paise: ${value}`);
  return result.value;
}

describe('probe prompts', () => {
  it('[F10] the greeting identifies the AI and the simulation and invites one short question', () => {
    const text = probeGreeting();
    expect(text).toContain('automated AI assistant');
    expect(text).toContain('simulation');
    expect(text).toContain('do not say personal or payment details');
    expect(text).toContain('what is the total?');
  });

  it.each(INTENT_KINDS)('[F10] has a line for the intent kind %s that changes nothing', (kind) => {
    const text = probeUnderstood(kind);
    expect(text.length).toBeGreaterThan(0);
    expect(text.startsWith('I understood that as ')).toBe(true);
    expect(text.endsWith('. Nothing was changed.')).toBe(true);
  });

  it('[F10] both quantity drafts share one phrase', () => {
    expect(probeUnderstood('quantityDraft')).toBe(probeUnderstood('relativeQuantityDraft'));
    expect(probeUnderstood('quantityDraft')).toBe(
      'I understood that as a request to change a quantity. Nothing was changed.',
    );
  });

  it('[F10] an item to be added and a topic for the cashier each have a phrase of their own', () => {
    expect(probeUnderstood('addDraft')).toBe(
      'I understood that as a request to add an item. Nothing was changed.',
    );
    expect(probeUnderstood('topicDraft')).toBe(
      "I understood that as a request for the cashier's help. Nothing was changed.",
    );
  });

  it('[F10] words that make no sense have a phrase of their own, unlike a question back', () => {
    expect(probeUnderstood('nonsense')).toBe(
      'I understood that as something I could not make sense of. Nothing was changed.',
    );
    expect(probeUnderstood('nonsense')).not.toBe(probeUnderstood('clarify'));
  });

  it('[F10] a caller who is done hears the same line as for an unsupported request', () => {
    expect(probeUnderstood('finish')).toBe(probeUnderstood('unsupported'));
    expect(probeUnderstood('finish')).toBe(
      'I understood that as something this service does not do. Nothing was changed.',
    );
  });

  it.each(INTENT_FAILURES)(
    '[F10] has a line for the failure %s that changes nothing',
    (failure) => {
      const text = probeNotUnderstood(failure);
      expect(text.length).toBeGreaterThan(0);
      expect(text.startsWith('The language service ')).toBe(true);
      expect(text.endsWith(' Nothing was changed.')).toBe(true);
    },
  );

  it('[F10] the failure lines are all different', () => {
    const lines = new Set(INTENT_FAILURES.map((failure) => probeNotUnderstood(failure)));
    expect(lines.size).toBe(INTENT_FAILURES.length);
  });

  it('[F10] the line that asks for the question again is fixed', () => {
    expect(probeAskAgain()).toBe('I did not catch that. Please ask your question again.');
  });

  it('[F10] the sample total speaks 114000 paise in words', () => {
    const text = probeSampleTotal(p(114000));
    expect(text).toContain('one thousand one hundred forty rupees');
    expect(text).toBe('The sample bill total is one thousand one hundred forty rupees.');
  });

  it('[F10] the unavailable total gives no amount', () => {
    expect(probeAmountUnavailable()).toBe('The sample bill total is not available.');
  });

  it('[F10] the consent readback ends with the instruction to press 1', () => {
    const text = probeConsentReadback();
    expect(text.endsWith('press 1.')).toBe(true);
    expect(text).toContain('Nothing will be sent.');
  });

  it.each(PROBE_CONSENT_RESULTS)('[F10] the consent result %s says nothing was sent', (result) => {
    expect(probeConsentResult(result)).toContain('Nothing was sent.');
  });

  it('[F10] the consent results are all different', () => {
    const lines = new Set(PROBE_CONSENT_RESULTS.map((result) => probeConsentResult(result)));
    expect(lines.size).toBe(PROBE_CONSENT_RESULTS.length);
  });

  it('[F10] the line for an early key does not say that the message was still playing', () => {
    // The message may have finished already: a key in the guard window after it gets this line too.
    expect(probeConsentResult('early')).toBe(
      'Your key came too soon, so it did not count. Nothing was sent.',
    );
  });

  it('[T06][F10] the line after three interrupted readings names the two keys that act and no keypad menu, word for word', () => {
    expect(probeReadbackStopped()).toBe(
      'The message was interrupted three times, so nothing was sent. Press 7 to hear the message again, or 2 to cancel the keypad test.',
    );
  });

  it('[F10] the goodbye and the full-flow line are fixed', () => {
    expect(probeGoodbye()).toBe('That is the end of the test. Goodbye.');
    expect(fullFlowUnavailable()).toContain('automated AI assistant');
    expect(fullFlowUnavailable()).toContain('simulation');
    expect(fullFlowUnavailable().endsWith('Goodbye.')).toBe(true);
  });

  it('[F03] the pause line says the microphone may still send audio, that keys work and how to resume', () => {
    expect(probePaused()).toBe(
      'Speech is paused. The microphone may still send audio to the speech providers. Keys still work. Press star to resume.',
    );
  });

  it('[F03] the resume line is fixed', () => {
    expect(probeResumed()).toBe('Speech is on again.');
  });

  it('[F03] the pause and resume lines name no amount and no digit', () => {
    for (const line of [probePaused(), probeResumed()]) {
      expect(line).not.toMatch(/[\p{Nd}*#]/u);
      expect(line).not.toContain('rupee');
    }
  });

  it('[F10] every template returns the same text for the same input', () => {
    expect(probeGreeting()).toBe(probeGreeting());
    for (const kind of INTENT_KINDS) expect(probeUnderstood(kind)).toBe(probeUnderstood(kind));
    for (const failure of INTENT_FAILURES) {
      expect(probeNotUnderstood(failure)).toBe(probeNotUnderstood(failure));
    }
    expect(probeSampleTotal(p(12345))).toBe(probeSampleTotal(p(12345)));
    expect(probeAmountUnavailable()).toBe(probeAmountUnavailable());
    expect(probeConsentReadback()).toBe(probeConsentReadback());
    for (const result of PROBE_CONSENT_RESULTS) {
      expect(probeConsentResult(result)).toBe(probeConsentResult(result));
    }
    expect(probePaused()).toBe(probePaused());
    expect(probeResumed()).toBe(probeResumed());
    expect(probeGoodbye()).toBe(probeGoodbye());
    expect(fullFlowUnavailable()).toBe(fullFlowUnavailable());
  });
});
