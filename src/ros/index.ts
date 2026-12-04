/* eslint-disable @typescript-eslint/naming-convention */
import ROSLIB, { Ros } from "roslib";
import {
  EMPTY,
  Observable,
  fromEventPattern,
  interval,
  mapTo,
  merge,
  share,
  switchMap
} from "rxjs";
import { boolean, number, object, string } from "yup";

import chalk from "chalk";
import { sampleInterval, tfTransformToCoords } from "~/helpers";
import { AMR, MAC, ROS_BRIDGE_URL } from "~/configs";
import { SimplePose } from "~/helpers/geometry";
import {
  MyRosMessage,
  IsArrive,
  FeedbackOfMove,
  isAway,
  Mission_Payload,
} from "~/types/fleetInfo";

import { infoLogger, warnLogger, errorLogger } from "~/logger/logger";
import { RBClient } from "~/mq";
import { RES_EX } from "~/mq/type/type";
import { sendAllowPathResponse, sendBaseResponse, sendShortestPathRejectedResponse } from "~/mq/transactionsWrapper";
import { ReturnCode } from "~/mq/type/returnCode";
import { CMD_ID } from "~/mq/type/cmdId";
import { group } from "console";

const ros = new ROSLIB.Ros({ encoding: "utf8" } as any); // cast for removing warning

/**
 * rosbridge 端節流, 給「最新值就夠」的高頻狀態 topic 用 (車端發送頻率改不了, 從訂閱端降):
 * queue_length 1 = rosbridge 只留最新一筆, 每 ms 毫秒送一次, 拿到的永遠是最新值。
 * 只設 throttle_rate 不設 queue_length 的話, 間隔內的訊息會直接丟, 送出來的不一定是最新的。
 * 不能用在一次性的訊息 (feedback / result / handshake): 落在間隔內的那一筆會被吃掉。
 */
const latestEvery = (ms: number) => ({ throttle_rate: ms, queue_length: 1 });

enum GoalStatus {
  PENDING = 0, // The goal has yet to be processed by the action server
  ACTIVE = 1, // The goal is currently being processed by the action server
  PREEMPTED = 2, // The goal received a cancel request after it started executing and has since completed its execution (Terminal State)
  SUCCEEDED = 3, // The goal was achieved successfully by the action server (Terminal State)
  ABORTED = 4, // The goal was aborted during execution by the action server due to some failure (Terminal State)
  REJECTED = 5, // The goal was rejected by the action server without being processed, because the goal was unattainable or invalid (Terminal State)
  PREEMPTING = 6, // The goal received a cancel request after it started executing and has not yet completed execution
  RECALLING = 7, // The goal received a cancel request before it started executing, but the action server has not yet confirmed that the goal is canceled
  RECALLED = 8, // The goal received a cancel request before it started executing and was successfully cancelled (Terminal State)
  LOST = 9, // An action client can determine that a goal is LOST. This should not be sent over the wire by an action server
}

const terminalStates = [
  GoalStatus.SUCCEEDED,
  GoalStatus.PREEMPTED,
  GoalStatus.RECALLED,
  GoalStatus.ABORTED,
  GoalStatus.REJECTED,
] as const;

export function init() {
  ros.connect(ROS_BRIDGE_URL);
}

export function reconnect() {
  ros.connect(ROS_BRIDGE_URL);
}

export const connected$ = fromEventPattern<never>((next) => {
  ros.on("connection", next);
}).pipe(share());

export const connectionError$ = fromEventPattern<Error>((next) => {
  ros.on("error", next);
}).pipe(share());

export const connectionClosed$ = fromEventPattern<never>((next) => {
  ros.on("close", next);
}).pipe(share());


/**
 * The mission action server's goal status list (actionlib GoalStatusArray), if this AMR publishes
 * one: which goals it holds right now (PENDING / ACTIVE / PREEMPTING / RECALLING), independent of
 * has_mission and of how often it sends feedback.
 */
export const missionGoalStatus$ = (() => {
  const topic = new ROSLIB.Topic({
    ros,
    name: `/kenmec_${AMR}/fleet_manager/mission/status`,
    messageType: "actionlib_msgs/GoalStatusArray",
  });
  return fromEventPattern<{ status_list?: { goal_id?: { id?: string }; status?: number }[] }>((next) => {
    topic.subscribe((msg) => next(msg as any));
  }).pipe(share());
})();

