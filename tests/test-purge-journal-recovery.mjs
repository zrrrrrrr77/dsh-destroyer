import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beginPurgeJournal, listPurgeJournals, readPurgeJournal } from "../purge-journal.js";

const root = await mkdtemp(join(tmpdir(), "dsd-purge-journal-"));
const meta = { sessionId: "orphan-session", deletedAt: 123, expireAt: 456 };
const sessionDir = join(root, "session-dir");

try {
  // 1. 旧版崩溃现场：正式目录只有 raw-0000.bin，没有 journal.json。
  await mkdir(sessionDir, { recursive: true });
  await mkdir(join(root, meta.sessionId), { recursive: true });
  await writeFile(join(root, meta.sessionId, "raw-0000.bin"), "old-partial", "utf8");
  await writeFile(join(root, meta.sessionId, "journal.json.1234.leftover.tmp"), "{ partial", "utf8");

  const journal = await beginPurgeJournal(root, {
    meta,
    dir: sessionDir,
    raw: [Buffer.from("new-raw")],
    withFolders: true,
  });
  assert.equal(journal.stage, "prepared");
  assert.equal(await readFile(join(root, meta.sessionId, "raw-0000.bin"), "utf8"), "new-raw");

  // 2. 同一事务重入必须复用 token，不重写、不报错。
  const again = await beginPurgeJournal(root, {
    meta,
    dir: sessionDir,
    raw: [Buffer.from("new-raw")],
    withFolders: true,
  });
  assert.equal(again.token, journal.token);

  // 3. 未发布的 .staging 目录不能被当成待办事务。
  await mkdir(join(root, ".staging", "crashed.tmp"), { recursive: true });
  await writeFile(join(root, ".staging", "crashed.tmp", "raw-0000.bin"), "stage-only", "utf8");

  await mkdir(join(root, "bad-journal"), { recursive: true });
  await writeFile(join(root, "bad-journal", "journal.json"), "{ not json", "utf8");

  const problems = [];
  const listed = await listPurgeJournals(root, (problem) => problems.push(problem));
  assert.equal(listed.length, 1);
  assert.equal(listed[0].sessionId, meta.sessionId);
  assert.equal(listed[0].token, journal.token);
  assert.ok(problems.some((item) => item.sessionId === "bad-journal"), "坏 journal 必须单独报告");

  // 4. 无 journal 的 raw 孤儿目录应在扫描时被清掉，但不影响其他事务。
  await mkdir(join(root, "orphan-scan"), { recursive: true });
  await writeFile(join(root, "orphan-scan", "raw-0001.bin"), "orphan", "utf8");
  const afterOrphan = await listPurgeJournals(root, (problem) => problems.push(problem));
  assert.equal(afterOrphan.length, 1);
  await assert.rejects(stat(join(root, "orphan-scan")), (error) => error?.code === "ENOENT");
  assert.ok(problems.some((item) => item.sessionId === "orphan-scan" && item.code === "orphan-removed"));

  const reread = await readPurgeJournal(root, meta.sessionId);
  assert.equal(reread.token, journal.token);
  console.log("test-purge-journal-recovery: all assertions passed（孤儿 raw、重入、staging 跳过、坏记录隔离）");
} finally {
  await rm(root, { recursive: true, force: true });
}
