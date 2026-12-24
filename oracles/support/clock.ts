import { vi } from "vitest";

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Lets in-memory work (microtasks, streams) finish without moving the clock. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) await turn();
}

/**
 * Moves a controlled clock from timer to timer until `promise` settles or `limitMs` of
 * virtual time has passed. Returns the virtual time it took, or `undefined` if it is still
 * pending: a call that waits on anything but a timer never settles here.
 */
export async function advanceUntil(promise: Promise<unknown>, limitMs: number): Promise<number | undefined> {
  const start = Date.now();
  let settledAt: number | undefined;
  const mark = () => {
    settledAt ??= Date.now();
  };
  promise.then(mark, mark);
  await settle();
  while (settledAt === undefined && vi.getTimerCount() > 0 && Date.now() - start <= limitMs) {
    await vi.advanceTimersToNextTimerAsync();
    await settle();
  }
  return settledAt === undefined ? undefined : settledAt - start;
}
