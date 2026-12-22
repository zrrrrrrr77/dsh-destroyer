import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkspacePurgeBookkeeping } from "../purge-workspace.js";

const dshHome = await mkdtemp(join(tmpdir(), "dsd-workspace-membership-"));
process.env.DSH_HOME = dshHome;
await writeFile(join(dshHome, "destroyer.local.json"), `${JSON.stringify({
  trash: { root: join(dshHome, "trash-workspace") },
})}\n`, "utf8");
const host = await import(new URL("../index.js", import.meta.url).href);
const {
  detachFromOtherWorkspaces,
  installDeferredMembershipIndexGuard,
  placeSessionFirstInWorkspaceById,
  rememberDeferredWorkspace,
  forgetDeferredWorkspace,
  deferredWorkspacePaths,
  reconcileTrashMembershipAtStartup,
  projectKey,
  trashWorkspacePath,
  disposeHostPatchCleanups,
} = host.__test;
const logger = { info() {}, warn() {}, error() {} };

// Only workspaces whose durable/public account contains the target may be
// detached or refreshed. Refreshing every workspace makes the host prune
// unrelated active sessions whose deferred header index is temporarily stale.
const rows = new Map([
  ["visible", { path: "C:\\ws\\visible", sessionIds: ["target", "keep"] }],
  ["hidden-raw", { path: "C:\\ws\\hidden", sessionIds: ["target", "hidden-keep"] }],
  ["unrelated", { path: "C:\\ws\\unrelated", sessionIds: ["unrelated-session"] }],
]);
const calls = { detach: [], refresh: [] };
const table = {
  entries: () => [...rows.entries()],
  get: (id) => rows.get(id),
  update: async (id, fn) => {
    const next = fn(rows.get(id));
    rows.set(id, next);
    return next;
  },
};
const workspace = (id, visibleIds) => ({
  id,
  title: id,
  path: rows.get(id).path,
  sessionIds: visibleIds,
  async detachSession(sessionId) {
    calls.detach.push([id, sessionId]);
    if (!this.sessionIds.includes(sessionId)) return;
    this.sessionIds = this.sessionIds.filter((item) => item !== sessionId);
    rows.set(id, { ...rows.get(id), sessionIds: rows.get(id).sessionIds.filter((item) => item !== sessionId) });
  },
  async setTitle() {
    calls.refresh.push(id);
  },
});
const visible = workspace("visible", ["target", "keep"]);
const hiddenRaw = workspace("hidden-raw", []);
const unrelated = workspace("unrelated", ["unrelated-session"]);
const registry = {
  list: () => [visible, hiddenRaw, unrelated],
  table,
};
const ctx = { get: (name) => (name === "workspaceRegistry" ? registry : undefined) };

await detachFromOtherWorkspaces(ctx, "target", "trash", logger);
assert.equal(visible.sessionIds.includes("target"), false);
assert.equal(rows.get("visible").sessionIds.includes("target"), false);
assert.equal(rows.get("hidden-raw").sessionIds.includes("target"), false);
assert.equal(unrelated.sessionIds.includes("unrelated-session"), true);
assert.equal(calls.refresh.includes("unrelated"), false, "unrelated workspace must not be refreshed");
assert.equal(calls.detach.some(([id]) => id === "unrelated"), false, "unrelated workspace must not be detached");
assert.equal(calls.refresh.includes("visible"), true);
assert.equal(calls.refresh.includes("hidden-raw"), true);

// Restore ordering uses the same workspace-account primitive as a normal move.
const ordered = {
  id: "destination",
  sessionIds: ["existing", "restored"],
  async insertSessionBefore(sessionId, beforeSessionId) {
    const without = this.sessionIds.filter((id) => id !== sessionId);
    const at = beforeSessionId === undefined ? without.length : without.indexOf(beforeSessionId);
    this.sessionIds = [...without.slice(0, at), sessionId, ...without.slice(at)];
  },
};
const orderRegistry = { list: () => [ordered] };
const orderResult = await placeSessionFirstInWorkspaceById(
  { get: (name) => (name === "workspaceRegistry" ? orderRegistry : undefined) },
  "destination",
  "restored",
  logger,
);
assert.equal(orderResult.ok, true);
assert.deepEqual(ordered.sessionIds, ["restored", "existing"]);

