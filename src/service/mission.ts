import { interval, Subject } from "rxjs";
import { randomUUID } from "crypto";
import * as ROS from '../ros'
import { MAC } from "../configs";
import { Output, sendAmrHasMission, sendCancelMission, sendStartMission, sendTargetLoc, setMissionInfo } from "~/actions/mission/output";
import { infoLogger, warnLogger, errorLogger } from "~/logger/logger";
import { RBClient } from "~/mq";
import { CMD_ID } from "~/mq/type/cmdId";
import { sendBaseResponse, sendFeedBack, sendGoalReleased, sendMissionLost, sendReadStatus, sendWriteStatusResponse } from "~/mq/transactionsWrapper";
import { ReturnCode } from "~/mq/type/returnCode";
import { HANDSHAKE_EX, IO_EX, RES_EX } from "~/mq/type/type";
import { AllHandshake } from "~/mq/type/handshake";
import { AMR_STATUS, CONNECT_STATUS, MISSION_STATUS, TRANSACTION_INFO } from "~/types/status";
import CarState from "./carState";
import { saveMissionState } from "./missionStateStore";
import { GoalRelease } from "./goalRelease";

// how long the AMR must report has_mission=false, after it had taken the goal, before the
// goal counts as dropped without a result
const LOST_AFTER_MS = 20000;
// without the action status: an AMR that moved this recently still runs its goal
const MOVED_RECENTLY_MS = 5000;
// has_mission=true right after a new goal may still be the previous goal's - only count it
// as "the AMR took this goal" once it is seen this long after the goal was recorded
const ACCEPT_GRACE_MS = 2000;
// 同一個不是目前任務的 goal, 這段時間內的 feedback 只處理一次 (延遲的 feedback 常一次湧進來很多筆)
const STRAY_FEEDBACK_DEDUPE_MS = 5000;

export default class Mission {
  private output$: Subject<Output>
  // transaction id of the handshake.readStatus REQ we're currently waiting on QAMS to ack;
  // reused from the mission's own lastTransactionId so the RES can be matched back to it
  private pendingReadStatusId: string = ""
  // last WRITE_CANCEL request id actually acted on - lets a retried duplicate still get
  // ack'd without re-issuing a redundant cancel to the AMR
  private lastCanceledId: string = ""

  // goal ids we canceled ourselves via WRITE_CANCEL. ROS still publishes a result for a
  // canceled goal after we've already cleared the mission record, so that result must be
  // recognized (by goal id) and dropped instead of being treated as abnormal.
  private canceledGoalIds: Set<string> = new Set();

  // whether the AMR has let go of what we canceled, see goalRelease.ts
  public readonly release = new GoalRelease({
    now: () => Date.now(),
    heldGoalIds: () => this.carState.getHeldGoalIds(),
    hasMission: () => this.carState.getHasMission(),
    onReleased: (seq) => {
      if (seq === undefined) return;
      this.rb.reqPublishWithAck(
        HANDSHAKE_EX,
        `qams.${MAC}.handshake.goalReleased`,
        sendGoalReleased({ cancelSeq: seq })
      );
    },
    log: (message, status) => infoLogger.info(message, { title: "mission", type: "goal release", status }),
  });

  // 不是目前任務的 feedback: 每個 goal 最近一次處理的時間 (一次湧進來很多筆時只處理一次)
  private strayFeedbackAt: Map<string, number> = new Map();

  // watch for a goal the AMR took and then dropped without publishing a result (its mission
  // node restarted, someone cleared it on the AMR) - QAMS would otherwise wait forever
  private lostWatch = { goalId: "", recordedAt: 0, accepted: false, idleSince: 0 };
  private lostReportedGoalId = "";
  private lostReportId = "";

