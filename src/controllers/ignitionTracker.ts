import { createWarningLogger } from '../logging';
import * as fs from 'fs';
import { createHash, randomUUID } from 'crypto';
import * as path from 'path';
import { Logger } from 'homebridge';

/**
 * Tracks ignition attempts and persists their outcomes to disk.
 *
 * **Why this exists.** The Mertik GV60 receiver has its own internal
 * ignition logic: when we send the Ignite command (`314103`), it opens
 * the gas valve, sparks repeatedly for ~30-60s, and then either:
 *
 *  - **Success**: the thermopile confirms flame, `guardFlameOn` goes true,
 *    `igniting` clears to 0.
 *  - **Soft failure**: the receiver gives up cleanly. `igniting` clears
 *    back to 0 but `guardFlameOn` stays 0. This is the common cold-start
 *    case — air in the pilot tube, cold thermopile, marginal gas pressure.
 *    Resolves on the next attempt 80% of the time.
 *  - **Hard lockout**: the `igniting` bit stays stuck at 1 indefinitely.
 *    This is the safety-lockout state — the receiver tripped its fault
 *    and only a paperclip reset or service visit clears it.
 *
 * This tracker doesn't drive retries directly; the controller's
 * `igniteFireplace()` does that with explicit `Attempt N of M` logging.
 * The tracker's job is to record each attempt's outcome, persist the
 * history under the homebridge `storagePath` so it survives plugin
 * restarts and log rotations, and expose the consecutive-failure count
 * to the controller's circuit breaker.
 *
 * Persistence files: `valor-ignition-history-<receiver hash>.json` under the
 * storage path. Legacy unscoped history is a conservative fallback. The
 * previous all-in-memory approach lost every diagnostic the moment
 * homebridge rotated its log.
 */
export type AttemptOutcome = 'pending' | 'success' | 'soft-fail' | 'hard-fail' | 'aborted' | 'unknown';

export interface IgnitionAttempt {
  id: number;
  attemptInSequence: number;
  maxInSequence: number;
  startedAtIso: string;
  finishedAtIso?: string;
  outcome: AttemptOutcome;
  durationMs?: number;
  finalStatusBits?: string;
  reason: string;
}

export class IgnitionTracker {
  private readonly warn = createWarningLogger(this.log);
  /** Auto-retries this many times before giving up. */
  static MAX_ATTEMPTS = 4;
  /** Wait this long for `guardFlameOn` or `igniting=0` after Ignite command. */
  static IGNITION_TIMEOUT_MS = 90 * 1000;
  /** Spacing between auto-retries to let the receiver / gas line settle. */
  static RETRY_DELAY_MS = 45 * 1000;
  /** Cap on history we keep persisted. */
  static MAX_HISTORY = 200;

  private history: IgnitionAttempt[] = [];
  private current: IgnitionAttempt | null = null;
  private readonly filePath?: string;
  private unreadableHistoryPath?: string;
  private historyReadError?: Error;

  constructor(
    private readonly log: Logger,
    storagePath?: string,
    receiverIdentity?: string,
  ) {
    if (storagePath) {
      const legacyPath = path.join(storagePath, 'valor-ignition-history.json');
      const suffix = receiverIdentity ? '-' + createHash('sha256').update(receiverIdentity).digest('hex') : '';
      this.filePath = path.join(storagePath, `valor-ignition-history${suffix}.json`);
      // Legacy history has no receiver identity. Preserve its safety state
      // conservatively until each receiver has its own persisted history.
      this.load(fs.existsSync(this.filePath) ? this.filePath : legacyPath);
    } else {
      this.log.debug('IgnitionTracker: no storagePath provided, running in-memory only');
    }
  }

  /**
   * Persist uncertainty before the caller sends Ignite. A restart during
   * an attempt must retain the guard until fresh terminal receiver status.
   * Returns the attempt record so callers can reference its id in log lines.
   */
  recordAttemptStart(attemptInSequence: number, maxInSequence: number, reason: string): IgnitionAttempt {
    if (this.unreadableHistoryPath) {
      // A fresh receiver packet cannot resolve a lockout in unread history.
      // Re-read before replacing it, and honor any recovered lockout evidence.
      this.load(this.unreadableHistoryPath);
      if (this.historyReadError) {
        throw this.historyReadError;
      }
      if (this.hasRecentHardLockout()) {
        throw new Error('Recovered ignition history contains a hard lockout');
      }
    }
    const id = (this.history[this.history.length - 1]?.id ?? 0) + 1;
    this.current = {
      id,
      attemptInSequence,
      maxInSequence,
      startedAtIso: new Date().toISOString(),
      outcome: 'unknown',
      reason,
    };
    this.history.push(this.current);
    if (this.history.length > IgnitionTracker.MAX_HISTORY) {
      this.history = this.history.slice(-IgnitionTracker.MAX_HISTORY);
    }
    this.persist(true);
    return this.current;
  }

  /** Caller observed a successful outcome (guardFlameOn = true). */
  recordSuccess(durationMs: number, finalStatusBits: string): void {
    this.complete('success', durationMs, finalStatusBits);
  }

  /** Caller observed a soft failure (igniting cleared back to 0, no flame). */
  recordSoftFailure(durationMs: number, finalStatusBits: string): void {
    this.complete('soft-fail', durationMs, finalStatusBits);
  }

  /** Receiver stopped responding; no hardware lockout has been confirmed. */
  recordUnknown(durationMs: number, finalStatusBits: string): void {
    this.complete('unknown', durationMs, finalStatusBits);
  }

  /** Caller observed a hard lockout (igniting bit stuck at 1 past timeout). */
  recordHardLockout(durationMs: number, finalStatusBits: string): void {
    this.complete('hard-fail', durationMs, finalStatusBits);
  }

