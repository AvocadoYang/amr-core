import dotenv from "dotenv";
import { randomUUID } from "crypto";
import { MAC, MISSION_CONTROL_HOST, MISSION_CONTROL_PORT } from './configs'
import { cleanEnv, str } from "envalid";
import { CarState, Diagnostics, HeartbeatMonitor, MissionManager, MoveControl, NetWorkManager, Status } from "./service";
import { loadMissionState } from "./service/missionStateStore";
import { ChargeLock } from "./service/chargeLock";
import { RBClient } from "./mq";
import { IS_CONNECTED, isConnected, ROS_BRIDGE_CONNECTED } from "./actions/networkManager/output";
import { RB_IS_CONNECTED } from "./actions/rabbitmq/output";
import { ReturnCode } from "./mq/type/returnCode";
import { MapType } from "./types/map";
import axios from "axios";
import * as ROS from './ros'
import { connectWithQAMS as heartbeat_connectWithQAMS } from './actions/heartbeatMonitor/input'
import { AMR_SERVICE_ISCONNECTED, QAMS_DISCONNECTED } from "./actions/heartbeatMonitor/output";
import { AMR_STATUS, CONNECT_STATUS, MISSION_STATUS, TRANSACTION_INFO } from "./types/status";
import { BehaviorSubject, catchError, combineLatest, concatMap, distinctUntilChanged, EMPTY, filter, from, ignoreElements, map, merge, Observable, share, switchMap, take, takeUntil, tap, timer } from "rxjs";
import { errorLogger, infoLogger, warnLogger } from "./logger/logger";
import { HANDSHAKE_EX, IO_EX } from "./mq/type/type";
import { sendCarLog, sendConnectionHealth, sendResendMissionRequest } from "./mq/transactionsWrapper";
import { returnForwardBatch, takeForwardBatch } from "./logger/forward";
import { CMD_ID } from "./mq/type/cmdId";
import { ConnectionHealthRes } from "./mq/type/res";

// CONNECTION_HEALTH is resent with the same id until QAMS answers it - a lost request or
// answer would otherwise leave the gate closed for good while the heartbeat looks fine
const CH_RETRY_MS = 3000;
// how long the ready gate waits for the AMR to publish has_mission before asking QAMS anyway
const CAR_STATE_WAIT_MS = 3000;
// a goal forwarded this recently may not show in has_mission / feedback yet (e.g. it was
// queued during a stall and delivered right before the reconnect) - give the AMR this long
// to report it before the reconcile takes its snapshot
const FRESH_GOAL_WAIT_MS = 5000;
// we still hold a goal but the AMR sent no feedback lately: wait this long for some before the
// snapshot - an AMR stopped at the end of its allowed path may send feedback only now and then
const FEEDBACK_WAIT_MS = 3000;
// after canceling for a 3004 resend: wait this long for the AMR to report the canceled goal
// ended before asking QAMS to resend. A resend that arrives while the AMR is still braking is
// rejected (AMR_is_running) - QAMS retries those, this just avoids the first one
const RELEASE_WAIT_MS = 6000;
// our info / warn / error logs go to QAMS in batches (logger/forward.ts)
const LOG_FORWARD_INTERVAL_MS = 1000;
const LOG_FORWARD_BATCH = 100;
// tells QAMS this amr-core reports carHasMission / runningGoalId / pendingReadStatus and
// understands settledReadStatusId / adoptGoalId / 3007 in the answer
const RECONCILE_VERSION = 2;

dotenv.config();
cleanEnv(process.env, {
  NODE_CONFIG_ENV: str({
    choices: ["development_xnex", "ruifang_testing_area", "px_ruifang"],
    default: "px_ruifang",
  }),
  MODE: str({
    choices: ["debug", "product"],
    default: "product",
  }),
});

type Connections = [qamsConnect: boolean, rabbitConnect: boolean, rosbridgeConnect: boolean, amrServiceConnect: boolean];

class AmrCore {
  private consumedQueues: Map<string, string> = new Map();
  private missionStatus: MISSION_STATUS =
    { missionType: "", lastSendGoalId: "", targetLoc: "", lastTransactionId: "", awaitingReconcile: true, pendingReadStatus: null }
  // resolves once (cached) after the first ROS bridge signal or a bounded 2s timeout, so the
  // very first REGISTER after boot doesn't race a slow ROS reconnect with a stale amrHasMission
  private firstRegisterGate: Promise<void> | null = null;
  private amrStatus: AMR_STATUS =
    { amrHasMission: false, poseAccurate: false, currentId: "5305" };
  private info: TRANSACTION_INFO =
    { amrId: "", qamsSerialNum: "", session: "" }
  private connectStatus: CONNECT_STATUS =
    { qams_isConnect: false, amr_service_isConnect: false, rosbridge_isConnect: false, rabbitMQ_isConnect: false }