/** the topics the AMR's rosbridge knows (needs rosapi on the AMR, rejects without it) */
export const listTopics = () =>
  new Promise<{ topics: string[]; types: string[] }>((resolve, reject) => {
    ros.getTopics(
      (result: any) => resolve({ topics: result?.topics ?? [], types: result?.types ?? [] }),
      (err: any) => reject(err)
    );
  });

// 座標✅
export const pose$ = (() => {
  const schema = object({
    translation: object({
      x: number().required(),
      y: number().required(),
      z: number().required(),
    }),
    rotation: object({
      x: number().required(),
      y: number().required(),
      z: number().required(),
      w: number().required(),
    }).required(),
  });

  return merge(
    connected$.pipe(mapTo(true)),
    connectionError$.pipe(mapTo(false)), // maybe we only need one of connectionError$ or connectionClosed$
    connectionClosed$.pipe(mapTo(false))
  ).pipe(
    switchMap((isRosAlive) => {
      if (!isRosAlive) return EMPTY;

      return fromEventPattern<SimplePose>((next) => {
        new ROSLIB.TFClient({
          ros,
          fixedFrame: "map",
          angularThres: 0.01,
          transThres: 0.01,
        }).subscribe("base_link", (msg) => {
          next(
            tfTransformToCoords(
              schema.validateSync(msg, { stripUnknown: true })
            )
          );
        });
      }).pipe(sampleInterval(100));
    }),
    share()
  );
})();

// ---------------mission send control----------

// 插車回傳io狀況
export const getIOInfo$ = (() => {
  const schema = object({
    data: string().required("amr io info missed"),
  }).required("amr info missed");

  const topic = new ROSLIB.Topic<typeof string>({
    ros,
    name: `/kenmec_${AMR}/io_info`,
    messageType: "std_msgs/String",
    ...latestEvery(500),
  });

  return fromEventPattern<string>((next) =>
    topic.subscribe((msg) => {
      next(schema.validateSync(msg).data);
    })
  );
})();

// ------------------------------------------------------------------------------ 交車主要交握


// 重新規劃路徑
export const reroutePath = () => {
  return (reroutePath$: Observable<{ reroutePath: string[] }>) => {
    const service = new ROSLIB.Service({
      ros,
      name: "/fleet_manager/update_path",
      serviceType: `kenmec_${AMR}_socket/update_path`,
    });
    return new Observable<{ result: boolean }>((subscriber) => {
      reroutePath$.subscribe((reroute_Path) => {

        infoLogger.info("send reroute path", {
          title: "traffic",
          type: "reroute path [req]",
          status: reroute_Path.reroutePath
        })

        service.callService(
          {
            updatePath: reroute_Path.reroutePath,
          },
          (response) => {
            // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
            if (response.result as boolean) {
              // SOCKET.sendReroutePathInProcess(response);
            }
            infoLogger.info(`receive reroute path response from ros service`, {
              title: "traffic",
              type: "reroute path [res]",
              status: { serviceName: service.name, res: response }
            })
          },
          (error: string) => {
            errorLogger.error(`Service request is failed `, {
              title: "traffic",
              type: "reroute path",
              status: error
            })
          }
        );
      });
    });
  };
};

export const getFeedbackFromMoveAction$ = (() => {
  const topic = new ROSLIB.Topic<typeof string>({
    ros,
    name: `/kenmec_${AMR}/fleet_manager/mission/feedback`,
    messageType: `kenmec_${AMR}_socket/MissionActionFeedback`,
  });

  return fromEventPattern<FeedbackOfMove>((next) => {
    topic.subscribe((msg) => {
      next(msg);
    });
  });
})();

export const getLeaveLocation$ = (() => {
  const topic = new ROSLIB.Topic<typeof string>({
    ros,
    name: `/kenmec_${AMR}/navigation/is_away`,
    messageType: "std_msgs/String",
  });

  return fromEventPattern<isAway>((next) => {
    topic.subscribe((msg) => {
      next(msg);
    });
  });
})();

export const getArriveTarget$ = (() => {
  const topic = new ROSLIB.Topic<typeof string>({
    ros,
    name: `/kenmec_${AMR}/navigation/is_arrive`,
    messageType: "std_msgs/String",
  });

  return fromEventPattern<IsArrive>((next) =>
    topic.subscribe((msg) => {
      next(msg);
    })
  );
})();


