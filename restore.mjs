#!/usr/bin/env node
/**
 * 从「按操作备份」整体恢复一个会话。先完全退出 DSH。
 *   node restore.mjs "D:\备份\ops\20261129-143012-session-xxxx"
 *   node restore.mjs "..." --dry-run
 *   node restore.mjs "..." --no-workspace
 *
 * 会话、独立文件夹、附件和账本共用持久事务记录。可捕获异常会回滚本次写入；
 * 进程崩溃后再次执行同一命令会续跑并清理自己的暂存，绝不覆盖同名不同内容。
 */
import { createReadStream } from "node:fs";
import { copyFile, cp, link, mkdir, open, readFile, readdir, rename, rm, stat, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { homedir, hostname } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import {
  availableSessionFolderDestination,
  claimSessionFolderReservation,
  redirectSessionFolderCwd,
  releaseSessionFolderReservation,
  reserveSessionFolderDestination,
} from "./session-folders.js";

const SESSION_OWNER = ".dsd-restore-incomplete";
const FOLDER_OWNER = ".dsd-restore-owner";
const LOCK_LEGACY_STALE_MS = 24 * 60 * 60 * 1000;
const logFor = (dryRun) => (message) => console.log((dryRun ? "[dry-run] " : "") + message);

async function exists(path) {
  try { await stat(path); return true; }
  catch (error) { if (error?.code === "ENOENT") return false; throw error; }
}
function samePath(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const normalize = (value) => resolve(value).replace(/[\\/]+$/, "").toLowerCase();
  return normalize(left) === normalize(right);
}
function inside(root, path) {
  const rel = relative(resolve(root), resolve(path));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}
function processIsAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === "EPERM"; }
}

export async function digestTree(root, { excludeRoot = new Set() } = {}) {
  const result = { files: 0, bytes: 0 };
  async function walk(dir, isRoot = false) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (isRoot && excludeRoot.has(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) {
        const info = await stat(path);
        result.files += 1;
        result.bytes += info.size;
        if (!Number.isSafeInteger(result.bytes)) throw new Error(`目录字节数超出安全范围：${root}`);
      } else throw new Error(`备份含不支持的符号链接或特殊文件：${path}`);
    }
  }
  await walk(root, true);
  return result;
}
async function writeFileSafe(path, content, options = undefined) {
  const { writeFile } = await import("node:fs/promises");
  await writeFile(path, content, options);
}
async function atomicWrite(path, content, renameImpl = rename) {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFileSafe(temporary, content);
    await renameWithRetry(temporary, path, { renameImpl });
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}
async function listFiles(root) {
  const files = [];
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) files.push(path);
      else throw new Error(`备份含不支持的符号链接或特殊文件：${path}`);
    }
  }
  if (await exists(root)) await walk(root);
  return files;
}
async function sha256(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) hash.update(chunk);
  return hash.digest("hex");
}
const RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY"]);

/**
 * Windows 安全软件/索引器会瞬时占用目标，rename 会短暂返回 EPERM/EBUSY。
 * 只对这两个可恢复错误做有界、递增间隔重试；其它错误立即失败。
 */
export async function renameWithRetry(source, destination, { attempts = 5, baseDelayMs = 50, renameImpl = rename } = {}) {
  const maxAttempts = Number.isSafeInteger(attempts) && attempts > 0 ? attempts : 5;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      return await renameImpl(source, destination);
    } catch (error) {
      if (!RENAME_RETRY_CODES.has(error?.code) || attempt === maxAttempts - 1) throw error;
      await new Promise((resolve) => setTimeout(resolve, Math.min(1000, baseDelayMs * (2 ** attempt))));
    }
  }
}
/** 备份正文指纹：相对路径 + 大小 + SHA-256 的稳定清单，不只信任 manifest。 */
export async function backupInventoryDigest(root) {
  const entries = [];
  for (const file of await listFiles(root)) {
    const info = await stat(file);
    if (!info.isFile()) throw new Error(`备份含非普通文件，无法建立事务指纹：${file}`);
    entries.push({
      path: relative(root, file).replace(/\\/g, "/"),
      size: info.size,
      sha256: await sha256(file),
    });
  }
  entries.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  const hash = createHash("sha256");
  for (const entry of entries) hash.update(`${entry.path}\0${entry.size}\0${entry.sha256}\n`);
  return hash.digest("hex");
}
export async function sameFileContent(source, destination) {
  const [left, right] = await Promise.all([stat(source), stat(destination)]);
  if (!left.isFile() || !right.isFile()) throw new Error("附件比对只支持普通文件");
  if (left.size !== right.size) return false;
  if (left.size === 0) return true;
  const [leftHash, rightHash] = await Promise.all([sha256(source), sha256(destination)]);
  return leftHash === rightHash;
}

