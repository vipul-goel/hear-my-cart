import { describe, expect, it } from 'vitest';

import * as templates from './index.js';

type AnyTemplate = (...args: never[]) => string;

/** True when no parameter of `F` admits an arbitrary string. */
type TakesNoFreeText<F extends AnyTemplate> = string extends Parameters<F>[number] ? false : true;

// Every exported template is listed here. A parameter that admits any string makes its entry
// `false`, and the assignment of `true` below then fails to compile.
const noFreeText: [
  TakesNoFreeText<typeof templates.amountInWords>,
  TakesNoFreeText<typeof templates.welcome>,
  TakesNoFreeText<typeof templates.welcomeChoices>,
  TakesNoFreeText<typeof templates.sessionPrompts.consentUncertain>,
  TakesNoFreeText<typeof templates.sessionPrompts.answerNotCounted>,
  TakesNoFreeText<typeof templates.sessionPrompts.answerTooEarly>,
  TakesNoFreeText<typeof templates.sessionPrompts.yesOrNo>,
  TakesNoFreeText<typeof templates.sessionPrompts.stillUncertain>,
  TakesNoFreeText<typeof templates.sessionPrompts.readbackStopped>,
  TakesNoFreeText<typeof templates.sessionPrompts.feedLoss>,
  TakesNoFreeText<typeof templates.probeGreeting>,
  TakesNoFreeText<typeof templates.probeUnderstood>,
  TakesNoFreeText<typeof templates.probeNotUnderstood>,
  TakesNoFreeText<typeof templates.probeSampleTotal>,
  TakesNoFreeText<typeof templates.probeAmountUnavailable>,
  TakesNoFreeText<typeof templates.probeConsentReadback>,
  TakesNoFreeText<typeof templates.probeConsentResult>,
  TakesNoFreeText<typeof templates.probePaused>,
  TakesNoFreeText<typeof templates.probeResumed>,
  TakesNoFreeText<typeof templates.probeGoodbye>,
  TakesNoFreeText<typeof templates.fullFlowUnavailable>,
] = [
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
];

// The check itself reports a template that takes a string.
const detectsString: TakesNoFreeText<(text: string) => string> = false;

describe('template barrel', () => {
  it('[T03] exports the templates and the consent result list', () => {
    expect(Object.keys(templates).sort()).toEqual(
      [
        'PROBE_CONSENT_RESULTS',
        'amountInWords',
        'fullFlowUnavailable',
        'probeAmountUnavailable',
        'probeConsentReadback',
        'probeConsentResult',
        'probeGoodbye',
        'probeGreeting',
        'probeNotUnderstood',
        'probePaused',
        'probeResumed',
        'probeSampleTotal',
        'probeUnderstood',
        'sessionPrompts',
        'welcome',
        'welcomeChoices',
      ].sort(),
    );
  });

  it('[T03] no template parameter admits an arbitrary string', () => {
    expect(noFreeText.every(Boolean)).toBe(true);
    expect(detectsString).toBe(false);
  });

  it('[T03] the parameterless templates return the same text each time', () => {
    expect(templates.welcome()).toBe(templates.welcome());
    expect(templates.probeGoodbye()).toBe(templates.probeGoodbye());
    expect(templates.probePaused()).toBe(templates.probePaused());
    expect(templates.probeResumed()).toBe(templates.probeResumed());
    expect(templates.sessionPrompts.feedLoss()).toBe(templates.sessionPrompts.feedLoss());
  });
});