  private netWorkManager: NetWorkManager;
  private hb: HeartbeatMonitor;
  private rb: RBClient;
  private ms: MissionManager;
  private mc: MoveControl;
  private st: Status;
  private chargeLock: ChargeLock;
  private carState: CarState;
  private diag: Diagnostics;
  // bumped by every reconcile answer: a resend request still waiting for the AMR to let go of
  // its old goal is dropped once a newer reconcile has taken over
  private reconcileSeq = 0;
  private logForwardBusy = false;

  // single source of truth for the 4 upstream connections; every other service reacts to what main decides here instead of tracking its own copy
  private qams_connect$ = new BehaviorSubject<boolean>(false);
  private ros_bridge_connect$ = new BehaviorSubject<boolean>(false);
  private amr_service_connect$ = new BehaviorSubject<boolean>(false);
  private rabbit_connect$ = new BehaviorSubject<boolean>(false);

  constructor() {
    // the goal / unacked result from before a restart - restored before any service reads it
    const stored = loadMissionState();
    if (stored) Object.assign(this.missionStatus, stored);

    this.rb = new RBClient(this.info, this.consumedQueues, this.connectStatus);
    this.carState = new CarState();
    this.diag = new Diagnostics(this.info, this.missionStatus, this.amrStatus, this.carState);
    this.hb = new HeartbeatMonitor(this.info, this.rb, this.missionStatus, this.connectStatus, this.diag)
    // 充電鎖: 重開時從存檔讀回來, 鎖著就馬上開始每秒暫停車
    this.chargeLock = new ChargeLock({
      publishPause: (payload) => ROS.pause(payload),
      isRosConnected: () => this.connectStatus.rosbridge_isConnect,
      amrId: () => this.info.amrId ?? "",
      log: {
        info: (msg) => infoLogger.info(msg, { title: "charge lock", type: "charge lock" }),
        warn: (msg) => warnLogger.warn(msg, { title: "charge lock", type: "charge lock" }),
        error: (msg) => errorLogger.error(msg, { title: "charge lock", type: "charge lock" }),
      },
    });
    this.ros_bridge_connect$.pipe(distinctUntilChanged(), filter(Boolean)).subscribe(() => {
      // connectStatus 跟著 connections$ 更新, 等它更新完再送暫停
      setTimeout(() => this.chargeLock.onRosConnected(), 0);
    });
    this.netWorkManager = new NetWorkManager(this.rb, this.amrStatus, this.missionStatus, this.connectStatus, () => this.chargeLock.registerInfo);
    this.diag.attachSources({
      qamsError: () => this.netWorkManager.lastError,
      rabbitError: () => this.rb.lastNetworkError,
      heartbeat: () => this.hb.getHeartbeatTimes(),
    });
    this.ms = new MissionManager(this.rb, this.missionStatus, this.amrStatus, this.carState);
    this.st = new Status(this.rb, this.info, this.connectStatus, this.amrStatus, this.chargeLock);
    this.mc = new MoveControl(this.rb, this.info, () => this.ms.release.isIdleAfterCancel());
    this.startLogForwarding();

    // log + mirror the connections into connectStatus, and (re)register with QAMS whenever
    // RabbitMQ is up but QAMS is not
    this.connections$().pipe(
      tap(async ([qamsConnect, rabbitConnect, rosbridgeConnect, amrServiceConnect]) => {
        infoLogger.info("service connect status", {
          title: "system",
          type: "connect status",
          status: {
            qamsConnect: qamsConnect ? "✅" : "❌",
            rabbitConnect: rabbitConnect ? "✅" : "❌",
            rosbridgeConnect: rosbridgeConnect ? "✅" : "❌",
            amrServiceConnect: amrServiceConnect ? "✅" : "❌"
          }
        });

        this.setServiceConnectStatus({ qamsConnect, rosbridgeConnect, rabbitConnect, amrServiceConnect });
        this.diag.setLinks({ qams: qamsConnect, rabbit: rabbitConnect, ros: rosbridgeConnect, amrService: amrServiceConnect });
        this.carState.setQamsConnected(qamsConnect);
      }),
      switchMap(([qamsConnect, rabbitConnect]) => {
        // topology is declared by the rabbit client's recovery setup before it reports connected
        if (!rabbitConnect || qamsConnect) return EMPTY;
        return from(this.waitForFirstRosSignal()).pipe(
          tap(() => this.netWorkManager.fleetConnect())
        );
      })
    ).subscribe();

    // the ready gate: the dynamic consumers and the outbox only run once QAMS has reconciled
    // its mission state with what this amr-core and the AMR know
    this.connections$().pipe(
      switchMap((connections) => {
        const [qamsConnect, rabbitConnect, rosbridgeConnect, amrServiceConnect] = connections;
        if (qamsConnect && rabbitConnect && rosbridgeConnect && amrServiceConnect) {
          return this.reconcileWithQams$();
        }
        return from(this.holdUntilReady(connections));
      })
    ).subscribe();

    // RabbitMQ came back while a register was still waiting: that request went out on the dead
    // connection, so register again now instead of after its timeout
    this.rabbit_connect$.pipe(
      distinctUntilChanged(),
      filter(Boolean)
    ).subscribe(() => this.netWorkManager.retryNow());

    this.netWorkManager.subscribe(async (action) => {
      switch (action.type) {
        case IS_CONNECTED:
          try {
            const { isConnected, amrId, session, qamsSerialNum } = action;
            this.setSystemStatus({ amrId, session, qamsSerialNum });
            this.qams_connect$.next(isConnected);
            this.hb.send(heartbeat_connectWithQAMS({ isConnected }));
          } catch (err) {
            this.hb.send(heartbeat_connectWithQAMS({ isConnected: false }));
            this.qams_connect$.next(false);
          }
          break;
        case ROS_BRIDGE_CONNECTED:
          try {
            const { isConnected } = action;
            if (!isConnected) {
              this.amrStatus.amrHasMission = undefined;
              this.amrStatus.currentId = undefined;
              this.amrStatus.poseAccurate = undefined;
            }
            this.ros_bridge_connect$.next(isConnected);
          } catch {
            this.ros_bridge_connect$.next(false);
          }
          break;
        default:
          break;
      }
    });

    this.rb.subscribe((action) => {
      switch (action.type) {
        case RB_IS_CONNECTED:
          this.rabbit_connect$.next(action.isConnected);
          break;
        default:
          break;
      }
    });

    this.hb.subscribe((action) => {
      switch (action.type) {
        case QAMS_DISCONNECTED:
          this.qams_connect$.next(action.isConnected);
          break;
        case AMR_SERVICE_ISCONNECTED:
          this.amr_service_connect$.next(action.isConnected);
          if (!action.isConnected) {
            this.resetAmrStatus();
          }
          break;
        default:
          break;
      }
    })

  }

