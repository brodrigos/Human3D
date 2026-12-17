/** Jump timing shared by the server physics. */
import { JUMP_BUFFER_MS } from './constants.ts';

/** True when a press this old still starts the next jump at the landing. */
export function bufferedJump(jumpAt: number, now: number): boolean {
  return now - jumpAt <= JUMP_BUFFER_MS;
}
