import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentPurgeLifecycle } from "../purge-lifecycle.js";
import { WorkspacePurgeBookkeeping } from "../purge-workspace.js";

const home = await mkdtemp(join(tmpdir(), "dsd-host-guard-cleanup-"));
process.env.DSH_HOME = home;
const host = await import(new URL("../index.js", import.meta.url).href);
const {
  installPurgeQueryGuard,
  installWorkspaceDeleteGuard,
  disposeHostPatchCleanups,
  addPurgedSessionForTest,
} = host.__test;
const logger = { info() {}, warn() {}, error() {} };

// Host-level guard installation must write through the Cordis proxy and unwind on dispose.
const originalDelete = async function () {};
const registry = {
  delete: originalDelete,
  list: () => [],
};
const records = [
  { header: { id: "kept-session" } },
  { header: { id: "purged-session" } },
];
const originalList = async () => records;
const queryTarget = { listSessions: originalList };
const ctx = {
  get(name) {
    if (name === "workspaceRegistry") return { [Symbol.for("cordis.original")]: registry };
    if (name === "sessionQuery") return { [Symbol.for("cordis.original")]: queryTarget, listSessions: () => "proxy" };
    return undefined;
  },
};
addPurgedSessionForTest("purged-session");
assert.equal(installWorkspaceDeleteGuard(ctx, logger), true);
assert.equal(installPurgeQueryGuard(ctx, logger), true);
const guardedDelete = registry.delete;
const guardedList = queryTarget.listSessions;
assert.notEqual(guardedDelete, originalDelete);
assert.notEqual(guardedList, originalList);
assert.deepEqual(await queryTarget.listSessions(), [{ header: { id: "kept-session" } }]);
// Re-install is a no-op and must not stack another wrapper.
assert.equal(installWorkspaceDeleteGuard(ctx, logger), true);
assert.equal(installPurgeQueryGuard(ctx, logger), true);
assert.equal(registry.delete, guardedDelete);
assert.equal(queryTarget.listSessions, guardedList);
disposeHostPatchCleanups(logger);
assert.equal(registry.delete, originalDelete, "workspace delete guard must be restored");
assert.equal(queryTarget.listSessions, originalList, "sessionQuery guard must be restored");
assert.equal(registry.__destroyerDeleteGuard, undefined);
assert.equal(registry.__destroyerUnguardedDelete, undefined);

// Agent lifecycle wrappers are restored on uninstall.
const originalCreate = async function () {};
const originalResume = async function () {};
const agents = { create: originalCreate, resume: originalResume, get: () => undefined };
const lifecycle = new AgentPurgeLifecycle({
  purgedIds: new Set(),
  isTrashPath: () => false,
});
assert.equal(lifecycle.install({
  agents,
  get: (name) => (name === "agents" ? agents : undefined),
  on: () => () => {},
}, logger), true);
assert.notEqual(agents.create, originalCreate);
assert.notEqual(agents.resume, originalResume);
lifecycle.uninstall();
assert.equal(agents.create, originalCreate);
assert.equal(agents.resume, originalResume);

// Workspace journal filters are restored on uninstall.
const oldUpdate = async function () {};
const oldPut = async function () {};
const oldGlobalSet = async function () {};
const table = { update: oldUpdate, put: oldPut, get: () => undefined, entries: () => [] };
const globalState = { set: oldGlobalSet };
const bookkeeping = new WorkspacePurgeBookkeeping({ purgedIds: new Set() });
const bookCtx = { get: (name) => (name === "workspaceRegistry" ? { table, global: globalState } : undefined) };
assert.equal(bookkeeping.prepare(bookCtx, logger).ok, true);
assert.notEqual(table.update, oldUpdate);
assert.notEqual(table.put, oldPut);
assert.notEqual(globalState.set, oldGlobalSet);
bookkeeping.uninstall();
assert.equal(table.update, oldUpdate);
assert.equal(table.put, oldPut);
assert.equal(globalState.set, oldGlobalSet);

console.log("test-host-guard-cleanup: host guards and filters are unwound on dispose");
