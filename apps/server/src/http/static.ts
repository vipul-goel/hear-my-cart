import { stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

import fastifyStatic from '@fastify/static';
import type { FastifyInstance } from 'fastify';

/** The page served at `/`. */
export const INDEX_FILE = 'index.html';

/**
 * Paths the built web app never answers, relative to its root. These belong to the server's own
 * routes, and a file of the same name must not shadow them.
 */
export const RESERVED_STATIC_GLOBS: readonly string[] = [
  'api',
  'api/**',
  'voice',
  'voice/**',
  'register',
  'register/**',
  'healthz',
  'healthz/**',
];

/**
 * Returns `root` when it is a directory holding `index.html`, and null when it is null, missing or
 * incomplete. A missing build is not an error: the server then starts without static routes.
 *
 * @throws TypeError when `root` is a relative path.
 */
export async function locateWebRoot(root: string | null): Promise<string | null> {
  if (root === null) return null;
  if (!isAbsolute(root)) throw new TypeError('The web root must be an absolute path.');
  try {
    const [directory, index] = await Promise.all([stat(root), stat(join(root, INDEX_FILE))]);
    return directory.isDirectory() && index.isFile() ? root : null;
  } catch {
    return null;
  }
}

/**
 * Serves the files that exist under `root` when the server starts: one route per file, `/` for
 * `index.html`, no wildcard fallback, no dotfiles, no directory listing and nothing under the
 * reserved paths. Every other path falls through to the plain not-found reply.
 */
export async function registerStaticFiles(fastify: FastifyInstance, root: string): Promise<void> {
  await fastify.register(fastifyStatic, {
    root,
    prefix: '/',
    wildcard: false,
    index: INDEX_FILE,
    serveDotFiles: false,
    dotfiles: 'deny',
    list: false,
    redirect: false,
    decorateReply: false,
    globIgnore: [...RESERVED_STATIC_GLOBS],
  });
}
