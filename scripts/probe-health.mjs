// Asks a deployed copy whether it answers its health check.
//
// Usage: node scripts/probe-health.mjs --url <origin> [--timeout <seconds>]
//
// <origin> is an http or https address with nothing after the host and port (one trailing slash is
// accepted). A user name, password, path, query or fragment is refused, and the refused value is
// not printed. The time limit covers the connection, the headers and the whole body. It is 10
// seconds by default, and may be 0.1 to 60. The result is printed at the limit, but the process
// may stay until a name lookup that is still waiting returns.
//
// One GET of <origin>/healthz is sent and nothing else: no cookie, no credential and no header
// that names who is asking. A redirect is not followed. An https certificate must be valid.
// Reading the body stops at the first piece that goes past the length of the expected answer.
//
// Exit code: 0 when the status is 200 and the body is exactly {"ok":true}, 1 for any other answer
// or none, 2 when the arguments are wrong. The script prints one line (Node may add a warning of
// its own); no header, body, redirect target or raw error text is ever part of that line.
//
// It does not prove that calls work. A health check says only that the process answers HTTP: not
// that the phone number reaches it, that the WebSockets pass the host's proxy, or that the
// language model key is valid. Only a real call shows that.

import http from 'node:http';
import https from 'node:https';

const USAGE = 'Usage: node scripts/probe-health.mjs --url <origin> [--timeout <seconds>]';
const EXPECTED = Buffer.from('{"ok":true}');
const DEFAULT_SECONDS = 10;
const SHORTEST_SECONDS = 0.1;
const LONGEST_SECONDS = 60;

/** A scheme, a host with an optional port, and at most one slash. */
const ORIGIN = /^https?:\/\/[^\s/\\?#@]+\/?$/i;
const SECONDS = /^\d+(\.\d+)?$/;

/** The only error codes that are printed. */
const KNOWN_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'ETIMEDOUT',
]);

const CERTIFICATE_CODE = /CERT|SIGNATURE|ALTNAME/;

/** The values of the arguments, or null when the start is wrong. */
function readArguments(args) {
  const given = new Map();
  for (let index = 0; index < args.length; index += 2) {
    const name = args[index];
    if (name !== '--url' && name !== '--timeout') return null;
    if (given.has(name) || index + 1 >= args.length) return null;
    given.set(name, args[index + 1]);
  }

  const address = given.get('--url');
  if (address === undefined || !ORIGIN.test(address) || !URL.canParse(address)) return null;

  const written = given.get('--timeout') ?? String(DEFAULT_SECONDS);
  const seconds = Number(written);
  if (!SECONDS.test(written) || seconds < SHORTEST_SECONDS || seconds > LONGEST_SECONDS) {
    return null;
  }

  return { target: new URL('/healthz', address), seconds };
}

/** What a connection error is called in the output. */
function noConnection(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  if (KNOWN_CODES.has(code)) return `no connection (${code})`;
  if (CERTIFICATE_CODE.test(code)) return 'no connection (certificate problem)';
  return 'no connection';
}

/** Sends the one request. Resolves with null on success, else with the kind of failure. */
function probe(target, seconds) {
  return new Promise((resolve) => {
    let request;
    let answered = false;
    let settled = false;

    const finish = (failure) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      request?.destroy();
      resolve(failure);
    };
    // One deadline for everything: bytes that keep arriving do not extend it.
    const deadline = setTimeout(() => finish('timed out'), seconds * 1000);

    const judge = (response) => {
      answered = true;
      if (response.statusCode !== 200) {
        finish(`status ${response.statusCode}`);
        return;
      }
      const chunks = [];
      let length = 0;
      response.on('data', (chunk) => {
        length += chunk.length;
        if (length > EXPECTED.length) finish('unexpected body');
        else chunks.push(chunk);
      });
      response.on('end', () => {
        const whole = response.complete && Buffer.concat(chunks).equals(EXPECTED);
        finish(whole ? null : 'unexpected body');
      });
      response.on('error', () => finish('unexpected body'));
      response.on('close', () => finish('unexpected body'));
    };

    try {
      const client = target.protocol === 'https:' ? https : http;
      request = client.request(target, {
        method: 'GET',
        agent: false,
        // Set here so that no environment setting can switch the check off.
        rejectUnauthorized: true,
      });
      request.on('response', judge);
      request.on('upgrade', (response, socket) => {
        socket.destroy();
        finish(`status ${response.statusCode}`);
      });
      request.on('error', (error) => finish(answered ? 'unexpected body' : noConnection(error)));
      request.on('close', () => {
        if (!answered) finish('no connection');
      });
      request.end();
    } catch (error) {
      finish(noConnection(error));
    }
  });
}

/**
 * Writes the line, then asks the process to end. A name lookup that is still waiting may hold the
 * process until it returns.
 */
function end(stream, line, code) {
  stream.write(`${line}\n`, () => process.exit(code));
}

const options = readArguments(process.argv.slice(2));
if (options === null) {
  end(process.stderr, `Wrong arguments. ${USAGE}`, 2);
} else {
  const failure = await probe(options.target, options.seconds);
  if (failure === null) {
    end(
      process.stdout,
      'OK: the server answers its health check. This does not prove that calls work.',
      0,
    );
  } else {
    end(process.stderr, `FAILED: ${failure}`, 1);
  }
}
