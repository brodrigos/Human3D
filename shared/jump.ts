/**
 * Jump timing shared by the server physics and the client prediction. One
 * rule keeps the grace after a block edge and the buffer before a landing
 * from drifting apart between the two sides.
 */
import { COYOTE_MS, JUMP_BUFFER_MS } from './constants.ts';

/** Height over the surface that still counts as standing on it. */
export const GROUND_TOL = 0.05;

/**
 * `ground`: the feet stand on the surface. `coyote`: the body just left a
 * block edge. `hold`: the press waits in the buffer for a landing that is
 * close.
 */
export type JumpCase = 'ground' | 'coyote' | 'hold';

/** What a Space press does now, for a body at `alt` over `surface`. */
export function jumpCase(alt: number, vz: number, surface: number, groundAt: number, now: number): JumpCase {
  if (vz > 0) return 'hold';
  if (vz === 0 && alt <= surface + GROUND_TOL) return 'ground';
  if (now - groundAt <= COYOTE_MS) return 'coyote';
  return 'hold';
}

/** True when a press this old still starts the next jump at the landing. */
export function bufferedJump(jumpAt: number, now: number): boolean {
  return now - jumpAt <= JUMP_BUFFER_MS;
}
