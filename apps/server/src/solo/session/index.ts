import { err, type Result } from '@hear-my-cart/domain/kernel';

import type { CreateSoloMode, SoloDemo } from '../types.js';

/**
 * The solo demos of the app. None is built yet: every start is `unavailable`, so 1 at the welcome
 * says that the solo demo could not start and offers the choices again.
 */
export const createSoloMode: CreateSoloMode = () =>
  Object.freeze({
    start: (): Result<SoloDemo, 'unavailable'> => err('unavailable'),
  });
