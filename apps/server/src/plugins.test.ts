import { describe, expect, it } from 'vitest';

import { httpPlugin } from './http/index.js';
import { securityPlugin } from './http/security/index.js';
import { PLUGINS, selectPlugins } from './plugins.js';
import { voicePlugin } from './voice/plugin.js';

describe('[F10] plugin list', () => {
  it('[F10] lists security, http, register, voice and dev once each, in that order', () => {
    expect(PLUGINS.map((entry) => entry.name)).toEqual([
      'security',
      'http',
      'register',
      'voice',
      'dev',
    ]);
    expect(new Set(PLUGINS.map((entry) => entry.plugin)).size).toBe(PLUGINS.length);
    expect(Object.isFrozen(PLUGINS)).toBe(true);
  });

  it('[F10] the security entry is the real security plugin, and it runs in the root scope', () => {
    expect(PLUGINS[0]?.plugin).toBe(securityPlugin);
    expect(Reflect.get(securityPlugin, Symbol.for('skip-override'))).toBe(true);
  });

  it('[F10] the http entry is the real http plugin', () => {
    expect(PLUGINS[1]?.plugin).toBe(httpPlugin);
  });

  it('[F10] the voice entry is the real voice plugin', () => {
    expect(PLUGINS[3]?.plugin).toBe(voicePlugin);
  });

  it('[F10] local mode registers every plugin, dev included', () => {
    expect(selectPlugins({ mode: 'local' }).map((entry) => entry.name)).toEqual([
      'security',
      'http',
      'register',
      'voice',
      'dev',
    ]);
  });

  it('[T15] production mode never registers the dev plugin', () => {
    const names = selectPlugins({ mode: 'production' }).map((entry) => entry.name);
    expect(names).toEqual(['security', 'http', 'register', 'voice']);
    expect(names).not.toContain('dev');
  });
});
