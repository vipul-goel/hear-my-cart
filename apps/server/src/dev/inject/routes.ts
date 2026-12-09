/*
 * The routes of the test seam. Each names its lane by the `:lane` parameter: the lane label,
 * URL-encoded.
 */

/** POST: creates a confirmed request on the lane's current basket. */
export const TEST_SEAM_REQUESTS_PATH = '/api/dev/lanes/:lane/requests';
/** PUT: sets the lane's commit fault. */
export const TEST_SEAM_COMMIT_FAULT_PATH = '/api/dev/lanes/:lane/faults/commit';
/** PUT: sets the lane's receipt fault. */
export const TEST_SEAM_RECEIPT_FAULT_PATH = '/api/dev/lanes/:lane/faults/receipt';
/** DELETE: sets both of the lane's faults back to none. */
export const TEST_SEAM_FAULTS_PATH = '/api/dev/lanes/:lane/faults';

export type TestSeamPath =
  | typeof TEST_SEAM_REQUESTS_PATH
  | typeof TEST_SEAM_COMMIT_FAULT_PATH
  | typeof TEST_SEAM_RECEIPT_FAULT_PATH
  | typeof TEST_SEAM_FAULTS_PATH;

export interface TestSeamRoute {
  readonly method: 'POST' | 'PUT' | 'DELETE';
  readonly path: TestSeamPath;
}

/** Every route of the seam, with its method. */
export const TEST_SEAM_ROUTES: readonly TestSeamRoute[] = Object.freeze([
  Object.freeze({ method: 'POST', path: TEST_SEAM_REQUESTS_PATH }),
  Object.freeze({ method: 'PUT', path: TEST_SEAM_COMMIT_FAULT_PATH }),
  Object.freeze({ method: 'PUT', path: TEST_SEAM_RECEIPT_FAULT_PATH }),
  Object.freeze({ method: 'DELETE', path: TEST_SEAM_FAULTS_PATH }),
]);

/** The URL of a seam route for one lane: the label, URL-encoded, in place of `:lane`. */
export function testSeamUrl(path: TestSeamPath, lane: string): string {
  return path.replace(':lane', encodeURIComponent(lane));
}