  private waitForFirstRosSignal(): Promise<void> {
    if (!this.firstRegisterGate) {
      this.firstRegisterGate = this.ros_bridge_connect$.value
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
          const timeoutId = setTimeout(() => {
            sub.unsubscribe();
            resolve();
          }, 2000);
          const sub = this.ros_bridge_connect$.pipe(filter(Boolean), take(1)).subscribe(() => {
            clearTimeout(timeoutId);
            resolve();
          });
        });
    }
    return this.firstRegisterGate;
  }

  private connections$(): Observable<Connections> {
    return combineLatest([
      this.qams_connect$,
      this.rabbit_connect$,
      this.ros_bridge_connect$,
      this.amr_service_connect$
    ]).pipe(
      distinctUntilChanged((prev, curr) => prev.every((value, index) => value === curr[index]))
    ) as Observable<Connections>;
  }

  private async holdUntilReady([qamsConnect, rabbitConnect, rosbridgeConnect, amrServiceConnect]: Connections) {
    const disconnected = [
      !qamsConnect && "QAMS",
      !rabbitConnect && "RabbitMQ",
      !rosbridgeConnect && "ROS Bridge",
      !amrServiceConnect && "AMR Service",
    ].filter(Boolean).join(", ");
    // a new session is coming - hold reliable messages until it is settled
    this.rb.closeOutbox();
    this.diag.reconcileEnd();
    try {
      await this.rb.pauseDynamicConsumers(`disconnect service: ${disconnected}`);
    } catch (err) {
      errorLogger.error(`pause consumers failed: ${err instanceof Error ? err.message : String(err)}`, {
        title: "system",
        type: "connect status"
      });
    }
    // still registered with QAMS but the AMR side is down: say so, so QAMS stops sending new
    // missions here - it keeps the current one and reconciles once everything is back
    if (qamsConnect && rabbitConnect) {
      this.rb.reqPublish(
        HANDSHAKE_EX,
        `qams.register.req.checkHealth.${MAC}`,
        this.connectionHealthMessage(rosbridgeConnect, amrServiceConnect),
        { expiration: String(CH_RETRY_MS) }
      );
    }
  }

  private connectionHealthMessage(rosbridgeConnect: boolean, amrServiceConnect: boolean) {
    return sendConnectionHealth({
      rosbridgeConnect,
      amrServiceConnect,
      lastSendGoalId: this.missionStatus.lastSendGoalId,
      amrHasMission: this.amrStatus.amrHasMission,
      pendingReadStatus: this.missionStatus.pendingReadStatus,
      carHasMission: this.carState.getHasMission(),
      runningGoalId: this.carState.getRunningGoalId(),
      reconcileVersion: RECONCILE_VERSION,
    });
  }

  private async waitForCarState() {
    await this.carState.waitForHasMission(CAR_STATE_WAIT_MS);
    const until = Date.now() + FRESH_GOAL_WAIT_MS;
    while (this.ms.goalJustSent(FRESH_GOAL_WAIT_MS) && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    // our record says the AMR runs a goal, but it is neither saying has_mission=true nor sending
    // feedback: give it a moment before the reconcile judges it idle
    if (this.missionStatus.lastSendGoalId && !this.missionStatus.pendingReadStatus) {
      const feedbackUntil = Date.now() + FEEDBACK_WAIT_MS;
      while (
        this.carState.getHasMission() !== true &&
        !this.carState.getRunningGoalId() &&
        Date.now() < feedbackUntil
      ) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  }

  /**
   * Sends the buffered logs to QAMS once a second, but only while the session is settled
   * (outbox open): logs written during a disconnect wait and go out after the reconcile.
   */
  private startLogForwarding() {
    setInterval(async () => {
      if (this.logForwardBusy || !this.rb.isOutboxOpen()) return;
      const { entries, dropped } = takeForwardBatch(LOG_FORWARD_BATCH);
      if (!entries.length && !dropped) return;
      this.logForwardBusy = true;
      try {
        const sent = await this.rb.reqPublish(IO_EX, `amr.io.${MAC}.log`, sendCarLog(entries, dropped), {
          expiration: "60000"
        });
        if (!sent) returnForwardBatch(entries, dropped);
      } catch {
        returnForwardBatch(entries, dropped);
      } finally {
        this.logForwardBusy = false;
      }
    }, LOG_FORWARD_INTERVAL_MS);
  }

  /**
   * After a cancel: resolves once the AMR reports one of these goals ended (any result), or
   * after RELEASE_WAIT_MS. has_mission / feedback can not tell this - some AMRs report
   * has_mission=false and no feedback while still holding a goal.
   */
  private waitForCarToRelease(goalIds: string[]): Promise<string> {
    if (!goalIds.length) return Promise.resolve("nothing held");
    return new Promise((resolve) => {
      let finished = false;
      let timer: NodeJS.Timeout | undefined;
      let sub: { unsubscribe(): void } | undefined;
      const finish = (why: string) => {
        if (finished) return;
        finished = true;
        if (timer) clearTimeout(timer);
        sub?.unsubscribe();
        resolve(why);
      };
      sub = this.carState.goalEnded$
        .pipe(filter((ended) => goalIds.includes(ended.goalId)))
        .subscribe((ended) => finish(`result ${ended.status} for ${ended.goalId}`));
      timer = setTimeout(() => finish(`no result within ${RELEASE_WAIT_MS} ms`), RELEASE_WAIT_MS);
    });
  }

  private reconcileWithQams$(): Observable<unknown> {
    this.diag.reconcileBegin();
    return from(this.waitForCarState()).pipe(
      switchMap(() => this.askQamsToReconcile$()),
      concatMap((answer) => from(this.applyReconcile(answer))),
      catchError((err) => {
        errorLogger.error(`reconcile with QAMS failed: ${err instanceof Error ? err.message : String(err)}`, {
          title: "system",
          type: "connect status"
        });
        return EMPTY;
      })
    );
  }

  /** CONNECTION_HEALTH with one id, resent until QAMS answers that id */
  private askQamsToReconcile$(): Observable<ConnectionHealthRes> {
    const id = randomUUID();
    // built once: every resend is the same request, so QAMS answers a resend from its cache
    // instead of reconciling (and issuing a session) a second time
    const message = this.connectionHealthMessage(true, true);
    const answer$ = this.rb.registerResTransactionOutput$.pipe(
      filter((action) => action.payload.cmd_id === CMD_ID.CONNECTION_HEALTH && action.payload.id === id),
      map((action) => action.payload as ConnectionHealthRes),
      take(1),
      share()
    );
    const ask$ = timer(0, CH_RETRY_MS).pipe(
      tap((attempt) => {
        this.diag.reconcileAttempt();
        if (attempt > 0) {
          warnLogger.warn(`no answer to CONNECTION_HEALTH yet, resend (${attempt})`, {
            title: "system",
            type: "connect status",
            status: { id }
          });
        }
        this.rb.reqPublish(
          HANDSHAKE_EX,
          `qams.register.req.checkHealth.${MAC}`,
          message,
          { expiration: String(CH_RETRY_MS) },
          id
        );
      }),
      takeUntil(answer$),
      ignoreElements()
    );
    return merge(ask$, answer$);
  }

  private async applyReconcile(answer: ConnectionHealthRes) {
    // the session is settled - everything from here on, and everything released from the
    // outbox, carries the session QAMS now accepts
    this.setSystemStatus({ session: answer.newSession });
    const { resendMission, releaseGoalIds } = this.registerProcess(answer);
    const reconcileSeq = ++this.reconcileSeq;
    // only messages of the new session are taken from here on, whatever the return code: the
    // ones QAMS sent before this reconcile are dropped and QAMS sends again what is still needed
    infoLogger.info("start consume qams handshake queue, just accept equal session", {
      amrId: "Rabbitmq",
      type: "create consumer"
    })
    try {
      await this.rb.consumeDynamicTopic();
    } catch (err) {
      // rabbit dropped again mid-reconcile - its reconnect re-runs this whole gate
      errorLogger.error(`consume topic failed: ${err instanceof Error ? err.message : String(err)}`, {
        title: "system",
        type: "connect status"
      });
      return;
    }
    // release everything held while disconnected, stamped with the session QAMS now accepts
    this.rb.openOutbox();
    if (resendMission) {
      // 3004: the cancel just went out. Ask for the resend only once the AMR has let go of the old
      // goal - a goal sent while it is still braking is rejected (AMR_is_running, 2026-11-11 site)
      const released = await this.waitForCarToRelease(releaseGoalIds);
      if (reconcileSeq !== this.reconcileSeq || !this.rb.isOutboxOpen()) {
        warnLogger.warn(`resend request dropped: a newer reconcile took over while waiting (${released})`, {
          title: "system",
          type: "connect status"
        });
        return;
      }
      infoLogger.info(`ask QAMS to resend the step (${released})`, {
        title: "system",
        type: "connect status",
        status: { releaseGoalIds }
      });
      this.rb.reqPublishWithAck(
        HANDSHAKE_EX,
        `qams.${MAC}.handshake.resend_mission_request`,
        sendResendMissionRequest()
      )
    }
  }

  private registerProcess(answer: ConnectionHealthRes): { resendMission: boolean; releaseGoalIds: string[] } {
    const { return_code, settledReadStatusId, adoptGoalId } = answer;
    this.diag.setReconcile(return_code, answer.message);
    this.diag.reconcileEnd();
    // every branch below means "we've now heard QAMS's authoritative view this process
    // lifetime" - ends the ambiguity window that Mission's ROS-feedback handler holds off
    // canceling for while lastSendGoalId is still empty from a fresh restart.
    this.missionStatus.awaitingReconcile = false;
    // a goal-lost report queued before this reconcile describes a state QAMS just re-judged
    this.ms.discardLostReport();
    // QAMS has settled a result we were still holding (applied it, or it was for a goal QAMS
    // no longer runs) - drop it so neither the outbox nor a restart delivers it again
    if (settledReadStatusId) this.ms.dropPendingReadStatus(settledReadStatusId, `CONNECTION_HEALTH ${return_code}`);
    infoLogger.info("reconcile result from QAMS", {
      title: "system",
      type: "connect status",
      status: { return_code, message: answer.message, settledReadStatusId, adoptGoalId }
    });
    switch (return_code) {
      case ReturnCode.SUCCESS:
        return { resendMission: false, releaseGoalIds: [] };
      case ReturnCode.MISSION_NOT_SYNC_LOGIN_SUCCESS_WITH_AMR_SERVICE:
        ROS.cancelCarStatusAnyway("");
        this.ms.resetMissionStatus("MISSION_NOT_SYNC_LOGIN_SUCCESS");
        return { resendMission: false, releaseGoalIds: [] };
      case ReturnCode.MISSION_NOT_SYNC_LOGIN_SUCCESS:
        this.ms.resetMissionStatus("MISSION_NOT_SYNC_LOGIN_SUCCESS");
        ROS.cancelCarStatusAnyway(this.missionStatus.lastSendGoalId);
        return { resendMission: false, releaseGoalIds: [] };
      case ReturnCode.MISSION_TIMEOUT_LOGIN_SUCCESS:
        this.ms.resetMissionStatus("MISSION_TIMEOUT_LOGIN_SUCCESS");
        return { resendMission: true, releaseGoalIds: [] };
      case ReturnCode.MISSION_NOT_SYNC_LOGIN_SUCCESS_WITH_RESET_STATUS_RESEND_MISSION: {
        // the goals the AMR may still hold, taken before the record is wiped: the resend request
        // waits until the AMR reports one of them ended
        const releaseGoalIds = [this.missionStatus.lastSendGoalId, this.carState.getRunningGoalId() ?? ""]
          .filter((goalId, i, all) => goalId && all.indexOf(goalId) === i);
        ROS.cancelCarStatusAnyway("");
        this.ms.resetMissionStatus("MISSION_NOT_SYNC_LOGIN_SUCCESS_WITH_RESET_STATUS_RESEND_MISSION");
        return { resendMission: true, releaseGoalIds };
      }
      case ReturnCode.MISSION_CONTINUE_LOGIN_SUCCESS:
        // the AMR is running the goal QAMS waits for but our record of it was lost
        if (adoptGoalId) this.ms.adoptGoal(adoptGoalId);
        return { resendMission: false, releaseGoalIds: [] }
      case ReturnCode.MISSION_COMPLETED_DURING_DISCONNECT:
        // the goal finished while disconnected and QAMS already applied the result we carried
        // in CH.pendingReadStatus - nothing to cancel or resend, just drop the local record
        this.ms.resetMissionStatus("MISSION_COMPLETED_DURING_DISCONNECT");
        this.amrStatus.amrHasMission = false;
        return { resendMission: false, releaseGoalIds: [] };
      case ReturnCode.MISSION_RESULT_UNKNOWN:
        // QAMS can not tell whether the AMR finished this step and asked a person to check on
        // site: keep the record (a late result is still reported) and leave the AMR alone
        warnLogger.warn(`QAMS can not tell whether goal ${this.missionStatus.lastSendGoalId} finished, waiting for a person to check`, {
          title: "system",
          type: "connect status"
        });
        return { resendMission: false, releaseGoalIds: [] };
      case ReturnCode.LOGIN_SUCCESS_UNEXPECTED:
        // both sides think they know the active goal and disagree - conservative: cancel
        // and wait, do not assume which one is right (mirrors QAMS's own conservative
        // handling of this code, which also does not auto-resend)
        ROS.cancelCarStatusAnyway("");
        this.ms.resetMissionStatus("LOGIN_SUCCESS_UNEXPECTED");
        return { resendMission: false, releaseGoalIds: [] };
      default:
        return { resendMission: false, releaseGoalIds: [] }
    }

  }

  private setSystemStatus(data: TRANSACTION_INFO) {
    const { amrId, session, qamsSerialNum } = data;
    this.info.qamsSerialNum = qamsSerialNum ?? this.info.qamsSerialNum
    this.info.amrId = amrId ?? this.info.amrId;
    this.info.session = session ?? this.info.session;
  }



  private resetAmrStatus() {
    this.amrStatus.amrHasMission = undefined;
    this.amrStatus.currentId = undefined;
    this.amrStatus.poseAccurate = undefined;
  }


  private setServiceConnectStatus(status:
    { qamsConnect: boolean, rosbridgeConnect: boolean, rabbitConnect: boolean, amrServiceConnect: boolean }
  ) {
    this.connectStatus.qams_isConnect = status.qamsConnect;
    this.connectStatus.rosbridge_isConnect = status.rosbridgeConnect;
    this.connectStatus.rabbitMQ_isConnect = status.rabbitConnect;
    this.connectStatus.amr_service_isConnect = status.amrServiceConnect;
  }
}

new AmrCore();