export const sendShortestPath = (() => {
  const service = new ROSLIB.Service({
    ros,
    name: "/fleet_manager/shortest_path",
    serviceType: `kenmec_${AMR}_socket/shortest_path`,
  });

  return (rb: RBClient, data: { shortestPath: string[], id: string, amrId: string }) => {
    const { shortestPath, id, amrId } = data;
    service.callService(
      {
        shortestPath: shortestPath,
      },
      (data) => {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
        if (data.result as boolean) {
          rb.resPublish(
            RES_EX,
            `qams.${MAC}.res.shortestPath`,
            sendBaseResponse({
              amrId,
              return_code: ReturnCode.SUCCESS,
              cmd_id: CMD_ID.SHORTEST_PATH,
              id
            }),
            { expiration: "10000" }
          )
        } else {
          // 車拒絕這條路徑也要回給 QAMS (2026-11-12 現場: 車回 0011 沒轉, QAMS 每 10 秒重送同一條, 任務卡住)
          // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
          const carCode = (data as { return_code?: unknown }).return_code;
          rb.resPublish(
            RES_EX,
            `qams.${MAC}.res.shortestPath`,
            sendShortestPathRejectedResponse({
              amrId,
              return_code: carCode ? String(carCode) : "unknown",
              id
            }),
            { expiration: "10000" }
          )
        }
        infoLogger.info(`receive shortest path response from ros service`, {
          title: "traffic",
          type: "shortest path [res]",
          status: { serviceName: service.name, res: data }
        });
        return;
      },
      (error: string) => {
        errorLogger.error(`Service request is failed `, {
          title: "traffic",
          type: "shortest path",
          status: error
        });
        rb.resPublish(
          RES_EX,
          `qams.${MAC}.res.shortestPath`,
          sendBaseResponse({
            amrId, return_code: ReturnCode.shortestPathServiceFailed,
            cmd_id: CMD_ID.SHORTEST_PATH,
            id
          }),
          { expiration: "10000" }
        )
      }
    );
  }
})();


export const sendReroutePath = (() => {
  const service = new ROSLIB.Service({
    ros,
    name: "/fleet_manager/update_path",
    serviceType: `kenmec_${AMR}_socket/update_path`,
  });
  return (rb: RBClient, data: { reroutePath: string[], id: string, amrId: string, asidePoint: string }) => {
    const { reroutePath, id, amrId, asidePoint } = data;
    service.callService(
      {
        updatePath: reroutePath,
        asidePoint
      },
      (data) => {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
        if (data.result as boolean) {
          rb.resPublish(
            RES_EX,
            `qams.${MAC}.res.reroutePath`,
            sendBaseResponse({
              amrId,
              return_code: ReturnCode.SUCCESS,
              cmd_id: CMD_ID.REROUTE_PATH,
              id
            }),
            { expiration: "10000" }
          )
          infoLogger.info(`receive reroute path response from ros service`, {
            title: "traffic",
            type: "reroute path [res]",
            status: { serviceName: service.name, res: data }
          });
          return;
        };
      },
      (error: string) => {
        errorLogger.error(`Service request is failed `, {
          title: "traffic",
          type: "reroute path",
          status: error
        });
        rb.resPublish(
          RES_EX,
          `qams.${MAC}.res.reroutePath`,
          sendBaseResponse({
            amrId, return_code: ReturnCode.reroutePathServiceFailed,
            cmd_id: CMD_ID.REROUTE_PATH,
            id
          }),
          { expiration: "10000" }
        )
      }
    );
  }
})();

