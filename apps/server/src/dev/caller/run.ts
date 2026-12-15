import type { EnvSource } from '@hear-my-cart/contracts';
import type { Catalog } from '@hear-my-cart/domain/catalog';
import type { Clock, RandomSource, Scheduler } from '@hear-my-cart/domain/kernel';

import {
  formatConfigIssues,
  loadConfig,
  type AppConfig,
  type LoadConfigResult,
} from '../../config/index.js';
import { createLogger } from '../../logging/index.js';
import { loadCatalog } from '../../services/index.js';
import { createTypedCall, type TypedCall } from './call.js';
import { INPUT_SCHEME, readTypedLine } from './input.js';
import { printLabelled, type TextSink } from './label.js';

/*
 * The console loop of the typed caller. It refuses production mode before it builds anything,
 * prints the banner, starts one typed call, and hands it the typed lines one at a time, waiting
 * after each for the call to answer. The end of the input hangs up. The exit code is 0 when the
 * call ran and ended, whoever ended it, and 1 when it could not start.
 */

/** The one line printed, on standard error, when the configuration is in production mode. */
export const PRODUCTION_REFUSAL =
  'The typed caller is for local development only and never runs in production mode. Nothing was started.';

export interface TypedCallerServices {
  readonly clock: Clock;
  readonly scheduler: Scheduler;
  readonly random: RandomSource;
}

export interface TypedCallerOptions {
  /** The environment the configuration is read from. */
  readonly env: EnvSource;
  /** The typed lines, read one at a time. The end of the input hangs up. */
  readonly lines: AsyncIterable<string>;
  /** Where the banner and the call are printed. */
  readonly out: TextSink;
  /** Where refusals and log lines are printed. */
  readonly err: TextSink;
  /** The call's clock, scheduler and random source. */
  readonly services: TypedCallerServices;
}

/** True when the environment asks for production mode, whether or not it loads. */
function asksForProduction(env: EnvSource, loaded: LoadConfigResult): boolean {
  return loaded.ok ? loaded.config.mode === 'production' : env.APP_MODE === 'production';
}

/** The sample lines as "instant coffee 2, rice 1, ...", in catalog order. */
function sampleContents(catalog: Catalog): string {
  return catalog.sampleLines
    .map((line) => {
      const name = catalog.item(line.sku, line.variant)?.spokenName ?? line.sku;
      return `${name} ${String(line.quantity)}`;
    })
    .join(', ');
}

/** What the typed caller prints before the call starts. */
export function bannerLines(
  config: Pick<AppConfig, 'voiceFlow' | 'playbackTracker'>,
  catalog: Catalog,
): readonly string[] {
  const probe = config.voiceFlow === 'probe';
  const session = probe
    ? "Typed lines go to the server's own call session, through a stand-in for the relay socket, and the session runs the short test call, not the shopper's conversation."
    : "Typed lines go to the server's own call session, through a stand-in for the relay socket, and the session runs the shopper's conversation.";
  const flow = probe
    ? 'Voice flow: probe, the short test call, with its own sample bill.'
    : `Voice flow: full. The demo basket is the sample bill (${sampleContents(catalog)}). It exists only in this process.`;
  return [
    'Mocked call for local development only. This is not a real phone call.',
    'There is no phone line, no telephony provider and no real speech.',
    session,
    flow,
    'No register or cashier is connected, so nothing is ever sent to one.',
    `Playback tracker: ${config.playbackTracker}. Nothing reports that speech finished playing, so a 1 after a readback is never taken as a confirmation.`,
    '',
    ...INPUT_SCHEME,
    '',
  ];
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : 'an unknown error';
}

/** Hands the typed lines to the call one at a time until the input ends or the call is over. */
async function converse(
  call: TypedCall,
  lines: AsyncIterable<string>,
  out: TextSink,
): Promise<void> {
  // Taken before anything is awaited: a line reader over a stream drops the lines it reads before
  // its iterator exists, and piped input arrives at once.
  const iterator = lines[Symbol.asyncIterator]();
  const callOver = call.over.then((): null => null);
  try {
    // The flow speaks first.
    await call.settle();
    while (!call.ended) {
      const reading = iterator.next();
      // A line still being read when the call ends is never handed over.
      void reading.catch(() => undefined);
      const next = await Promise.race([reading, callOver]);
      if (next === null) return;
      if (next.done === true) {
        printLabelled(out, 'End of input.');
        call.hangUp();
        return;
      }
      const line = readTypedLine(next.value);
      switch (line.kind) {
        case 'nothing':
          break;
        case 'help':
          printLabelled(out, INPUT_SCHEME.join('\n'));
          break;
        case 'notCommand':
          printLabelled(out, ['That is not a command.', ...INPUT_SCHEME].join('\n'));
          break;
        case 'hangUp':
          call.hangUp();
          return;
        case 'speech':
        case 'keys':
          call.send(line);
          await call.settle();
          break;
      }
    }
  } finally {
    await iterator.return?.();
  }
}

/** Runs the typed caller. Resolves with the process's exit code. */
export async function runTypedCaller(options: TypedCallerOptions): Promise<number> {
  const { env, lines, out, err, services } = options;
  const loaded = loadConfig(env);
  if (asksForProduction(env, loaded)) {
    printLabelled(err, PRODUCTION_REFUSAL);
    return 1;
  }
  if (!loaded.ok) {
    printLabelled(
      err,
      ['The configuration was refused:', ...formatConfigIssues(loaded.issues)].join('\n'),
    );
    return 1;
  }
  const { config } = loaded;

  const logger = createLogger({
    level: 'warn',
    destination: {
      write(line: string): void {
        printLabelled(err, `Log: ${line.trimEnd()}`);
      },
    },
  });

  let call: TypedCall;
  let catalog: Catalog;
  try {
    catalog = loadCatalog();
    call = createTypedCall({ config, logger, catalog, out, ...services });
  } catch (error) {
    printLabelled(err, `The mocked call could not be started: ${messageOf(error)}`);
    return 1;
  }

  printLabelled(out, bannerLines(config, catalog).join('\n'));
  try {
    call.start();
    await converse(call, lines, out);
  } finally {
    call.dispose();
  }
  return 0;
}
