import { Logger } from 'homebridge';
import { performance } from 'node:perf_hooks';

/** Log the first occurrence immediately, then at most once per five minutes. */
export function createWarningLogger(log: Logger, now = () => performance.now()): (message: string) => void {
  const lastWarnings = new Map<string, number>();
  return (message: string) => {
    const time = now();
    const previous = lastWarnings.get(message);
    if (previous !== undefined) {
      // Touch on access without extending the warning's cooldown.
      lastWarnings.delete(message);
      lastWarnings.set(message, previous);
    }
    if (previous !== undefined && time - previous < 300_000) {
      return;
    }
    // Bound memory by evicting the least recently accessed warning.
    if (previous === undefined && lastWarnings.size >= 100) {
      lastWarnings.delete(lastWarnings.keys().next().value!);
    }
    lastWarnings.set(message, time);
    log.warn(message);
  };
}