export const sendIsAllowTarget = (() => {
  const service = new ROSLIB.Service({
    ros,
    name: "/fleet_manager/allow_path",
    serviceType: `kenmec_${AMR}_socket/TrafficStatus`,
  });
  return (rb: RBClient, nextLocation: { locationId: string, isAllow: boolean, amrId: string, id: string, lastArriveLoc: string, nextTargetLoc: string }) => {
    const { locationId, isAllow, amrId, id, nextTargetLoc, lastArriveLoc } = nextLocation;
    infoLogger.info(`send allow location ${locationId}`, {
      title: "traffic",
      type: "is_allow",

    })
    service.callService(
      { locationId, isAllow },
      (res) => {
        if ((res as { result: boolean }).result) {
          rb.resPublish(
            RES_EX,
            `qams.${MAC}.res.isAllow`,
            sendAllowPathResponse({
              id,
              amrId,
              isAllow,
              lastArriveLoc,
              nextTargetLoc,
              frontierLocationId: locationId,
              return_code: ReturnCode.SUCCESS,

            }),
            { expiration: "10000" }
          )
          return;
        }
        rb.resPublish(
          RES_EX,
          `qams.${MAC}.res.isAllow`,
          sendAllowPathResponse({
            id,
            amrId,
            frontierLocationId: locationId,
            lastArriveLoc,
            nextTargetLoc,
            isAllow,
            return_code: ReturnCode.isAllowServiceFailed,

          }),
          { expiration: "10000" }
        )
      },
      (error: string) => {
        errorLogger.error(`Service request is failed `, {
          title: "traffic",
          type: "isAllow",
          status: error
        });
        rb.resPublish(
          RES_EX,
          `qams.${MAC}.res.isAllow`,
          sendAllowPathResponse({
            id,
            amrId,
            isAllow,
            lastArriveLoc,
            nextTargetLoc,
            frontierLocationId: locationId,
            return_code: ReturnCode.isAllowServiceFailed,

          }),
          { expiration: "10000" }
        )
      }
    );
  }
})();





// 傳送寫入 主要是任務
export const writeStatus = (() => {
  const topic = new ROSLIB.Topic({
    ros,
    name: `/kenmec_${AMR}/fleet_manager/mission/goal`,
    messageType: `kenmec_${AMR}_socket/MissionActionGoal`,
  });

  return (msg: Mission_Payload) => {
    topic.publish({
      header: {
        seq: 0,
        stamp: {
          secs: 0,
          nsecs: 0,
        },
        frame_id: "",
      },
      goal_id: {
        stamp: {
          secs: 0,
          nsecs: 0,
        },
        id: msg.Id, // 這邊要自己設計id 跟回傳 跟cancel都是參造這個id
      },
      goal: {
        request_json: JSON.stringify(msg),
      },
    });
  };
})();

export const sendHasCargo = (() => {
  const topic = new ROSLIB.Topic({
    ros,
    name: `/kenmec_${AMR}/is_cargo`,
    messageType: "std_msgs/String",
  })
  return (msg: string) => {
    topic.publish({ data: msg })
  }
})();

export const sendForceShutdown = (() => {
  const topic = new ROSLIB.Topic({
    ros,
    name: `/kenmec_${AMR}/force_shutdown`,
    messageType: "std_msgs/Bool",
  })
  return (msg: boolean) => {
    topic.publish({ data: msg })
  }
})();


// 插車回傳任務狀況
export const getReadStatus$ = (() => {
  const topic = new ROSLIB.Topic<typeof string>({
    ros,
    name: `/kenmec_${AMR}/fleet_manager/mission/result`,
    messageType: `kenmec_${AMR}_socket/MissionActionResult`,
  });

  return fromEventPattern<MyRosMessage>((next) =>
    topic.subscribe((msg) => {
      next(msg);
    })
  );
})();


// ------------------------------------------------------------------------------ 交車主要交握

// 插車回傳任務狀況
export const getRealTimeReadStatus$ = (() => {
  const schema = object({
    data: string().required("amr read status missed "),
  }).required("amr detail data missed");

  const topic = new ROSLIB.Topic<typeof string>({
    ros,
    name: "/fleet_manager/real_time_read_status",
    messageType: "std_msgs/String",
  });

  return fromEventPattern<string>((next) =>
    topic.subscribe((msg) => {
      next(schema.validateSync(msg).data);
    })
  );
})();

export const getAmrError$ = (() => {
  const topic = new ROSLIB.Topic({
    ros,
    name: `/kenmec_${AMR}/error_info`,
    messageType: "std_msgs/String",
    ...latestEvery(500),
  });
  return fromEventPattern((next) => {
    topic.subscribe((msg: { warning_msg: string[]; warning_id: string[] }) => {
      next(msg);
    });
  });
})();

