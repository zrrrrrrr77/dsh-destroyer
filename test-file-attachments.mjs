import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = await mkdtemp(join(tmpdir(), "dsd-file-attachments-"));
const dshHome = join(home, "dsh-home");
process.env.DSH_HOME = dshHome;
const host = await import(new URL("../index.js", import.meta.url).href);
const {
  copySessionAttachments,
  referencedSessionAttachmentBytes,
  removeAttachmentObjects,
  attachmentObjectPath,
  attachmentFileObjectPath,
  attachmentFileAliasDir,
  collectAttachmentShas,
} = host.__test;
const logger = { info() {}, warn() {}, error() {} };
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const exists = (path) => stat(path).then(() => true).catch(() => false);

const imageData = Buffer.from("same-audit-image-bytes");
const fileData = Buffer.from("same-audit-file-attachment-bytes");
const imageSha = sha256(imageData);
const fileSha = sha256(fileData);

const sessionDir = join(home, "session");
await mkdir(sessionDir, { recursive: true });
await writeFile(join(sessionDir, "session.v4.jsonl"), `${JSON.stringify({
  type: "event",
  data: {
    content: [
      { type: "image", attachment: { attachmentId: `sha256:${imageSha}` } },
      { type: "file", attachment: { attachmentId: `sha256:${fileSha}`, name: "report.txt" } },
    ],
  },
})}\n`, "utf8");

await mkdir(join(dshHome, "attachments", "v1", "objects", imageSha.slice(0, 2)), { recursive: true });
await writeFile(attachmentObjectPath(imageSha), imageData);
await mkdir(join(dshHome, "attachments", "v1", "file-objects", fileSha.slice(0, 2)), { recursive: true });
await writeFile(attachmentFileObjectPath(fileSha), fileData);
await mkdir(attachmentFileAliasDir(fileSha), { recursive: true });
await writeFile(join(attachmentFileAliasDir(fileSha), "report.txt"), fileData);

assert.equal((await collectAttachmentShas(await readFile(join(sessionDir, "session.v4.jsonl"), "utf8"))).size, 2);
assert.equal(await referencedSessionAttachmentBytes(sessionDir), imageData.length + fileData.length * 2);

const backupDir = join(home, "backup");
const copied = await copySessionAttachments(sessionDir, backupDir, logger);
assert.deepEqual(copied.missing, []);
assert.deepEqual(copied.failed, []);
assert.equal(copied.copied.length, 2);
assert.deepEqual(await readFile(join(backupDir, "attachments", "v1", "objects", imageSha.slice(0, 2), imageSha)), imageData);
assert.deepEqual(await readFile(join(backupDir, "attachments", "v1", "file-objects", fileSha.slice(0, 2), fileSha)), fileData);
assert.deepEqual(await readFile(join(backupDir, "attachments", "v1", "files", fileSha.slice(0, 2), fileSha, "report.txt")), fileData);

assert.equal(await removeAttachmentObjects(fileSha), 2, "canonical object and alias directory are both removed");
assert.equal(await exists(attachmentFileAliasDir(fileSha)), false);
assert.equal(await exists(attachmentFileObjectPath(fileSha)), false);
assert.equal(await exists(attachmentObjectPath(imageSha)), true, "other attachment kind stays until its own cleanup");
assert.equal(await removeAttachmentObjects(imageSha), 1);
assert.equal(await exists(attachmentObjectPath(imageSha)), false);

console.log("test-file-attachments: file objects, aliases, size accounting, and cleanup passed");
