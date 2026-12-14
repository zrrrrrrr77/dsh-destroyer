import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = await mkdtemp(join(tmpdir(), "dsd-parent-session-"));
process.env.DSH_HOME = home;
const host = await import(new URL("../index.js", import.meta.url).href);
const { sessionNeighbors, descendantIds } = host.__test;

const ctx = {
  get(name) {
    if (name !== "sessionPersistence") return undefined;
    return {
      async list() {
        return [
          { header: { id: "root" } },
          { header: { id: "child-current", parentSession: "root" } },
          { header: { id: "child-legacy", parentSessionId: "root" } },
          { header: { id: "grandchild", parentSession: "child-current" } },
          { header: { id: "unrelated" } },
        ];
      },
    };
  },
};
const logger = { info() {}, warn() {}, error() {} };

assert.deepEqual((await sessionNeighbors(ctx, "root")).children.sort(), ["child-current", "child-legacy"]);
assert.equal((await sessionNeighbors(ctx, "child-current")).parentId, "root");
assert.equal((await sessionNeighbors(ctx, "child-legacy")).parentId, "root");
assert.deepEqual([...(await descendantIds(ctx, "root", logger))].sort(), ["child-current", "child-legacy", "grandchild"]);

console.log("test-parent-session: current parentSession and legacy parentSessionId both resolved");
