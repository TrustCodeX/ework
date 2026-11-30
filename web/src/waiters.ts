// Long polling. A request waiting on a task parks a callback here; any change to
// the task wakes everyone waiting on it.

export class Waiters {
  private readonly waiting = new Map<string, Set<() => void>>();

  notify(taskId: string): void {
    const callbacks = this.waiting.get(taskId);
    if (!callbacks) return;
    this.waiting.delete(taskId);
    for (const callback of callbacks) callback();
  }

  wait(taskId: string, timeoutMs: number, signal?: AbortSignal): Promise<'changed' | 'timeout'> {
    return new Promise((resolve) => {
      let set = this.waiting.get(taskId);
      if (!set) {
        set = new Set();
        this.waiting.set(taskId, set);
      }
      const done = (result: 'changed' | 'timeout') => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.waiting.get(taskId)?.delete(wake);
        resolve(result);
      };
      const wake = () => done('changed');
      const onAbort = () => done('timeout');
      const timer = setTimeout(() => done('timeout'), Math.max(0, timeoutMs));
      set.add(wake);
      if (signal?.aborted) return done('timeout');
      signal?.addEventListener('abort', onAbort);
    });
  }
}
