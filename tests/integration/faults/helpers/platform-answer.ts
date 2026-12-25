/**
 * The platform's answer to its callback after a lost relay socket on a call that is still up, word
 * for word (docs/FEATURES.md, F08; docs/EDGE_CASES.md, EC-CALL-18): the line, then the end of the
 * call.
 */
export const PAIR_AGAIN_ANSWER =
  /<Response>\s*<Say>This call lost its connection to the service, so it will end now\. To carry on, call again and ask the cashier for a new code\.<\/Say>\s*<Hangup\s*\/>\s*<\/Response>\s*$/;