  constructor(
    private rb: RBClient,
    private missionStatus: MISSION_STATUS,
    private amrStatus: AMR_STATUS,
    private carState: CarState
  ) {
    this.output$ = new Subject();
    // a result restored from disk keeps its transaction id, so a late ack still matches it
    this.pendingReadStatusId = this.missionStatus.pendingReadStatus?.id ?? "";

    interval(1000).subscribe(() => this.checkLostGoal());
    interval(100).subscribe(() => this.release.tick());
    this.carState.goalEnded$.subscribe(({ goalId }) => this.release.goalEnded(goalId));

    this.rb.onControlTransaction((action) => {
      this.reqProcess(action);
    });

    this.rb.onResTransaction((action) => {
      const { payload } = action;
      if (payload.cmd_id !== CMD_ID.READ_STATUS) return;

      if (!this.pendingReadStatusId || payload.id !== this.pendingReadStatusId) {
        warnLogger.warn(`ignore READ_STATUS response with unmatched transaction id`, {
          title: "mission",
          type: "mission status",
          status: { received: payload.id, expected: this.pendingReadStatusId }
        });
        return;
      }

      if (payload.return_code !== ReturnCode.SUCCESS) {
        errorLogger.error(`QAMS rejected mission completion report`, {
          title: "mission",
          type: "mission status",
          status: { id: payload.id, return_code: payload.return_code }
        });
        return;
      }

      const settledGoalId = this.missionStatus.pendingReadStatus?.read.feedback_id;
      if (this.missionStatus.lastSendGoalId && this.missionStatus.lastSendGoalId !== settledGoalId) {
        // QAMS already sent the next goal and it got here before this ack - keep that record
        this.dropPendingReadStatus(payload.id, "READ_STATUS");
        return;
      }
      this.pendingReadStatusId = "";
      this.resetMissionStatus("READ_STATUS");
      this.amrStatus.amrHasMission = false;
    })



    /** 任務中回傳值 Action Feedback
     * Feedback Content:
         Message {
            header: {
            seq: 3,
            stamp: { secs: 1708049462, nsecs: 974755287 },
            frame_id: ''
            },
            status: { goal_id: { stamp: [Object], id: '12345' }, status: 1, text: '' },
            feedback: {
            feedback_json: '{"task_process": 0, "warning": 0, "warning_id": 23, "warning_msg": "\\u6b63\\u5e38", "is_running": null, "cancel_task": false, "task_status": true}'
            }
            }
    */
    ROS.getFeedbackFromMoveAction$.subscribe((Feedback) => {
      const { status, feedback } = Feedback;
      const actionId = status.goal_id.id;
      infoLogger.info(`receive feedback for goal ${actionId}`, { title: "mission", type: "ros handshake", status: { actionId, feedback } });

      if (this.missionStatus.lastSendGoalId !== actionId) {
        if (!this.missionStatus.lastSendGoalId && this.missionStatus.awaitingReconcile) {
          // ambiguous: no local record of any goal, AND we haven't heard from QAMS yet
          // this process lifetime - could be a genuinely idle AMR, or amr-core just
          // restarted mid-mission and lost its own memory. Do not cancel; the register
          // handshake (seconds away) is what gets to make that call.
          warnLogger.warn(
            `feedback for goal ${actionId} with no local record yet and QAMS not reconciled - holding off`,
            { title: "mission", type: "ros handshake", status: { actionId } }
          );
          return;
        }
        // 剛被我們取消的 goal 還有 feedback 是正常的 (車在收尾)。這時候再送取消, 可能把已經接著送的
        // 下一個 goal 一起收掉 (2026-12-01 07:33:33: 新枒杈 23f92306 被收掉, status 8)
        if (this.release.isRecentlyCanceled(actionId)) return;
        // 同一個 goal 的 feedback 一次湧進來很多筆時, 只取消 / 記錄一次
        const now = Date.now();
        const lastAt = this.strayFeedbackAt.get(actionId);
        if (lastAt !== undefined && now - lastAt < STRAY_FEEDBACK_DEDUPE_MS) return;
        this.strayFeedbackAt.forEach((at, id) => {
          if (now - at >= STRAY_FEEDBACK_DEDUPE_MS) this.strayFeedbackAt.delete(id);
        });
        this.strayFeedbackAt.set(actionId, now);
        errorLogger.error(
          `execute action ID: ${this.missionStatus.lastSendGoalId ? this.missionStatus.lastSendGoalId : "None"} not equal to feedback action ID: ${actionId}`,
          {
            title: "mission",
            type: "ros handshake",
          }
        );
        // 只取消 feedback 的那個 goal: 已經結束的舊 goal (延遲送到的 feedback) 取消了也沒影響,
        // 車上真的還在跑的不明 goal 會被停掉; 不能取消全部, 不然會把目前正在跑的任務也停掉
        ROS.cancelCarGoal(actionId)
        return;
      };

      // 跟車端協定: feedback 是一次性的 (一個 goal 只送一次), 掉了交管就會一直等 → 改走 handshake,
      // QAMS 收到會回 amr.${MAC}.feedback.res, 沒回就重送 (同一個 id)
      this.rb.reqPublishWithAck(
        HANDSHAKE_EX,
        `qams.${MAC}.handshake.feedback`,
        sendFeedBack(feedback.feedback_json)
      )
    });

    ROS.getReadStatus$.subscribe((readStatus) => {
      const resultGoalId = readStatus.status.goal_id.id;
      if (this.canceledGoalIds.delete(resultGoalId)) {
        infoLogger.info(`ignore result of manually canceled mission`, {
          title: "mission",
          type: "mission cancel result",
          status: { mid: resultGoalId, action_status: readStatus.status.status }
        });
        return;
      }
      if (!this.missionStatus.lastSendGoalId) {
        warnLogger.warn(`No mission is currently in progress.`, {
          title: "mission",
          type: "abnormal read status",
          status: readStatus
        });
        return;
      }

      if (this.missionStatus.lastSendGoalId !== readStatus.status.goal_id.id) {
        errorLogger.error(`amr mission id not equal to amr core record id`, {
          title: "mission",
          type: "abnormal read status",
          status: { readStatus, amrCoreRecordId: this.missionStatus.lastSendGoalId }
        });
        return;
      }

      const newState = {
        read: {
          feedback_id: readStatus.status.goal_id.id, // 我們的uid
          action_status: readStatus.status.status,
          result_status: readStatus.result.result_status,
          result_message: readStatus.result.result_message,
        },
      };


      const copyMsg = {
        ...newState.read,
        result_message: JSON.parse(newState.read.result_message),
      };

      // 3 = SUCCEEDED; 其他 (2 被取消, 5 拒收, 8 還沒開始就被收掉...) 不是做完
      const outcome = readStatus.status.status === 3 ? "complete" : `ended without success (status ${readStatus.status.status})`;
      infoLogger.info(`mission [${this.missionStatus.missionType}] ${outcome}`, {
        title: "mission",
        type: "mission complete",
        status:
          this.missionStatus.missionType === "move"
            ? { mid: this.missionStatus.lastSendGoalId, dest: this.missionStatus.targetLoc, mission: copyMsg }
            : { mid: this.missionStatus.lastSendGoalId, mission: copyMsg },
      });


      this.pendingReadStatusId = this.missionStatus.lastTransactionId;
      // kept until QAMS acks it (or a reconcile decides it) - CONNECTION_HEALTH carries it,
      // so a result produced while disconnected can still be settled after reconnecting
      this.missionStatus.pendingReadStatus = { id: this.pendingReadStatusId, read: newState.read };
      saveMissionState(this.missionStatus);
      // retried (same id) on ack timeout by the client itself, and held in the client's outbox
      // across disconnects; the onResTransaction handler above is the actual settlement point
      // via pendingReadStatusId matching, so the returned promise is intentionally not used.
      this.rb.reqPublishWithAck(
        HANDSHAKE_EX,
        `qams.${MAC}.handshake.readStatus`,
        sendReadStatus(newState),
        undefined,
        this.pendingReadStatusId
      );
    });

  }

