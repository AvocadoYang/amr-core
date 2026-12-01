import { CMD_ID } from './type/cmdId';
import type { ForwardEntry } from '../logger/forward';
import { ReturnCode } from './type/returnCode';
import { PENDING_READ_STATUS, READ_RESULT } from '~/types/status';


export const sendHeartbeat = (heartbeat: number) => {
    return {
        cmd_id: CMD_ID.HEARTBEAT,
        heartbeat
    }
}

export const sendPose = (pose: { x: number, y: number, yaw: number }) => {
    return {
        cmd_id: CMD_ID.POSE,
        ...pose,
    }
}

export const sendFeedBack = (feedback: string) => {
    return {
        cmd_id: CMD_ID.FEEDBACK,
        feedback
    }
}

export const sendReadStatus = (data: {
    read: READ_RESULT // feedback_id 為我們的uid
}) => {
    return {
        cmd_id: CMD_ID.READ_STATUS,
        ...data
    }
}

export const sendErrorInfo = (errorInfo: {
    warning_msg: string[];
    warning_id: string[];
}) => {
    return {
        cmd_id: CMD_ID.ERROR_INFO,
        ...errorInfo
    }
}

export const sendErrorInfoCRD = (msg: string) => {
    return {
        cmd_id: CMD_ID.ERROR_INFO,
        msg: msg
    }
}

export const sendIOInfo = (io: string) => {
    return {
        cmd_id: CMD_ID.IO_INFO,
        io
    }
}

export const sendCurrentId = (currentId: string) => {
    return {
        cmd_id: CMD_ID.CURRENT_ID,
        currentId
    }
}

export const sendPoseAccurate = (isLocalized: boolean) => {
    return {
        cmd_id: CMD_ID.CHECK_POSITION,
        isAccurate: isLocalized
    }
}

export const sendIsRegistered = (isRegistered: boolean) => {
    return {
        cmd_id: CMD_ID.REGISTERED,
        isRegistered
    }
}

export const sendCargoVerity = (msg: string) => {
    return {
        cmd_id: CMD_ID.CARGO_VERITY,
        checkResult: msg
    }
}

export const sendStackInfo = (msg: string) => {
    return {
        cmd_id: CMD_ID.STACK_INFO,
        checkResult: msg
    }
}



export const sendSystemState = (msg: string) => {
    return {
        cmd_id: CMD_ID.SYSTEM_STATE,
        state: msg
    }
}

export const sendForceRebindLocation = (msg: string) => {
    return {
        cmd_id: CMD_ID.FORCE_REBIND_LOCATION,
        locationId: msg
    }
}

export const sendForceShutdown = () => {
    return {
        cmd_id: CMD_ID.FORCE_SHUTDOWN,
    }
}

export const sendConnectionHealth = (data: {
    rosbridgeConnect: boolean,
    amrServiceConnect: boolean,
    lastSendGoalId: string,
    amrHasMission: boolean,
    pendingReadStatus: PENDING_READ_STATUS | null,
    // what the AMR itself reported since the ROS bridge (re)connected; null = nothing yet
    carHasMission: boolean | null,
    // goal id of feedback the AMR sent in the last few seconds; null = no fresh feedback
    runningGoalId: string | null,
    // 2 = QAMS may use the fields above; an older QAMS ignores them
    reconcileVersion: number,
}) => {
    return {
        cmd_id: CMD_ID.CONNECTION_HEALTH,
        ...data
    }
}

/** amr-core 會的功能, 註冊時告訴 QAMS (舊版 QAMS 不看這個欄位) */
export const AMR_CORE_CAPABILITIES = ["chargeLock"];

export const sendRegisterRequest = (data: {
    serialNumber: string,
    /** 充電鎖現在的狀態: QAMS 重開後靠這個知道車鎖在哪座充電站 */
    chargeLock?: { locked: boolean, dockLocationId: string },
}) => {
    return {
        cmd_id: CMD_ID.REGISTER,
        ...data,
        capabilities: AMR_CORE_CAPABILITIES
    }
}

