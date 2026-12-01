import { test } from "node:test";
import assert from "node:assert/strict";
import { readVersionTime } from "../src/service/version";

test("readVersionTime 讀到這個 repo 最新 commit 的時間", () => {
  const t = readVersionTime();
  assert.ok(t !== null, "git 讀得到時要有時間");
  // 在合理範圍內 (2020 之後、不超過現在一天)
  assert.ok(t > 1577836800 && t < Date.now() / 1000 + 86400);
});