export const getAmrErrorCrd$ = (() => {
  const topic = new ROSLIB.Topic({
    ros,
    name: `/kenmec_${AMR}/error_reason`,
    messageType: "std_msgs/String",
    ...latestEvery(500),
  });
  return fromEventPattern((next) => {
    topic.subscribe((msg: string) => {
      next(msg);
    });
  });
})();

// 小車氣體
export const updatePosition = (() => {
  // Create a topic instance
  const topic = new ROSLIB.Topic({
    ros,
    name: "/mission_control/update_position",
    messageType: "std_msgs/Bool",
  });

  return (msg: ROSLIB.Message) => {
    // Publish the cancel message
    topic.publish(msg);
  };
})();

const missionCancelTopic = new ROSLIB.Topic({
  ros,
  name: `/kenmec_${AMR}/fleet_manager/mission/cancel`,
  messageType: "actionlib_msgs/GoalID",
});

/**
 * 只取消指定的那一個 goal。actionlib 的 GoalID: 帶 id 只取消那一個;
 * id 空白 + stamp 0 是「取消全部」(見 cancelCarStatusAnyway)。
 * 收到不是目前任務的 feedback 時用這個: 那多半是延遲送到的舊 feedback, 取消全部會把正在跑的任務也停掉
 * (2026-11-30 16:56:58: feedback 卡了 15 分鐘後一次湧進來, 把當下的移動任務取消了)
 */
export const cancelCarGoal = (goalId: string) => {
  infoLogger.info("cancel goal", {
    title: "mission",
    type: "cancel mission",
    status: { mid: goalId, only: true },
  });
  missionCancelTopic.publish({
    stamp: {
      secs: 0,
      nsecs: 0,
    },
    id: goalId,
  });
};

// 任何情況都可以使小車取消任務 (取消車上全部的 goal; 參數只用來寫 log)
// 消小車在充電的時候沒衝到電不會賦歸
export const cancelCarStatusAnyway = (() => {
  const topic = missionCancelTopic;

  return (lastSendGoalId: string) => {
    infoLogger.info("cancel mission", {
      title: "mission",
      type: "cancel mission",
      status: { mid: lastSendGoalId }
    })
    topic.publish({
      stamp: {
        secs: 0,
        nsecs: 0,
      },
      id: "",
    });
  };
})();

export const topicTask$ = (() => {
  const schema = object({
    data: string().required(),
  }).required();

  const topic = new ROSLIB.Topic<typeof string>({
    ros,
    name: `/kenmec_${AMR}/joystick_status`,
    messageType: "std_msgs/String",
  });

  return fromEventPattern<string>((next) =>
    topic.subscribe((msg) => {
      next(schema.validateSync(msg).data);
    })
  );
})();

export const currentId$ = (() => {
  const schema = object({
    data: string().required("currentId missed"),
  }).required("amr info missed");
  const topic = new ROSLIB.Topic<typeof string>({
    ros,
    name: `/kenmec_${AMR}/current_id`,
    messageType: "std_msgs/Int32",
  });

  return fromEventPattern<string>((next) => {
    return topic.subscribe((msg) => {
      next(schema.validateSync(msg).data);
    })
  }

  );
})();

// 傳送寫入 主要是任務
export const pause = (() => {
  const topic = new ROSLIB.Topic({
    ros,
    name: `/kenmec_${AMR}/fleet_manager/pause`,
    messageType: "std_msgs/String",
  });

  return (msg) => {
    // Publish the cancel message
    topic.publish({ data: msg });
  };
})();

export const moveConfig = (() => {
  const topic = new ROSLIB.Topic({
    ros,
    name: `/kenmec_${AMR}/timer_set`,
    messageType: "std_msgs/String",
  });

  return (msg) => {
    // Publish the cancel message
    topic.publish({ data: msg });
  };
})();

export const currentPoseAccurate$ = (() => {
  const schema = object({
    data: boolean().required("currentId missed"),
  }).required("amr info missed");

  const topic = new ROSLIB.Topic<typeof boolean>({
    ros,
    name: `/kenmec_${AMR}/localization_check`,
    messageType: "std_msgs/Bool",
    ...latestEvery(500),
  });

  return fromEventPattern<boolean>((next) =>
    topic.subscribe((msg) => {
      next(schema.validateSync(msg).data);
    })
  );
})();

