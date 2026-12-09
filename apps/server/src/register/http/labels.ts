import { LaneLabelSchema, type LaneLabel } from '@hear-my-cart/contracts';
import type { RandomSource } from '@hear-my-cart/domain/kernel';

/** The lowest lane number. Labels run from `Lane 1000` to `Lane 9999`. */
const FIRST_LANE_NUMBER = 1000;

/** How many lane numbers there are. */
const LANE_NUMBERS = 9000;

/** How many labels one lane request draws before it gives up because every one was in use. */
export const LANE_LABEL_DRAWS = 32;

/** The label of a lane number: `Lane ` and the four digits. */
export function laneLabelOf(laneNumber: number): LaneLabel {
  return LaneLabelSchema.parse(`Lane ${String(laneNumber)}`);
}

/**
 * Draws a random lane label that no open lane has (docs/FEATURES.md section 8, sessions and lanes;
 * EC-PAIR-25 in docs/EDGE_CASES.md): `Lane ` and a number from 1000 to 9999, drawn again while
 * `inUse` says the label is taken. Null after LANE_LABEL_DRAWS draws that were all in use.
 */
export function drawLaneLabel(
  random: RandomSource,
  inUse: (label: LaneLabel) => boolean,
): LaneLabel | null {
  for (let draw = 0; draw < LANE_LABEL_DRAWS; draw += 1) {
    const label = laneLabelOf(FIRST_LANE_NUMBER + random.nextInt(LANE_NUMBERS));
    if (!inUse(label)) return label;
  }
  return null;
}
