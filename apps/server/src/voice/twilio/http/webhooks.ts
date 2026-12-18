import formbody from '@fastify/formbody';
import { CallSidSchema, type CallSid } from '@hear-my-cart/contracts';
import type { FastifyReply, FastifyRequest, preValidationHookHandler } from 'fastify';

import { parsePublicOrigin } from '../signature/index.js';
import {
  CONNECTION_LOST_TWIML,
  HANGUP_TWIML,
  REJECT_BUSY_TWIML,
  TWIML_CONTENT_TYPE,
  buildConnectTwiml,
} from '../twiml/index.js';
import {
  VOICE_INCOMING_PATH,
  VOICE_STATUS_PATH,
  type EndCallResult,
  type RegisterVoiceWebhooks,
  type SignatureFailure,
} from '../types.js';
import { callerNumberOf } from './caller-number.js';
import { isCallOver, isSessionFailedDuringCall } from './call-status.js';
import { NOT_A_FORM, readFormFields, readSignatureHeader } from './signed-request.js';

/** The largest webhook body accepted, in bytes. A larger body is refused before it is parsed. */
export const VOICE_WEBHOOK_BODY_LIMIT = 32 * 1024;

/** The form field that names the call. */
export const CALL_FIELD = 'CallSid';

/** The media type of every reply that is not TwiML. Such a reply has an empty body. */
const PLAIN_CONTENT_TYPE = 'text/plain; charset=utf-8';

/**
 * Why a webhook was refused: a signature check failed, or a signed request did not name a usable
 * call. Fixed words only; this is all a refusal's log line says.
 */
export type WebhookRefusal = SignatureFailure | 'unreadable-call';

/** What a status webhook did, in fixed words. */
export type StatusOutcome = EndCallResult | 'not-over';

/**
 * The status line's name for the answer that says a line before the hang-up. The line names an
 * answer only when it is this one; every other answer is a plain hang-up.
 */
export const CONNECTION_LOST_ANSWER = 'connection-lost';

/** A request that passed the signature check and names a usable call, or the reason it does not. */
type SignedCall =
  | {
      readonly ok: true;
      readonly callSid: CallSid;
      readonly fields: Readonly<Record<string, string>>;
    }
  | { readonly ok: false; readonly reason: WebhookRefusal };

function sendTwiml(reply: FastifyReply, document: string): FastifyReply {
  return reply
    .code(200)
    .header('cache-control', 'no-store')
    .type(TWIML_CONTENT_TYPE)
    .send(document);
}

function sendEmpty(reply: FastifyReply, status: 400 | 403): FastifyReply {
  return reply.code(status).header('cache-control', 'no-store').type(PLAIN_CONTENT_TYPE).send('');
}

/**
 * Registers `POST /voice/incoming` and `POST /voice/status` in a child scope of `fastify`.
 *
 * - The scope parses form bodies only, with a small body limit. Any other body reaches the
 *   signature check as something that is not a form, and is refused there. A body over the limit,
 *   or a content-type header that cannot be read, is refused by the framework before the check
 *   (413 or 415), also with no change.
 * - Before either handler runs, a hook validates the request's signature over the public URL of
 *   the route's constant path and its form fields, and then its account. A repeated signature
 *   header, or a form that repeats a field, is `invalid`. Every refusal is a 403 with an empty
 *   body and changes nothing.
 * - A handler reads the form fields only from what the hook validated, so no handler can act on a
 *   request the hook did not pass.
 * - `/voice/incoming` admits the call and answers with the TwiML that connects it to the relay
 *   socket; a call that is already connected or over is hung up, and a call that cannot be taken
 *   is rejected as busy. The call is admitted with the caller's number when the signed `From`
 *   field holds a phone number in E.164 form, and with none otherwise (`callerNumberOf`).
 * - `/voice/status` ends the call when the session or the call is reported over. It answers with a
 *   hang-up, because the platform executes what the `<Connect action>` returns. When the callback
 *   reports that the relay session failed while the call is still in progress, the hang-up
 *   follows one line said in the platform's own voice (CONNECTION_LOST_TWIML), so a caller who
 *   can still hear is told how to carry on. The callback's own fields decide this, whatever the
 *   store knows of the call: after a restart it knows none.
 * - A log line carries at most the call handle, a fixed outcome and a fixed reason. The status
 *   line also names the answer, with the fixed word CONNECTION_LOST_ANSWER, when it is the one
 *   that says a line.
 *
 * There is no option, setting or mode that skips the signature check.
 */
