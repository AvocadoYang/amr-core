/** 取消後等車放掉 (yarn test): 不連 ROS / RabbitMQ, 用假的時間和車端狀態。 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import { GoalRelease, HOLD_MAX_MS } from "../src/service/goalRelease";

function setup(opts: { status?: boolean } = {}) {
  let now = 1000;
  const car = { held: [] as string[], hasMission: null as boolean | null, status: opts.status ?? true };
  const released: (number | undefined)[] = [];
  const sent: string[] = [];
  const r = new GoalRelease({
    now: () => now,
    heldGoalIds: () => (car.status ? car.held : null),
    hasMission: () => car.hasMission,
    onReleased: (seq) => released.push(seq),
    log: () => undefined,
  });
  const run = (ms: number) => {
    for (let t = 0; t < ms; t += 100) {
      now += 100;
      r.tick();
    }
  };
  const write = (id: string) => r.write(id, () => sent.push(id));
  return { r, car, released, sent, run, write };
}

test("沒取消過: 新任務馬上送給車", () => {
  const h = setup();
  h.write("A");
  assert.deepEqual(h.sent, ["A"]);
});

test("07:33:33 現場: 充電取消後 124 ms 就來的枒杈, 等車放掉充電才送", () => {
  const h = setup();
  h.r.cancel(["charge"], 1);
  h.run(100);
  h.write("fork"); // 車還沒開始跑充電
  h.car.held = ["charge"]; // 取消後車才開始跑
  h.run(300);
  assert.deepEqual(h.sent, []);
  assert.equal(h.r.isRecentlyCanceled("charge"), true); // 這時的 feedback 不能再送取消
  h.r.goalEnded("charge");
  h.car.held = [];
  h.run(300);
  assert.deepEqual(h.sent, []); // 結果剛到, 車還在收尾
  h.run(500);
  assert.deepEqual(h.sent, ["fork"]);
  assert.deepEqual(h.released, [1]);
});

test("取消後車一直還在跑: 不報放掉, 扣住的最多等 HOLD_MAX_MS", () => {
  const h = setup();
  h.car.held = ["move"];
  h.r.cancel(["move"], 7);
  h.write("fork");
  h.run(HOLD_MAX_MS - 200);
  assert.deepEqual(h.sent, []);
  h.run(400);
  assert.deepEqual(h.sent, ["fork"]);
  assert.deepEqual(h.released, []);
});

test("扣住時又被取消: 扣住的丟掉, 不會送給車", () => {
  const h = setup();
  h.car.held = ["move"];
  h.r.cancel(["move"], 1);
  h.write("fork");
  h.r.dropHeldBack("WRITE_CANCEL");
  h.r.cancel([], 2);
  h.r.goalEnded("move");
  h.car.held = [];
  h.run(3000);
  assert.deepEqual(h.sent, []);
  assert.deepEqual(h.released, [2]); // 只回報最後那筆取消
});

test("車從來沒收到那個 goal: 不會一直等", () => {
  const h = setup();
  h.r.cancel(["ghost"], 3);
  h.run(1000);
  assert.deepEqual(h.released, []);
  h.run(1500);
  assert.deepEqual(h.released, [3]);
});

test("沒有 action status 的車: 等結果; 沒結果要 has_mission=false 才算放掉", () => {
  const h = setup({ status: false });
  h.car.hasMission = true;
  h.r.cancel(["move"], 4);
  h.run(8000);
  assert.deepEqual(h.released, []);
  h.r.goalEnded("move");
  h.run(700);
  assert.deepEqual(h.released, [4]);
});

test("ROS 斷線 (什麼都不知道): 不報放掉", () => {
  const h = setup({ status: false });
  h.car.hasMission = null;
  h.r.cancel(["move"], 5);
  h.run(8000);
  assert.deepEqual(h.released, []);
});

test("取消後到下一個任務之前, 不導航", () => {
  const h = setup();
  assert.equal(h.r.isIdleAfterCancel(), false);
  h.r.cancel(["move"], 1);
  h.r.markIdleAfterCancel();
  assert.equal(h.r.isIdleAfterCancel(), true);
  h.write("fork");
  assert.equal(h.r.isIdleAfterCancel(), false);
});
