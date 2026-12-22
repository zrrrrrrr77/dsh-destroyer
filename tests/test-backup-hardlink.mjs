import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = await mkdtemp(join(tmpdir(), "dsd-backup-hardlink-"));
process.env.DSH_HOME = join(home, "dsh-home");
const host = await import(new URL("../index.js", import.meta.url).href);
const { mirrorTree, mirrorFilesOnly, hardlinkIdenticalBackupFiles } = host.__test;
const logger = { info() {}, warn() {}, error() {} };
const statBlock = async (path) => {
  const value = await stat(path, { bigint: true });
  return `${value.dev}:${value.ino}`;
};
const emptyStats = () => ({ files: 0, linkEligible: 0, linked: 0, copied: 0, failed: 0, bytes: 0 });

try {
  // Same content with different mtimes must still reuse the previous snapshot's inode.
  // Same size with equal mtimes but different content must be copied, not linked.
  const src = join(home, "src");
  const prev = join(home, "prev");
  const dst = join(home, "dst");
  await mkdir(src, { recursive: true });
  await mkdir(prev, { recursive: true });
  await writeFile(join(src, "same.txt"), "same-content\n", "utf8");
  await writeFile(join(prev, "same.txt"), "same-content\n", "utf8");
  await writeFile(join(src, "changed.txt"), "NEW!", "utf8");
  await writeFile(join(prev, "changed.txt"), "OLD!", "utf8");
  await writeFile(join(src, "new.txt"), "new", "utf8");
  const older = new Date("2000-01-01T00:00:00.000Z");
  const newer = new Date("2026-12-17T00:00:00.000Z");
  await utimes(join(src, "same.txt"), newer, newer);
  await utimes(join(prev, "same.txt"), older, older);
  await utimes(join(src, "changed.txt"), older, older);
  await utimes(join(prev, "changed.txt"), older, older);

  const treeStats = emptyStats();
  await mirrorTree(src, dst, prev, treeStats, true);
  assert.equal(treeStats.files, 3);
  assert.equal(treeStats.linkEligible, 3);
  assert.equal(treeStats.linked, 1, "only the content-identical file may be linked");
  assert.equal(treeStats.copied, 2);
  assert.equal(treeStats.failed, 0);
  assert.equal(await statBlock(join(dst, "same.txt")), await statBlock(join(prev, "same.txt")));
  assert.notEqual(await statBlock(join(dst, "same.txt")), await statBlock(join(src, "same.txt")));
  assert.notEqual(await statBlock(join(dst, "changed.txt")), await statBlock(join(prev, "changed.txt")));
  assert.equal(await readFile(join(dst, "changed.txt"), "utf8"), "NEW!");
  assert.equal(await readFile(join(dst, "new.txt"), "utf8"), "new");

  // Mutating the live source in place must not alter either snapshot copy.
  await writeFile(join(src, "same.txt"), "live source changed\n", "utf8");
  assert.equal(await readFile(join(prev, "same.txt"), "utf8"), "same-content\n");
  assert.equal(await readFile(join(dst, "same.txt"), "utf8"), "same-content\n");

  // Top-level JSON-only sources (registry) use the same content check.
  const jsonSrc = join(home, "json-src");
  const jsonPrev = join(home, "json-prev");
  const jsonDst = join(home, "json-dst");
  await mkdir(jsonSrc, { recursive: true });
  await mkdir(jsonPrev, { recursive: true });
  await writeFile(join(jsonSrc, "same.json"), "{\"same\":true}\n", "utf8");
  await writeFile(join(jsonPrev, "same.json"), "{\"same\":true}\n", "utf8");
  await writeFile(join(jsonSrc, "changed.json"), "{\"v\":2}\n", "utf8");
  await writeFile(join(jsonPrev, "changed.json"), "{\"v\":1}\n", "utf8");
  await writeFile(join(jsonSrc, "ignored.txt"), "same.json\n", "utf8");
  const jsonStats = emptyStats();
  await mirrorFilesOnly(jsonSrc, jsonDst, jsonPrev, jsonStats, true);
  assert.equal(jsonStats.files, 2);
  assert.equal(jsonStats.linkEligible, 2);
  assert.equal(jsonStats.linked, 1);
  assert.equal(jsonStats.copied, 1);
  assert.equal(await statBlock(join(jsonDst, "same.json")), await statBlock(join(jsonPrev, "same.json")));
  assert.notEqual(await statBlock(join(jsonDst, "changed.json")), await statBlock(join(jsonPrev, "changed.json")));
  assert.equal(await readFile(join(jsonDst, "changed.json"), "utf8"), "{\"v\":2}\n");

  // Operation backups may reuse identical payload files from the previous backup of
  // the same session, but management files are never replaced with links.
  const opPrev = join(home, "op-prev");
  const opTarget = join(home, "op-target");
  await mkdir(opPrev, { recursive: true });
  await mkdir(opTarget, { recursive: true });
  await writeFile(join(opPrev, "same.dat"), "same backup bytes", "utf8");
  await writeFile(join(opTarget, "same.dat"), "same backup bytes", "utf8");
  await chmod(join(opTarget, "same.dat"), 0o444);
  assert.equal(((await stat(join(opTarget, "same.dat"))).mode & 0o200) === 0, true, "the copied target should start read-only");
  await writeFile(join(opPrev, "different.dat"), "old backup bytes", "utf8");
  await writeFile(join(opTarget, "different.dat"), "new backup bytes", "utf8");
  await writeFile(join(opPrev, "manifest.json"), "{\"old\":true}\n", "utf8");
  await writeFile(join(opTarget, "manifest.json"), "{\"new\":true}\n", "utf8");
  await writeFile(join(opTarget, ".incomplete"), "pending\n", "utf8");
  const manifestBefore = await statBlock(join(opTarget, "manifest.json"));
  const op = await hardlinkIdenticalBackupFiles(opTarget, opPrev, logger);
  assert.equal(op.linked, 1);
  assert.equal(op.failed, 0);
  assert.equal(await statBlock(join(opTarget, "same.dat")), await statBlock(join(opPrev, "same.dat")));
  assert.notEqual(await statBlock(join(opTarget, "different.dat")), await statBlock(join(opPrev, "different.dat")));
  assert.equal(await statBlock(join(opTarget, "manifest.json")), manifestBefore);
  assert.equal(await readFile(join(opTarget, "same.dat"), "utf8"), "same backup bytes");
} finally {
  await rm(home, { recursive: true, force: true });
}

console.log("test-backup-hardlink: SHA-256-verified reuse, source isolation, and operation-backup links passed");
