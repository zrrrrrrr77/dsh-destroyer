import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";

const home = await mkdtemp(join(tmpdir(), "dsd-log-selection-"));
process.env.DSH_HOME = join(home, "dsh-home");
const host = await import(new URL("../index.js", import.meta.url).href);
const { readHeaderFromDir, rewriteHeaderCwd, readFirstFrame } = host.__test;
const { scanZstdFrameRanges: scanFrames } = await import(new URL("../ignored-turns.js", import.meta.url).href);
const logger = { info() {}, warn() {}, error() {} };

function frame(value) {
  return zstdCompressSync(Buffer.from(`${JSON.stringify(value)}\n`, "utf8"));
}

// 多代日志并存：必须读/改最高版本（宿主真正读取的那份），旧代保持原样。
const multi = join(home, "multi");
await mkdir(multi, { recursive: true });
const oldHeader = { type: "session", cwd: "C:\\old-v3", id: "s1" };
const currentHeader = { type: "session", cwd: "C:\\old-v4", id: "s1" };
const oldFile = join(multi, "session.v3.jsonl.zst");
const currentFile = join(multi, "session.v4.jsonl.zst");
const oldBytes = Buffer.concat([frame(oldHeader), frame({ type: "event", seq: 1 })]);
const currentFirst = frame(currentHeader);
const currentSecond = frame({ type: "event", seq: 2 });
await writeFile(oldFile, oldBytes);
await writeFile(currentFile, Buffer.concat([currentFirst, currentSecond]));

assert.equal((await readHeaderFromDir(multi)).cwd, "C:\\old-v4");
await rewriteHeaderCwd(multi, "C:\\moved-v4", logger);
assert.equal((await readHeaderFromDir(multi)).cwd, "C:\\moved-v4");
assert.deepEqual(await readFile(oldFile), oldBytes, "older generation must stay untouched");
const afterMulti = await readFile(currentFile);
const afterFrames = scanFrames(afterMulti);
assert.equal(afterFrames.length, 2);
assert.deepEqual(afterMulti.subarray(afterFrames[0].end), currentSecond, "later zstd frames must be byte-identical");
assert.deepEqual(await readFile(`${currentFile}.bak`), Buffer.concat([currentFirst, currentSecond]));

// compression: none 的普通 JSONL：必须能移动修改头，且只改第一行。
const plainDir = join(home, "plain");
await mkdir(plainDir, { recursive: true });
const plainHeader = { type: "session", cwd: "C:\\plain-old", id: "s2" };
const secondLine = JSON.stringify({ type: "event", seq: 9, data: { text: "keep me" } });
const plainFile = join(plainDir, "session.v4.jsonl");
const plainBefore = `${JSON.stringify(plainHeader)}\n${secondLine}\n`;
await writeFile(plainFile, plainBefore, "utf8");
await rewriteHeaderCwd(plainDir, "C:\\plain-new", logger);
const expectedHeader = { ...plainHeader, cwd: "C:\\plain-new" };
assert.equal(await readFile(plainFile, "utf8"), `${JSON.stringify(expectedHeader)}\n${secondLine}\n`);
assert.equal(await readFile(`${plainFile}.bak`, "utf8"), plainBefore);
assert.equal((await readHeaderFromDir(plainDir)).cwd, "C:\\plain-new");
const first = await readFirstFrame(plainFile);
assert.equal(first.compressed, false);
assert.equal(first.firstEnd, 0);

console.log("test-session-log-selection: current generation and uncompressed JSONL handled");