  private reqProcess(action: AllHandshake) {
    const { payload } = action;
    const { id, cmd_id, amrId } = payload;
    switch (payload.cmd_id) {
      case CMD_ID.WRITE_STATUS:
        const { status } = payload;
        const { operation } = status.Body;
        const misType = operation.type;
        // the same goal id may be legitimately re-sent after a cancel; its result must count
        this.canceledGoalIds.delete(status.Id);


        if ((id && this.missionStatus.lastTransactionId === id) || (status.Id && this.missionStatus.lastSendGoalId === status.Id)) {
          this.rb.resPublish(
            RES_EX,
            `qams.${MAC}.res.writeStatus`,
            sendWriteStatusResponse({
              return_code: ReturnCode.SUCCESS,
              amrId,
              id,
              lastSendGoalId: status.Id,
              missionType: misType
            })
          );
          break;
        }

        infoLogger.info(`receive mission (${misType})`, {
          title: "mission",
          type: "new mission",
          status:
            misType === "move"
              ? { mid: status.Id, dest: operation.locationId.toString() }
              : { mid: status.Id },
        });

        if (misType === "move") {
          this.missionStatus.targetLoc = operation.locationId.toString();
        };

        this.updateStatue({
          missionType: misType,
          lastSendGoalId: status.Id,
          targetLoc: misType === "move" ? operation.locationId.toString() : "",
          lastTransactionId: id
        })


        this.rb.resPublish(
          RES_EX,
          `qams.${MAC}.res.writeStatus`,
          sendWriteStatusResponse({
            return_code: ReturnCode.SUCCESS,
            amrId,
            id,
            lastSendGoalId: status.Id,
            missionType: misType
          })
        );

        this.release.write(status.Id, () => ROS.writeStatus(status));
        break;
      case CMD_ID.WRITE_CANCEL:
        this.rb.resPublish(
          RES_EX,
          `qams.${MAC}.res.writeCancel`,
          sendBaseResponse({
            cmd_id,
            return_code: ReturnCode.SUCCESS,
            amrId,
            id,
            reportsRelease: true
          })
        );
        // retried duplicate cancel - already ack'd above, skip re-issuing the ROS cancel
        if (id && this.lastCanceledId === id) break;
        this.lastCanceledId = id;
        // a cancel for a goal that is not the current one (it arrived late, QAMS has already sent the
        // next step): the current goal stays. The named goal is canceled only if the AMR still holds it
        if (
          payload.feedback_id &&
          this.missionStatus.lastSendGoalId &&
          payload.feedback_id !== this.missionStatus.lastSendGoalId
        ) {
          infoLogger.info(`cancel is for goal ${payload.feedback_id}, not the current one - keep the current goal`, {
            title: "mission",
            type: "cancel mission",
            status: { current: this.missionStatus.lastSendGoalId },
          });
          if (this.carState.getHeldGoalIds()?.includes(payload.feedback_id)) {
            this.canceledGoalIds.add(payload.feedback_id);
            this.release.cancel([payload.feedback_id], payload.cancelSeq);
            ROS.cancelCarGoal(payload.feedback_id);
          } else {
            this.release.cancel([], payload.cancelSeq);
          }
          break;
        }
        // a goal that was held back never reached the AMR: there is no result of it to wait for
        const neverSent = this.release.isHeldBack(this.missionStatus.lastSendGoalId);
        this.release.cancel(
          [
            neverSent ? "" : this.missionStatus.lastSendGoalId,
            neverSent && payload.feedback_id === this.missionStatus.lastSendGoalId ? "" : payload.feedback_id,
            ...(this.carState.getHeldGoalIds() ?? []),
          ],
          payload.cancelSeq
        );
        // remember which goal(s) we're canceling before the record is wiped, so the
        // result ROS sends back for it can be told apart from a genuinely stray one
        [this.missionStatus.lastSendGoalId, payload.feedback_id]
          .filter(Boolean)
          .forEach((goalId) => this.canceledGoalIds.add(goalId));
        this.resetMissionStatus("WRITE_CANCEL");
        this.release.markIdleAfterCancel();
        ROS.cancelCarStatusAnyway(payload.feedback_id);
        break;
      default:
        break;
    }
  }