/** 同目录临时文件完整校验后用硬链接原子发布；目标已存在时 link 失败，绝不覆盖。 */
async function publishFileAtomic(source, destination, transactionId, hooks = {}, kind = "attachment") {
  const temporary = `${destination}.dsd-restore-${transactionId}.tmp`;
  if (await exists(destination)) {
    if (!(await sameFileContent(source, destination))) throw new Error(`目标已存在但内容不同，拒绝覆盖：${destination}`);
    await rm(temporary, { force: true });
    return { created: false, destination };
  }
  await mkdir(dirname(destination), { recursive: true });
  await rm(temporary, { force: true });
  const openImpl = hooks.open ?? open;
  const pipelineImpl = hooks.pipeline ?? pipeline;
  let output;
  try {
    output = await openImpl(temporary, "wx");
    const stream = output.createWriteStream({ autoClose: false });
    try {
      await pipelineImpl(createReadStream(source, { highWaterMark: 1024 * 1024 }), stream);
    } finally {
      // Node 24 在 autoClose:false 的流尚未 destroy 时，FileHandle.close() 会永久等待。
      stream.destroy();
      await output.close();
    }
    if (!(await sameFileContent(source, temporary))) throw new Error(`临时文件校验失败：${temporary}`);
    await hooks.onPhase?.(`${kind}:staged`, { source, destination, temporary });
    try {
      await link(temporary, destination);
    } catch (error) {
      if (error?.code !== "EEXIST" || !(await exists(destination)) || !(await sameFileContent(source, destination))) throw error;
    }
    await unlink(temporary);
    hooks.onCreated?.(destination);
    return { created: true, destination };
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

/** 保留旧导出，但内部同样改为临时文件＋原子无覆盖发布。 */
export async function copyAttachmentExclusive(source, destination, hooks = {}) {
  return publishFileAtomic(source, destination, hooks.transactionId ?? `standalone-${randomUUID()}`, hooks, "attachment");
}

function restoreTransactionPaths(home, sessionId) {
  const key = createHash("sha256").update(sessionId).digest("hex");
  const directory = join(home, "destroyer", "restore-transactions");
  return { directory, journal: join(directory, `${key}.json`), lock: join(directory, `${key}.lock`) };
}
async function readRestoreTransaction(path) {
  let parsed;
  try { parsed = JSON.parse(await readFile(path, "utf8")); }
  catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw new Error(`恢复事务记录不可读：${path}（${error.message}）`);
  }
  if (parsed?.version !== 1 || typeof parsed.id !== "string" || parsed.id === "") throw new Error(`恢复事务记录格式无效：${path}`);
  return parsed;
}
async function saveRestoreTransaction(paths, transaction) {
  await mkdir(paths.directory, { recursive: true });
  await atomicWrite(paths.journal, `${JSON.stringify({ ...transaction, updatedAt: new Date().toISOString() }, null, 2)}\n`);
}
async function acquireRestoreLock(path) {
  await mkdir(dirname(path), { recursive: true });
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const record = { version: 1, token: randomUUID(), pid: process.pid, hostname: hostname(), createdAt: new Date().toISOString() };
    const temporary = `${path}.${record.token}.tmp`;
    await writeFileSafe(temporary, JSON.stringify(record), "utf8");
    try {
      await link(temporary, path);
      return {
        release: async () => {
          let current;
          try { current = JSON.parse(await readFile(path, "utf8")); }
          catch (error) { if (error?.code === "ENOENT") return; throw error; }
          if (current?.token !== record.token) return;
          await unlink(path);
        },
      };
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      let current;
      try { current = JSON.parse(await readFile(path, "utf8")); } catch { current = undefined; }
      let stale = false;
      if (current?.version === 1 && Number.isSafeInteger(current.pid) && typeof current.hostname === "string") {
        if (current.hostname !== hostname()) throw new Error("另一台主机留有恢复锁，未自动接管；请确认没有恢复进程后手工处理");
        stale = !processIsAlive(current.pid);
      } else {
        const info = await stat(path);
        stale = Date.now() - info.mtimeMs >= LOCK_LEGACY_STALE_MS;
      }
      if (!stale) throw new Error("同一备份已有恢复进程在运行，或恢复锁尚不能证明失效；未修改文件");
      let latest;
      try { latest = JSON.parse(await readFile(path, "utf8")); } catch { latest = undefined; }
      if (current?.token !== undefined && latest?.token !== current.token) continue;
      await unlink(path);
    } finally {
      await rm(temporary, { force: true }).catch(() => {});
    }
  }
  throw new Error("恢复锁反复竞争，未修改文件；请稍后重试");
}
function validateTransaction(transaction, root, sessionId, originalDir, manifestDigest, backupDigest) {
  if (transaction === undefined) return;
  if (
    !samePath(transaction.backupRoot, root) ||
    transaction.sessionId !== sessionId ||
    !samePath(transaction.originalDir, originalDir) ||
    (typeof transaction.manifestDigest === "string" && transaction.manifestDigest !== manifestDigest) ||
    (typeof transaction.backupDigest === "string" && transaction.backupDigest !== backupDigest)
  ) {
    throw new Error("已有恢复事务属于另一备份、另一目标或备份正文已变化，拒绝混用；请先完成或手工核对原事务");
  }
}
async function readOwner(path) {
  try { return JSON.parse(await readFile(path, "utf8")); }
  catch (error) { if (error?.code === "ENOENT") return undefined; throw new Error(`恢复归属标记不可读：${path}（${error.message}）`); }
}
async function removeOwnedMarker(path, transactionId) {
  const owner = await readOwner(path);
  if (owner === undefined) return;
  if (owner.transactionId !== transactionId) throw new Error(`拒绝清理其它事务的标记：${path}`);
  await unlink(path);
}
async function sessionPlans(root, originalDir) {
  const excluded = new Set(["manifest.json", "attachments", "changes.json", ".trash.json", ".move.json", ".incomplete", "session-folder"]);
  const files = [];
  const directories = [];
  async function walk(source, destination) {
    for (const entry of await readdir(source, { withFileTypes: true })) {
      if (source === root && excluded.has(entry.name)) continue;
      const from = join(source, entry.name);
      const to = join(destination, entry.name);
      if (entry.isDirectory()) { directories.push(to); await walk(from, to); }
      else if (entry.isFile()) files.push({ source: from, destination: to });
      else throw new Error(`会话备份含不支持的符号链接或特殊文件：${from}`);
    }
  }
  await walk(root, originalDir);
  return { files, directories };
}

