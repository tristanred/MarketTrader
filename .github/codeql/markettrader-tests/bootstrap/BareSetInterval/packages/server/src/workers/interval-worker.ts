// OK: the runner itself.
export function startIntervalWorker(tick: () => void, ms: number) {
  const handle = setInterval(tick, ms);
  return { stop: () => clearInterval(handle) };
}
