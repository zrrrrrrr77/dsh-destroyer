/** 永久删除的持久事务。日志原始字节在删目录前落盘，重启后仍可安全收尾。 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const transient = new Set(["EPERM", "EBUSY"]);
const STAGING_DIR = ".staging";
const RAW_FILE_RE = /^raw-\d{4}\.bin$/u;
const JOURNAL_TEMP_RE = /^journal\.json\..+\.tmp$/u;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function renameRetry(from, to) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      if (!transient.has(error?.code) || attempt >= 4) throw error;
      await wait(50 * (attempt + 1));
    }
  }
}

async function writeJson(file, data) {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    await renameRetry(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

function sameDirectory(left, right) {
  return String(left).replace(/[\\/]+$/, "").toLowerCase() === String(right).replace(/[\\/]+$/, "").toLowerCase();
}

function sameRaw(left, right) {
  return left.length === right.length && left.every((buffer, index) => buffer.equals(right[index]));
}

function validate(record) {
  if (record?.version !== 1 || typeof record.sessionId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._~-]{0,199}$/u.test(record.sessionId) ||
    typeof record.dir !== "string" || record.meta?.sessionId !== record.sessionId || !Array.isArray(record.rawFiles) ||
    !["prepared", "directory-removed"].includes(record.stage)) throw new Error("永久删除事务记录无效");
  return record;
}

export function purgeJournalPath(root, sessionId) {
  return join(root, sessionId);
}

/** 从一个实际目录读取 journal；expectedDirectory 是记录里应有的最终目录。 */
async function readJournalAt(directory, expectedDirectory, sessionId) {
  const record = validate(JSON.parse(await readFile(join(directory, "journal.json"), "utf8")));
  if (record.sessionId !== sessionId || record.directory !== expectedDirectory) {
    throw new Error("永久删除事务目录身份不一致");
  }
  const raw = [];
  for (const name of record.rawFiles) {
    if (!RAW_FILE_RE.test(name)) throw new Error("永久删除事务日志文件名无效");
    raw.push(await readFile(join(directory, name)));
  }
  return { ...record, raw };
}

export async function readPurgeJournal(root, sessionId) {
  const directory = purgeJournalPath(root, sessionId);
  return await readJournalAt(directory, directory, sessionId);
}

/**
 * 只清理由旧版 beginPurgeJournal 留下的“有 raw、无 journal”目录。
 * 任何未知文件都不删，交给人处理；这样既修复崩溃窗口，又不扩大删除面。
 */
async function removeOrphanRawDirectory(root, sessionId) {
  const directory = purgeJournalPath(root, sessionId);
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
  if (entries.some((entry) => entry.name === "journal.json")) {
    throw new Error("永久删除事务 journal 缺失但目录内仍有 journal.json，拒绝自动清理");
  }
  if (!entries.every((entry) => entry.isFile() && (RAW_FILE_RE.test(entry.name) || JOURNAL_TEMP_RE.test(entry.name)))) {
    throw new Error("永久删除事务目录缺少 journal 且包含未知文件，拒绝自动清理");
  }
  await rm(directory, { recursive: true, force: true });
  return true;
}

/** 已有记录只有在目录、回收身份和日志字节完全一致时才可续用，防止误删同 ID 新会话。 */
export async function beginPurgeJournal(root, { meta, dir, raw, withFolders }) {
  const sessionId = meta.sessionId;
  const directory = purgeJournalPath(root, sessionId);
  await mkdir(root, { recursive: true });
  let existing;
  try {
    existing = await readPurgeJournal(root, sessionId);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  if (existing !== undefined) {
    if (!sameDirectory(existing.dir, dir) || existing.meta.deletedAt !== meta.deletedAt ||
      existing.meta.expireAt !== meta.expireAt || !sameRaw(existing.raw, raw)) {
      const error = new Error("会话目录在永久删除中断后发生了变化；为避免误删同 ID 新会话，已停止自动删除并保留事务记录");
      error.code = "purge-target-changed";
      throw error;
    }
    return existing;
  }

  // 兼容 1.6.32 的崩溃窗口：raw 写完了但 journal 还没写。
  await removeOrphanRawDirectory(root, sessionId);

  // 先在同一卷的隐藏暂存目录完成完整事务，再原子 rename 到正式目录。
  // 这样任何中途崩溃都只会留下可忽略的 .staging，不会出现“正式目录里有 raw、没 journal”。
  const staging = join(root, STAGING_DIR, `${sessionId}.${randomUUID()}.tmp`);
  await mkdir(staging, { recursive: true });
  try {
    const rawFiles = [];
    for (let index = 0; index < raw.length; index += 1) {
      const name = `raw-${String(index).padStart(4, "0")}.bin`;
      await writeFile(join(staging, name), raw[index], { flag: "wx" });
      rawFiles.push(name);
    }
    const record = {
      version: 1,
      token: randomUUID(),
      createdAt: new Date().toISOString(),
      sessionId,
      meta,
      dir,
      withFolders: withFolders === true,
      rawFiles,
      stage: "prepared",
      directory,
    };
    await writeJson(join(staging, "journal.json"), record);
    // 回读暂存事务，确认崩溃恢复所依赖的副本完整可读后才发布到正式目录。
    const check = await readJournalAt(staging, directory, sessionId);
    if (!sameRaw(check.raw, raw)) throw new Error("永久删除前的事务日志回读不一致，未删除会话目录");
    await renameRetry(staging, directory);
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  const committed = await readPurgeJournal(root, sessionId);
  if (!sameRaw(committed.raw, raw)) throw new Error("永久删除前的事务日志回读不一致，未删除会话目录");
  return committed;
}

export async function markPurgeDirectoryRemoved(root, target) {
  const current = await readPurgeJournal(root, target.sessionId);
  if (current.token !== target.token) throw new Error("永久删除事务令牌已变化");
  const next = { ...current, raw: undefined, stage: "directory-removed", directoryRemovedAt: new Date().toISOString() };
  delete next.raw;
  await writeJson(join(current.directory, "journal.json"), next);
  return await readPurgeJournal(root, target.sessionId);
}

/**
 * 扫描待办事务。
 * - 跳过 .staging（未发布事务）；
 * - 无 journal 的 raw 孤儿目录尝试安全清理；
 * - 单条坏记录只报告，不再让整个启动恢复失败。
 */
export async function listPurgeJournals(root, onError) {
  const entries = await readdir(root, { withFileTypes: true }).catch((error) => {
    if (error?.code === "ENOENT") return [];
    throw error;
  });
  const result = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === STAGING_DIR || entry.name.startsWith(".")) continue;
    try {
      result.push(await readPurgeJournal(root, entry.name));
    } catch (error) {
      if (error?.code === "ENOENT") {
        try {
          if (await removeOrphanRawDirectory(root, entry.name)) {
            onError?.({ sessionId: entry.name, code: "orphan-removed", message: "已清理无 journal 的 raw 事务目录" });
            continue;
          }
        } catch (cleanupError) {
          onError?.({ sessionId: entry.name, code: "orphan-cleanup-failed", message: cleanupError.message });
          continue;
        }
      }
      onError?.({ sessionId: entry.name, code: error?.code ?? "invalid-journal", message: error.message });
    }
  }
  return result.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}

export async function finishPurgeJournal(target) {
  await rm(target.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  try {
    await readFile(join(target.directory, "journal.json"), "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  throw new Error("永久删除事务记录仍无法移除，已保留待办供下次启动复核");
}
