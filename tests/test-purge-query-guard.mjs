import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = await mkdtemp(join(tmpdir(), "dsd-purge-query-guard-"));
process.env.DSH_HOME = home;
const host = await import(new URL("../index.js", import.meta.url).href);
const { installPurgeQueryGuard, addPurgedSessionForTest } = host.__test;
const logger = { info() {}, warn() {}, error() {} };

const records = [
  { header: { id: "kept-session" } },
  { header: { id: "purged-session" } },
];
addPurgedSessionForTest("purged-session");
const target = {
  async listSessions() {
    return records;
  },
};
const serviceProxy = {
  [Symbol.for("cordis.original")]: target,
  // 真实 Cordis 读取方法会返回新代理；安装时绝不能拿它做身份比较。
  listSessions: function () {
    return Promise.resolve(records);
  },
};
const ctx = { get: (name) => (name === "sessionQuery" ? serviceProxy : undefined) };

assert.equal(installPurgeQueryGuard(ctx, logger), true);
const wrapped = target.listSessions;
assert.deepEqual(await target.listSessions(), [{ header: { id: "kept-session" } }]);
assert.equal(installPurgeQueryGuard(ctx, logger), true, "second install is recognized through the raw service identity");
assert.equal(target.listSessions, wrapped, "guard must not stack wrappers");

console.log("test-purge-query-guard: real service target patched without proxy identity failure");
