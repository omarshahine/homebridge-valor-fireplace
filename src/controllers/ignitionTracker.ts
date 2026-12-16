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
 * storage path. A companion .required marker retains the expectation that
 * history exists. Legacy history is migrated without overwriting scoped history. The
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
  private readonly legacyPath?: string;
  private historyExpected = false;
  private historyFault?: Error;

  constructor(
    private readonly log: Logger,
    storagePath?: string,
    receiverIdentity?: string,
  ) {
    if (storagePath) {
      this.legacyPath = receiverIdentity ? path.join(storagePath, 'valor-ignition-history.json') : undefined;
      const suffix = receiverIdentity ? '-' + createHash('sha256').update(receiverIdentity).digest('hex') : '';
      this.filePath = path.join(storagePath, `valor-ignition-history${suffix}.json`);
      // Legacy history has no receiver identity. Preserve its safety state
      // conservatively until each receiver has its own persisted history.
      this.load();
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
    if (!this.canOperate()) {
      throw this.historyFault ?? new Error('Ignition history contains a hard lockout');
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
    const newestSuccess = Math.max(0, ...this.history.filter(a => a.outcome === 'success').map(a => a.id));
    return this.history.some(a => a.outcome === 'hard-fail' && a.id >= newestSuccess);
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

  /** Shared persisted safety verdict for ignition and auxiliary commands. */
  canOperate(): boolean {
    if (this.filePath) {
      this.load();
    }
    return !this.historyFault && !this.hasRecentHardLockout();
  }

  private ensureExpectedMarker(): void {
    if (!this.filePath) {
      return;
    }
    try {
      fs.writeFileSync(this.filePath + '.required', '', { flag: 'wx', mode: 0o600 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw err;
      }
    }
  }

  private load(): void {
    if (!this.filePath) {
      return;
    }
    this.historyFault = undefined;
    let documentRead = false;
    try {
      let raw: string;
      let migrateLegacy = false;
      try {
        // Never use existsSync to choose a different safety history. Only a
        // confirmed ENOENT permits first-time legacy migration.
        raw = fs.readFileSync(this.filePath, 'utf-8');
        documentRead = true;
        this.historyExpected = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          this.historyExpected = true;
          throw err;
        }
        if (this.historyExpected) {
          throw err;
        }
        let markerExists = false;
        try {
          fs.readFileSync(this.filePath + '.required', 'utf-8');
          markerExists = true;
        } catch (markerError) {
          if ((markerError as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw markerError;
          }
        }
        if (markerExists) {
          throw err;
        }
        if (!this.legacyPath) {
          this.history = [];
          return;
        }
        try {
          raw = fs.readFileSync(this.legacyPath, 'utf-8');
          migrateLegacy = true;
        } catch (legacyError) {
          if ((legacyError as NodeJS.ErrnoException).code === 'ENOENT') {
            this.history = [];
            return;
          }
          throw legacyError;
        }
      }
      const parsed = JSON.parse(raw);
      const outcomes: AttemptOutcome[] = ['pending', 'success', 'soft-fail', 'hard-fail', 'aborted', 'unknown'];
      if (!parsed || !Array.isArray(parsed.history)) {
        throw new Error('Invalid ignition history');
      }
      const validTimestamp = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value));
      let previousId = 0;
      this.history = parsed.history.map((attempt, index): IgnitionAttempt => {
        const validRecord = attempt && Number.isSafeInteger(attempt.id) && attempt.id > previousId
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
        previousId = Math.max(previousId, Number.isSafeInteger(attempt?.id) ? attempt.id : 0);
        if (validRecord && validSuccess) {
          return attempt.outcome === 'pending' ? { ...attempt, outcome: 'unknown' } : attempt;
        }
        // A damaged record must not erase lockout evidence elsewhere in the
        // history, or downgrade its own known lockout to temporary uncertainty.
        this.historyFault = new Error('Malformed or contradictory ignition history requires operator recovery');
        this.warn(this.historyFault.message);
        return {
          id: index + 1, attemptInSequence: 0, maxInSequence: IgnitionTracker.MAX_ATTEMPTS,
          startedAtIso: new Date().toISOString(),
          outcome: attempt?.outcome === 'hard-fail' ? 'hard-fail' : 'unknown',
          reason: 'Malformed ignition history entry',
        };
      });
      if (!this.historyFault && migrateLegacy) {
        // Link the complete temporary file without overwriting a scoped
        // history that may have appeared since the ENOENT above.
        this.persist(true, true);
      }
    } catch (err) {
      this.historyFault = err as Error;
      this.warn(`IgnitionTracker: history is blocked (${this.historyFault.message}); operator recovery required`);
      if (!this.history.length) {
        this.history = [{
          id: 1, attemptInSequence: 0, maxInSequence: IgnitionTracker.MAX_ATTEMPTS,
          startedAtIso: new Date().toISOString(), outcome: 'unknown', reason: 'Ignition history unavailable',
        }];
      }
    } finally {
      if (documentRead) {
        try {
          // Keep the expectation even for damaged JSON, without discarding
          // lockout evidence if creating this marker itself fails.
          this.ensureExpectedMarker();
        } catch (err) {
          this.historyFault = this.historyFault ?? err as Error;
          this.warn(`IgnitionTracker: history marker is blocked (${(err as Error).message})`);
        }
      }
    }
  }

  private persist(required = false, createOnly = false) {
    if (!this.filePath) {
      return;
    }
    const temporaryPath = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      const payload = JSON.stringify({ history: this.history }, null, 2);
      // Keep the previous restart guard intact until the complete replacement is ready.
      fs.writeFileSync(temporaryPath, payload, { flag: 'wx', mode: 0o600 });
      if (createOnly) {
        fs.linkSync(temporaryPath, this.filePath);
        this.historyExpected = true;
        this.ensureExpectedMarker();
      } else {
        this.ensureExpectedMarker();
        fs.renameSync(temporaryPath, this.filePath);
        this.historyExpected = true;
      }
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