/** 回覆 QAMS 的充電鎖: requestId 是 QAMS 那次上 / 解鎖的 id */
export const sendChargeLockAck = (data: { requestId: string, locked: boolean, paused: boolean }) => {
    return {
        cmd_id: CMD_ID.CHARGE_LOCK,
        ...data
    }
}

export const sendResendMissionRequest = () => {
    return {
        cmd_id: CMD_ID.RESEND_MISSION_REQUEST
    }
}

// the AMR let go of what a WRITE_CANCEL canceled - only now may QAMS send the next step
export const sendGoalReleased = (data: { cancelSeq: number }) => {
    return {
        cmd_id: CMD_ID.GOAL_RELEASED,
        ...data
    }
}

// the AMR dropped this goal without a result - QAMS asks a person to check
export const sendMissionLost = (data: { goalId: string, missionType: string }) => {
    return {
        cmd_id: CMD_ID.MISSION_LOST,
        ...data
    }
}




/** a batch of this amr-core's logs for QAMS (see logger/forward.ts) */
export const sendCarLog = (entries: ForwardEntry[], dropped: number) => {
    return {
        cmd_id: CMD_ID.CAR_LOG,
        entries,
        dropped
    }
}

type AllReqType =
    typeof sendCarLog |
    typeof sendHeartbeat |
    typeof sendReadStatus |
    typeof sendFeedBack |
    typeof sendPose |
    typeof sendErrorInfo |
    typeof sendIOInfo |
    typeof sendCurrentId |
    typeof sendPoseAccurate |
    typeof sendCargoVerity |
    typeof sendIsRegistered |
    typeof sendStackInfo |
    typeof sendSystemState |
    typeof sendForceRebindLocation |
    typeof sendForceShutdown |
    typeof sendRegisterRequest |
    typeof sendConnectionHealth |
    typeof sendResendMissionRequest |
    typeof sendMissionLost |
    typeof sendGoalReleased |
    typeof sendChargeLockAck

export type RequestMsgType = ReturnType<AllReqType>


/** ============================= response below =============================================== */

export const sendBaseResponse = (data: { cmd_id: CMD_ID, return_code: ReturnCode, id: string, amrId: string, reportsRelease?: boolean }) => {
    return data;
}

export const sendAllowPathResponse = (data: {
    return_code: ReturnCode,
    id: string,
    amrId: string,
    isAllow: boolean,
    lastArriveLoc: string,
    nextTargetLoc: string,
    frontierLocationId: string
}) => {
    return {
        cmd_id: CMD_ID.ALLOW_PATH,
        ...data
    }
}

export const sendHeartBeatResponse = (data: {
    return_code: ReturnCode,
    id: string,
    amrId: string,
    heartbeat: number,
    rosbridgeConnect: boolean,
    amrServiceConnect: boolean,
    // what the diagnostics page shows, so the traffic computer can show the same reasons
    diag?: Record<string, unknown>,
}) => {
    return {
        cmd_id: CMD_ID.HEARTBEAT,
        ...data
    }
}

export const sendWriteStatusResponse = (data: {
    return_code: ReturnCode,
    id: string,
    amrId: string,
    lastSendGoalId: string,
    missionType: string,
}) => {
    return {
        cmd_id: CMD_ID.WRITE_STATUS,
        ...data
    }
}



/**
 * 車端的 /fleet_manager/shortest_path 回 result:false: 車拒絕這條路徑 (例如 0011).
 * return_code 帶車端給的碼; rejectedByCar 讓 QAMS 分得出這跟 amr-core 呼叫服務失敗 (0001) 不一樣,
 * 不要再重送同一條.
 */
export const sendShortestPathRejectedResponse = (data: {
    return_code: string,
    id: string,
    amrId: string,
}) => {
    return {
        cmd_id: CMD_ID.SHORTEST_PATH,
        rejectedByCar: true as const,
        ...data
    }
}

type AllResType = typeof sendBaseResponse | typeof sendHeartBeatResponse | typeof sendWriteStatusResponse | typeof sendShortestPathRejectedResponse;
export type ResponseMsgType = ReturnType<AllResType>;


