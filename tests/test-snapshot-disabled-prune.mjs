import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = await mkdtemp(join(tmpdir(), "dsd-snapshot-disabled-"));
const dshHome = join(home, "dsh-home");
const snapshotRoot = join(home, "snapshots-root");
process.env.DSH_HOME = dshHome;
const host = await import(new URL("../index.js", import.meta.url).href);
const { loadLocalConfig, performDailySnapshotUnlocked } = host.__test;
const logger = { info() {}, warn() {}, error() {} };

await mkdir(dshHome, { recursive: true });
await writeFile(join(dshHome, "destroyer.local.json"), `${JSON.stringify({
  backup: { snapshot: { enabled: false, root: snapshotRoot, keepCopies: 1 } },
})}\n`, "utf8");
assert.equal(await loadLocalConfig(logger), true);

for (const [name, at] of [
  ["20260101", "2026-01-01T08:00:00.000Z"],
  ["20260102", "2026-01-02T08:00:00.000Z"],
  ["20260103", "2026-01-03T08:00:00.000Z"],
]) {
  const dir = join(snapshotRoot, "daily", name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "manifest.json"), `${JSON.stringify({
    version: 4,
    name,
    at,
    verified: true,
    rehearsalOk: true,
    copyFailed: 0,
    sourcesMissing: [],
  })}\n`, "utf8");
}

const result = await performDailySnapshotUnlocked({}, logger);
assert.equal(result.skipped, "disabled");
assert.deepEqual((await readdir(join(snapshotRoot, "daily"))).sort(), ["20260103"]);

console.log("test-snapshot-disabled-prune: maintenance still prunes while daily snapshots are disabled");
