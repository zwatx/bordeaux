/**
 * Runs one job in its own planning worker, where the planner lives, and resolves with its value or null. The promise
 * has `cancel()`, which stops the worker; a canceled job never settles.
 */
export function planningWorkerTask(job, { failed, timedOut }) {
  let worker, timer;
  const promise = new Promise((resolve, reject) => {
    worker = new Worker(new URL('../assets/path-preview-worker.js', import.meta.url), { type: 'module' });
    const finish = (settle, value) => { clearTimeout(timer); worker.terminate(); settle(value); };
    worker.onmessage = (event) => event.data.error ? finish(reject, new Error(event.data.error.message)) : finish(resolve, event.data.value ?? null);
    worker.onerror = () => finish(reject, new Error(failed));
    timer = setTimeout(() => finish(reject, new Error(timedOut)), 20000);
    worker.postMessage({ id: 1, ...job });
  });
  promise.cancel = () => { clearTimeout(timer); worker?.terminate(); };
  return promise;
}