// A deferred active-session membership must survive a host header reindex.
const indexRegistry = {
  sessionPaths: new Map([["deferred", "C:\\old"]]),
  missingSessionPaths: new Set(["deferred"]),
  invalidSessionPaths: new Map([["deferred", "stale"]]),
  async indexHeaders(headers) {
    for (const header of headers) this.sessionPaths.set(header.id, header.cwd);
  },
};
const indexRegistryCtx = {
  get: (name) => (name === "workspaceRegistry" ? indexRegistry : undefined),
};
assert.equal(installDeferredMembershipIndexGuard(indexRegistryCtx, logger), true);
rememberDeferredWorkspace("deferred", "C:\\new");
await indexRegistry.indexHeaders([{ id: "deferred", cwd: "C:\\old" }]);
assert.equal(indexRegistry.sessionPaths.get("deferred"), "C:\\new");
assert.equal(indexRegistry.missingSessionPaths.has("deferred"), false);
assert.equal(indexRegistry.invalidSessionPaths.has("deferred"), false);
forgetDeferredWorkspace("deferred");
await indexRegistry.indexHeaders([{ id: "deferred", cwd: "C:\\old" }]);
assert.equal(indexRegistry.sessionPaths.get("deferred"), "C:\\old");

// Permanent-delete bookkeeping must also leave unrelated workspaces alone.
const purgeRows = new Map([
  ["purge-target", { path: "C:\\ws\\target", sessionIds: ["target", "keep"] }],
  ["purge-unrelated", { path: "C:\\ws\\other", sessionIds: ["other"] }],
]);
const purgeRefreshes = [];
const purgeTable = {
  get: (id) => purgeRows.get(id),
  entries: () => [...purgeRows.entries()],
  update: async (id, fn) => {
    const next = fn(purgeRows.get(id));
    purgeRows.set(id, next);
    return next;
  },
};
const purgeWorkspace = (id, sessionIds) => ({
  id,
  title: id,
  sessionIds,
  async detachSession(sessionId) {
    this.sessionIds = this.sessionIds.filter((item) => item !== sessionId);
    purgeRows.set(id, { ...purgeRows.get(id), sessionIds: purgeRows.get(id).sessionIds.filter((item) => item !== sessionId) });
  },
  async setTitle() {
    purgeRefreshes.push(id);
  },
});
const purgeTarget = purgeWorkspace("purge-target", ["target", "keep"]);
const purgeUnrelated = purgeWorkspace("purge-unrelated", ["other"]);
const purgeRegistry = {
  list: () => [purgeTarget, purgeUnrelated],
  table: purgeTable,
  headers: new Map(),
  sessionPaths: new Map(),
  invalidSessionPaths: new Map(),
  missingSessionPaths: new Set(),
  async unarchiveSession() {},
  async unpinSession() {},
};
const purgeBookkeeping = new WorkspacePurgeBookkeeping({ purgedIds: new Set(["target"]) });
const purgeResult = await purgeBookkeeping.detach(
  { get: (name) => (name === "workspaceRegistry" ? purgeRegistry : undefined) },
  "target",
  logger,
);
assert.equal(purgeResult.ok, true);
assert.equal(purgeTarget.sessionIds.includes("target"), false);
assert.equal(purgeUnrelated.sessionIds.includes("other"), true);
assert.equal(purgeRefreshes.includes("purge-target"), true);
assert.equal(purgeRefreshes.includes("purge-unrelated"), false);
purgeBookkeeping.uninstall();

