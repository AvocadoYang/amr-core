import { execFileSync } from "child_process";

/** 車上 amr-core 的版本 (git commit 編號, 有改沒 commit 的話後面加 -dirty); 讀不到回 "unknown" */
export const readVersion = () => {
  try {
    return execFileSync("git", ["describe", "--always", "--dirty"], { cwd: process.cwd(), timeout: 2000 })
      .toString()
      .trim();
  } catch {
    return "unknown";
  }
};

/**
 * 這個版本的 commit 時間 (unix 秒)。commit 編號比不出新舊, 交管用這個判斷「是不是比最低版本舊」;
 * 讀不到 (沒有 git) 回 null
 */
export const readVersionTime = (): number | null => {
  try {
    const out = execFileSync("git", ["log", "-1", "--format=%ct"], { cwd: process.cwd(), timeout: 2000 })
      .toString()
      .trim();
    const t = Number(out);
    return Number.isFinite(t) && t > 0 ? t : null;
  } catch {
    return null;
  }
};
