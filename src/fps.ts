/**
 * Frame rate meter for a real graphics card, turned on with `?fps=1`.
 *
 * The preview machine has no GPU and draws with the CPU, so its number says
 * nothing about the game on real hardware. Open the game with `?fps=1` on a
 * machine with a card: the rate shows on screen and the average goes to the
 * room chat.
 */

/** Read once: the join rewrites the URL. */
const ON = new URLSearchParams(location.search).get('fps') === '1';
/** The first seconds still build the world: skip them. */
const WARMUP_MS = 5000;
/** Length of the measurement that goes to the chat. */
const SAMPLE_MS = 10000;
/** How often the text on screen changes. */
const SHOW_MS = 400;

/** Counts the frames; `say` posts a line to the room chat and reports if it went. */
export function createFpsMeter(say: (text: string) => boolean): (now: number) => void {
  if (!ON) return () => {};

  const box = document.createElement('div');
  box.id = 'fps';
  box.textContent = 'measuring…';
  document.body.append(box);

  let frames = 0;
  let shownAt = performance.now();
  let startAt = 0;
  let from = 0;
  let sampled = 0;
  let sent = false;

  // A hidden tab stops the frame loop: the pause is not part of the rate.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      startAt = 0;
      from = 0;
    }
  });

  return (now: number): void => {
    frames++;
    if (now - shownAt >= SHOW_MS) {
      box.textContent = `${((frames * 1000) / (now - shownAt)).toFixed(1)} fps`;
      frames = 0;
      shownAt = now;
    }
    if (sent) return;
    if (!startAt) startAt = now;
    if (from === 0) {
      if (now - startAt < WARMUP_MS) return;
      from = now;
      sampled = 0;
    }
    sampled++;
    const span = now - from;
    if (span < SAMPLE_MS) return;
    const avg = (sampled * 1000) / span;
    const line = `fps: ${avg.toFixed(1)} average over ${Math.round(span / 1000)} s`;
    sent = say(line);
  };
}