export const is_registered = (() => {
  const schema = object({
    data: boolean().required("register missed"),
  }).required("amr info missed");

  const topic = new ROSLIB.Topic<typeof boolean>({
    ros,
    name: `/kenmec_${AMR}/is_register`,
    messageType: "std_msgs/Bool",
  });

  return fromEventPattern<boolean>((next) =>
    topic.subscribe((msg) => {
      next(schema.validateSync(msg).data);
    })
  );
})();

export const has_mission = (() => {
  const schema = object({
    data: boolean().required("mission missed"),
  }).required("amr info missed");

  const topic = new ROSLIB.Topic<typeof boolean>({
    ros,
    name: `/kenmec_${AMR}/has_mission`,
    messageType: "std_msgs/Bool",
    // 任務判斷的時間窗最短是 goalRelease 的 500 ms, 這裡要比它短
    ...latestEvery(200),
  });

  return fromEventPattern<boolean>((next) =>
    topic.subscribe((msg) => {
      next(schema.validateSync(msg).data);
    })
  );
})();

export const amrServiceHeartbeat = (() => {
  const schema = object({
    data: boolean().required("service heartbeat error"),
  });
  const topic = new ROSLIB.Topic<typeof boolean>({
    ros,
    name: `/kenmec_${AMR}/still_alive`,
    messageType: "std_msgs/Bool",
  });
  return fromEventPattern<boolean>((next) =>
    topic.subscribe((msg) => {
      next(schema.validateSync(msg).data);
    })
  );

})()

// 接收
export const getHeartbeat$ = (() => {
  const topic = new ROSLIB.Topic({
    ros,
    name: `/kenmec_${AMR}/heartbeat_resp`,
    messageType: "std_msgs/String",
  });
  const schema = object({
    data: string().required("heartbeat missed"),
  }).required("heartbeat info missed");

  return fromEventPattern<string>((next) =>
    topic.subscribe((msg) => {
      next(schema.validateSync(msg).data);
    })
  );
})();

//發送
export const heartbeat = (() => {
  const topic = new ROSLIB.Topic({
    ros,
    name: `/kenmec_${AMR}/heartbeat`,
    messageType: "std_msgs/String",
  });

  return (msg) => {
    // Publish the cancel message
    topic.publish({ data: msg });
  };
})();

//交管傳送賦歸
export const forceResetButton = (() => {
  // Create a topic instance
  const topic = new ROSLIB.Topic({
    ros,
    name: `/kenmec_${AMR}/set_recovery`,
    messageType: "std_msgs/Bool",
  });

  return () => {
    // Publish the cancel message
    topic.publish({ data: true });
  };
})();

export const getVerityCargo$ = (() => {
  const topic = new ROSLIB.Topic({
    ros,
    name: `/kenmec_${AMR}/cargo_result`,
    messageType: "std_msgs/String",
  });
  const schema = object({
    data: string().required("heartbeat missed"),
  }).required("heartbeat info missed");

  return fromEventPattern<string>((next) =>
    topic.subscribe((msg) => {
      next(schema.validateSync(msg).data);
    })
  );
})();

export const getStackInfo$ = (() => {
  const topic = new ROSLIB.Topic({
    ros,
    name: `/kenmec_${AMR}/cargo_info`,
    messageType: "std_msgs/String",
  });
  const schema = object({
    data: string().required("stack info missed"),
  }).required("stack info missed");

  return fromEventPattern<string>((next) =>
    topic.subscribe((msg) => {
      next(schema.validateSync(msg).data);
    })
  );
})();


export const systemState = (() => {
  const schema = object({
    data: string().required("systemState missed"),
  }).required("systemState info missed");
  const topic = new ROSLIB.Topic({
    ros,
    name: `/system_state`,
    messageType: "std_msgs/String",
  });

  return fromEventPattern<string>((next) =>
    topic.subscribe((msg) => {
      next(schema.validateSync(msg).data);
    })
  );
})();




export const forceRebindLocation = (() => {
  const schema = object({
    data: number().required("location missed"),
  }).required("location info missed");
  const topic = new ROSLIB.Topic({
    ros,
    name: `/kenmec_${AMR}/force_rebind_location`,
    messageType: "std_msgs/Int32",
  });

  return fromEventPattern<string>((next) =>
    topic.subscribe((msg) => {
      next(schema.validateSync(msg).data);
    })
  );
})();
