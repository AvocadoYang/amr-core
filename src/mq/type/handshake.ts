import { Mission_Payload } from "~/types/fleetInfo";
import { CMD_ID } from "./cmdId";

interface Base<A> {
    id: string;
    sender: string;
    serialNum: string;
    session: string;
    timeStamp: string;
    flag: "REQ";
    amrId?: string;
    payload: A
}


export type ShortestPath = {
    cmd_id: CMD_ID.SHORTEST_PATH,
    amrId: string,
    id: string,
    shortestPath: string[],
    rotateFlag: number[]
};
export type SHORTEST_PATH = Base<ShortestPath>;

export type ReroutePath = {
    cmd_id: CMD_ID.REROUTE_PATH,
    amrId: string,
    id: string,
    asidePoint: string,
    reroutePath: string[],
    rotateFlag: number[],
}
export type REROUTE_PATH = Base<ReroutePath>;

export type IsAllowPath = {
    cmd_id: CMD_ID.ALLOW_PATH,
    amrId: string,
    id: string,
    isAllow: boolean,
    locationId: string,
    lastArriveLoc: string,
    nextTargetLoc: string
}
export type IS_ALLOW_PATH = Base<IsAllowPath>


export type Heartbeat = {
    cmd_id: CMD_ID.HEARTBEAT,
    amrId: string,
    id: string,
    heartbeat: number,
}
export type HEARTBEAT = Base<Heartbeat>;

export type WriteStatus = {
    cmd_id: CMD_ID.WRITE_STATUS
    amrId: string,
    id: string,
    status: Mission_Payload,
    actionType: string,
    locationId: number
}
export type WRITE_STATUS = Base<WriteStatus>;


export type WriteCancel = {
    cmd_id: CMD_ID.WRITE_CANCEL,
    id: string,
    // the goal to cancel; empty = whatever the AMR is doing (older QAMS always sends it empty)
    feedback_id: string,
    // QAMS's number for this cancel, sent back in GOAL_RELEASED (older QAMS does not send it)
    cancelSeq?: number,
    amrId: string
}
export type WRITE_CANCEL = Base<WriteCancel>;


export type UpdatePose = {
    cmd_id: CMD_ID.UPDATE_MAP,
    id: string,
    amrId: string,
    isUpdate: boolean
}
export type UPDATE_POSE = Base<UpdatePose>;



export type UpdateMovementConfig = {
    cmd_id: CMD_ID.MOVEMENT_CONFIG,
    id: string,
    amrId: string,
    payload: string
}
export type UPDATE_MOVEMENT_CONFIG = Base<UpdateMovementConfig>;

export type ForceReset = {
    cmd_id: CMD_ID.FORCE_RESET,
    id: string,
    amrId: string,
    payload: boolean
}
export type FORCE_RESET = Base<ForceReset>

export type ForceShutdown = {
    cmd_id: CMD_ID.FORCE_SHUTDOWN,
    id: string,
    amrId: string,
}
export type FORCE_SHUTDOWN = Base<ForceShutdown>


export type Pvtp_Switch = {
    cmd_id: CMD_ID.PTVP_SWITCH,
    id: string,
    amrId: string,
    enable: boolean
}
export type PVTP_SWITCH = Base<Pvtp_Switch>;




export type AllHandshake =
    SHORTEST_PATH |
    IS_ALLOW_PATH |
    REROUTE_PATH |
    WRITE_CANCEL |
    WRITE_STATUS |
    UPDATE_POSE |
    FORCE_RESET |
    PVTP_SWITCH |
    FORCE_SHUTDOWN |
    UPDATE_MOVEMENT_CONFIG
    ;

