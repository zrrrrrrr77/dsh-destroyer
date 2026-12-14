import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = await mkdtemp(join(tmpdir(), "dsd-move-retry-"));
process.env.DSH_HOME = join(home, "dsh-home");
const host = await import(new URL("../index.js", import.meta.url).href);
const moveDirectory = host.__test.moveDirectoryWithFallback;
const logger = { info() {}, warn() {}, error() {} };
const exists = (path) => stat(path).then(() => true).catch(() => false);

async function source(name) {
  const dir = join(home, name);
  await mkdir(join(dir, "nested"), { recursive: true });
  await writeFile(join(dir, "session.jsonl"), "log", "utf8");
  await writeFile(join(dir, "nested", "x.bin"), Buffer.from([1, 2, 3]));
  return dir;
}

// 同盘 rename：第一次 EPERM，第二次成功。
const sameFrom = await source("same-from");
const sameTo = join(home, "same-to");
let sameAttempts = 0;
const sameResult = await moveDirectory(sameFrom, sameTo, logger, {
  rename: async (from, to) => {
    if (from === sameFrom && to === sameTo && sameAttempts++ === 0) {
      const error = new Error("simulated EPERM");
      error.code = "EPERM";
      throw error;
    }
    return rename(from, to);
  },
});
assert.equal(sameResult.method, "rename");
assert.equal(sameAttempts, 2);
assert.equal(await exists(sameFrom), false);
assert.equal(await readFile(join(sameTo, "session.jsonl"), "utf8"), "log");

// 跨盘提交：stage -> to 第一次 EPERM 但未落盘，下一次重试成功。
const crossFrom = await source("cross-from");
const crossTo = join(home, "cross-to");
let commitAttempts = 0;
const crossResult = await moveDirectory(crossFrom, crossTo, logger, {
  rename: async (from, to) => {
    if (from === crossFrom && to === crossTo) {
      const error = new Error("simulated EXDEV");
      error.code = "EXDEV";
      throw error;
    }
    if (from.includes(".dsd-stage-") && to === crossTo) {
      if (++commitAttempts === 1) {
        const error = new Error("simulated EPERM");
        error.code = "EPERM";
        throw error;
      }
    }
    return rename(from, to);
  },
});
assert.equal(crossResult.ok, true);
assert.equal(commitAttempts, 2);
assert.equal(await exists(crossFrom), false);
assert.equal(await readFile(join(crossTo, "session.jsonl"), "utf8"), "log");
assert.deepEqual((await readdir(home)).filter((name) => name.includes(".dsd-")), [], "retry must clean transaction artifacts");

// 迟报错误但已经落盘：必须保留源退休副本/目标/恢复记录，交给启动恢复，不得静默成功。
const lateFrom = await source("late-from");
const lateTo = join(home, "late-to");
await assert.rejects(
  () => moveDirectory(lateFrom, lateTo, logger, {
    rename: async (from, to) => {
      if (from === lateFrom && to === lateTo) {
        const error = new Error("simulated EXDEV");
        error.code = "EXDEV";
        throw error;
      }
      if (from.includes(".dsd-stage-") && to === lateTo) {
        await rename(from, to);
        const error = new Error("simulated late EPERM after commit");
        error.code = "EPERM";
        throw error;
      }
      return rename(from, to);
    },
  }),
  /跨盘提交结果不确定/u,
);
assert.equal(await exists(lateTo), true);
const lateReceipts = (await readdir(home)).filter((name) => name.startsWith(".late-from.dsd-transfer-"));
assert.equal(lateReceipts.length, 1, "late commit must retain its transfer receipt");
const lateState = JSON.parse(await readFile(join(home, lateReceipts[0]), "utf8"));
assert.equal(await exists(lateState.retired), true, "late commit must retain the retired source");
await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
console.log("test-move-retry: EPERM retry and late-commit transaction preservation passed");
