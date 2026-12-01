import { Subject } from "rxjs";
import { infoLogger } from "~/logger/logger";
import { RBClient } from "~/mq";
import { CMD_ID } from "~/mq/type/cmdId";
import * as ROS from "../ros";
import { RES_EX } from "~/mq/type/type";
import { sendBaseResponse } from "~/mq/transactionsWrapper";
import { ReturnCode } from "~/mq/type/returnCode";
import { AllHandshake } from "~/mq/type/handshake";
import { AllRes } from "~/mq/type/res";
import { TRANSACTION_INFO } from "~/types/status";

class MoveControl {


  private isAllowSub$: Subject<{ locationId: string, isAllow: boolean }> = new Subject();


  constructor(
    private rb: RBClient,
    private info: TRANSACTION_INFO,
    /** the mission was canceled and QAMS sent no new goal since: there is nothing to navigate for */
    private nothingToNavigate: () => boolean = () => false,
  ) {
    this.rb.onControlTransaction((action) => {
      this.controlProcess(action);
    });

    this.rb.onResTransaction((action) => {
      this.resProcess(action);
    });




    this.mock();
  }

  private controlProcess(action: AllHandshake) {
    try {
      const { payload } = action;
      const { id, cmd_id, amrId } = payload;
      // a path / permission that was on its way while the mission was canceled: the AMR must not get it
      if (
        (cmd_id === CMD_ID.SHORTEST_PATH || cmd_id === CMD_ID.ALLOW_PATH || cmd_id === CMD_ID.REROUTE_PATH) &&
        this.nothingToNavigate()
      ) {
        infoLogger.info(`drop ${cmd_id}: the mission was canceled`, {
          title: "traffic",
          type: "canceled",
          status: { id },
        });
        return;
      }
      switch (cmd_id) {
        case CMD_ID.SHORTEST_PATH:
          const { shortestPath, rotateFlag } = payload;
          infoLogger.info("send shortest path", {
            title: "traffic",
            type: "shortest path [req]",
            status: { shortestPath, rotateFlag }
          });

          ROS.sendShortestPath(this.rb, {
            shortestPath,
            id,
            amrId
          });

          break;
        case CMD_ID.ALLOW_PATH:
          const { isAllow, locationId, lastArriveLoc, nextTargetLoc } = payload;
          ROS.sendIsAllowTarget(this.rb, { locationId, isAllow, amrId, id, lastArriveLoc, nextTargetLoc });
          break;
        case CMD_ID.REROUTE_PATH:
          infoLogger.info("send reroute path", {
            title: "traffic",
            type: "shortest path [req]",
            status: { reroutePath: payload.reroutePath, rotateFlag: payload.rotateFlag }
          });
          ROS.sendReroutePath(this.rb, { reroutePath: payload.reroutePath, id, amrId, asidePoint: payload.asidePoint });
          break;
        default:
          break;
      };
    } catch (err) {

    }
  }

  private resProcess(action: AllRes) {
    const { payload } = action;
    switch (payload.cmd_id) {
      case CMD_ID.READ_STATUS:
        // console.log(action, '@@@@')
        break;
      case CMD_ID.CARGO_VERITY:
        // console.log(action, '@@@@')
        break;
      default:
        break;
    }
  }



  private mock() {
    // interval(4000).subscribe(() => {
    //   this.emitArriveLoc({ locationId: "123", isArrive: true})
    // })
  }
}

export default MoveControl;