import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

let registration;
let opened = null;
const orderWrites = [];
const fetchPaths = [];

const sessionList = {
  ids: ["restored", "existing"],
  byId: {
    restored: { id: "restored", title: "Restored", updatedAt: 2 },
    existing: { id: "existing", title: "Existing", updatedAt: 1 },
  },
};
const workspaceState = {
  items: [{ workspaceId: "destination", title: "Destination", sessionIds: ["restored", "existing"] }],
  pinnedSessionIds: [],
  archivedSessionIds: [],
};
const orderState = {
  orderBy: "manual",
  sessionOrderByAccount: {
    destination: ["restored", "existing"],
    __flat_session_order__: ["restored", "existing"],
  },
};
const viewActions = {
  setOrderBy(mode, orders) {
    orderState.orderBy = mode;
    if (orders !== undefined) orderState.sessionOrderByAccount = orders;
  },
  pinSessionOrder(sessionId, accountKeys) {
    orderWrites.push({ sessionId, accountKeys });
    for (const key of accountKeys) {
      const current = Array.isArray(orderState.sessionOrderByAccount[key]) ? orderState.sessionOrderByAccount[key] : [];
      orderState.sessionOrderByAccount[key] = [sessionId, ...current.filter((id) => id !== sessionId)];
    }
  },
};
const view = {
  actions: viewActions,
  getSnapshot: () => orderState,
};
const sessions = {
  list: { getSnapshot: () => sessionList },
  refresh: async () => {},
};
const workspaces = {
  list: { getSnapshot: () => workspaceState },
  refresh: async () => {},
};
const ui = {
  sessions,
  workspaces,
  view,
  openSession: async (sessionId) => {
    opened = sessionId;
    return true;
  },
};
const ctx = { sessions, workspaces, uiWorkspace: ui };

const sandbox = {
  window: {
    __DSH_DESTROYER_TEST__: true,
    __ModuleLoader__: {
      load(value) {
        registration = value;
      },
    },
  },
  console,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  fetch: async (path) => {
    fetchPaths.push(path);
    if (path === "/api/destroyer/restore") {
      return {
        status: 200,
        async json() {
          return {
            ok: true,
            sessionId: "restored",
            workspaceId: "destination",
            workspaceTitle: "Destination",
            workspacePath: "C:\\work",
            restored: ["restored"],
            children: [],
            pending: [],
            failures: [],
            needsRestart: false,
          };
        },
      };
    }
    if (path === "/api/destroyer/trash") {
      return { status: 200, async json() { return { ok: true, items: [] }; } };
    }
    return { status: 200, async json() { return { ok: true, notice: null }; } };
  },
};
vm.runInNewContext(
  readFileSync(new URL("../client.js", import.meta.url), "utf8"),
  sandbox,
  { filename: "client.js" },
);

const plugin = registration.factory(() => ({}));
assert.ok(plugin.test && typeof plugin.test.restoreFromTrash === "function");
plugin.test.setClientContext(ctx);
await plugin.test.restoreFromTrash("restored", "Restored");

assert.equal(opened, "restored", "the restored session should still open");
assert.ok(fetchPaths.includes("/api/destroyer/restore"));
assert.equal(orderWrites.length, 1, "restore must use the same front-placement write as move");
assert.deepEqual(Array.from(orderWrites[0].accountKeys), ["destination", "__flat_session_order__"]);
assert.equal(orderState.orderBy, "manual");
assert.equal(orderState.sessionOrderByAccount.destination[0], "restored");
assert.equal(orderState.sessionOrderByAccount.__flat_session_order__[0], "restored");

console.log("test-restore-order: restored sessions are fronted through the same order API as moves");