  public updateStatue(data: { missionType?: string, lastSendGoalId?: string, targetLoc?: string, lastTransactionId?: string }) {
    this.missionStatus.missionType = data.missionType ?? this.missionStatus.missionType;
    this.missionStatus.lastSendGoalId = data.lastSendGoalId ?? this.missionStatus.lastSendGoalId;
    this.missionStatus.targetLoc = data.targetLoc ?? this.missionStatus.targetLoc;
    this.missionStatus.lastTransactionId = data.lastTransactionId ?? this.missionStatus.lastTransactionId;
    saveMissionState(this.missionStatus);
    if (data.lastSendGoalId) {
      this.release.hasGoalAgain();
      // a goal (re)sent to the AMR starts a fresh watch, even when it reuses the same id
      this.lostWatch = { goalId: data.lastSendGoalId, recordedAt: Date.now(), accepted: false, idleSince: 0 };
      this.lostReportedGoalId = "";
    }

    infoLogger.info(`mission status update`, {
      title: "mission",
      type: "mission status",
      status: this.missionStatus
    })
  };

  public resetMissionStatus(from: string) {
    this.release.dropHeldBack(from);
    this.missionStatus.missionType = "";
    this.missionStatus.lastSendGoalId = "";
    this.missionStatus.targetLoc = "";
    this.missionStatus.lastTransactionId = "";
    // whatever decided the reset (ack, cancel, reconcile) also decided the unacked result -
    // don't let a queued copy of it reach QAMS afterwards
    if (this.missionStatus.pendingReadStatus) {
      this.rb.discardOutbox(this.missionStatus.pendingReadStatus.id);
    }
    this.missionStatus.pendingReadStatus = null;
    this.pendingReadStatusId = "";
    this.discardLostReport();
    saveMissionState(this.missionStatus);
    infoLogger.info(`reset mission status from [${from}]`, {
      title: "mission",
      type: "mission status",
      status: this.missionStatus
    })
  }

