import type { AppPlugin } from '../../plugins.js';

/** Marks a plugin that runs in the scope it is registered in instead of a new one. */
const SKIP_OVERRIDE = Symbol.for('skip-override');

const security: AppPlugin = async () => {
  // Nothing is installed yet.
};

/**
 * The security plugin: the place for what every route of the app must share against a hostile
 * browser, such as response headers. It installs nothing yet.
 *
 * It runs in the root scope and is the first of the plugin list, so a hook it adds reaches the
 * routes of the plugins after it. An error the framework raises before routing runs no hook.
 */
export const securityPlugin: AppPlugin = Object.assign(security, { [SKIP_OVERRIDE]: true });
