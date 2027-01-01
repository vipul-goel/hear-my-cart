import { randomBytes } from 'node:crypto';
import process from 'node:process';

import {
  ENV_KEYS,
  MIN_SESSION_SECRET_LENGTH,
  parseEnv,
  type AiProvider,
  type AppMode,
  type Env,
  type EnvIssue,
  type EnvSource,
  type PlaybackTracker,
  type VoiceFlow,
} from '@hear-my-cart/contracts';

import { Secret } from './secret.js';

/*
 * The server's configuration. This folder is the only code in the server that reads the
 * environment; everything else receives the read-only `AppConfig` built here.
 */

/** The listen host in local mode: loopback only. */
export const LOCAL_HOST = '127.0.0.1';
/** The listen host in production: every interface, behind the host's proxy. */
export const PRODUCTION_HOST = '0.0.0.0';

export interface TwilioConfig {
  /** The expected account SID; required in production. */
  readonly accountSid: Secret | null;
  /** The signing secret for webhook and handshake signatures; required in production. */
  readonly authToken: Secret | null;
  /** The published phone number; required in production. */
  readonly phoneNumber: Secret | null;
}

export interface AiConfig {
  readonly provider: AiProvider;
  /** The live model ID; required for the live provider. */
  readonly model: string | null;
  /** The live provider's key; required for the live provider. */
  readonly apiKey: Secret | null;
}

/** Timings in milliseconds, each with the default of the configuration table. */
export interface TimingConfig {
  readonly modelTimeoutMs: number;
  readonly consentGuardMs: number;
  readonly pairAcceptMs: number;
  readonly welcomeRepeatMs: number;
  readonly codeEntryIdleMs: number;
  readonly alertQuietMs: number;
  readonly coalesceMs: number;
  /** How long nothing is scanned or changed before the reading of the bill says the total. */
  readonly billTotalPauseMs: number;
  readonly heartbeatMs: number;
  readonly staleAfterMs: number;
  readonly sessionIdleMs: number;
  readonly sessionWarnMs: number;
  readonly soloEndQuietMs: number;
}

export interface RateLimitConfig {
  readonly windowMs: number;
  readonly pairAttemptsPerWindow: number;
  readonly lanesPerIpPerWindow: number;
}

/** Where the session secret came from. */
export type SessionSecretSource = 'environment' | 'generated';

/** The typed, deeply frozen configuration every part of the server receives. */
export interface AppConfig {
  readonly mode: AppMode;
  /** Not an environment key: loopback in local mode, every interface in production. */
  readonly host: string;
  readonly port: number;
  /** The externally visible origin, without a trailing slash; null when not set (local only). */
  readonly publicBaseUrl: string | null;
  readonly twilio: TwilioConfig;
  readonly ai: AiConfig;
  /** Always present: from the environment, or generated per start in local mode. */
  readonly sessionSecret: Secret;
  readonly sessionSecretSource: SessionSecretSource;
  readonly playbackTracker: PlaybackTracker;
  readonly voiceFlow: VoiceFlow;
  readonly timing: TimingConfig;
  readonly rateLimit: RateLimitConfig;
  /**
   * How many proxies in front of the server are trusted to have added the address they saw to
   * X-Forwarded-For. 0: the address of a request is that of its connection. Above 0 the nearest
   * peer is trusted whatever its address is, so the server's port must be reachable through the
   * proxies alone: a client that reaches it directly chooses its address with a header of its own.
   */
  readonly trustedProxyCount: number;
}

export type LoadConfigResult =
  | { readonly ok: true; readonly config: AppConfig }
  | { readonly ok: false; readonly issues: readonly EnvIssue[] };

export interface LoadConfigOptions {
  /**
   * Makes the session secret used in local mode when none is configured. The default draws 32
   * bytes from `node:crypto`. Tests may pass a fixed generator.
   */
  readonly generateSessionSecret?: () => string;
}

/** The default local session secret: 32 random bytes, 43 characters of base64url. */
export function generateSessionSecret(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Reads the known configuration keys from the process environment. This is the only place in the
 * server that touches `process.env`. Only the keys of the configuration table are copied.
 */
export function readProcessEnv(): EnvSource {
  const picked: Record<string, string | undefined> = {};
  for (const key of ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) picked[key] = value;
  }
  return Object.freeze(picked);
}

/**
 * Builds the configuration from an environment source. Never throws on bad input: a problem is
 * returned as issues that name the key and carry authored text only, never a supplied value.
 */