export const registerVoiceWebhooks: RegisterVoiceWebhooks = async (fastify, deps) => {
  const { calls, logger, signatures } = deps;
  const origin =
    deps.config.publicBaseUrl === null ? null : parsePublicOrigin(deps.config.publicBaseUrl);

  /** The validated form fields of each request that passed the hook. */
  const signedFields = new WeakMap<FastifyRequest, Readonly<Record<string, string>>>();

  const refuse = (reply: FastifyReply, reason: WebhookRefusal): FastifyReply => {
    logger.warn({ outcome: 'refused', reason }, 'voice webhook refused');
    return sendEmpty(reply, reason === 'unreadable-call' ? 400 : 403);
  };

  const checkSignature = (path: string, request: FastifyRequest): SignatureFailure | null => {
    const signature = readSignatureHeader(request);
    if (signature === null) return 'invalid';
    const params = readFormFields(request.body);
    if (params === null) return 'invalid';
    const check = signatures.validateWebhook({ path, signature, params });
    if (!check.ok) return check.reason;
    signedFields.set(request, params);
    return null;
  };

  const requireSignature =
    (path: string): preValidationHookHandler =>
    (request, reply, done) => {
      const failure = checkSignature(path, request);
      if (failure === null) {
        done();
        return;
      }
      // Replying without calling `done` ends the request here: the handler never runs.
      void refuse(reply, failure);
    };

  /** The signed fields and call of a request, or the reason it has none. */
  const signedCall = (request: FastifyRequest): SignedCall => {
    const fields = signedFields.get(request);
    // Only a request that passed the hook has fields; this guards against a route without it.
    if (fields === undefined) return { ok: false, reason: 'invalid' };
    const parsed = CallSidSchema.safeParse(
      Object.hasOwn(fields, CALL_FIELD) ? fields[CALL_FIELD] : undefined,
    );
    return parsed.success
      ? { ok: true, callSid: parsed.data, fields }
      : { ok: false, reason: 'unreadable-call' };
  };

  const answerIncoming = (request: FastifyRequest, reply: FastifyReply): FastifyReply => {
    const call = signedCall(request);
    if (!call.ok) return refuse(reply, call.reason);
    if (origin === null) return refuse(reply, 'not-configured');

    // The caller's number goes to the store with the call, for the pairing attempt limit only.
    const admitted = calls.admit(call.callSid, callerNumberOf(call.fields));
    if (admitted.ok) {
      // The handle is the only identifier of a call that a log line may carry.
      logger.info({ call: admitted.handle, outcome: 'admitted' }, 'incoming call admitted');
      return sendTwiml(reply, buildConnectTwiml({ origin, relayToken: admitted.relayToken }));
    }
    if (admitted.reason === 'full') {
      logger.warn({ outcome: 'rejected', reason: admitted.reason }, 'incoming call not connected');
      return sendTwiml(reply, REJECT_BUSY_TWIML);
    }
    logger.info({ outcome: 'hung-up', reason: admitted.reason }, 'incoming call not connected');
    return sendTwiml(reply, HANGUP_TWIML);
  };

  const answerStatus = (request: FastifyRequest, reply: FastifyReply): FastifyReply => {
    const call = signedCall(request);
    if (!call.ok) return refuse(reply, call.reason);

    const outcome: StatusOutcome = isCallOver(call.fields)
      ? calls.end(call.callSid, 'status')
      : 'not-over';
    // The answer rests on the callback's own fields, whatever the store said of the call.
    if (isSessionFailedDuringCall(call.fields)) {
      logger.info({ outcome, answer: CONNECTION_LOST_ANSWER }, 'call status received');
      return sendTwiml(reply, CONNECTION_LOST_TWIML);
    }
    logger.info({ outcome }, 'call status received');
    return sendTwiml(reply, HANGUP_TWIML);
  };

  await fastify.register(async (scope) => {
    // Only form bodies are parsed here; the parsers of the rest of the app do not apply.
    scope.removeAllContentTypeParsers();
    await scope.register(formbody, { bodyLimit: VOICE_WEBHOOK_BODY_LIMIT });
    scope.addContentTypeParser(
      '*',
      { parseAs: 'string', bodyLimit: VOICE_WEBHOOK_BODY_LIMIT },
      (_request, _body, done) => {
        done(null, NOT_A_FORM);
      },
    );

    scope.post(
      VOICE_INCOMING_PATH,
      { bodyLimit: VOICE_WEBHOOK_BODY_LIMIT, preValidation: requireSignature(VOICE_INCOMING_PATH) },
      answerIncoming,
    );
    scope.post(
      VOICE_STATUS_PATH,
      { bodyLimit: VOICE_WEBHOOK_BODY_LIMIT, preValidation: requireSignature(VOICE_STATUS_PATH) },
      answerStatus,
    );
  });
};
