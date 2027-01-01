import { z } from 'zod';

/*
 * Service configuration. The server's configuration module passes the process environment to
 * `parseEnv`; this package never reads the environment itself. Only the keys listed here are
 * read. An empty or whitespace-only value counts as unset. A failure names the key and never
 * repeats the value, because several keys hold secrets.
 */

export const ENV_KEYS = [
  'APP_MODE',
  'PORT',
  'PUBLIC_BASE_URL',
  'TWILIO_ACCOUNT_SID',
  'TWILIO_AUTH_TOKEN',
  'TWILIO_PHONE_NUMBER',
  'AI_PROVIDER',
  'AI_MODEL',
  'AI_API_KEY',
  'SESSION_SECRET',
  'PLAYBACK_TRACKER',
  'VOICE_FLOW',
  'MODEL_TIMEOUT_MS',
  'CONSENT_GUARD_MS',
  'PAIR_ACCEPT_MS',
  'WELCOME_REPEAT_MS',
  'CODE_ENTRY_IDLE_MS',
  'ALERT_QUIET_MS',
  'COALESCE_MS',
  'BILL_TOTAL_PAUSE_MS',
  'HEARTBEAT_MS',
  'STALE_AFTER_MS',
  'SESSION_IDLE_MS',
  'SESSION_WARN_MS',
  'SOLO_END_QUIET_MS',
  'RATE_WINDOW_MS',
  'PAIR_ATTEMPTS_PER_WINDOW',
  'LANES_PER_IP_PER_WINDOW',
  'TRUSTED_PROXY_COUNT',
] as const;
export type EnvKey = (typeof ENV_KEYS)[number];

export const APP_MODES = ['local', 'production'] as const;
export type AppMode = (typeof APP_MODES)[number];

export const AI_PROVIDERS = ['fake', 'anthropic'] as const;
export type AiProvider = (typeof AI_PROVIDERS)[number];

export const PLAYBACK_TRACKERS = ['fail-closed', 'event'] as const;
export type PlaybackTracker = (typeof PLAYBACK_TRACKERS)[number];

export const VOICE_FLOWS = ['full', 'probe'] as const;
export type VoiceFlow = (typeof VOICE_FLOWS)[number];

/** The shortest session secret accepted in production. */
export const MIN_SESSION_SECRET_LENGTH = 32;

/*
 * Every check carries an authored message that is fixed text and never includes the input. Only
 * authored messages reach the caller; any other message (for example a library's own wording for
 * a value of the wrong type) is replaced by ENV_WITHHELD_MESSAGE.
 */
const AUTHORED_MESSAGES = new Set<string>();

/** Registers and returns an authored message. */
function authored(message: string): string {
  AUTHORED_MESSAGES.add(message);
  return message;
}

/** The message reported in place of any message that is not an authored one. */
export const ENV_WITHHELD_MESSAGE = authored('has an invalid value');

const oneOf = <const T extends readonly [string, ...string[]]>(options: T) =>
  z.enum(options, { error: authored(`must be one of: ${options.join(', ')}`) });

/** A whole number written in plain decimal digits: no sign, exponent, fraction or leading zero. */
const WHOLE_NUMBER = /^(?:0|[1-9][0-9]{0,14})$/;

function wholeNumber(min: number, max: number, fallback: number) {
  return z
    .string()
    .regex(WHOLE_NUMBER, authored('must be a whole number in plain digits'))
    .transform(Number)
    .pipe(
      z
        .number()
        .int(authored('must be a whole number in plain digits'))
        .min(min, authored(`must be at least ${min}`))
        .max(max, authored(`must be at most ${max}`)),
    )
    .default(fallback);
}

