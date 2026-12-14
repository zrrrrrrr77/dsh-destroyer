import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = await mkdtemp(join(tmpdir(), "dsd-workspace-delete-guard-"));
process.env.DSH_HOME = home;
const host = await import(new URL("../index.js", import.meta.url).href);
const { installWorkspaceDeleteGuard, disposeHostPatchCleanups } = host.__test;
const logger = { info() {}, warn() {}, error() {} };

// 侧栏视图和原始登记表不一致：原始表还留着旧会话 id，但工作区服务的
// 过滤视图里已经是空的。删除守卫必须以过滤视图为准，否则空工作区会删不掉。
const rawTable = new Map([
  ["stale-workspace", {
    id: "stale-workspace",
    title: "空工作区",
    path: String.raw`C:\__dsd_delete_guard_test__\stale`,
    sessionIds: ["stale-session"],
  }],
  ["real-workspace", {
    id: "real-workspace",
    title: "有会话",
    path: String.raw`C:\__dsd_delete_guard_test__\real`,
    sessionIds: ["real-session"],
  }],
]);
const visible = [
  {
    id: "stale-workspace",
    title: "空工作区",
    path: String.raw`C:\__dsd_delete_guard_test__\stale`,
    sessionIds: [],
    getSessionHeaders: () => [],
  },
  {
    id: "hidden-workspace",
    title: "只有隐藏会话",
    path: String.raw`C:\__dsd_delete_guard_test__\hidden`,
    sessionIds: ["archived-session", "subagent-session", "side-session"],
    getSessionHeaders: () => [
      { id: "archived-session" },
      { id: "subagent-session", origin: "subagent" },
      { id: "side-session", origin: "side" },
    ],
  },
  {
    id: "blank-workspace",
    title: "空白会话",
    path: String.raw`C:\__dsd_delete_guard_test__\blank`,
    sessionIds: ["blank-session"],
    getSessionHeaders: () => [{ id: "blank-session" }],
  },
  {
    id: "missing-summary-workspace",
    title: "缺失摘要",
    path: String.raw`C:\__dsd_delete_guard_test__\missing`,
    sessionIds: ["missing-session"],
    getSessionHeaders: () => [{ id: "missing-session" }],
  },
  {
    id: "real-workspace",
    title: "有会话",
    path: String.raw`C:\__dsd_delete_guard_test__\real`,
    sessionIds: ["real-session"],
    getSessionHeaders: () => [{ id: "real-session" }],
  },
];
const deleted = [];
const registry = {
  table: { get: (id) => rawTable.get(id) },
  get: (id) => visible.find((item) => item.id === id),
  list: () => visible,
  archivedSessionIds: ["archived-session"],
  delete: async (id) => {
    deleted.push(id);
    return true;
  },
};
const sessionController = {
  list: async () => ({
    items: [
      { sessionId: "archived-session", blank: false },
      { sessionId: "subagent-session", origin: "subagent", blank: false },
      { sessionId: "side-session", origin: "side", blank: false },
      { sessionId: "blank-session", blank: true },
      { sessionId: "real-session", blank: false },
    ],
  }),
};
const ctx = {
  get(name) {
    if (name === "workspaceRegistry") return registry;
    if (name === "sessionController") return sessionController;
    return undefined;
  },
};

assert.equal(installWorkspaceDeleteGuard(ctx, logger), true);
await registry.delete("stale-workspace");
await registry.delete("hidden-workspace");
await registry.delete("blank-workspace");
await registry.delete("missing-summary-workspace");
assert.deepEqual(deleted, ["stale-workspace", "hidden-workspace", "blank-workspace", "missing-summary-workspace"]);
await assert.rejects(
  () => registry.delete("real-workspace"),
  (error) => error instanceof Error && error.message.includes("「有会话」里还有 1 条会话"),
);
assert.deepEqual(deleted, ["stale-workspace", "hidden-workspace", "blank-workspace", "missing-summary-workspace"]);
disposeHostPatchCleanups(logger);

console.log("test-workspace-delete-guard: stale raw, hidden types, blank and missing-summary sessions do not block deletion");