// A session trashed while active and still live across a restart is attached by
// the startup reconciler while its file/header remain in the old directory. That
// path must also register the deferred membership; otherwise the next host header
// reindex prunes the Session out of the recycle-bin workspace again.
const originalCwd = "C:\\dsd-original-workspace";
const trashPath = trashWorkspacePath();
const originalId = "startup-original";
const trashId = "startup-trash";
const sessionId = "session-11111111-2222-4333-8444-555555555555";
const sessionDir = join(dshHome, "sessions", projectKey(originalCwd), sessionId);
await mkdir(sessionDir, { recursive: true });
await writeFile(join(sessionDir, "session.v4.jsonl"), `${JSON.stringify({
  type: "session",
  id: sessionId,
  cwd: originalCwd,
  title: "startup trash regression",
})}\n`, "utf8");
const now = Date.now();
await writeFile(join(sessionDir, ".trash.json"), `${JSON.stringify({
  version: 2,
  sessionId,
  title: "startup trash regression",
  deletedAt: now,
  expireAt: now + 7 * 24 * 60 * 60 * 1000,
  originalCwd,
  originalDir: sessionDir,
  workspaceId: originalId,
  workspacePath: originalCwd,
  workspaceIndex: 0,
  childIds: [],
})}\n`, "utf8");
await mkdir(join(dshHome, "storages"), { recursive: true });
await writeFile(join(dshHome, "storages", "workspace.json"), `${JSON.stringify({
  unit: {},
  global: {},
  tables: {
    workspaces: {
      [originalId]: { id: originalId, path: originalCwd, title: "Original", sessionIds: [] },
      [trashId]: { id: trashId, path: trashPath, title: "回收站", sessionIds: [sessionId] },
    },
  },
})}\n`, "utf8");
const startupRows = new Map([
  [originalId, { path: originalCwd, title: "Original", sessionIds: [] }],
  [trashId, { path: trashPath, title: "回收站", sessionIds: [sessionId] }],
]);
const startupSessionPaths = new Map();
const startupEntities = new Map();
for (const workspaceId of [originalId, trashId]) {
  startupEntities.set(workspaceId, {
    id: workspaceId,
    get title() { return startupRows.get(workspaceId).title; },
    get path() { return startupRows.get(workspaceId).path; },
    get sessionIds() {
      const raw = startupRows.get(workspaceId).sessionIds;
      // Like the real WorkspaceEntity: candidateMatches filters by sessionPaths.
      return startupSessionPaths.get(sessionId) === this.path ? raw : raw.filter((id) => id !== sessionId);
    },
    async attachSession() {
      // Simulate the host's stale header index rejecting the public attach.
    },
    async detachSession(id) {
      startupRows.get(workspaceId).sessionIds = startupRows.get(workspaceId).sessionIds.filter((item) => item !== id);
    },
    async setTitle() {},
  });
}
const startupTable = {
  entries: () => [...startupRows.entries()],
  get: (id) => startupRows.get(id),
  update: async (id, fn) => {
    const next = fn(startupRows.get(id));
    if (next !== undefined && next !== null) startupRows.set(id, next);
    return next;
  },
};
const startupRegistry = {
  list: () => [...startupEntities.values()],
  table: startupTable,
  entities: startupEntities,
  sessionPaths: startupSessionPaths,
  missingSessionPaths: new Set(),
  invalidSessionPaths: new Map(),
  async indexHeaders(headers) {
    for (const header of headers) startupSessionPaths.set(header.id, header.cwd);
  },
  async unarchiveSession() {},
  async unpinSession() {},
};
const startupCtx = { get: (name) => (name === "workspaceRegistry" ? startupRegistry : undefined) };
await reconcileTrashMembershipAtStartup(startupCtx, logger);
assert.equal(deferredWorkspacePaths().get(sessionId), trashPath, "startup reconcile must register the deferred trash membership");
assert.equal(startupEntities.get(trashId).sessionIds.includes(sessionId), true);
await startupRegistry.indexHeaders([{ id: sessionId, cwd: originalCwd }]);
assert.equal(startupSessionPaths.get(sessionId), trashPath, "host header reindex must not prune a startup-reconciled active trash session");
assert.equal(startupEntities.get(trashId).sessionIds.includes(sessionId), true);
forgetDeferredWorkspace(sessionId);

disposeHostPatchCleanups(logger);
console.log("test-workspace-membership: affected-only detach/purge, restore-front order, startup deferred trash and index guard passed");