/** An origin: scheme, host and optional port, with no credentials, path, query or fragment. */
const ORIGIN =
  /^https?:\/\/[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*(?::[0-9]{1,5})?\/?$/;

/** A secret: no whitespace, between the given lengths. */
const secret = (minLength: number, maxLength: number) =>
  z
    .string()
    .regex(/^\S*$/, authored('must not contain whitespace'))
    .min(minLength, authored(`must be at least ${minLength} characters`))
    .max(maxLength, authored(`must be at most ${maxLength} characters`));

/** Authored messages of the cross-key and production rules. */
const MESSAGES = {
  staleAfterHeartbeat: authored('must be longer than HEARTBEAT_MS'),
  warnBeforeIdle: authored('must be shorter than SESSION_IDLE_MS'),
  requiredForLiveProvider: authored('is required for the live provider'),
  fakeProviderRefused: authored('the fake provider is refused in production'),
  requiredInProduction: authored('is required in production'),
  httpsInProduction: authored('must use https in production'),
} as const;

export const EnvSchema = z
  .strictObject({
    APP_MODE: oneOf(APP_MODES).default('local'),
    PORT: wholeNumber(1, 65535, 3000),
    /** Externally visible origin, used for signature validation and TwiML. */
    PUBLIC_BASE_URL: z
      .url({ protocol: /^https?$/, error: authored('must be an http or https URL') })
      .regex(ORIGIN, authored('must be an origin with no path, query or fragment'))
      .transform((origin) => origin.replace(/\/$/, ''))
      .optional(),
    TWILIO_ACCOUNT_SID: z
      .string()
      .regex(/^AC[0-9a-fA-F]{32}$/, authored('must be an account SID'))
      .optional(),
    TWILIO_AUTH_TOKEN: secret(32, 256).optional(),
    TWILIO_PHONE_NUMBER: z
      .string()
      .regex(/^\+[1-9][0-9]{7,14}$/, authored('must be a phone number in international format'))
      .optional(),
    AI_PROVIDER: oneOf(AI_PROVIDERS).default('fake'),
    AI_MODEL: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/, authored('must be a model ID'))
      .optional(),
    AI_API_KEY: secret(20, 512).optional(),
    SESSION_SECRET: secret(MIN_SESSION_SECRET_LENGTH, 1024).optional(),
    PLAYBACK_TRACKER: oneOf(PLAYBACK_TRACKERS).default('fail-closed'),
    VOICE_FLOW: oneOf(VOICE_FLOWS).default('full'),
    MODEL_TIMEOUT_MS: wholeNumber(100, 60_000, 3000),
    CONSENT_GUARD_MS: wholeNumber(1, 10_000, 300),
    PAIR_ACCEPT_MS: wholeNumber(1000, 600_000, 30_000),
    WELCOME_REPEAT_MS: wholeNumber(1000, 120_000, 8000),
    CODE_ENTRY_IDLE_MS: wholeNumber(1000, 120_000, 10_000),
    ALERT_QUIET_MS: wholeNumber(1, 60_000, 1500),
    COALESCE_MS: wholeNumber(1, 60_000, 750),
    /** How long nothing is scanned or changed before the reading of the bill says the total. */
    BILL_TOTAL_PAUSE_MS: wholeNumber(1, 60_000, 2000),
    HEARTBEAT_MS: wholeNumber(100, 600_000, 5000),
    STALE_AFTER_MS: wholeNumber(100, 3_600_000, 15_000),
    SESSION_IDLE_MS: wholeNumber(60_000, 86_400_000, 1_800_000),
    SESSION_WARN_MS: wholeNumber(1000, 86_400_000, 120_000),
    SOLO_END_QUIET_MS: wholeNumber(1000, 600_000, 10_000),
    RATE_WINDOW_MS: wholeNumber(1000, 86_400_000, 600_000),
    PAIR_ATTEMPTS_PER_WINDOW: wholeNumber(1, 1000, 5),
    LANES_PER_IP_PER_WINDOW: wholeNumber(1, 1000, 10),
    /** How many proxies in front of the server add the address they saw to X-Forwarded-For. */
    TRUSTED_PROXY_COUNT: wholeNumber(0, 10, 0),
  })
  .superRefine((env, ctx) => {
    const add = (key: EnvKey, message: string) =>
      ctx.addIssue({ code: 'custom', path: [key], message });

    // This also runs when a field failed only a format or range check, in which case a number
    // field may still hold its raw text. Compare only values that parsed.
    const notShorter = (a: unknown, b: unknown) =>
      typeof a === 'number' && typeof b === 'number' && a >= b;
    if (notShorter(env.HEARTBEAT_MS, env.STALE_AFTER_MS)) {
      add('STALE_AFTER_MS', MESSAGES.staleAfterHeartbeat);
    }
    if (notShorter(env.SESSION_WARN_MS, env.SESSION_IDLE_MS)) {
      add('SESSION_WARN_MS', MESSAGES.warnBeforeIdle);
    }

    const production = env.APP_MODE === 'production';

    // The live provider needs a model and a key in every mode.
    if (env.AI_PROVIDER !== 'fake' || production) {
      if (env.AI_MODEL === undefined) add('AI_MODEL', MESSAGES.requiredForLiveProvider);
      if (env.AI_API_KEY === undefined) add('AI_API_KEY', MESSAGES.requiredForLiveProvider);
    }

    if (!production) return;

    if (env.AI_PROVIDER === 'fake') {
      add('AI_PROVIDER', MESSAGES.fakeProviderRefused);
    }
    if (env.PUBLIC_BASE_URL === undefined) {
      add('PUBLIC_BASE_URL', MESSAGES.requiredInProduction);
    } else if (!env.PUBLIC_BASE_URL.startsWith('https://')) {
      add('PUBLIC_BASE_URL', MESSAGES.httpsInProduction);
    }
    const required = [
      'TWILIO_ACCOUNT_SID',
      'TWILIO_AUTH_TOKEN',
      'TWILIO_PHONE_NUMBER',
      'SESSION_SECRET',
    ] as const;
    for (const key of required) {
      if (env[key] === undefined) add(key, MESSAGES.requiredInProduction);
    }
  });
