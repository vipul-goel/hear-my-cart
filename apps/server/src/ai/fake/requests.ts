import type { IntentRef } from '@hear-my-cart/contracts';

import { isStoreRef } from '../context/index.js';
import { NO_TOPIC, type ReplyRequest } from '../live/reply.js';
import {
  isNegated,
  isQuestion,
  isReport,
  isWouldBe,
  pointsToItem,
  type Clause,
} from './clauses.js';
import { COUNT, countOf, namedIn } from './items.js';

/*
 * The requests to the cashier that a part of a sentence makes. A question, a report, a negation and
 * what would be make none, whatever verbs they use; a wish worded as a question makes one. Each
 * reader below knows one kind of request, and the first that finds its words decides.
 */

/** How a request is led in to. The words that follow say what is wanted. */
const LEADS = [
  {
    kind: 'filler',
    said: /^(?:okay|ok|so|well|now|um|uh|er|hi|hello|hey|yes|no|and|then|also|but|sorry|alright|actually) /,
  },
  { kind: 'mine', said: /^(?:can|could) i / },
  { kind: 'wish', said: /^(?:can|could) (?:you|they|we|he|she|cashier|someone|somebody) / },
  { kind: 'wish', said: /^(?:would|will) (?:you|someone|somebody) / },
  {
    kind: 'asked',
    said: /^(?:(?:(?:i|we) (?:want|need|would like)|(?:i|we)'d like) )?(?:ask|tell|get|have|them|you|cashier) (?:(?:them|cashier|him|her|someone|somebody) )?(?:to |(?=for ))/,
  },
  { kind: 'asked', said: /^(?:have|get) (?:them|cashier|him|her|someone|somebody) / },
  {
    kind: 'want',
    said: /^(?:(?:i|we) (?:also |really |only |just )?(?:want|need|would like)|(?:i|we)'d like)(?: to)? /,
  },
] as const;
type Lead = (typeof LEADS)[number]['kind'];

/** Splits the lead-in off: what kinds it holds, and the words that say what is wanted. */
function ledIn(plain: string): { readonly leads: ReadonlySet<Lead>; readonly rest: string } {
  const leads = new Set<Lead>();
  let rest = plain;
  for (;;) {
    const lead = LEADS.find(({ said }) => said.test(rest));
    if (lead === undefined) return { leads, rest };
    leads.add(lead.kind);
    rest = rest.replace(lead.said, '');
  }
}

/** An item that a request is about, with the count said next to it. */
interface Target {
  readonly refs: readonly IntentRef[];
  readonly count: number | undefined;
  /** An amount that is no count stands there: "some of it". */
  readonly vague: boolean;
}

interface Wanted {
  readonly clause: Clause;
  readonly plain: string;
  readonly rest: string;
  readonly leads: ReadonlySet<Lead>;
  readonly targets: readonly Target[];
  /** Whether the words name an item, point to one or give a count of the one named before. */
  readonly aboutItem: boolean;
  /** The last count said, wherever it stands. */
  readonly count: number | undefined;
}

const CHANGE_WORD = '(?:more|extra|additional|less|fewer)';
const COUNT_BEFORE = new RegExp(`\\b(${COUNT}) (?:${CHANGE_WORD} )?$`);
const COUNT_AFTER = new RegExp(
  `^ (?:quantity )?(?:(?:should|must) be |be |to be )?(?:down |back |up )?(?:to |at |by |as )?(?:only |just )?(${COUNT})\\b`,
);
const VAGUE = '(?:some|few|half|most|part|bit|little)';
const VAGUE_BEFORE = new RegExp(`\\b${VAGUE} (?:of )?(?:${CHANGE_WORD} )?$`);
const SAID_VAGUELY = new RegExp(`\\b${VAGUE}\\b`);
/** "The bread, not the tea": the tea is no part of the request. */
const LEFT_OUT = /\bnot (?:\S+ )?$/;

/** The items a request is about: those it names, or the one it points back to. */
function targetsOf(clause: Clause, names: boolean): readonly Target[] {
  if (!names) {
    const vague = SAID_VAGUELY.test(clause.plain);
    const refs = clause.back.length > 1 ? clause.back.map((ref) => [ref]) : [clause.back];
    return refs.map((one) => ({ refs: one, count: undefined, vague }));
  }
  const around = clause.plain.split('#');
  return namedIn(clause)
    .filter(({ at }) => !LEFT_OUT.test(around[at] ?? ''))
    .map(({ fits, at }) => {
      const before = around[at] ?? '';
      return {
        refs: fits,
        count: countOf(
          COUNT_BEFORE.exec(before)?.[1] ?? COUNT_AFTER.exec(around[at + 1] ?? '')?.[1],
        ),
        vague: VAGUE_BEFORE.test(before),
      };
    });
}

/** One request for each item it is about. */
const each = (
  { targets }: Wanted,
  make: (target: Target) => Pick<ReplyRequest, 'do' | 'number'>,
): ReplyRequest[] =>
  targets.map((target) => ({ ...make(target), topic: NO_TOPIC, items: [...target.refs] }));

/** Whether a target can only be added: the store sells it, and the bill does not have it. */
const isOfStore = ({ refs }: Target): boolean => refs.length > 0 && refs.every(isStoreRef);

/** What one kind of request reads: its requests, or undefined when its words are not there. */
type Reader = (wanted: Wanted) => readonly ReplyRequest[] | undefined;

const ITEMS = '#(?: and #)*';
const PRICE_NOUN = '(?:price|cost)';
const OFFER_NOUN = '(?:discount|offer|deal)';
const CHECK = '(?:check|review|recheck|double check|verify|look at|look into)';
const AFTERWARDS = '(?: again| too| as well| for me| now)?';

const CHECKS = [
  {
    action: 'checkDiscount',
    said: new RegExp(
      `^${CHECK} (?:${ITEMS} ${OFFER_NOUN}|${OFFER_NOUN} (?:on|for|of) ${ITEMS})${AFTERWARDS}$`,
    ),
  },
  {
    action: 'checkPrice',
    said: new RegExp(
      `^${CHECK} (?:${ITEMS} ${PRICE_NOUN}|${PRICE_NOUN} (?:for|of) ${ITEMS})${AFTERWARDS}$`,
    ),
  },
] as const;
const CHECK_FACT = new RegExp(`^${CHECK} (?:what|how much|whether|if|that|why)\\b.*#`);
const ABOUT_DISCOUNT = /\b(?:discount(?:ed|s)?|offers?|deals?)\b/;
const ABOUT_PRICE = /\b(?:price|cost|costs|how much|charged?|right|correct|rate)\b/;

/**
 * "Ask them to check the price of it", "can they check what it costs". A bare noun after "can they
 * check" is read as a question about the bill, and so is what the caller wants to check themselves.
 */
const checkAsked: Reader = (wanted) => {
  const { rest, leads } = wanted;
  if (leads.has('asked') || !(leads.has('wish') || leads.has('mine') || leads.has('want'))) {
    const check = CHECKS.find(({ said }) => said.test(rest));
    if (check !== undefined) return each(wanted, () => ({ do: check.action, number: 0 }));
  }
  if (!(leads.has('asked') || leads.has('wish')) || !CHECK_FACT.test(rest)) return undefined;
  if (ABOUT_DISCOUNT.test(rest)) return each(wanted, () => ({ do: 'checkDiscount', number: 0 }));
  return ABOUT_PRICE.test(rest) ? each(wanted, () => ({ do: 'checkPrice', number: 0 })) : undefined;
};

const MONEY = /\b(?:rupees?|paise|cheaper|less expensive|half price|for free)\b/;
const PRICE_VERB =
  '(?:make|put|set|change|charge|sell|bring|lower|reduce|drop|cut|mark|increase|raise|correct|fix)';
const PRICE_SET = new RegExp(
  `^${PRICE_VERB} (?:down )?(?:${ITEMS} ${PRICE_NOUN}|${PRICE_NOUN} (?:of|for) (?:#|it\\b))`,
);
const SETS_MONEY = new RegExp(`^(?:${PRICE_VERB}|give|let|have)\\b|\\bshould (?:be|cost)\\b`);

/** A price that the caller wants: only a check of the price can be asked for. */
const priceWanted: Reader = (wanted) => {
  const { rest, leads } = wanted;
  const money = MONEY.test(rest) && (SETS_MONEY.test(rest) || leads.has('want'));
  return money || PRICE_SET.test(rest)
    ? each(wanted, () => ({ do: 'checkPrice', number: 0 }))
    : undefined;
};

const OFFER_OF_ITEM = `(?:${ITEMS} ${OFFER_NOUN}|${OFFER_NOUN} (?:on|for|of) ${ITEMS})`;
const OFFER_APPLIED = new RegExp(
  `^(?:for|ask for|apply|use|include|add|give me) (?:${OFFER_OF_ITEM}|${OFFER_NOUN}(?: on it)?)(?: to\\b.*| now| too| as well)?$`,
);
const OFFER_GOT = new RegExp(`^(?:get |have )?${OFFER_OF_ITEM}$`);

/** An offer that the caller wants on the bill: the cashier is asked to check the discount. */
const offerWanted: Reader = (wanted) => {
  const { rest, leads } = wanted;
  const wants = leads.has('want') || leads.has('mine') || leads.has('wish');
  return OFFER_APPLIED.test(rest) || (wants && OFFER_GOT.test(rest))
    ? each(wanted, () => ({ do: 'checkDiscount', number: 0 }))
    : undefined;
};

const MOVED_TO = new RegExp(
  `\\b(?:drop|cut|reduce|bring|take|lower|move|put|raise|increase)\\b.*\\b(?:to|at) (${COUNT})\\b|\\ball but (${COUNT})\\b`,
);

/** "Take it down to one", "put it at three", "all but one". */
const movedTo: Reader = (wanted) => {
  const match = MOVED_TO.exec(wanted.plain);
  if (match === null) return undefined;
  const number = countOf(match[1] ?? match[2]) ?? 0;
  return each(wanted, () => ({ do: 'setQuantity', number }));
};

const TAKE_AWAY =
  '(?:remove|delete|drop|scrap|get rid of|leave out|(?:take|knock|cut) (?:off|out|away|back))';
const TAKEN_AWAY = new RegExp(
  `\\b${TAKE_AWAY}\\b|\\b(?:take|knock|leave|cut)\\b(?: \\S+){1,8}? (?:off|out|away|back)\\b|\\bcancel (?:${COUNT} )?#|\\bput (?:${COUNT} )?# back$|\\bshould be (?:removed|deleted|taken off)\\b`,
);
/** "I don't want the bread": the whole of it. */
const UNWANTED = new RegExp(
  `^(?:(?:okay|ok|so|well|no|and|but|sorry|actually) )*(?:i|we) (?:don't|do not) (?:want|need) ${ITEMS}(?: any ?more| after all| now| at all)?$`,
);
const COUNT_TAKEN = new RegExp(`\\b(?:${TAKE_AWAY}|take|knock|cut) (${COUNT})\\b`);

/** A removal: of the whole line, or of as many as are said. */
const takenAway: Reader = (wanted) => {
  const { plain, targets } = wanted;
  if (!TAKEN_AWAY.test(plain) && !UNWANTED.test(plain)) return undefined;
  const alone = targets.length === 1 ? countOf(COUNT_TAKEN.exec(plain)?.[1]) : undefined;
  return each(wanted, ({ count, vague }) => {
    const taken = count ?? alone;
    if (taken !== undefined) return { do: 'changeQuantity', number: -taken };
    return vague ? { do: 'changeQuantity', number: 0 } : { do: 'remove', number: 0 };
  });
};

const LESS = /\b(?:less|fewer|reduce|decrease|lower|cut)\b/;
const MORE_OR_LESS =
  /\b(?:more|extra|additional|less|fewer|another)\b|^(?:add|increase|raise|reduce|decrease|lower|cut) /;
const SAYS_PRICE = /\b(?:price|prices|cost|costs|how much)\b/;

/**
 * More or fewer of an item: by the count said, or by one that is still to be asked. More of an item
 * that is not on the bill is an addition, which needs no count.
 */
const movedBy: Reader = (wanted) => {
  const { plain, rest, aboutItem, count } = wanted;
  if (!MORE_OR_LESS.test(rest) || /\bno (?:more|less|fewer)\b/.test(plain)) return undefined;
  if (count === undefined && (!aboutItem || SAYS_PRICE.test(plain))) {
    return /\banother\b/.test(plain)
      ? each(wanted, () => ({ do: 'changeQuantity', number: 1 }))
      : undefined;
  }
  const said = count ?? (/\banother\b/.test(plain) ? 1 : 0);
  return each(wanted, (target) => {
    const step = target.count ?? said;
    const saidNone = (target.count ?? count) === 0;
    if (isOfStore(target) && !LESS.test(plain) && !saidNone) return { do: 'add', number: step };
    return { do: 'changeQuantity', number: step > 0 && LESS.test(plain) ? -step : step };
  });
};

const SETS = /\b(?:make|change|set|should be|only|just)\b/;
const WANTS =
  /\b(?:put|want|need|would like|'d like|keep|leave|give me|get me|'ll (?:have|take))\b/;
const HAS = /^have\b/;
const QUANTITY_NOUN = /\b(?:change|set|update|correct|fix)\b.*\b(?:quantity|number|amount|count)\b/;

/** The quantity an item should have. Some of an item that is not on the bill is an addition. */
const setTo: Reader = (wanted) => {
  const { plain, rest, leads, aboutItem, count } = wanted;
  const has = HAS.test(rest) && (leads.has('mine') || leads.has('wish'));
  const sets = SETS.test(plain);
  if (count !== undefined && (sets || (aboutItem && (WANTS.test(plain) || has)))) {
    return each(wanted, (target) => {
      const number = target.count ?? count;
      return { do: !sets && number > 0 && isOfStore(target) ? 'add' : 'setQuantity', number };
    });
  }
  return QUANTITY_NOUN.test(plain)
    ? each(wanted, () => ({ do: 'changeQuantity', number: 0 }))
    : undefined;
};

const WANTED_ALONE = new RegExp(
  `^(?:(?:get|have|buy|take|order|give|bring) )?(?:me )?(?:some |also )?${ITEMS}(?: too| also| as well)?$`,
);
const GIVE_ME = /^(?:get|give|bring) me\b/;

/** "I want a filter coffee", of an item that the bill does not have. */
const storeItemWanted: Reader = (wanted) => {
  const { rest, leads, targets } = wanted;
  const wants = leads.has('want') || leads.has('mine') || GIVE_ME.test(rest);
  return wants && WANTED_ALONE.test(rest) && targets.every(isOfStore)
    ? each(wanted, () => ({ do: 'add', number: 0 }))
    : undefined;
};

const READERS = [
  checkAsked,
  priceWanted,
  offerWanted,
  movedTo,
  takenAway,
  movedBy,
  setTo,
  storeItemWanted,
];

const MORE = new RegExp(`\\b${CHANGE_WORD}\\b`);
/** What a caller wants to be told, or to know, is no change. */
const TO_BE_TOLD =
  /^(?:tell me|read|list|name|show me|let me know|say|know|hear|give me (?:total|price|full price|list|status|size))\b/;

/** "I want one", said after an item: a count of that item, and not of minutes. */
const ENDS_IN_COUNT = new RegExp(`\\b${COUNT}$`);

/** The last count said in some words. */
function lastCount(plain: string): number | undefined {
  return countOf(plain.match(new RegExp(`\\b${COUNT}\\b`, 'g'))?.at(-1));
}

/**
 * The requests a part of a sentence makes, in order; `unclear` when it speaks of more or less and
 * neither of an item nor of a count.
 */
export function requestsIn(clause: Clause): readonly ReplyRequest[] | 'unclear' {
  const { plain } = clause;
  const { leads, rest } = ledIn(plain);
  const wish = leads.has('wish') || leads.has('mine');
  if (isWouldBe(clause) || isReport(clause) || TO_BE_TOLD.test(rest)) return [];
  if (isQuestion(clause) && !wish) return [];
  if (isNegated(clause) && !UNWANTED.test(plain)) return [];

  const names = clause.mentions.length > 0;
  const wanted: Wanted = {
    clause,
    plain,
    rest,
    leads,
    targets: targetsOf(clause, names),
    aboutItem: names || (clause.follows && ENDS_IN_COUNT.test(plain)) || pointsToItem(clause),
    count: lastCount(plain),
  };
  for (const read of READERS) {
    const requests = read(wanted);
    if (requests !== undefined) return requests;
  }
  return MORE.test(plain) && !SAYS_PRICE.test(plain) ? 'unclear' : [];
}
