// How long a request waits on e-work hosts. Every network step of the e-work
// client is timed; a request that took any reports them in a Server-Timing
// header (the "server timing" panel of the browser devtools), and in the log
// when it was a write or a slow read. Work the request only started, such as
// a bridge pass, runs detached and does not count.

import { AsyncLocalStorage } from 'node:async_hooks';

export interface Step {
  label: string;
  ms: number;
}

/** A read that waits this long on e-work is logged with its steps. */
export const SLOW_EWORK_MS = 800;

const current = new AsyncLocalStorage<Step[]>();

/** Runs `fn` collecting, into `steps`, the e-work steps it waits on. */
export function withSteps<T>(steps: Step[], fn: () => T): T {
  return current.run(steps, fn);
}

/** Runs `fn` outside any request: what it does is not counted against one. */
export function detached<T>(fn: () => T): T {
  return current.exit(fn);
}

/** Times one network step. Recorded only inside `withSteps`. */
export async function timed<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const steps = current.getStore();
  if (!steps) return fn();
  const start = performance.now();
  try {
    return await fn();
  } finally {
    // A bounded list, whatever holds on to the context.
    if (steps.length < 50) steps.push({ label, ms: Math.round(performance.now() - start) });
  }
}

/** The Server-Timing value: one entry per step, in the order they happened. */
export function serverTiming(steps: Step[]): string {
  return steps.map((step, i) => `ework${i + 1};desc="${step.label.replace(/"/g, "'")}";dur=${step.ms}`).join(', ');
}