  /** QAMS settled this result some other way (reconcile) - forget it, keep the goal record */
  public dropPendingReadStatus(id: string, from: string) {
    const pending = this.missionStatus.pendingReadStatus;
    if (!pending || pending.id !== id) return;
    this.rb.discardOutbox(pending.id);
    this.missionStatus.pendingReadStatus = null;
    this.pendingReadStatusId = "";
    saveMissionState(this.missionStatus);
    infoLogger.info(`drop settled mission result from [${from}]`, {
      title: "mission",
      type: "mission status",
      status: { id, goalId: pending.read.feedback_id }
    })
  }

  /** the AMR is running this goal but our record of it was lost - take it back */
  public adoptGoal(goalId: string) {
    infoLogger.info(`adopt goal ${goalId} the AMR is still running`, {
      title: "mission",
      type: "mission status",
      status: { goalId }
    })
    this.updateStatue({ missionType: "", lastSendGoalId: goalId, targetLoc: "", lastTransactionId: randomUUID() });
  }

  /**
   * True while a goal forwarded moments ago has not shown up in what the AMR reports yet - a
   * reconcile snapshot taken now would see the AMR "idle" and get the goal cancelled or
   * handed to a person for nothing.
   */
  public goalJustSent(graceMs: number) {
    const goalId = this.missionStatus.lastSendGoalId;
    if (!goalId || this.missionStatus.pendingReadStatus || this.lostWatch.goalId !== goalId) return false;
    if (Date.now() - this.lostWatch.recordedAt > graceMs) return false;
    return !this.carState.reportsRunning(goalId, this.lostWatch.recordedAt);
  }

