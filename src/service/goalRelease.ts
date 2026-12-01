/**
 * After a WRITE_CANCEL: knows whether the AMR has really let go of the canceled goal, and keeps a new
 * goal back until it has.
 *
 * 2026-12-01 07:33:33 (7M): QAMS sent the next mission's fork 124 ms after the cancel of a charge goal.
 * The AMR was still winding the charge goal down and recalled the new fork (status 8).
 *
 * No ROS / RabbitMQ in here (see test/goalRelease.test.ts): the caller feeds it and ticks it.
 */

// the AMR still publishes the canceled goal's last feedback right after its result
export const SETTLE_MS = 500;
// the canceled goal never showed up (it was canceled before the AMR took it): wait this long for it
export const NEVER_SEEN_MS = 1500;
// without the action status there is only has_mission, which some AMRs keep false during a move
export const NO_STATUS_MS = 3000;
// a new goal is kept back at most this long - then the AMR decides (it rejects, QAMS retries)
export const HOLD_MAX_MS = 10000;
// feedback of a goal canceled this recently is the AMR winding it down, not a stray goal
export const RECENT_CANCEL_MS = 10000;

type Deps = {
  now: () => number;
  /** goals the AMR's action server holds, null when the AMR publishes no (fresh) action status */
  heldGoalIds: () => string[] | null;
  hasMission: () => boolean | null;
  /** the AMR let go (seq = the cancel's number from QAMS, undefined from an older QAMS) */
  onReleased: (seq: number | undefined) => void;
  log: (message: string, status?: unknown) => void;
};

export class GoalRelease {
  private pending: { goals: Set<string>; seq: number | undefined; at: number; freeSince: number } | null = null;
  private heldBack: { goalId: string; at: number; send: () => void } | null = null;
  private canceledAt = new Map<string, number>();
  private idleAfterCancel = false;

  constructor(private deps: Deps) {}

  public cancel(goalIds: string[], seq?: number) {
    const now = this.deps.now();
    const goals = new Set<string>([...(this.pending?.goals ?? []), ...goalIds.filter(Boolean)]);
    this.pending = { goals, seq, at: now, freeSince: 0 };
    goals.forEach((id) => this.canceledAt.set(id, now));
    this.canceledAt.forEach((at, id) => {
      if (now - at > RECENT_CANCEL_MS) this.canceledAt.delete(id);
    });
  }

  public goalEnded(goalId: string) {
    this.pending?.goals.delete(goalId);
  }

  /** forward a goal to the AMR - now, or once it has let go of the canceled one */
  public write(goalId: string, send: () => void) {
    this.idleAfterCancel = false;
    this.canceledAt.delete(goalId);
    if (!this.pending) {
      send();
      return;
    }
    this.deps.log(`hold goal ${goalId} back: the AMR has not let go of the canceled goal yet`, {
      goalId,
      waitingFor: [...this.pending.goals],
    });
    this.heldBack = { goalId, at: this.deps.now(), send };
  }

  /** the record was wiped (cancel, reconcile): a goal kept back must not reach the AMR any more */
  public dropHeldBack(why: string) {
    if (!this.heldBack) return;
    this.deps.log(`drop goal ${this.heldBack.goalId} that was held back (${why})`);
    this.heldBack = null;
  }

  public isHeldBack(goalId: string) {
    return this.heldBack?.goalId === goalId;
  }

  /** canceled moments ago: its feedback is expected, canceling again could hit the next goal */
  public isRecentlyCanceled(goalId: string) {
    const at = this.canceledAt.get(goalId);
    return at !== undefined && this.deps.now() - at <= RECENT_CANCEL_MS;
  }

  /** everything was canceled and QAMS sent no goal since: nothing to navigate for */
  public markIdleAfterCancel() {
    this.idleAfterCancel = true;
  }
  public hasGoalAgain() {
    this.idleAfterCancel = false;
  }
  public isIdleAfterCancel() {
    return this.idleAfterCancel;
  }

  public tick() {
    const now = this.deps.now();
    const p = this.pending;
    if (p) {
      if (!this.looksFree(p, now)) p.freeSince = 0;
      else if (!p.freeSince) p.freeSince = now;
      if (p.freeSince && now - p.freeSince >= SETTLE_MS) {
        this.pending = null;
        this.deps.log("the AMR let go of the canceled goal", { seq: p.seq, ms: now - p.at });
        this.deps.onReleased(p.seq);
      }
    }
    const h = this.heldBack;
    if (!h) return;
    if (this.pending && now - h.at < HOLD_MAX_MS) return;
    if (this.pending) this.deps.log(`the AMR did not let go in ${HOLD_MAX_MS} ms, forward goal ${h.goalId} anyway`);
    this.heldBack = null;
    h.send();
  }

  private looksFree(p: { goals: Set<string>; at: number }, now: number) {
    const ended = p.goals.size === 0;
    const held = this.deps.heldGoalIds();
    if (held) return held.length === 0 && (ended || now - p.at >= NEVER_SEEN_MS);
    return ended || (now - p.at >= NO_STATUS_MS && this.deps.hasMission() === false);
  }
}
