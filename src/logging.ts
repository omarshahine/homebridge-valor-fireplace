import { Logger } from 'homebridge';

/** Log the first occurrence immediately, then at most once per five minutes. */
export function createWarningLogger(log: Logger, now = Date.now): (message: string) => void {
  const lastWarnings = new Map<string, number>();
  return (message: string) => {
    const time = now();
    const previous = lastWarnings.get(message);
    if (previous !== undefined && time - previous < 300_000) {
      return;
    }
    // Bound memory if errors contain many distinct details.
    if (previous === undefined && lastWarnings.size >= 100) {
      lastWarnings.delete(lastWarnings.keys().next().value!);
    }
    lastWarnings.set(message, time);
    log.warn(message);
  };
}