  /**
   * A goal-lost report queued before a reconcile describes a state the reconcile has already
   * re-judged - never let it reach QAMS afterwards.
   */
  public discardLostReport() {
    if (!this.lostReportId) return;
    this.rb.discardOutbox(this.lostReportId);
    this.lostReportId = "";
  }

  private checkLostGoal() {
    const goalId = this.missionStatus.lastSendGoalId;
    const now = Date.now();
    if (!goalId || this.missionStatus.pendingReadStatus) {
      this.lostWatch = { goalId: "", recordedAt: 0, accepted: false, idleSince: 0 };
      return;
    }
    if (this.lostWatch.goalId !== goalId) {
      this.lostWatch = { goalId, recordedAt: now, accepted: false, idleSince: 0 };
    }
    // judged only while settled with QAMS: during a disconnect / before the reconcile the
    // CONNECTION_HEALTH reconcile is the one that looks at an idle AMR
    if (this.missionStatus.awaitingReconcile || !this.rb.isOutboxOpen()) {
      this.lostWatch.idleSince = 0;
      return;
    }

    const hasMission = this.carState.getHasMission();
    const runningGoalId = this.carState.getRunningGoalId();
    if (runningGoalId === goalId || (hasMission === true && now - this.lostWatch.recordedAt >= ACCEPT_GRACE_MS)) {
      this.lostWatch.accepted = true;
      this.lostWatch.idleSince = 0;
      return;
    }
    // no action status from this AMR: a moving AMR still runs its goal, even with has_mission=false
    // and no feedback (some send feedback only in a goal's first second - 2026-11-11 site, where
    // every move longer than ~21 s was reported lost). Only a stopped AMR counts toward LOST_AFTER_MS
    if (!this.carState.usesActionStatus() && this.carState.movedWithin(MOVED_RECENTLY_MS)) {
      this.lostWatch.idleSince = 0;
      return;
    }
    if (!this.lostWatch.accepted || hasMission !== false || runningGoalId) {
      this.lostWatch.idleSince = 0;
      return;
    }
    if (!this.lostWatch.idleSince) this.lostWatch.idleSince = now;
    if (now - this.lostWatch.idleSince < LOST_AFTER_MS || this.lostReportedGoalId === goalId) return;

    this.lostReportedGoalId = goalId;
    this.lostReportId = randomUUID();
    warnLogger.warn(`AMR dropped goal ${goalId} without a result, report to QAMS`, {
      title: "mission",
      type: "mission lost",
      status: { goalId, idleMs: now - this.lostWatch.idleSince, missionType: this.missionStatus.missionType }
    });
    this.rb.reqPublishWithAck(
      HANDSHAKE_EX,
      `qams.${MAC}.handshake.missionLost`,
      sendMissionLost({ goalId, missionType: this.missionStatus.missionType }),
      undefined,
      this.lostReportId
    );
  }


  public subscribe(cb: (action: Output) => void) {
    return this.output$.subscribe(cb);
  }



  private mock() {

    // interval(200).subscribe(() => {
    //     this.rb.reqPublish(IO_EX, `amr.io.${MAC}.feedback`, sendFeedBack(JSON.stringify(fakeFeedBack)), { expiration: "2000"})
    // })


    // setInterval(() => {
    //     const fake = {
    //         read: {
    //             feedback_id: "test", // 我們的uid
    //             action_status: 123,
    //             result_status: 123,
    //             result_message: "test", 
    //         }
    //     }
    //     this.rb.reqPublish(IO_EX,`amr.io.${MAC}.handshake.readStatus` ,sendReadStatus(fake), {
    //         persistent: true
    //     });
    // }, 10000)

  }

}