  /**
   * Caller aborted the attempt on user request. Recorded for diagnostics but
   * deliberately NOT counted as a failure — an abort is a user decision, not
   * a hardware problem, so it must not trip the consecutive-failure or
   * lockout signals.
   */
  recordAborted(durationMs: number, finalStatusBits: string): void {
    this.complete('aborted', durationMs, finalStatusBits);
  }

  /**
   * Number of consecutive failures (any kind) since the last success.
   * Used by the controller to short-circuit fresh ignite requests when
   * we've already burned through MAX_ATTEMPTS.
   */
  consecutiveFailures(): number {
    let n = 0;
    for (let i = this.history.length - 1; i >= 0; i--) {
      const a = this.history[i];
      if (a.outcome === 'soft-fail' || a.outcome === 'hard-fail') {
        n++;
      } else if (a.outcome === 'success') {
        break;
      }
    }
    return n;
  }

  /** True if the most recent terminated attempt was a hard lockout. */
  hasRecentHardLockout(): boolean {
    for (let i = this.history.length - 1; i >= 0; i--) {
      const a = this.history[i];
      if (a.outcome === 'success') {
        return false;
      }
      if (a.outcome === 'hard-fail') {
        return true;
      }
    }
    return false;
  }

  /** Read-only access for diagnostics or HomeKit fault surfacing. */
  getHistory(): readonly IgnitionAttempt[] {
    return this.history;
  }

  private complete(outcome: 'success' | 'soft-fail' | 'hard-fail' | 'aborted' | 'unknown', durationMs: number, finalBits: string) {
    if (!this.current) {
      return;
    }
    this.current.outcome = outcome;
    this.current.finishedAtIso = new Date().toISOString();
    this.current.durationMs = durationMs;
    this.current.finalStatusBits = finalBits;
    this.current = null;
    this.persist();
  }

  private load(historyPath: string) {
    if (!historyPath) {
      return;
    }
    try {
      this.unreadableHistoryPath = historyPath;
      const raw = fs.readFileSync(historyPath, 'utf-8');
      this.unreadableHistoryPath = undefined;
      this.historyReadError = undefined;
      const parsed = JSON.parse(raw);
      const outcomes: AttemptOutcome[] = ['pending', 'success', 'soft-fail', 'hard-fail', 'aborted', 'unknown'];
      if (!parsed || !Array.isArray(parsed.history)) {
        throw new Error('Invalid ignition history');
      }
      const validTimestamp = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value));
      this.history = parsed.history.map((attempt, index): IgnitionAttempt => {
        const validRecord = attempt && Number.isSafeInteger(attempt.id) && attempt.id > 0
          && Number.isSafeInteger(attempt.attemptInSequence) && attempt.attemptInSequence >= 0
          && Number.isSafeInteger(attempt.maxInSequence) && attempt.maxInSequence > 0
          && validTimestamp(attempt.startedAtIso) && typeof attempt.reason === 'string'
          && outcomes.includes(attempt.outcome);
        // Success is the evidence that clears older lockouts. Only trust a
        // complete outcome record, never a partial success marker.
        const validSuccess = attempt?.outcome !== 'success'
          || (validTimestamp(attempt.finishedAtIso) && Number.isFinite(attempt.durationMs)
            && attempt.durationMs >= 0 && typeof attempt.finalStatusBits === 'string'
            && /^[0-9a-f]{4}$/i.test(attempt.finalStatusBits)
            // Flame on (0x0080), ignition (0x0010) and shutdown (0x0100) cleared.
            && (parseInt(attempt.finalStatusBits, 16) & 0x0190) === 0x0080);
        if (validRecord && validSuccess) {
          return attempt;
        }
        // A damaged record must not erase lockout evidence elsewhere in the
        // history, or downgrade its own known lockout to temporary uncertainty.
        this.warn('IgnitionTracker: malformed history entry; preserving known lockouts and receiver uncertainty');
        return {
          id: index + 1, attemptInSequence: 0, maxInSequence: IgnitionTracker.MAX_ATTEMPTS,
          startedAtIso: new Date().toISOString(),
          outcome: attempt?.outcome === 'hard-fail' ? 'hard-fail' : 'unknown',
          reason: 'Malformed ignition history entry',
        };
      });
      this.log.debug(`IgnitionTracker: loaded ${this.history.length} historical attempts from ${historyPath}`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        this.unreadableHistoryPath = undefined;
        this.historyReadError = undefined;
        return;
      }
      if (this.unreadableHistoryPath) {
        this.historyReadError = err as Error;
      }
      this.warn(`IgnitionTracker: failed to read history (${(err as Error).message}); receiver state unknown`);
      this.history = [{
        id: 1, attemptInSequence: 0, maxInSequence: IgnitionTracker.MAX_ATTEMPTS,
        startedAtIso: new Date().toISOString(), outcome: 'unknown', reason: 'Ignition history unavailable',
      }];
    }
  }

  private persist(required = false) {
    if (!this.filePath) {
      return;
    }
    const temporaryPath = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      const payload = JSON.stringify({ history: this.history }, null, 2);
      // Keep the previous restart guard intact until the complete replacement is ready.
      fs.writeFileSync(temporaryPath, payload, { flag: 'wx', mode: 0o600 });
      fs.renameSync(temporaryPath, this.filePath);
    } catch (err) {
      this.warn(`IgnitionTracker: failed to persist history (${(err as Error).message})`);
      if (required) {
        throw err;
      }
    } finally {
      try {
        fs.unlinkSync(temporaryPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          this.warn(`IgnitionTracker: failed to clean temporary history (${(err as Error).message})`);
        }
      }
    }
  }
}