export type Env = z.output<typeof EnvSchema>;
export type EnvInput = z.input<typeof EnvSchema>;

/** The environment as handed over by the server: any keys, values possibly missing. */
export type EnvSource = Readonly<Record<string, string | undefined>>;

/** One configuration problem. The message is authored text and never contains a supplied value. */
export interface EnvIssue {
  /** The key at fault; null only for a problem that belongs to no single key. */
  readonly key: EnvKey | null;
  readonly message: string;
}

export type EnvParseResult =
  | { readonly ok: true; readonly env: Env }
  | { readonly ok: false; readonly issues: readonly EnvIssue[] };

const KNOWN_KEYS: ReadonlySet<string> = new Set(ENV_KEYS);

const isEnvKey = (value: unknown): value is EnvKey =>
  typeof value === 'string' && KNOWN_KEYS.has(value);

/**
 * Picks the known keys from `source`, treats blank values as unset and parses them strictly.
 * Never throws.
 */
export function parseEnv(source: EnvSource): EnvParseResult {
  const picked: Partial<Record<EnvKey, unknown>> = {};
  for (const key of ENV_KEYS) {
    if (!Object.hasOwn(source, key)) continue;
    const value: unknown = source[key];
    if (value === undefined) continue;
    if (typeof value === 'string' && value.trim() === '') continue;
    picked[key] = value;
  }

  const result = EnvSchema.safeParse(picked);
  if (result.success) return { ok: true, env: result.data };

  const issues = result.error.issues.map((issue): EnvIssue => {
    const head = issue.path[0];
    const key = isEnvKey(head) ? head : null;
    const message = AUTHORED_MESSAGES.has(issue.message) ? issue.message : ENV_WITHHELD_MESSAGE;
    return { key, message };
  });
  return { ok: false, issues };
}