function restoredFolderWorkspace(manifest, trashMeta, folderRecord) {
  if (trashMeta === undefined) return folderRecord.workspacePath;
  if (typeof trashMeta.workspacePath === "string" && isAbsolute(trashMeta.workspacePath)) return trashMeta.workspacePath;
  if (typeof manifest.workspacePath === "string" && isAbsolute(manifest.workspacePath)) return manifest.workspacePath;
  if (typeof trashMeta.originalCwd === "string" && isAbsolute(trashMeta.originalCwd) && inside(folderRecord.workspacePath, trashMeta.originalCwd)) return folderRecord.workspacePath;
  return trashMeta.originalCwd;
}

export async function restoreBackup(args = process.argv.slice(2), hooks = {}) {
  const flags = new Set(args.filter((arg) => arg.startsWith("--")));
  const backupDir = args.find((arg) => !arg.startsWith("--"));
  const dryRun = flags.has("--dry-run");
  const skipWorkspace = flags.has("--no-workspace");
  const adoptLegacyTransaction = flags.has("--adopt-legacy-transaction");
  if (!backupDir) throw new Error("用法: node restore.mjs <备份目录> [--dry-run] [--no-workspace] [--adopt-legacy-transaction]");
  const home = process.env.DSH_HOME || join(homedir(), ".dsh");
  const log = logFor(dryRun);
  const cpImpl = hooks.cp ?? cp;
  const copyFileImpl = hooks.copyFile ?? copyFile;
  const root = resolve(backupDir);
  const manifestPath = join(root, "manifest.json");
  if (!(await exists(manifestPath))) throw new Error(`找不到 ${manifestPath}，确认这是按操作备份（ops 下的目录）`);
  const manifestDigest = createHash("sha256").update(await readFile(manifestPath)).digest("hex");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  if (manifest.incomplete === true || await exists(join(root, ".incomplete"))) throw new Error("这份备份带 .incomplete 标记：跑到一半被打断，不可用。请换一份。");
  if (manifest.verified !== true || (manifest.attachments?.failed?.length ?? 0) > 0) throw new Error("这份备份没有通过完整校验，或存在附件复制失败；默认拒绝恢复。");
  const sessionId = manifest.sessionId;
  const backupSourceDir = manifest.originalDir;
  if (typeof sessionId !== "string" || sessionId === "" || typeof backupSourceDir !== "string" || !isAbsolute(backupSourceDir)) throw new Error("manifest.json 里缺少合法的 sessionId / originalDir，无法恢复");
  let trashMeta;
  const sidecarPath = join(root, ".trash.json");
  if (await exists(sidecarPath)) {
    trashMeta = JSON.parse(await readFile(sidecarPath, "utf8"));
    if (trashMeta === null || typeof trashMeta !== "object" || Array.isArray(trashMeta)) throw new Error("备份里的 .trash.json 不是合法对象，拒绝猜测恢复位置");
    if (trashMeta.sessionId !== sessionId) throw new Error("备份里的 .trash.json 与 manifest 的 sessionId 不一致，拒绝恢复");
    if (typeof trashMeta.originalDir !== "string" || !isAbsolute(trashMeta.originalDir)) throw new Error("回收站副本缺少合法的原始会话目录 originalDir，拒绝恢复");
  }
  const originalDir = trashMeta?.originalDir ?? backupSourceDir;
  if (!isAbsolute(originalDir)) throw new Error("恢复目的地不是绝对路径，拒绝恢复");
  const originalRelative = relative(root, originalDir);
  if (originalRelative === "" || (!originalRelative.startsWith("..") && !isAbsolute(originalRelative))) throw new Error("恢复目的地不能是备份目录本身或其任意子目录");
  if (trashMeta !== undefined && !samePath(backupSourceDir, originalDir) && await exists(backupSourceDir)) throw new Error(`真正的回收站源目录仍然存在：${backupSourceDir}\n请优先在 DSH 插件里点「从回收站恢复」。`);
  const paths = restoreTransactionPaths(home, sessionId);
  let transaction = await readRestoreTransaction(paths.journal);
  const backupDigest = await backupInventoryDigest(root);
  validateTransaction(transaction, root, sessionId, originalDir, manifestDigest, backupDigest);
  if (transaction !== undefined && typeof transaction.backupDigest !== "string" && adoptLegacyTransaction !== true) {
    throw new Error(
      "发现旧版中断事务，但它没有备份正文指纹，无法证明当前备份与事务创建时是同一份内容。\n" +
      "为避免新旧文件混合恢复，已暂停且没有写入任何文件。\n" +
      "请先确认这份备份完整可信；确认后加 --adopt-legacy-transaction 再运行一次。",
    );
  }
  if (transaction === undefined && await exists(originalDir)) throw new Error(`目标目录已存在，为避免覆盖已退出：${originalDir}\n如果确认要覆盖，先手工把旧目录挪走再重跑。`);
  log(`会话: ${sessionId}${manifest.title ? `（${manifest.title}）` : ""}`);
  log(`恢复到: ${originalDir}`);
  if (transaction !== undefined) log(`发现中断事务 ${transaction.id}：将校验已发布内容并续跑，不覆盖冲突文件`);

  const folderBackup = join(root, "session-folder");
  const folderRecord = manifest.sessionFolder;
  const folderBackupExists = await exists(folderBackup);
  let folderTarget;
  let folderWorkspace;
  let folderMarker;
  let folderPayloadStats;
  let folderReservation;
  if (!folderBackupExists && folderRecord !== undefined) throw new Error("manifest 登记了独立会话文件夹，但备份缺少 session-folder 目录，拒绝静默漏恢复");
  if (folderBackupExists) {
    if (manifest.sessionFolderVerified !== true || folderRecord === null || typeof folderRecord !== "object" || typeof folderRecord.relativePath !== "string" || folderRecord.relativePath === "" || !isAbsolute(folderRecord.path)) throw new Error("备份含独立会话文件夹，但 sessionFolder 映射或校验标记不完整");
    if (typeof folderRecord.workspacePath !== "string" || !isAbsolute(folderRecord.workspacePath)) throw new Error("独立会话文件夹缺少合法的 workspacePath");
    if (!Number.isSafeInteger(folderRecord.bytes) || folderRecord.bytes < 0 || (folderRecord.files !== undefined && (!Number.isSafeInteger(folderRecord.files) || folderRecord.files < 0))) throw new Error("独立会话文件夹缺少可靠的文件数/字节校验值");
    const folderDigest = await digestTree(folderBackup);
    if (folderDigest.bytes !== folderRecord.bytes || (folderRecord.files !== undefined && folderDigest.files !== folderRecord.files)) throw new Error("独立会话文件夹二次校验失败");
    // 归属标记恢复时会合法改写路径和格式化，不能拿改写后的标记与备份原字节数比较。
    folderPayloadStats = await digestTree(folderBackup, { excludeRoot: new Set([".dsh-session.json"]) });
    folderWorkspace = restoredFolderWorkspace(manifest, trashMeta, folderRecord);
    if (typeof folderWorkspace !== "string" || !isAbsolute(folderWorkspace)) throw new Error("无法确定独立会话文件夹恢复所属的工作区");
    folderTarget = resolve(folderWorkspace, folderRecord.relativePath);
    const rel = relative(folderWorkspace, folderTarget);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel) || folderRecord.relativePath.includes("\0")) throw new Error("独立会话文件夹的恢复路径越出原工作区");
    const folderRelativeToBackup = relative(root, folderTarget);
    if (folderRelativeToBackup === "" || (!folderRelativeToBackup.startsWith("..") && !isAbsolute(folderRelativeToBackup))) throw new Error("独立会话文件夹不能恢复到备份目录内部");
    try { folderMarker = JSON.parse(await readFile(join(folderBackup, ".dsh-session.json"), "utf8")); }
    catch (error) { throw new Error(`独立会话文件夹归属标记不可读：${error.message}`); }
    if (folderMarker?.sessionId !== sessionId) throw new Error("独立会话文件夹归属与 sessionId 不一致，拒绝恢复");
  }
  if (manifest.sessionFolderSkipped !== undefined) console.warn(`此备份明确未包含独立会话文件夹（${manifest.sessionFolderSkipped.reason ?? "unknown"}）；只恢复会话和附件。`);

  const attachmentRoot = join(root, "attachments");
  const attachmentDestination = join(home, "attachments");
  const attachmentPlans = [];
  for (const source of await listFiles(attachmentRoot)) {
    const destination = join(attachmentDestination, relative(attachmentRoot, source));
    if (await exists(destination)) {
      if (!(await sameFileContent(source, destination))) throw new Error(`附件目标已存在但内容不同，未修改任何文件：${destination}`);
      attachmentPlans.push({ source, destination, copy: false });
    } else attachmentPlans.push({ source, destination, copy: true });
  }

  const registryPath = join(home, "storages", "workspace.json");
  let registryOriginal;
  let registryNext;
  let registryTargetId;
  if (!skipWorkspace && await exists(registryPath)) {
    registryOriginal = await readFile(registryPath);
    const data = JSON.parse(registryOriginal.toString("utf8"));
    const table = data?.tables?.workspaces;
    if (table === null || typeof table !== "object" || Array.isArray(table)) throw new Error("workspace.json 的 tables.workspaces 不是合法对象，未修改任何文件");
    const workspaceId = trashMeta?.workspaceId ?? manifest.workspaceId;
    const workspacePath = trashMeta?.workspacePath ?? trashMeta?.originalCwd ?? manifest.workspacePath ?? manifest.originalCwd;
    let targetId = workspaceId;
    if (!targetId || table[targetId] === undefined) {
      const wanted = typeof workspacePath === "string" ? workspacePath : "";
      targetId = Object.keys(table).find((key) => samePath(table[key]?.path, wanted));
    }
    const targetFound = typeof targetId === "string" && table[targetId] !== undefined;
    const workspaces = targetFound ? Object.fromEntries(Object.entries(table).map(([id, workspace]) => {
      const ids = Array.isArray(workspace?.sessionIds) ? workspace.sessionIds.filter((item) => item !== sessionId) : [];
      return [id, { ...workspace, sessionIds: id === targetId ? [sessionId, ...ids] : ids }];
    })) : table;
    if (targetFound) {
      registryTargetId = targetId;
      workspaces[targetId] = { ...workspaces[targetId], updatedAt: new Date().toISOString() };
      log(`从其它工作区摘除，并挂回 ${workspaces[targetId].title ?? targetId}`);
    } else console.warn("找不到对应的原工作区：保留账本里的原有归属，只恢复文件并清除归档隐藏。");
    const global = data.global !== null && typeof data.global === "object" && !Array.isArray(data.global) ? data.global : {};
    const archived = Array.isArray(global.archivedSessionIds) ? global.archivedSessionIds.filter((id) => id !== sessionId) : [];
    registryNext = { ...data, global: { ...global, archivedSessionIds: archived }, tables: { ...data.tables, workspaces } };
  } else if (!skipWorkspace) console.warn(`找不到 ${registryPath}，跳过账本修改`);

  if (folderTarget !== undefined) {
    if (transaction?.folderTarget !== undefined) {
      folderTarget = transaction.folderTarget;
      const rel = relative(folderWorkspace, folderTarget);
      if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) throw new Error("事务里的独立文件夹目标越出工作区");
    } else if (dryRun) folderTarget = await availableSessionFolderDestination({ relativePath: folderRecord.relativePath }, folderWorkspace, { reclaim: false, preview: true });
    log(`独立会话文件夹恢复到: ${folderTarget}`);
  }
  const plans = await sessionPlans(root, originalDir);
  if (dryRun) {
    log(`附件：复用 ${attachmentPlans.filter((item) => !item.copy).length} 个，新增 ${attachmentPlans.filter((item) => item.copy).length} 个`);
    log("预检完成，未写入、删除或回收任何文件和锁。实际执行时可从事务断点续跑。");
    return { ok: true, dryRun: true };
  }

  let restoreLock;
  let sessionCreated = false;
  let folderStage;
  let folderStageAttempted = false;
  let folderCommitted = false;
  let folderCommittedThisRun = false;
  let registryWritten = false;
  let registryBackup;
  let resumed = transaction !== undefined;
  let committed = false;
  const copiedAttachments = [];
  try {
    restoreLock = await acquireRestoreLock(paths.lock);
    transaction = await readRestoreTransaction(paths.journal);
    validateTransaction(transaction, root, sessionId, originalDir, manifestDigest, backupDigest);
    resumed = transaction !== undefined;
    if (transaction === undefined && await exists(originalDir)) throw new Error(`目标目录已被其它内容占用：${originalDir}`);
    if (folderTarget !== undefined && transaction === undefined) {
      folderReservation = await reserveSessionFolderDestination({ relativePath: folderRecord.relativePath }, folderWorkspace);
      folderTarget = folderReservation.path;
    }
    if (transaction?.folderTarget !== undefined) {
      if (!samePath(folderTarget, transaction.folderTarget)) throw new Error("事务与当前 manifest 的独立文件夹目标不一致");
      folderTarget = transaction.folderTarget;
    }
    if (transaction !== undefined && (transaction.folderTarget === undefined) !== (folderTarget === undefined)) throw new Error("事务与当前备份的独立文件夹范围不一致");
    if (transaction !== undefined && folderTarget !== undefined) {
      // 旧预留锁可能已被启动清理回收；续跑必须重新确认/持有精确目标，不能无锁写入。
      folderReservation = await claimSessionFolderReservation(folderTarget, transaction.folderReservationToken);
      if (transaction.folderReservationToken !== folderReservation.token) transaction.folderReservationToken = folderReservation.token;
    }
    if (transaction === undefined) {
      transaction = {
        version: 1, id: randomUUID(), backupRoot: root, sessionId, originalDir,
        manifestDigest, backupDigest, folderTarget, folderReservationToken: folderReservation?.token, phase: "prepared", createdAt: new Date().toISOString(),
      };
    } else if (transaction.manifestDigest === undefined) {
      // 兼容旧事务：第一次续跑时绑定当前 manifest，之后不再允许替换备份。
      transaction.manifestDigest = manifestDigest;
    }
    if (transaction !== undefined && transaction.backupDigest === undefined) {
      // 旧事务没有正文清单，第一次续跑绑定当前完整备份，之后逐次校验。
      transaction.backupDigest = backupDigest;
    }
    if (folderTarget !== undefined) {
      const expectedStage = join(dirname(folderTarget), `.${basename(folderTarget)}.dsd-restore-${transaction.id}`);
      if (transaction.folderStage !== undefined && !samePath(transaction.folderStage, expectedStage)) throw new Error("事务里的文件夹暂存路径无效");
      transaction.folderStage = expectedStage;
      folderStage = expectedStage;
    }
    await saveRestoreTransaction(paths, transaction);

    try {
      log("恢复会话文件…");
      const ownerPath = join(originalDir, SESSION_OWNER);
      if (!(await exists(originalDir))) {
        await mkdir(dirname(originalDir), { recursive: true });
        await mkdir(originalDir);
        sessionCreated = true;
      }
      let owner = await readOwner(ownerPath);
      if (owner !== undefined && owner.transactionId !== transaction.id) throw new Error(`会话目标属于另一恢复事务：${originalDir}`);
      if (owner === undefined && transaction.phase !== "committed") {
        if (!sessionCreated && (await readdir(originalDir)).length > 0) throw new Error(`事务目标缺少归属标记且已有内容，拒绝接管：${originalDir}`);
        await writeFileSafe(ownerPath, `${JSON.stringify({ version: 1, transactionId: transaction.id, sessionId, backupRoot: root })}\n`, { encoding: "utf8", flag: "wx" });
        owner = await readOwner(ownerPath);
      }
      await hooks.onPhase?.("session:created", { originalDir, ownerPath, transaction });
      for (const directory of plans.directories) await mkdir(directory, { recursive: true });
      const redirectedLogs = ["publishing-cwd", "cwd-updated", "committed"].includes(transaction.phase) && folderTarget !== undefined;
      for (const plan of plans.files) {
        const name = basename(plan.destination);
        if (redirectedLogs && /^session.*\.jsonl(?:\.zst|\.zstd)?$/u.test(name) && await exists(plan.destination)) continue;
        await publishFileAtomic(plan.source, plan.destination, transaction.id, hooks, "session");
      }

      if (folderTarget !== undefined) {
        log("恢复并校验独立会话文件夹…");
        const folderOwnerPath = join(folderTarget, FOLDER_OWNER);
        if (await exists(folderTarget)) {
          const folderOwner = await readOwner(folderOwnerPath);
          if (folderOwner?.transactionId !== transaction.id && transaction.phase !== "committed") throw new Error(`独立文件夹目标已被其它内容占用：${folderTarget}`);
          const currentMarker = JSON.parse(await readFile(join(folderTarget, ".dsh-session.json"), "utf8"));
          if (currentMarker?.sessionId !== sessionId) throw new Error("已发布独立文件夹的 sessionId 与事务不一致");
          const digest = await digestTree(folderTarget, { excludeRoot: new Set([".dsh-session.json", FOLDER_OWNER]) });
          if (digest.bytes !== folderPayloadStats.bytes || digest.files !== folderPayloadStats.files) throw new Error("已发布独立文件夹实际内容回读校验失败，未覆盖或删除");
          folderCommitted = true;
          if (folderStage !== undefined && await exists(folderStage)) await rm(folderStage, { recursive: true, force: false });
        } else {
          // 暂存只可能属于当前随机事务；重建而不是猜测哪几个文件已经拷全。
          if (folderStage !== undefined && await exists(folderStage)) await rm(folderStage, { recursive: true, force: false, maxRetries: 3, retryDelay: 120 });
          folderStageAttempted = true;
          await cpImpl(folderBackup, folderStage, { recursive: true, force: false, errorOnExist: true });
          const copiedDigest = await digestTree(folderStage);
          if (copiedDigest.bytes !== folderRecord.bytes || folderRecord.files !== undefined && copiedDigest.files !== folderRecord.files) throw new Error("独立会话文件夹恢复后的文件数/字节回读不一致");
          await atomicWrite(join(folderStage, ".dsh-session.json"), `${JSON.stringify({ ...folderMarker, workspace: folderWorkspace, folder: folderTarget }, null, 2)}\n`);
          await writeFileSafe(join(folderStage, FOLDER_OWNER), `${JSON.stringify({ version: 1, transactionId: transaction.id, sessionId })}\n`, { encoding: "utf8", flag: "wx" });
          await hooks.onPhase?.("folder:staged", { folderStage, folderTarget, transaction });
          if (await exists(folderTarget)) throw new Error(`独立会话文件夹预留目标已被其它内容占用：${folderTarget}`);
          await renameWithRetry(folderStage, folderTarget, { renameImpl: hooks.rename ?? rename });
          folderCommitted = true;
          folderCommittedThisRun = true;
          await hooks.onPhase?.("folder:published", { folderStage, folderTarget, transaction });
        }
        // phase 只能向前走：续跑时文件夹已经存在，不能把 cwd-updated/committed 降回
        // folder-published，否则下一次会误判日志尚未重定向而拒绝覆盖已改写的日志。
        if (transaction.phase === undefined || transaction.phase === "prepared") {
          transaction.phase = "folder-published";
          await saveRestoreTransaction(paths, transaction);
        }
      }

      log("恢复附件…");
      for (const plan of attachmentPlans) {
        const published = await publishFileAtomic(plan.source, plan.destination, transaction.id, hooks, "attachment");
        if (published.created) copiedAttachments.push(plan.destination);
      }

      if (registryNext !== undefined) {
        log("更新工作区账本与归档标记…");
        registryBackup = `${registryPath}.before-restore-${Date.now()}-${randomUUID()}.bak`;
        await copyFileImpl(registryPath, registryBackup);
        const text = `${JSON.stringify(registryNext, null, 2)}\n`;
        JSON.parse(text);
        registryWritten = true;
        await atomicWrite(registryPath, text);
        await hooks.onPhase?.("ledger:written", { registryPath, registryBackup, transaction });
        const check = JSON.parse(await readFile(registryPath, "utf8"));
        if (check.global?.archivedSessionIds?.includes(sessionId) === true) throw new Error("账本回读失败：会话仍在归档列表");
        if (registryTargetId !== undefined) {
          const owners = Object.entries(check.tables.workspaces).filter(([, workspace]) => workspace?.sessionIds?.includes(sessionId) === true).map(([id]) => id);
          if (owners.length !== 1 || owners[0] !== registryTargetId) throw new Error("账本回读失败：恢复会话没有唯一登记到目标工作区");
        }
      }

      if (folderTarget !== undefined && !samePath(folderRecord.path, folderTarget)) {
        transaction.phase = "publishing-cwd";
        await saveRestoreTransaction(paths, transaction);
        await redirectSessionFolderCwd(originalDir, folderRecord.path, folderTarget);
        await hooks.onPhase?.("cwd:updated", { originalDir, folderTarget, transaction });
        transaction.phase = "cwd-updated";
        await saveRestoreTransaction(paths, transaction);
      }
      transaction.phase = "committed";
      await saveRestoreTransaction(paths, transaction);
      committed = true;
      // 数据已经提交。此后任何清理失败都不能回滚账本/文件，否则会制造
      // “文件已恢复、账本仍是旧版本”的不一致；只记录并保留事务供下次收尾。
      const cleanupWarnings = [];
      try { await removeOwnedMarker(join(originalDir, SESSION_OWNER), transaction.id); }
      catch (error) { cleanupWarnings.push(`会话归属标记清理失败：${error.message}`); }
      if (folderTarget !== undefined) {
        try { await removeOwnedMarker(join(folderTarget, FOLDER_OWNER), transaction.id); }
        catch (error) { cleanupWarnings.push(`文件夹归属标记清理失败：${error.message}`); }
      }
      if (transaction.folderReservationToken !== undefined) {
        try { await releaseSessionFolderReservation(folderTarget, transaction.folderReservationToken); }
        catch (error) { cleanupWarnings.push(`独立文件夹预留锁收尾失败：${error.message}`); }
      }
      // 只要还有收尾项失败，就保留 committed 事务，下一次续跑可以重新清理；
      // 不能删掉 journal 只留下无法追溯的归属标记。
      if (cleanupWarnings.length === 0) {
        try { await rm(paths.journal, { force: true }); }
        catch (error) { cleanupWarnings.push(`事务记录清理失败：${error.message}`); }
      }
      if (cleanupWarnings.length > 0) {
        for (const warning of cleanupWarnings) console.warn(warning);
        log(`完成，但有 ${cleanupWarnings.length} 项收尾未完成；事务保留在 ${paths.journal}`);
      }
      log("完成。启动 DSH 检查侧栏。");
      return { ok: true, sessionId, originalDir, folderTarget: folderCommitted ? folderTarget : undefined, resumed, cleanupWarnings };
    } catch (error) {
      if (committed) {
        // 进入 committed 后的意外错误只报告，不撤销已提交数据。
        throw new Error(`恢复数据已提交，但后续收尾异常：${error.message}；事务记录保留在 ${paths.journal}`);
      }
      const rollbackErrors = [];
      if (registryWritten && registryOriginal !== undefined) {
        try { await atomicWrite(registryPath, registryOriginal); }
        catch (rollbackError) { rollbackErrors.push(`账本回滚失败：${rollbackError.message}；原始备份 ${registryBackup}`); }
      }
      for (const path of copiedAttachments.reverse()) {
        try { await unlink(path); }
        catch (rollbackError) { if (rollbackError?.code !== "ENOENT") rollbackErrors.push(`附件回滚失败：${path}（${rollbackError.message}）`); }
      }
      if (folderCommittedThisRun) {
        try { await rm(folderTarget, { recursive: true, force: false, maxRetries: 3, retryDelay: 120 }); }
        catch (rollbackError) { rollbackErrors.push(`独立文件夹回滚失败：${folderTarget}（${rollbackError.message}）`); }
      }
      if (folderStageAttempted && !folderCommittedThisRun && folderStage !== undefined) {
        try { await rm(folderStage, { recursive: true, force: true, maxRetries: 3, retryDelay: 120 }); }
        catch (rollbackError) { rollbackErrors.push(`独立文件夹暂存回滚失败：${folderStage}（${rollbackError.message}）`); }
      }
      if (sessionCreated) {
        try { await rm(originalDir, { recursive: true, force: false, maxRetries: 3, retryDelay: 120 }); }
        catch (rollbackError) { rollbackErrors.push(`会话目录回滚失败：${originalDir}（${rollbackError.message}）`); }
      }
      if (!resumed && rollbackErrors.length === 0) await rm(paths.journal, { force: true }).catch(() => {});
      const outcome = rollbackErrors.length > 0
        ? `部分回滚未完成：${rollbackErrors.join("；")}；事务记录保留在 ${paths.journal}`
        : resumed
          ? `本次续跑的新增写入已回滚，原中断事务保留在 ${paths.journal}，可再次执行继续`
          : "本次写入已回滚，已有文件未覆盖。";
      throw new Error(`恢复失败：${error.message}。${outcome}`);
    }
  } finally {
    if (folderReservation !== undefined) await folderReservation.release().catch((error) => console.warn(`独立文件夹预留锁清理失败：${error.message}`));
    if (restoreLock !== undefined) await restoreLock.release().catch((error) => console.warn(`恢复事务锁清理失败：${error.message}`));
  }
}

const invokedPath = process.argv[1] === undefined ? "" : resolve(process.argv[1]);
if (invokedPath !== "" && samePath(invokedPath, fileURLToPath(import.meta.url))) {
  try { await restoreBackup(); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
