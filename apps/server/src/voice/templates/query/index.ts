import type { QueryAnswerText, RequestStatusText } from '../../dialog/types.js';

/** The words for one question about the bill. Not built yet: every call throws. */
export const queryAnswer: QueryAnswerText = () => {
  throw new Error('The query templates are not built yet.');
};

/** The words for the status of the caller's latest request. Not built yet: every call throws. */
export const requestStatusAnswer: RequestStatusText = () => {
  throw new Error('The query templates are not built yet.');
};