export function loadConfig(source: EnvSource, options: LoadConfigOptions = {}): LoadConfigResult {
  const parsed = parseEnv(source);
  if (!parsed.ok) return { ok: false, issues: parsed.issues };
  return { ok: true, config: toAppConfig(parsed.env, options) };
}

function toAppConfig(env: Env, options: LoadConfigOptions): AppConfig {
  const secret = (value: string | undefined): Secret | null =>
    value === undefined ? null : new Secret(value);

  let sessionSecret: Secret;
  let sessionSecretSource: SessionSecretSource;
  if (env.SESSION_SECRET !== undefined) {
    sessionSecret = new Secret(env.SESSION_SECRET);
    sessionSecretSource = 'environment';
  } else {
    // Production never gets here: the parser requires SESSION_SECRET in production.
    const generated = (options.generateSessionSecret ?? generateSessionSecret)();
    if (generated.length < MIN_SESSION_SECRET_LENGTH) {
      throw new RangeError(
        `A generated session secret must be at least ${MIN_SESSION_SECRET_LENGTH} characters.`,
      );
    }
    sessionSecret = new Secret(generated);
    sessionSecretSource = 'generated';
  }

  const config: AppConfig = {
    mode: env.APP_MODE,
    host: env.APP_MODE === 'production' ? PRODUCTION_HOST : LOCAL_HOST,
    port: env.PORT,
    publicBaseUrl: env.PUBLIC_BASE_URL ?? null,
    twilio: {
      accountSid: secret(env.TWILIO_ACCOUNT_SID),
      authToken: secret(env.TWILIO_AUTH_TOKEN),
      phoneNumber: secret(env.TWILIO_PHONE_NUMBER),
    },
    ai: {
      provider: env.AI_PROVIDER,
      model: env.AI_MODEL ?? null,
      apiKey: secret(env.AI_API_KEY),
    },
    sessionSecret,
    sessionSecretSource,
    playbackTracker: env.PLAYBACK_TRACKER,
    voiceFlow: env.VOICE_FLOW,
    timing: {
      modelTimeoutMs: env.MODEL_TIMEOUT_MS,
      consentGuardMs: env.CONSENT_GUARD_MS,
      pairAcceptMs: env.PAIR_ACCEPT_MS,
      welcomeRepeatMs: env.WELCOME_REPEAT_MS,
      codeEntryIdleMs: env.CODE_ENTRY_IDLE_MS,
      alertQuietMs: env.ALERT_QUIET_MS,
      coalesceMs: env.COALESCE_MS,
      billTotalPauseMs: env.BILL_TOTAL_PAUSE_MS,
      heartbeatMs: env.HEARTBEAT_MS,
      staleAfterMs: env.STALE_AFTER_MS,
      sessionIdleMs: env.SESSION_IDLE_MS,
      sessionWarnMs: env.SESSION_WARN_MS,
      soloEndQuietMs: env.SOLO_END_QUIET_MS,
    },
    rateLimit: {
      windowMs: env.RATE_WINDOW_MS,
      pairAttemptsPerWindow: env.PAIR_ATTEMPTS_PER_WINDOW,
      lanesPerIpPerWindow: env.LANES_PER_IP_PER_WINDOW,
    },
    trustedProxyCount: env.TRUSTED_PROXY_COUNT,
  };
  return deepFreeze(config);
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !(value instanceof Secret)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

/**
 * One line per issue: the key and the authored message, never a value. For example
 * `PUBLIC_BASE_URL: must use https in production`.
 */
export function formatConfigIssues(issues: readonly EnvIssue[]): readonly string[] {
  return issues.map((issue) => `${issue.key ?? 'configuration'}: ${issue.message}`);
}

/** The fields of the start-up log line. It holds no secret and no supplied free text. */
export interface StartupSummary {
  readonly mode: AppMode;
  readonly port: number;
  readonly voiceFlow: VoiceFlow;
  readonly playbackTracker: PlaybackTracker;
  readonly aiProvider: AiProvider;
  readonly webBuild: 'served' | 'not served';
}

/** The fields the start-up log line states, as the deployment notes require. */
export function describeStartup(
  config: AppConfig,
  listening: { readonly port: number; readonly webServed: boolean },
): StartupSummary {
  return {
    mode: config.mode,
    port: listening.port,
    voiceFlow: config.voiceFlow,
    playbackTracker: config.playbackTracker,
    aiProvider: config.ai.provider,
    webBuild: listening.webServed ? 'served' : 'not served',
  };
}
