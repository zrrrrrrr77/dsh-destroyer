import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const home = await mkdtemp(join(tmpdir(), "dsd-restore-standalone-"));
process.env.DSH_HOME = home;
const root = join(home, "ops");
const daily = join(home, "daily");
const host = await import(new URL("../index.js", import.meta.url).href);
const logger = { info() {}, warn() {}, error() {} };
const ctx = {
  webServer: { register() {} },
  sessions: { get: () => undefined },
  get: () => undefined,
  loader: { entries: () => [] },
  logger: () => logger,
  effect() {},
  on() {},
};
host.apply(ctx, { backup: { root, snapshot: { root: daily } } });
await host.__test.ensureRestoreGuide(logger);
for (const base of [root, daily]) {
  for (const name of ["RESTORE.md", "restore.mjs", "session-folders.js"]) {
    assert.equal(await stat(join(base, name)).then((info) => info.isFile()).catch(() => false), true, `${base}/${name} missing`);
  }
  // 独立目录里重新 import 会执行 ES 模块依赖解析，但不会触发 restore 主流程。
  await import(`${pathToFileURL(join(base, "restore.mjs")).href}?standalone=${encodeURIComponent(base)}`);
}
assert.match(await readFile(join(root, "RESTORE.md"), "utf8"), /session-folders\.js/u);
await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
console.log("test-restore-standalone: guide, restore.mjs and session-folders.js copied and importable");
