/**
 * dsh-destroyer —— 宿主半边
 *
 * 给侧栏会话提供回收站、恢复、永久删除、移动与备份能力。
 * 所有写操作先核对唯一目录；回收/移动/恢复必须先取得可靠备份。
 * 永久删除通过正式 AgentHandle 关闭活动会话，删除目录后回读并清理工作区登记；
 * 同 ID 多目录、父子关系不可读或关键文件不可读时安全阻断，不猜测执行。
 *
 * 另外提供「忽略某一轮」：把该轮的表层节点用一条 user/message 替换掉
 * （官方 surfaceOp: replace，压缩用的同一条通道），模型后续请求里就不再
 * 带这一轮的提问/回答/工具调用，而原始事件仍留在日志里不被删除。
 *
 * 对客户端暴露：
 *   GET  /api/destroyer/health        —— 自检：root 候选与解析结果
 *   GET  /api/destroyer/state?id=     —— 该会话当前是否还在内存里
 *   POST /api/destroyer/delete        —— 已停用；保留参数校验并固定返回 410
 *   POST /api/destroyer/purge         —— 回收站内永久删除，要求 confirm:true
 *   POST /api/destroyer/ignore        —— { sessionId, messageId } → { ok, ... }
 */
import { homedir } from "node:os";
import { randomUUID, createHash } from "node:crypto";
import { basename, dirname, isAbsolute, join, parse, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chmod, copyFile, cp, link, readdir, readFile, rm, stat, statfs, unlink, mkdir, writeFile, rename, realpath } from "node:fs/promises";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { applyFolder } from "./folder.js";
import { withBackupRootLock } from "./backup-lock.js";
import {
	cleanupSessionFolderReservations,
	directoryExists,
	ensureFolderParent,
	findOwnedSessionFolder,
	listOwnedSessionFolders,
	redirectSessionFolderCwd,
	reserveSessionFolderDestination,
	sessionFolderDestination,
	updateOwnedSessionFolderMarker,
} from "./session-folders.js";
import { AgentPurgeLifecycle } from "./purge-lifecycle.js";
import { beginPurgeJournal, finishPurgeJournal, listPurgeJournals, markPurgeDirectoryRemoved, purgeJournalPath, readPurgeJournal } from "./purge-journal.js";
import { WorkspacePurgeBookkeeping } from "./purge-workspace.js";
import {
	IGNORE_NOTE,
	activeIgnoredTurnIds,
	createIgnoreMessageId,
	ignoredTurnSource,
	listIgnoredTurnsInDirectory,
	restoreIgnoredTurnInDirectory,
	scanZstdFrameRanges,
} from "./ignored-turns.js";

export const name = "dsh-destroyer";
export const inject = ["webServer", "sessions", "loader", "workingDirectory"];

const API_BASE = "/api/destroyer";
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,199}$/u;
/** 不拖住事件循环的等待：测试进程不会因为后台重试而挂住。 */
const sleep = (ms) =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
/** 重试等待必须保持事件循环；不能和后台防挂起的 unref sleep 混用。 */
const waitForRetry = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** 会话目录的判据：里面有当前格式的日志（压缩后缀可有可无）。 */
const SESSION_LOG_RE = /^session(?:\.v[1-9][0-9]*)?\.jsonl(?:\.(?:zst|zstd))?$/u;

/** Cordis 每次 get/读取方法都会产生新代理；去重和改写必须针对 cordis.original 的真实服务。 */
function cordisTarget(service) {
	if (service === null || service === undefined) return service;
	try {
		return service[Symbol.for("cordis.original")] ?? service;
	} catch {
		return service;
	}
}

/** 宿主服务 monkey-patch 的撤销函数；只在当前插件生命周期内有效。 */
const hostPatchCleanups = [];
let hostDisposed = false;

/** 读 JSON 请求体（带上限，避免被灌爆）。 */
async function readJsonBody(req, limit = 64 * 1024) {
	if (!String(req.headers["content-type"] ?? "").includes("application/json")) {
		throw new Error("Content-Type 必须是 application/json");
	}
	let text = "";
	for await (const chunk of req) {
		text += chunk;
		if (text.length > limit) throw new Error("请求体过大");
	}
	text = text.trim();
	if (text === "") return {};
	const parsed = JSON.parse(text);
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("请求体必须是 JSON 对象");
	}
	return parsed;
}

function sendJson(res, status, payload) {
	if (res.writableEnded || res.destroyed) return;
	const body = Buffer.from(JSON.stringify(payload), "utf8");
	res.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"Content-Length": String(body.length),
		"Cache-Control": "no-store",
	});
	res.end(body);
}

/** 读 JSON 请求体并把错误直接回给客户端；失败返回 undefined。
 *
 * **所有写接口都从这里进来**，所以方法守卫放在这里：只收 POST。
 * 光靠 `isSameOrigin` 不够——不带 Origin 头的请求（网页里的 `<img>`、直连本地端口）
 * 会被当成同源放行，GET 一旦能打进来就可能触发删除/快照。
 */
async function readBody(req, res) {
	if (req.method !== "POST") {
		sendJson(res, 405, { ok: false, code: "method-not-allowed", message: "这个接口只接受 POST" });
		return undefined;
	}
	try {
		return await readJsonBody(req);
	} catch (error) {
		sendJson(res, 400, { ok: false, code: "bad-request", message: error.message });
		return undefined;
	}
}

/** 只放行同源请求：带 Origin 时必须和 Host 对得上。 */
function isSameOrigin(req) {
	const origin = req.headers.origin;
	if (typeof origin !== "string" || origin === "") return true;
	try {
		return new URL(origin).host === req.headers.host;
	} catch {
		return false;
	}
}

/** 与 JSONL 后端一致的路径转义（UUID 这类字符原样通过）。 */
function encodeSegment(raw) {
	if (raw === ".") return "~002E";
	if (raw === "..") return "~002E~002E";
	let out = "";
	for (let i = 0; i < raw.length; i += 1) {
		const code = raw.charCodeAt(i);
		const ch = String.fromCharCode(code);
		if (ch !== "~" && /^[A-Za-z0-9._-]$/u.test(ch)) out += ch;
		else out += `~${code.toString(16)}`;
	}
	return out;
}

async function isDirectory(path) {
	try {
		return (await stat(path)).isDirectory();
	} catch {
		return false;
	}
}

/**
 * 候选会话根目录，按可信度排序。
 *
 * 只有名字里带 session-persistence、且 config.root 是**绝对路径**的那一行才采信；
 * 绝不因为某行恰好也有 root 字段就拿来用——目录定位错误会删错东西。
 * 最后永远附加 ~/.dsh/sessions 兜底，真正用哪个由「该 root 下确实有这个会话」决定。
 */
function candidateRoots(ctx) {
	const list = [];
	try {
		for (const entry of ctx.loader.entries()) {
			const options = entry?.options;
			const rowName = typeof options?.name === "string" ? options.name : "";
			const root = options?.config?.root;
			if (typeof root !== "string" || root === "" || !isAbsolute(root)) continue;
			if (!/session-persistence/u.test(rowName)) continue;
			list.push({ root, source: `loader:${rowName}` });
		}
	} catch {
		/* loader 不可用时只走兜底 */
	}
	const home = process.env.DSH_HOME || join(homedir(), ".dsh");
	list.push({ root: join(home, "sessions"), source: "fallback" });

	const seen = new Set();
	return list.filter((candidate) => {
		const key = candidate.root.toLowerCase();
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

/** 目录里是否真的躺着会话日志（防止同名目录被误删）。 */
async function hasSessionLog(dir) {
	try {
		const names = await readdir(dir);
		return names.some((entry) => SESSION_LOG_RE.test(entry));
	} catch {
		return false;
	}
}

// ---------------------------------------------------------------- 附件与图片

/** 消息里的图片附件：{"type":"image","attachment":{"attachmentId":"sha256:<64hex>",...}} */
const ATTACHMENT_ID_RE = /"attachmentId"\s*:\s*"sha256:([0-9a-f]{64})"/gu;
const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd];

async function pathExists(path) {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}

/** 会话日志是「多个 zstd 帧拼接」。严格按真实帧边界解压，任何坏帧都阻断依赖全文的操作。 */
function decompressZstdFrames(buffer) {
	const parts = scanZstdFrameRanges(buffer).map(({ start, end }) => {
		try {
			return zstdDecompressSync(buffer.subarray(start, end)).toString("utf8");
		} catch (error) {
			throw new Error(`zstd 帧解压失败（byte ${start}）：${error.message}`);
		}
	});
	return parts.join("\n");
}

/** 读会话目录里的全部日志。目录、文件或压缩帧读不出来都必须显式失败。 */
async function readSessionText(dir) {
	const names = (await readdir(dir)).filter((name) => SESSION_LOG_RE.test(name));
	let text = "";
	for (const name of names) {
		const buffer = await readFile(join(dir, name));
		const compressed = buffer.length >= 4 && ZSTD_MAGIC.every((byte, index) => buffer[index] === byte);
		text += `\n${compressed ? decompressZstdFrames(buffer) : buffer.toString("utf8")}`;
	}
	return text;
}

/** 从会话记录里取出该会话引用过的所有图片 sha256。 */
function collectAttachmentShas(text) {
	const shas = new Set();
	for (const match of text.matchAll(ATTACHMENT_ID_RE)) shas.add(match[1]);
	return shas;
}

/** 会话的工作目录（记录头里的 cwd）。 */
function collectSessionCwd(text) {
	const match = /"type"\s*:\s*"session"[\s\S]{0,8000}?"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/u.exec(text);
	if (match === null) return undefined;
	try {
		return JSON.parse(`"${match[1]}"`);
	} catch {
		return undefined;
	}
}

function attachmentsHome() {
	return process.env.DSH_HOME || join(homedir(), ".dsh");
}

function attachmentObjectPath(sha) {
	return join(attachmentsHome(), "attachments", "v1", "objects", sha.slice(0, 2), sha);
}

/** DSH 文件附件的规范化对象（与图片对象分库；同一内容可能同时有多个显示名别名）。 */
function attachmentFileObjectPath(sha) {
	return join(attachmentsHome(), "attachments", "v1", "file-objects", sha.slice(0, 2), sha);
}

/** DSH 文件附件的显示名别名目录：`files/<prefix>/<sha>/<安全文件名>`。 */
function attachmentFileAliasDir(sha) {
	return join(attachmentsHome(), "attachments", "v1", "files", sha.slice(0, 2), sha);
}

/** 删除一个已无其他会话引用的附件对象：图片、文件规范对象和文件显示名别名都清掉。 */
async function removeAttachmentObjects(sha) {
	let removed = 0;
	for (const path of [attachmentObjectPath(sha), attachmentFileObjectPath(sha)]) {
		try {
			await unlink(path);
			removed += 1;
		} catch (error) {
			if (error?.code !== "ENOENT") throw error;
		}
	}
	const aliasDir = attachmentFileAliasDir(sha);
	const aliasInfo = await attachmentStat(aliasDir);
	if (aliasInfo !== undefined) {
		if (!aliasInfo.isDirectory()) throw new Error(`文件附件别名路径不是目录：${aliasDir}`);
		await rm(aliasDir, { recursive: true, force: true });
		removed += 1;
	}
	return removed;
}

/** 在其它会话里是否还被引用（决定附件对象能不能删）。 */
async function stillReferencedElsewhere(roots, excludedDirs, shas, logger) {
	const pending = new Set(shas);
	if (pending.size === 0) return pending;
	// 只有明确不存在的根可以跳过。权限、I/O、坏日志等任何不确定项都冻结物理删除。
	let unreadable = 0;
	for (const root of roots) {
		let projects;
		try {
			projects = await readdir(root, { withFileTypes: true });
		} catch (error) {
			if (error?.code !== "ENOENT") unreadable += 1;
			continue;
		}
		for (const project of projects) {
			if (!project.isDirectory()) continue;
			const projectDir = join(root, project.name);
			let sessions;
			try {
				sessions = await readdir(projectDir, { withFileTypes: true });
			} catch {
				unreadable += 1;
				continue;
			}
			for (const session of sessions) {
				if (!session.isDirectory()) continue;
				const dir = join(projectDir, session.name);
				if (excludedDirs.has(dir.toLowerCase())) continue;
				let names;
				try {
					names = await readdir(dir);
				} catch {
					unreadable += 1;
					continue;
				}
				if (!names.some((name) => SESSION_LOG_RE.test(name))) continue;
				let text;
				try {
					text = await readSessionText(dir);
				} catch {
					unreadable += 1;
					continue;
				}
				if (text.trim() === "") {
					unreadable += 1;
					continue;
				}
				for (const sha of [...pending]) {
					if (text.includes(`sha256:${sha}`)) pending.delete(sha);
				}
				if (pending.size === 0) {
					logger.info("attachment references resolved early");
					return pending;
				}
			}
		}
	}
	if (unreadable > 0) {
		logger.warn(`attachment cleanup skipped: ${unreadable} 个存储位置或会话目录读不出来，无法确认引用关系`);
		// 返回值表示“可物理删除的未引用对象”。存在任何不可读项时，一个也不能删。
		return new Set();
	}
	return pending;
}

/** 只删会话文件夹里由截图插件写下的 screenshot-*.png，不动这个文件夹里的其它文件。 */
const SCREENSHOT_RE = /^screenshot-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(?:-\d+)?\.png$/iu;

async function removeSessionScreenshots(text, logger) {
	const cwd = collectSessionCwd(text);
	if (typeof cwd !== "string" || cwd === "") return { folder: undefined, removed: 0 };
	if (!(await pathExists(join(cwd, ".dsh-session.json")))) return { folder: undefined, removed: 0 };
	let names;
	try {
		names = await readdir(cwd);
	} catch {
		return { folder: undefined, removed: 0 };
	}
	let removed = 0;
	for (const name of names) {
		if (!SCREENSHOT_RE.test(name)) continue;
		try {
			await unlink(join(cwd, name));
			removed += 1;
		} catch (error) {
			logger.warn(`remove screenshot failed ${name}: ${error.message}`);
		}
	}
	if (removed > 0) logger.info(`removed ${removed} screenshot(s) from ${cwd}`);
	return { folder: cwd, removed };
}

/** 小型有界并发：避免 Windows 上逐文件等待，也避免一次性打开过多句柄。 */
async function mapWithConcurrency(items, limit, worker) {
	const results = new Array(items.length);
	let next = 0;
	async function run() {
		while (true) {
			const index = next;
			next += 1;
			if (index >= items.length) return;
			results[index] = await worker(items[index], index);
		}
	}
	await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, () => run()));
	return results;
}

/** 在 <root>/<工程目录>/<会话目录> 两层结构里找出该会话的目录（只认带日志的）。 */
async function findSessionDirs(root, sessionId) {
	let projects;
	try {
		projects = await readdir(root, { withFileTypes: true });
	} catch {
		return [];
	}
	const candidates = [...new Set([sessionId, encodeSegment(sessionId)])];
	const groups = await mapWithConcurrency(projects.filter((project) => project.isDirectory()), 6, async (project) => {
		const found = [];
		for (const candidate of candidates) {
			const dir = join(root, project.name, candidate);
			if (!(await isDirectory(dir))) continue;
			if (!(await hasSessionLog(dir))) continue;
			found.push(dir);
		}
		return found;
	});
	return groups.flat();
}

/** 搜完所有候选 root；同 ID 多处命中时绝不悄悄选择第一份做写操作。 */
async function locateSession(ctx, sessionId) {
	const tried = [];
	const dirs = [];
	const matches = [];
	for (const candidate of candidateRoots(ctx)) {
		if (!(await isDirectory(candidate.root))) {
			tried.push({ ...candidate, reason: "root-missing" });
			continue;
		}
		const found = await findSessionDirs(candidate.root, sessionId);
		if (found.length > 0) {
			matches.push({ ...candidate, dirs: found });
			dirs.push(...found);
			tried.push({ ...candidate, reason: "match", count: found.length });
		} else {
			tried.push({ ...candidate, reason: "no-match" });
		}
	}
	return {
		dirs,
		root: matches.length === 1 ? matches[0].root : undefined,
		source: matches.length === 1 ? matches[0].source : undefined,
		ambiguous: dirs.length > 1,
		matches,
		tried,
	};
}

function sessionAmbiguity(located) {
	if (located?.ambiguous !== true) return null;
	return {
		ok: false,
		code: "session-ambiguous",
		message: "在多个存储位置找到了同 ID 会话。为避免删错或改错，本次未做任何修改；请先在诊断中确认并保留唯一副本。",
		dirs: located.dirs,
	};
}

let agentPurgeLifecycle;
let workspacePurgeBookkeeping;
// applyFolder 返回的运行期入口；真实跨工作区移动提交后同步 entry.root/base，不让长寿命 Agent 继续指向旧工作区。
let sessionFolderRuntime;

function purgeLifecycle() {
	return (agentPurgeLifecycle ??= new AgentPurgeLifecycle({
		purgedIds: purgedSessionIds,
		isTrashPath: (path) => isSamePath(path, trashWorkspacePath()) || isSamePath(path, legacyDefaultTrashPath()),
		onNote: note,
	}));
}

function purgeBookkeeping() {
	return (workspacePurgeBookkeeping ??= new WorkspacePurgeBookkeeping({ purgedIds: purgedSessionIds, onNote: note }));
}

async function closeSessionForPurge(ctx, sessionId, logger) {
	return await purgeLifecycle().close(ctx, sessionId, logger);
}

/** 恢复日志后通过宿主的 Session Controller 重开，保留原 Agent 预设与模型装配。 */
async function reopenRestoredSession(ctx, sessionId, messageId, { allowIgnored = false } = {}) {
	try {
		const controller = ctx.get?.("sessionController") ?? ctx.sessionController;
		if (typeof controller?.resolveAgent !== "function") {
			return { ok: false, code: "reopen-unavailable", message: "当前 DSH 没暴露 SessionController.resolveAgent，无法自动重开" };
		}
		const resolved = await controller.resolveAgent(sessionId);
		if (resolved === null || typeof resolved !== "object") throw new Error("重开接口没有返回会话");
		if ("error" in resolved && resolved.error !== undefined) throw resolved.error;
		const agent = resolved.agent;
		if (agent?.id !== sessionId || agent.session?.id !== sessionId) throw new Error("重开接口返回了不匹配的会话");
		if (ctx.sessions.get(sessionId) !== agent.session) throw new Error("重开后的会话尚未进入 SessionStore");
		if (typeof agent.session.snapshotEvents !== "function") throw new Error("无法校验重开后的会话事件");
		if (!allowIgnored && activeIgnoredTurnIds(agent.session.snapshotEvents()).includes(messageId)) throw new Error("重开后这一轮仍处于忽略状态");
		return { ok: true, method: "SessionController.resolveAgent" };
	} catch (error) {
		return { ok: false, code: "reopen-failed", message: String(error?.message ?? error) };
	}
}

function preparePurgeBookkeeping(ctx, logger) {
	return purgeBookkeeping().prepare(ctx, logger);
}

/** 永久删除必须清理并回读原始账本；任何失败都交给调用方明确处理。 */
async function detachBookkeeping(ctx, sessionId, logger) {
	return await purgeBookkeeping().detach(ctx, sessionId, logger);
}

/**
 * 永久删除完整提交后，复用宿主现成的远端移除通道通知每个客户端。
 * 对没有活动 Session 的回收站条目，宿主不会自然产生 session/disposed；
 * 这里只发布删除结果，不伪造生命周期事件，也不把通知失败误报成删除失败。
 */
function notifyPurgedSessions(ctx, result, logger) {
	if (result === null || typeof result !== "object") return [];
	const purged = Array.isArray(result.purged) ? result.purged : [];
	// 完整成功保留请求目标兜底；部分失败只广播服务端明确完整提交的 ID。
	const candidates = result.ok === true ? [result.sessionId, ...purged] : purged;
	const ids = [...new Set(candidates.filter((id) => typeof id === "string" && SESSION_ID_RE.test(id)))];
	if (ids.length === 0) return [];
	if (typeof ctx?.emit !== "function") {
		logger?.warn?.("当前宿主不支持 api-session/removed 广播；本页面仍使用客户端墓碑过滤");
		note(`purge ${ids.join(",")}: 移除事件通道不可用，使用客户端过滤兜底`);
		return [];
	}
	const notified = [];
	for (const id of ids) {
		try {
			ctx.emit("api-session/removed", id);
			notified.push(id);
		} catch (error) {
			logger?.warn?.(`广播已删会话 ${id} 失败: ${error.message}`);
			note(`purge ${id}: 移除事件广播失败: ${error.message}`);
		}
	}
	if (notified.length > 0) note(`purge ${notified.join(",")}: 已广播 api-session/removed`);
	return notified;
}

/** 供测试使用（不参与运行时逻辑）。 */
export const __test = {
	decompressZstdFrames,
	readSessionText,
	collectAttachmentShas,
	collectSessionCwd,
	attachmentObjectPath,
	attachmentFileObjectPath,
	attachmentFileAliasDir,
	removeAttachmentObjects,
	attachmentExists,
	stripBrokenImages,
	countBrokenImages,
	decodeSessionLogEvents,
	offlineFixImages,
	stillReferencedElsewhere,
	removeSessionScreenshots,
	removeProjectionCacheRecord,
	sweepPhantomProjectionCache,
	healStraysInTrash,
	collectSessionIdsOnDisk,
	collectHostStoreDiag,
	forgetSessionEverywhere,
	foldSurfaceNodes,
	resolveTurnRange,
	contentText,
	turnMarkdown,
	sessionNeighbors,
	descendantIds,
	installPurgeQueryGuard,
	filterPurgedSessionRecords,
	addPurgedSessionForTest(id) {
		purgedSessionIds.add(id);
	},
	readFirstFrame,
	readHeaderFromDir,
	currentSessionLogFile,
	renameWithTransientRetry,
	rewriteHeaderCwd,
	removeSessionWorkspaceFolder,
	projectKey,
	isTrashSidecarValid,
	validatedOriginalDir,
	sweepWorkspaceTrash,
	trashDaysLeft,
	trashWorkspacePath,
	validateTrashRoot,
	bootstrapTrashWorkspace,
	earlyRelocateTrash,
	earlyMigrateTrashWorkspace,
	ensureTrashWorkspace,
	dedupeTrashWorkspacesRuntime,
	reconcileTrashMembershipAtStartup,
	installWorkspaceDeleteGuard,
	disposeHostPatchCleanups,
	forceWorkspaceMembership,
	detachFromOtherWorkspaces,
	rememberDeferredWorkspace,
	forgetDeferredWorkspace,
	installDeferredMembershipIndexGuard,
	deferredWorkspacePaths: () => new Map(deferredWorkspacePaths),
	adoptOrphanedTrash,
	repairOrphanedTrash,
	attachBackToOriginalWorkspace,
	restoreSession,
	placeSessionFirstInWorkspace,
	placeSessionFirstInWorkspaceById,
	moveDirectoryWithFallback,
	recoverInterruptedMoves,
	beginSessionMoveTransaction,
	recoverSessionMoveTransaction,
	recoverSessionMoveTransactions,
	publishRecoveredMoveIntent,
	reindexSession,
	moveSessionUnlocked,
	removeMoveMarker,
	relocateSession,
	retireTrashSidecar,
	cleanupRetiredRestoreMarkers,
	collectSnapshotSources,
	completePurgedTarget,
	recoverPendingPurges,
	loadPendingPurgeTarget,
	purgeJournalRoot,
	pendingPurgeTargets: () => pendingPurgeTargets,
	drainPendingWork,
	serializeSessionWrites,
	pendingWork: () => pendingWork,
	pendingRestoreRetries: () => pendingRestoreRetries,
	backupSessionDir,
	backupRoot,
	loadLocalConfig,
	sessionFolderBackupPolicy,
	sessionBackupMaxBytes,
	validateSessionBackupConfig,
	parseSessionBackupMaxBytes,
	isReliableOperationBackup,
	isSessionBackupLimitSkip,
	isAllowedOperationBackup,
	strictDirectorySize,
	dirSizeOf,
	mirrorTree,
	mirrorFilesOnly,
	hardlinkIdenticalBackupFiles,
	listBackups,
	pruneBackups,
	backupKeepCopies,
	verifyCopy,
	copySessionAttachments,
	referencedSessionAttachmentBytes,
	verifySnapshotSource,
	recoverSnapshotWorkdirs,
	removeSessionBackups,
	backupFailures: () => backupFailures,
	recordBackupFailure,
	recordBackupSuccess,
	backupFailureNotice,
	failureThreshold,
	snapshotWorkspaceRegistry,
	runDailySnapshot,
	runSnapshotAttempts,
	snapshotRoot,
	pruneSnapshots,
	performDailySnapshotUnlocked,
	estimateSnapshotBytes,
	snapshotFreeBytes,
	hasEnoughSnapshotSpace,
	preflightSessionBackupSpace,
	sessionBackupSpaceError,
	todayKey,
	saveSnapshotToggle,
	loadSnapshotToggle,
	snapshotConfig,
	backupHealth,
	ensureRestoreGuide,
	restoreGuide: () => RESTORE_GUIDE,
};

// ---------------------------------------------------------------- 忽略整轮

/** 忽略占位只改变后续模型上下文；宿主聊天历史仍保留原始 append 记录。 */
const MESSAGE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:~-]{0,199}$/u;

/** 按 surfaceOp 折叠出当前表层节点序列：append 入栈，replace 替换区间。 */
function foldSurfaceNodes(events) {
	const nodes = [];
	for (const event of events) {
		const op = event?.surfaceOp;
		if (op === "append") {
			nodes.push(event);
			continue;
		}
		if (op === undefined || op === null || typeof op !== "object") continue;
		const startIndex = nodes.findIndex((node) => node.seq === op.startSeq);
		const endIndex = nodes.findIndex((node) => node.seq === op.endSeq);
		if (startIndex < 0 || endIndex < startIndex) continue;
		nodes.splice(startIndex, endIndex - startIndex + 1, event);
	}
	return nodes;
}

/**
 * 找出一整轮（提问 + 回答 + 工具调用）在表层上的连续区间。
 * @returns {{code: string, turn?: number, nodes?: object[]}}
 */function resolveTurnRange(events, messageId) {
	let target;
	for (const event of events) {
		if (event?.type !== "assistant/message") continue;
		if (event.data?.message?.id !== messageId) continue;
		if (target === undefined || event.seq > target.seq) target = event;
	}
	if (target === undefined) return { code: "no-message" };
	const turn = target.data.turn;

	let startMarker;
	for (const event of events) {
		if (event.seq > target.seq) break;
		if (event.type === "turn/start" && event.data?.turn === turn) startMarker = event;
	}
	let endMarker;
	for (const event of events) {
		if (event.seq <= target.seq) continue;
		if (event.type === "turn/end" && event.data?.turn === turn) {
			endMarker = event;
			break;
		}
	}
	if (endMarker === undefined) return { code: "turn-open", turn };

	const nodes = foldSurfaceNodes(events);
	const targetIndex = nodes.findIndex((node) => node.seq === target.seq);
	if (targetIndex < 0) return { code: "not-on-surface", turn };

	let previousTurnEnd = -1;
	const startBoundary = startMarker === undefined ? target.seq : startMarker.seq;
	for (const event of events) {
		if (event.seq >= startBoundary) break;
		if (event.type === "turn/end" && Number.isSafeInteger(event.data?.turn) && event.data.turn < turn) {
			previousTurnEnd = Math.max(previousTurnEnd, event.seq);
		}
	}
	const lowerBound = startMarker === undefined ? target.seq : startMarker.seq;
	let end = targetIndex;
	while (end + 1 < nodes.length && nodes[end + 1].seq < endMarker.seq) end += 1;
	let start = targetIndex;
	while (start - 1 >= 0 && nodes[start - 1].seq > lowerBound) start -= 1;
	// 提问通常记在 turn/start 之前一步：把它一起收进区间。
	while (start - 1 >= 0 && nodes[start - 1].seq > previousTurnEnd && nodes[start - 1].type === "user/message") start -= 1;

	const range = nodes.slice(start, end + 1);
	if (range.some((node) => node.type === "system/message")) return { code: "system-node", turn };
	return { code: "ok", turn, nodes: range };
}

/** 从 content 块里取纯文本（忽略工具调用、图片等非文本块）。 */
function contentText(content) {
	if (!Array.isArray(content)) return "";
	return content
		.filter((block) => block !== null && typeof block === "object" && block.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n\n")
		.trim();
}

/** 把要忽略的这一轮渲染成 Markdown：原始聊天仍保留，另留一份独立原文便于核对。 */
function turnMarkdown(nodes, sessionId, turn) {
	const lines = [
		`# 已忽略的一轮（turn ${turn}）`,
		"",
		`- 会话：${sessionId}`,
		`- 记录时间：${new Date().toLocaleString("zh-CN", { hour12: false })}`,
		"",
		"> 这一轮已从后续模型上下文中移除；原始聊天仍保留，可通过插件恢复。这是忽略前的原文备份。",
		"",
	];
	for (const node of nodes) {
		if (node.type === "user/message") {
			const text = contentText(node.data?.message?.content ?? node.data?.content);
			lines.push("## 提问", "", text === "" ? "（无文本）" : text, "");
		} else if (node.type === "assistant/message") {
			const text = contentText(node.data?.message?.content);
			lines.push("## 回答", "", text === "" ? "（这一步没有文本输出）" : text, "");
		} else if (node.type === "tool/result") {
			lines.push("## 工具结果", "", `（输出省略，调用 id：${String(node.data?.callId ?? "")}）`, "");
		}
	}
	return `${lines.join("\n")}\n`;
}

/** 删会话时顺手清掉它的「忽略」备份（文件名以 <sessionId>-turn 开头，都在 ignored-turns 目录里）。 */
async function removeIgnoredBackups(sessionId, logger) {
	const dir = join(attachmentsHome(), "ignored-turns");
	let names;
	try {
		names = await readdir(dir);
	} catch {
		return 0;
	}
	let removed = 0;
	for (const name of names) {
		if (!name.startsWith(`${sessionId}-turn`) || !name.endsWith(".md")) continue;
		try {
			await unlink(join(dir, name));
			removed += 1;
		} catch (error) {
			logger.warn(`remove ignored backup failed ${name}: ${error.message}`);
		}
	}
	if (removed > 0) logger.info(`removed ${removed} ignored-turn backup(s) for ${sessionId}`);
	return removed;
}

/** 写备份文件，返回绝对路径；失败不影响忽略本身。 */async function writeTurnBackup(sessionId, turn, nodes, logger) {
	const stamp = new Date()
		.toISOString()
		.replace(/[:.]/gu, "-");
	const dir = join(attachmentsHome(), "ignored-turns");
	const file = join(dir, `${sessionId}-turn${turn}-${stamp}-${randomUUID().slice(0, 8)}.md`);
	try {
		await mkdir(dir, { recursive: true });
		await writeFile(file, turnMarkdown(nodes, sessionId, turn), { encoding: "utf8", flag: "wx" });
		return file;
	} catch (error) {
		logger.warn(`write ignored-turn backup failed: ${error.message}`);
		return undefined;
	}
}

// ---------------------------------------------------------------- 回收站

/** 拆出当前会话日志的第一帧（header 所在帧）；普通 JSONL 没有帧，返回整份文本。 */
async function readFirstFrame(file) {
	const buffer = await readFile(file);
	const compressed = buffer.length >= 4 && ZSTD_MAGIC.every((byte, index) => buffer[index] === byte);
	if (!compressed) {
		const text = buffer.toString("utf8");
		if (!Buffer.from(text, "utf8").equals(buffer)) {
			return { buffer, firstEnd: 0, text, compressed: false, error: new Error("会话日志不是有效 UTF-8") };
		}
		return { buffer, firstEnd: 0, text, compressed: false };
	}
	try {
		// 帧边界必须按 zstd 块结构扫描，不能在压缩 payload 里猜 magic 字节。
		const firstEnd = scanZstdFrameRanges(buffer)[0].end;
		const text = zstdDecompressSync(buffer.subarray(0, firstEnd)).toString("utf8");
		return { buffer, firstEnd, text, compressed: true };
	} catch (error) {
		return { buffer, firstEnd: 0, text: buffer.toString("utf8"), compressed: true, error };
	}
}

/**
 * 把会话头里的 cwd 改成目标工作区路径（“移到其他工作区”）。
 * 只选宿主实际读取的当前代日志（最高版本），只重写第一帧；普通 JSONL 也支持。
 * 写前留 .bak，写完回读校验，失败回滚。
 */
async function rewriteHeaderCwd(dir, nextCwd, logger) {
	const selected = await currentSessionLogFile(dir);
	const file = selected.file;
	const { buffer, firstEnd, text, error, compressed } = await readFirstFrame(file);
	if (error !== undefined) throw new Error(`读取会话头失败：${error.message}`);
	if (compressed !== selected.compressed) throw new Error("会话日志扩展名与实际压缩格式不一致，拒绝改写");
	if (compressed && firstEnd === 0) throw new Error("会话日志不是有效的 zstd 帧格式，无法改写头");
	const breakAt = text.indexOf("\n");
	const line = breakAt < 0 ? text : text.slice(0, breakAt);
	const rest = breakAt < 0 ? "" : text.slice(breakAt);
	let header;
	try {
		header = JSON.parse(line);
	} catch (parseError) {
		throw new Error(`会话头不是合法 JSON：${parseError.message}`);
	}
	if (header.cwd === nextCwd) return header;

	header.cwd = nextCwd;
	const headerText = `${JSON.stringify(header)}${rest}`;
	let output;
	if (compressed) {
		if (typeof zstdCompressSync !== "function") throw new Error("当前 Node 没有 zstd 压缩，无法改写会话头");
		const recompressed = zstdCompressSync(Buffer.from(headerText, "utf8"));
		output = Buffer.concat([recompressed, buffer.subarray(firstEnd)]);
	} else {
		output = Buffer.from(headerText, "utf8");
	}
	const tmp = `${file}.move-tmp`;
	const backup = `${file}.bak`;
	await copyFile(file, backup);
	await writeFile(tmp, output);
	await renameWithTransientRetry(tmp, file, { acceptLanded: true });

	// 回读校验：整份内容必须与预期写入字节完全一致（头、后续帧/JSONL 行都不能变）。
	const checkBuffer = await readFile(file);
	if (!checkBuffer.equals(output)) {
		await copyFile(backup, file);
		throw new Error("改写后校验失败，已回滚");
	}
	logger.info(`rewrote cwd of ${file} -> ${nextCwd} (backup ${backup})`);
	return header;
}

/** 把一个会话移到目标工作区（改头 + 重新登记）。 */

/** 会话在登记表里的位置（工作区 id + 下标），恢复时用来回到原位。 */
function findWorkspaceSlot(ctx, sessionId) {
	const registry = ctx.get?.("workspaceRegistry");
	if (registry === undefined || registry === null || typeof registry.list !== "function") return {};
	try {
		for (const workspace of registry.list()) {
			const ids = workspace?.sessionIds;
			if (!Array.isArray(ids)) continue;
			const index = ids.indexOf(sessionId);
			if (index < 0) continue;
			return {
				workspaceId: workspace.id ?? workspace.workspaceId ?? workspace.key,
				workspacePath: typeof workspace.path === "string" ? workspace.path : undefined,
				workspaceIndex: index,
				anchorId: typeof ids[index + 1] === "string" ? ids[index + 1] : undefined,
			};
		}
	} catch {
		/* 拿不到就退化成「恢复后由宿主重新对账」 */
	}
	return {};
}

/** 会话头的父子关系（走持久化服务；拿不到就不做级联，而不是猜）。 */
async function sessionNeighbors(ctx, sessionId) {
	const persistence = ctx.get?.("sessionPersistence");
	const result = { parentId: undefined, children: [], error: undefined };
	// 老假宿主没有 persistence 时保留兼容；服务存在但读取失败绝不能伪装成“没有子级”。
	if (persistence === undefined || persistence === null || typeof persistence.list !== "function") return result;
	let entries;
	try {
		entries = await persistence.list();
	} catch (error) {
		return { ...result, error: error instanceof Error ? error : new Error(String(error)) };
	}
	if (!Array.isArray(entries)) return { ...result, error: new Error("sessionPersistence.list 没有返回数组") };
	const headers = entries
		.filter((entry) => entry !== null && typeof entry === "object")
		.map((entry) => (entry.header !== undefined ? entry.header : entry))
		.filter((header) => header !== null && typeof header === "object");
	for (const header of headers) {
		// DSH 0.3 的持久头字段是 parentSession；旧版本曾叫 parentSessionId，两边都认。
		const parentSession = typeof header.parentSession === "string"
			? header.parentSession
			: (typeof header.parentSessionId === "string" ? header.parentSessionId : undefined);
		if (header.id === sessionId && parentSession !== undefined) result.parentId = parentSession;
		if (parentSession === sessionId && typeof header.id === "string") result.children.push(header.id);
	}
	return result;
}

/** 递归收集所有后代会话 id；任何一层关系不可读都整体失败。 */
async function descendantIds(ctx, sessionId, logger) {
	const seen = new Set();
	const queue = [sessionId];
	while (queue.length > 0) {
		const current = queue.shift();
		const neighbors = await sessionNeighbors(ctx, current);
		if (neighbors.error !== undefined) {
			logger.warn(`lookup children of ${current} failed: ${neighbors.error.message}`);
			throw new Error(`读取 ${current} 的父子关系失败：${neighbors.error.message}`);
		}
		for (const child of neighbors.children) {
			if (seen.has(child) || child === sessionId) continue;
			seen.add(child);
			queue.push(child);
		}
	}
	return [...seen];
}

function descendantsUnavailable(error) {
	return { ok: false, code: "descendants-unavailable", message: `无法完整读取父子会话关系，未做任何修改：${error.message}` };
}

/** 合并当前后代与回收时的旧 childIds，但只选仍在回收站里的条目；任何重复 ID 都阻断。 */
async function trashedOperationTargets(ctx, all, first, withChildren) {
	const ids = new Set([first.meta.sessionId]);
	if (withChildren) {
		for (const id of first.meta.childIds ?? []) ids.add(id);
		try {
			for (const id of await descendantIds(ctx, first.meta.sessionId, { warn() {} })) ids.add(id);
		} catch (error) {
			return { error: descendantsUnavailable(error) };
		}
	}
	const targets = all.filter((item) => ids.has(item.meta.sessionId));
	const counts = new Map();
	for (const item of targets) counts.set(item.meta.sessionId, (counts.get(item.meta.sessionId) ?? 0) + 1);
	if ([...counts.values()].some((count) => count > 1)) {
		return { error: { ok: false, code: "session-ambiguous", message: "回收站里存在同 ID 的多份目录，为避免误操作已停止", dirs: targets.map((item) => item.dir) } };
	}
	// 固定为请求目标优先、之后按旧记录与当前后代的发现顺序；不能依赖 readdir 的字母顺序。
	const order = new Map([...ids].map((id, index) => [id, index]));
	targets.sort((left, right) => order.get(left.meta.sessionId) - order.get(right.meta.sessionId));
	return { targets };
}

function workspaceBookkeepingHas(ctx, sessionId) {
	try {
		const registry = ctx.get?.("workspaceRegistry");
		if (registry === undefined || registry === null) return false;
		if (registry.table !== undefined && typeof registry.table.entries === "function") {
			for (const [, record] of registry.table.entries()) {
				if (record?.sessionIds?.includes(sessionId) === true) return true;
			}
		}
		return (registry.list?.() ?? []).some((workspace) => workspace.sessionIds?.includes(sessionId) === true)
			|| registry.sessionPaths?.has?.(sessionId) === true
			|| registry.missingSessionPaths?.has?.(sessionId) === true
			|| registry.invalidSessionPaths?.has?.(sessionId) === true
			|| registry.headers?.has?.(sessionId) === true;
	} catch {
		return false;
	}
}

async function hardDelete(ctx, sessionId, logger, { withFolders = true } = {}) {
	const lifecycle = purgeLifecycle();
	lifecycle.begin([sessionId]);
	try {
		const located = await locateSession(ctx, sessionId);
		const ambiguous = sessionAmbiguity(located);
		if (ambiguous !== null) return ambiguous;
		const residualOnly = located.dirs.length === 0 && (purgedSessionIds.has(sessionId) || workspaceBookkeepingHas(ctx, sessionId));
		if (located.dirs.length === 0 && !residualOnly) {
			return { ok: false, code: "not-found", message: "磁盘上找不到这个对话的数据（可能还没产生任何内容，或已被删除）" };
		}
		let sessionText = "";
		if (!residualOnly) {
			try {
				const sessionTexts = [];
				for (const dir of located.dirs) sessionTexts.push(await readSessionText(dir));
				sessionText = sessionTexts.join("\n");
			} catch (error) {
				return { ok: false, code: "read-failed", message: `永久删除前无法完整读取会话日志，未删除任何文件：${error.message}` };
			}
		}
		const prepared = preparePurgeBookkeeping(ctx, logger);
		if (!prepared.ok) {
			return { ok: false, code: "bookkeeping-unavailable", message: `无法核对工作区登记（${prepared.reason}），未删除任何文件` };
		}
		const closed = await closeSessionForPurge(ctx, sessionId, logger);
		if (!closed.ok) return closed;
		if (residualOnly) {
			purgedSessionIds.add(sessionId);
			const bookkeeping = await detachBookkeeping(ctx, sessionId, logger);
			if (!bookkeeping.ok) {
				return { ok: false, code: "cleanup-failed", directoryRemoved: true, retryable: true, message: "会话目录已不存在，但工作区登记清理失败；请重试", bookkeeping };
			}
			await forgetSessionEverywhere(ctx, sessionId, logger);
			return { ok: true, sessionId, purged: [sessionId], alreadyDeleted: true, deleted: [] };
		}
		const attachmentShas = collectAttachmentShas(sessionText);

		const deleted = [];
		const failed = [];
		for (const dir of located.dirs) {
			try {
				await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 120 });
				if (existsSync(dir)) throw new Error("删除调用已返回，但会话目录仍然存在");
				deleted.push(dir);
			} catch (error) {
				if (!existsSync(dir)) deleted.push(dir);
				else failed.push({ dir, message: error.message });
			}
		}
		if (failed.length > 0) {
			return { ok: false, code: "delete-failed", message: `删除失败：${failed.map((item) => item.message).join("；")}`, failed, deleted };
		}

		// 从目录确认消失起就阻止重新创建；账本与缓存随后必须全部回读成功。
		purgedSessionIds.add(sessionId);
		const bookkeeping = await detachBookkeeping(ctx, sessionId, logger);
		if (!bookkeeping.ok) {
			return { ok: false, code: "cleanup-failed", directoryRemoved: true, retryable: true, message: "会话目录已删除，但工作区登记清理失败；请重试完成收尾", bookkeeping, deleted };
		}
		await forgetSessionEverywhere(ctx, sessionId, logger);
		await removeSessionBackups(sessionId, logger, { keepNewest: false });
		const screenshots = await removeSessionScreenshots(sessionText, logger);
		const folder = withFolders
			? await removeResolvedSessionWorkspaceFolder(ctx, collectSessionCwd(sessionText), sessionId, logger)
			: { removed: false, reason: "disabled" };
		const ignoredBackups = await removeIgnoredBackups(sessionId, logger);

		let attachmentsDeleted = 0;
		if (attachmentShas.size > 0) {
			const excluded = new Set(deleted.map((dir) => dir.toLowerCase()));
			const roots = candidateRoots(ctx).map((candidate) => candidate.root).filter((root) => typeof root === "string" && root !== "");
			const unreferenced = await stillReferencedElsewhere(roots, excluded, attachmentShas, logger);
			for (const sha of unreferenced) {
				try {
					if (await removeAttachmentObjects(sha) > 0) attachmentsDeleted += 1;
				} catch {
					/* 对象可能已被删或不存在 */
				}
			}
		}

		logger.info(`deleted session ${sessionId} (${deleted.length} dir, root=${located.source}, screenshots=${screenshots.removed}, ignoredBackups=${ignoredBackups}, attachments=${attachmentsDeleted}/${attachmentShas.size})`);
		note(`purge ${sessionId}: hard delete 完整提交`);
		return {
			ok: true,
			sessionId,
			purged: [sessionId],
			deleted,
			screenshotsDeleted: screenshots.removed,
			ignoredBackupsDeleted: ignoredBackups,
			attachmentsDeleted,
			attachmentsReferenced: attachmentShas.size,
			foldersRemoved: folder.removed ? 1 : 0,
			...(folder.removed ? { folder: folder.folder } : {}),
			...(screenshots.folder === undefined ? {} : { sessionFolder: screenshots.folder }),
		};
	} finally {
		lifecycle.end([sessionId]);
	}
}

/** 把一个会话（可选择连带后代）搬进回收站。 */

/** 从回收站恢复（默认连带后代）。 */

/** 从会话目录当前代的日志里读出头（第一条 JSON 行）；旧代日志由宿主保留但不再作为当前会话。 */
async function readHeaderFromDir(dir) {
	let selected;
	try {
		selected = await currentSessionLogFile(dir);
	} catch {
		return undefined;
	}
	let first;
	try {
		first = await readFirstFrame(selected.file);
	} catch {
		return undefined;
	}
	if (first.error !== undefined || first.compressed !== selected.compressed) return undefined;
	const line = first.text.split("\n").find((entry) => entry.trim() !== "");
	if (line === undefined) return undefined;
	try {
		return JSON.parse(line);
	} catch {
		return undefined;
	}
}


/** 在回收站里永久删除（连带仍留在回收站里的后代）。 */

/** 会话文件夹的归属标记：只有带这个文件、且 sessionId 对得上的目录才允许删。 */
const FOLDER_MARKER = ".dsh-session.json";

/**
 * 永久删除会话时删掉它的工作区文件夹（危险操作，多层护栏）。
 *
 * 只有同时满足下面全部条件才动手：
 *  1. cwd 是绝对路径，且不是盘符根（C:\、C:）；
 *  2. 不在 DSH 数据目录里；唯一例外是已登记当前／旧回收站内、通过全部归属校验的子目录；
 *  3. 不等于任何已登记工作区的根路径（防止删掉整个工作区）；
 *  4. 目录里确实有 .dsh-session.json；
 *  5. 那个文件里的 sessionId 必须等于正在删除的会话 id。
 *
 * 任何一条不满足都只记日志、返回原因，不删。
 */
async function removeSessionWorkspaceFolder(ctx, rawCwd, sessionId, logger) {
	const cwd = typeof rawCwd === "string" ? rawCwd.trim() : "";
	if (cwd === "" || !isAbsolute(cwd)) return { removed: false, reason: "no-cwd" };
	const normalized = cwd.replace(/[\\/]+$/, "");
	const lower = normalized.toLowerCase();
	if (lower === "" || /^[a-z]:$/iu.test(lower)) return { removed: false, reason: "drive-root" };

	const home = attachmentsHome().replace(/[\\/]+$/, "").toLowerCase();
	let workspacePaths = [];
	try {
		const registry = ctx.get?.("workspaceRegistry");
		const workspaces = registry !== undefined && registry !== null && typeof registry.list === "function" ? registry.list() : [];
		workspacePaths = workspaces
			.map((workspace) => (typeof workspace?.path === "string" ? workspace.path.replace(/[\\/]+$/, "").toLowerCase() : ""))
			.filter((path) => path !== "");
	} catch {
		workspacePaths = [];
	}

	// 独立文件夹会随会话搬进回收站。只允许已登记的当前／旧回收站工作区内、带精确归属标记的子目录；
	// DSH_HOME 里的其它目录仍然一律不删，不能借永久删除清理普通数据。
	const ownedTrashFolder = [trashWorkspacePath(), legacyDefaultTrashPath()]
		.some((root) => workspacePaths.some((path) => isSamePath(path, root)) && !isSamePath(root, normalized) && pathInsideRoot(root, normalized));
	if (!ownedTrashFolder && (lower === home || lower.startsWith(`${home}\\`) || lower.startsWith(`${home}/`))) {
		return { removed: false, reason: "dsh-home" };
	}

	const contains = (parent, child) =>
		child !== parent && (child.startsWith(`${parent}\\`) || child.startsWith(`${parent}/`));

	// 目标目录里装着工作区、或装着 ~/.dsh：绝不删（防止删掉一大片）。
	for (const path of workspacePaths) {
		if (lower === path) {
			logger.info(`session folder skip: ${normalized} is a workspace root`);
			return { removed: false, reason: "workspace-root" };
		}
		if (contains(lower, path)) {
			logger.info(`session folder skip: ${normalized} contains workspace ${path}`);
			return { removed: false, reason: "contains-workspace" };
		}
	}
	if (contains(lower, home)) {
		logger.info(`session folder skip: ${normalized} contains the DSH home`);
		return { removed: false, reason: "contains-dsh-home" };
	}

	// 会话文件夹一定开在工作区里（直接一层，或 subdir 配置下两层）：
	// 不在任何已登记工作区内的目录，即使有标记也不删。
	const insideWorkspace = workspacePaths.some((path) => {
		if (!(lower.startsWith(`${path}\\`) || lower.startsWith(`${path}/`))) return false;
		const relative = lower.slice(path.length + 1);
		return relative.split(/[\\/]/u).filter(Boolean).length <= 2;
	});
	if (!insideWorkspace) {
		return { removed: false, reason: "not-in-workspace" };
	}

	let entries;
	try {
		entries = await readdir(normalized, { withFileTypes: true });
	} catch (error) {
		return { removed: false, reason: `missing:${error.code ?? error.message}` };
	}
	if (!entries.some((entry) => entry.isFile() && entry.name === FOLDER_MARKER)) {
		return { removed: false, reason: "not-session-folder" };
	}
	let marker;
	try {
		marker = JSON.parse(await readFile(join(normalized, FOLDER_MARKER), "utf8"));
	} catch (error) {
		return { removed: false, reason: `bad-marker:${error.message}` };
	}
	if (marker === null || typeof marker !== "object" || marker.sessionId !== sessionId) {
		return { removed: false, reason: "marker-mismatch" };
	}

	try {
		await rm(normalized, { recursive: true, force: true, maxRetries: 3, retryDelay: 120 });
		logger.info(`removed session workspace folder ${normalized} (session ${sessionId})`);
		return { removed: true, folder: normalized };
	} catch (error) {
		return { removed: false, reason: `rm-failed:${error.message}` };
	}
}

/**
 * 会话头里的 cwd 通常是工作区根，而独立会话目录是其一/两层子目录。
 * 根目录本身绝不删除；只解析到唯一且 marker.sessionId 精确匹配的真正会话目录。
 */
async function removeResolvedSessionWorkspaceFolder(ctx, rawCwd, sessionId, logger) {
	const cwd = typeof rawCwd === "string" ? rawCwd.trim() : "";
	// 先拦截盘符与 UNC 根，再去掉末尾斜线；否则 C:\ 会变成可扫描的 C:。
	if (cwd === "" || !isAbsolute(cwd) || /^[a-z]:[\\/]*$/iu.test(cwd) || isSamePath(parse(cwd).root, cwd)) {
		return { removed: false, reason: "drive-root" };
	}
	let workspaces;
	try {
		workspaces = ctx.get?.("workspaceRegistry")?.list?.() ?? [];
	} catch {
		return await removeSessionWorkspaceFolder(ctx, rawCwd, sessionId, logger);
	}
	const isRoot = workspaces.some((workspace) => isSamePath(workspace?.path, rawCwd));
	if (!isRoot) return await removeSessionWorkspaceFolder(ctx, rawCwd, sessionId, logger);
	const root = String(rawCwd).replace(/[\\/]+$/, "");
	let firstLevel;
	try {
		firstLevel = await readdir(root, { withFileTypes: true });
	} catch (error) {
		return { removed: false, reason: `folder-scan:${error.code ?? error.message}` };
	}
	const candidates = [];
	for (const first of firstLevel) {
		if (!first.isDirectory()) continue;
		const firstDir = join(root, first.name);
		candidates.push(firstDir);
		try {
			for (const second of await readdir(firstDir, { withFileTypes: true })) {
				if (second.isDirectory()) candidates.push(join(firstDir, second.name));
			}
		} catch {
			// 读不到的目录绝不猜测或删除；其它明确匹配项仍可独立判断。
		}
	}
	const matches = [];
	for (const candidate of candidates) {
		try {
			const marker = JSON.parse(await readFile(join(candidate, FOLDER_MARKER), "utf8"));
			if (marker?.sessionId === sessionId) matches.push(candidate);
		} catch {
			/* 没有标记或标记不可读：不作为删除目标 */
		}
	}
	if (matches.length > 1) return { removed: false, reason: "ambiguous-folders", folders: matches };
	if (matches.length === 0) return { removed: false, reason: "not-session-folder" };
	return await removeSessionWorkspaceFolder(ctx, matches[0], sessionId, logger);
}


/** 到期自动清理：只在插件启动时执行一次，运行期间不周期清扫。 */

// ------------------------------------------------------- 修复失效图片引用

/** attachmentId 形如 sha256:<64 位十六进制>，取出哈希。 */
function attachmentHash(part) {
	const candidates = [
		part?.attachment?.attachmentId,
		part?.attachment?.sha256,
		part?.attachment?.id,
		part?.attachmentId,
		part?.sha256,
	];
	for (const candidate of candidates) {
		if (typeof candidate !== "string") continue;
		const match = /^(?:sha256[:/_-])?([0-9a-f]{64})$/iu.exec(candidate.trim());
		if (match !== null) return match[1].toLowerCase();
	}
	return undefined;
}

/** 这个图片块的对象文件还在不在。必须跟随 DSH_HOME，不能写死用户目录。 */
function attachmentExists(hash) {
	try {
		const info = statSync(attachmentObjectPath(hash));
		return info.isFile() && info.size > 0;
	} catch {
		return false;
	}
}

/**
 * 把引用了已删对象的图片块换成一行文字占位。
 * 保留同一条消息里的其它块（文本、还活着的图片、工具结果）。
 * @returns {{content: unknown[], changed: number, lost: {hash: string, name: string}[]}}
 */
function stripBrokenImages(content) {
	if (!Array.isArray(content)) return { content, changed: 0, lost: [] };
	let changed = 0;
	const lost = [];
	const next = content.map((part) => {
		if (part === null || typeof part !== "object" || part.type !== "image") return part;
		const hash = attachmentHash(part);
		if (hash === undefined || attachmentExists(hash)) return part;
		changed += 1;
		const name = typeof part.attachment?.name === "string" ? part.attachment.name : `${hash.slice(0, 12)}…`;
		lost.push({ hash, name });
		return { type: "text", text: `〔图片已删除：${name}〕` };
	});
	return { content: next, changed, lost };
}

/** 统计一串表层节点里还有多少失效图片块（只读，用于报告）。 */
function countBrokenImages(nodes) {
	let count = 0;
	const walk = (value) => {
		if (Array.isArray(value)) { for (const item of value) walk(item); return; }
		if (value === null || typeof value !== "object") return;
		if (value.type === "image") {
			const hash = attachmentHash(value);
			if (hash !== undefined && !attachmentExists(hash)) count += 1;
			return;
		}
		for (const child of Object.values(value)) walk(child);
	};
	for (const node of nodes) walk(node?.data ?? node);
	return count;
}

/** 解析 JSONL 文本；保留最后一行没有换行的事实，写回时补分隔符。 */
function parseSessionLogText(text) {
	const events = [];
	let maxSeq = -1;
	for (const line of text.split(/\r?\n/u)) {
		if (line.trim() === "") continue;
		let value;
		try {
			value = JSON.parse(line);
		} catch (error) {
			throw new Error(`日志里有无法解析的 JSONL 行：${error.message}`);
		}
		if (value === null || typeof value !== "object" || Array.isArray(value)) {
			throw new Error("日志里有非对象记录，格式不符合预期");
		}
		if (Number.isInteger(value.seq)) maxSeq = Math.max(maxSeq, value.seq);
		if (!Number.isInteger(value.seq) || typeof value.type !== "string") continue;
		events.push(value);
	}
	if (events.length === 0) throw new Error("日志里没有可识别的会话事件");
	return { events, maxSeq, trailingNewline: text.endsWith("\n") };
}

/**
 * 严格读取当前会话日志。zstd 用真实帧边界；纯 JSONL 直接按行读。
 * 解析不出的事件/帧必须阻断依赖全文的离线写入。
 */
function decodeSessionLogEvents(buffer, compressedHint) {
	const magic = buffer.length >= 4 &&
		buffer[0] === ZSTD_MAGIC[0] && buffer[1] === ZSTD_MAGIC[1] &&
		buffer[2] === ZSTD_MAGIC[2] && buffer[3] === ZSTD_MAGIC[3];
	const compressed = compressedHint === true || magic;
	let text;
	if (compressed) {
		const frames = scanZstdFrameRanges(buffer);
		const parts = frames.map(({ start, end }, index) => {
			try {
				const decoded = zstdDecompressSync(buffer.subarray(start, end));
				const frameText = decoded.toString("utf8");
				if (!Buffer.from(frameText, "utf8").equals(decoded)) throw new Error("压缩帧不是有效 UTF-8");
				return frameText;
			} catch (error) {
				throw new Error(`第 ${index + 1} 个压缩帧读取失败：${error.message}`);
			}
		});
		text = parts.join("");
	} else {
		text = buffer.toString("utf8");
		if (!Buffer.from(text, "utf8").equals(buffer)) throw new Error("日志不是有效 UTF-8");
	}
	return { ...parseSessionLogText(text), compressed, text };
}

/** 同一代只能有一份日志；只允许修宿主实际读取的当前日志。 */
async function currentSessionLogFile(dir) {
	const names = (await readdir(dir)).filter((entry) => SESSION_LOG_RE.test(entry));
	if (names.length === 0) throw new Error("会话目录里没有受支持的日志");
	const rows = names.map((name) => {
		const version = /^session(?:\.v([1-9][0-9]*))?\.jsonl/u.exec(name)?.[1];
		return { name, version: version === undefined ? 0 : Number(version) };
	});
	const current = Math.max(...rows.map((row) => row.version));
	const selected = rows.filter((row) => row.version === current);
	if (selected.length !== 1) throw new Error("同一代会话日志有多份，拒绝猜测要修改哪一份");
	const name = selected[0].name;
	return { file: join(dir, name), compressed: /\.(?:zst|zstd)$/u.test(name) };
}

/** 图片修复写回时的 Windows 瞬时占用重试。 */
const RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY"]);

/**
 * 目录/文件的 Windows 瞬时占用重试。若 rename 已经落盘却迟报 EPERM/EBUSY，
 * 通过“源已消失、目标已存在”判定为成功，避免把已提交结果再次回滚。
 */
async function renameWithTransientRetry(source, destination, { renameImpl = rename, acceptLanded = false, attempts = 5, baseDelayMs = 50 } = {}) {
	const maxAttempts = Number.isSafeInteger(attempts) && attempts > 0 ? attempts : 5;
	for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
		try {
			return await renameImpl(source, destination);
		} catch (error) {
				if (!RENAME_RETRY_CODES.has(error?.code)) throw error;
			const [sourceExists, destinationExists] = await Promise.all([pathExists(source), pathExists(destination)]);
			// 唯一临时源已消失、目标已出现，才允许把迟报错误认作已提交。
			// acceptLanded 的调用方均使用本进程唯一临时文件覆盖目标；源仍在时，
			// “目标已存在”通常只是旧版本，不能据此跳过重试（Windows 覆盖常见 EPERM）。
			// 目录移动与跨盘事务不接受目标已存在，仍保留现场交启动恢复核对。
			if (!sourceExists && destinationExists && acceptLanded) return;
			if (!sourceExists || (!acceptLanded && destinationExists) || attempt === maxAttempts - 1) throw error;
			await waitForRetry(Math.min(1000, baseDelayMs * (2 ** attempt)));
		}
	}
}

/** 保留原用户消息的 id/turn/metadata 等字段，只替换 content。 */
function repairedUserMessageData(node, content) {
	const raw = node?.data !== null && typeof node?.data === "object" ? node.data : {};
	const wrapped = raw.message !== null && typeof raw.message === "object" ? raw.message : undefined;
	const base = wrapped ?? raw;
	const next = {
		...base,
		content,
	};
	if (typeof next.id !== "string" || next.id === "") next.id = `dsh-destroyer-image-${randomUUID()}`;
	if (typeof next.role !== "string" || next.role === "") next.role = "user";
	if (next.source === undefined) next.source = { kind: "user" };
	return wrapped === undefined ? next : { ...raw, message: next };
}

/**
 * 会话未加载时直接修复磁盘日志。
 *
 * 只修宿主实际读取的当前日志；原字节完全保留，只在末尾追加一个帧/一行。
 * 写回前回读原文件，发现宿主/其它进程已改动就放弃，不覆盖新事件。
 */
async function offlineFixImages(ctx, sessionId, logger) {
	const location = await locateSession(ctx, sessionId);
	if (location.dirs.length === 0) {
		return { ok: false, code: "not-found", message: "磁盘上找不到这个会话的日志，未做任何修改" };
	}
	if (location.dirs.length !== 1) {
		return { ok: false, code: "session-ambiguous", message: "磁盘上找到多个同 id 会话目录，为避免修错已停止" };
	}
	if (typeof zstdCompressSync !== "function") {
		return { ok: false, code: "unsupported", message: "当前 Node 没有 zstd 压缩，不能安全追加会话事件" };
	}

	const dir = location.dirs[0];
	const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
	let current;
	let original;
	let decoded;
	let nodes;
	try {
		current = await currentSessionLogFile(dir);
		original = await readFile(current.file);
		decoded = decodeSessionLogEvents(original, current.compressed);
		nodes = foldSurfaceNodes(decoded.events);
	} catch (error) {
		logger.warn(`offline image preflight failed: ${error.message}`);
		return { ok: false, code: "unsupported-log", message: `离线读取会话日志失败，未修改文件：${error.message}` };
	}

	const before = countBrokenImages(nodes);
	let maxSeq = decoded.maxSeq;
	const appended = [];
	const repaired = [];
	for (const node of nodes) {
		if (node?.type !== "user/message") continue;
		const message = node.data?.message ?? node.data;
		const result = stripBrokenImages(message?.content);
		if (result.changed === 0) continue;
		const event = {
			type: "user/message",
			seq: ++maxSeq,
			time: Date.now(),
			data: repairedUserMessageData(node, result.content),
			surfaceOp: { op: "replace", startSeq: node.seq, endSeq: node.seq },
			sourceEventSeqs: [node.seq],
		};
		appended.push(event);
		repaired.push({ seq: node.seq, newSeq: event.seq, replaced: result.changed, lost: result.lost });
	}
	if (before === 0 || appended.length === 0) {
		return { ok: true, sessionId, broken: before, repaired: [], remaining: before, offline: true };
	}

	let backup = `${current.file}.bak-fix-images-${stamp}`;
	for (let index = 2; await pathExists(backup); index += 1) backup = `${current.file}.bak-fix-images-${stamp}-${index}`;
	const tmp = `${current.file}.fix-images-tmp-${process.pid}-${randomUUID()}`;
	let backupReady = false;
	try {
		await copyFile(current.file, backup);
		backupReady = true;
		if (!(await readFile(current.file)).equals(original)) {
			throw Object.assign(new Error("会话日志在修复前被其它进程改写，已取消写回"), { code: "source-changed" });
		}
		const additionText = `${decoded.trailingNewline ? "" : "\n"}${appended.map((event) => `${JSON.stringify(event)}\n`).join("")}`;
		const addition = decoded.compressed ? zstdCompressSync(Buffer.from(additionText, "utf8")) : Buffer.from(additionText, "utf8");
		await writeFile(tmp, Buffer.concat([original, addition]), { flag: "wx" });
		if (!(await readFile(current.file)).equals(original)) {
			throw Object.assign(new Error("会话日志在修复写回前再次变化，已取消覆盖"), { code: "source-changed" });
		}
		await renameWithTransientRetry(tmp, current.file, { acceptLanded: true });
	} catch (error) {
		await unlink(tmp).catch(() => {});
		logger.warn(`offline image write failed: ${error.message}`);
		if (error?.code === "source-changed") {
			return { ok: false, code: "source-changed", message: `文件已变化，未覆盖会话日志：${error.message}`, backup };
		}
		if (!backupReady) {
			return { ok: false, code: "backup-failed", message: `修复前备份失败，未改动会话：${error.message}` };
		}
		if (backupReady) {
			try {
				await copyFile(backup, current.file);
			} catch (rollbackError) {
				logger.error(`offline image rollback failed for ${current.file}: ${rollbackError.message}`);
			}
		}
		return { ok: false, code: "write-failed", message: `写入修复事件失败，已用备份回滚：${error.message}`, backup };
	}

	let remaining;
	try {
		const finalDecoded = decodeSessionLogEvents(await readFile(current.file), decoded.compressed);
		remaining = countBrokenImages(foldSurfaceNodes(finalDecoded.events));
	} catch (error) {
		try {
			await copyFile(backup, current.file);
		} catch (rollbackError) {
			logger.error(`offline image verify rollback failed for ${current.file}: ${rollbackError.message}`);
		}
		return { ok: false, code: "write-failed", message: `修复后回读失败，已用备份回滚：${error.message}`, backup };
	}
	logger.info(`offline fixed ${before - remaining} broken image block(s) in ${sessionId}; ${remaining} left untouched`);
	return {
		ok: true,
		sessionId,
		broken: before,
		repaired,
		remaining,
		offline: true,
		backups: [backup],
	};
}

/** 在线修复也要留一份修复前日志；宿主 append 无法回滚，备份至少可人工恢复。 */
async function backupLiveSessionLog(ctx, sessionId, logger) {
	try {
		const location = await locateSession(ctx, sessionId);
		if (location.dirs.length !== 1) return { ok: false, message: "无法唯一定位会话日志，未做任何修改" };
		const current = await currentSessionLogFile(location.dirs[0]);
		const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
		let backup = `${current.file}.bak-fix-images-live-${stamp}`;
		for (let index = 2; await pathExists(backup); index += 1) backup = `${current.file}.bak-fix-images-live-${stamp}-${index}`;
		await copyFile(current.file, backup);
		return { ok: true, backup };
	} catch (error) {
		logger.warn(`live image backup failed: ${error.message}`);
		return { ok: false, message: error.message };
	}
}

// ---------------------------------------------------------------- 工作区式回收站

/**
 * 回收站工作区路径：一个真实目录，也是被回收会话的 cwd。
 *
 * 优先级（都在**同步**读里算，因为 `earlyRelocateTrash` 跑在登记表初始化之前，
 * 那时候异步的 `loadLocalConfig` 还没落地）：
 *
 *   1. 本机设置 `~/.dsh/destroyer.local.json` 的 `trash.root`（显式指定，会触发迁移）；
 *   2. 登记表里已有的回收站工作区（建过就不再挪，用户加工作区不会把回收站搬走）；
 *   3. **其他工作区的公共父目录**下的 `回收站`（"跟其他工作区在同一个母地址"）；
 *   4. 都没有才退回 DSH 数据目录 `<DSH_HOME>/trash/sessions`。
 */
function legacyDefaultTrashPath() {
	return join(attachmentsHome(), "trash", "sessions");
}

function configuredTrashRoot() {
	let value = null;
	try {
		const parsed = JSON.parse(readFileSync(join(attachmentsHome(), LOCAL_CONFIG_NAME), "utf8"));
		const root = parsed?.trash?.root;
		if (typeof root === "string" && root.trim() !== "") value = root;
	} catch {
		/* 没有本机设置（或者不是合法 JSON）就看下面 */
	}
	return value;
}

/** 登记表里的工作区（同步读；读不到返回空数组）。 */
function workspaceRecordsSync() {
	const file = join(attachmentsHome(), "storages", "workspace.json");
	try {
		const data = JSON.parse(readFileSync(file, "utf8"));
		const tables = data?.tables?.workspaces;
		if (tables === null || tables === undefined || typeof tables !== "object") return [];
		return Object.entries(tables)
			.map(([id, value]) => ({
				id,
				path: typeof value?.path === "string" ? value.path : "",
				title: typeof value?.title === "string" ? value.title : "",
			}))
			.filter((item) => item.path !== "");
	} catch {
		return [];
	}
}

function splitSegments(path) {
	const trimmed = String(path).replace(/[\\/]+$/, "");
	const parsed = parse(trimmed);
	const rest = trimmed.slice(parsed.root.length).split(/[\\/]+/).filter((item) => item !== "");
	return { root: parsed.root, segments: rest };
}

/** 一组路径的公共父目录；跨盘、或在盘符根就返回 undefined（那种位置不能当回收站）。 */
function commonWorkspaceParent(paths) {
	let root;
	let common;
	for (const path of paths) {
		const { root: currentRoot, segments } = splitSegments(path);
		if (root === undefined) {
			root = currentRoot;
			common = segments;
		} else {
			if (currentRoot.toLowerCase() !== root.toLowerCase()) return undefined;
			let i = 0;
			while (i < common.length && i < segments.length && common[i].toLowerCase() === segments[i].toLowerCase()) i += 1;
			common = common.slice(0, i);
		}
		if (common === undefined || common.length === 0) return undefined;
	}
	if (root === undefined || common === undefined || common.length === 0) return undefined;
	return join(root, ...common);
}

/** 默认位置：其他工作区的公共父目录 + `回收站`。 */
function computedTrashRoot() {
	const home = attachmentsHome().replace(/[\\/]+$/, "").toLowerCase();
	const paths = workspaceRecordsSync()
		.map((item) => item.path)
		.filter((path) => {
			const normalized = path.replace(/[\\/]+$/, "").toLowerCase();
			// 旧默认回收站本身、DSH 数据目录下的东西都不参与计算
			if (normalized === home || normalized.startsWith(`${home}\\`) || normalized.startsWith(`${home}/`)) return false;
			return splitSegments(path).segments.length > 0;
		});
	let parent = commonWorkspaceParent(paths);
	if (parent === undefined) return undefined;
	// 公共部分正好就是某个工作区本身（只有一个工作区、或互为父子）：往上取一层。
	if (paths.some((path) => isSamePath(path, parent))) parent = dirname(parent);
	if (splitSegments(parent).segments.length === 0) return undefined; // 盘符根不能当回收站
	const candidate = join(parent, TRASH_WORKSPACE_TITLE);
	// 别和某个真实工作区撞路径
	if (paths.some((path) => isSamePath(path, candidate))) return undefined;
	return candidate;
}

let trashRootCache;
function trashWorkspacePath() {
	const configFile = join(attachmentsHome(), LOCAL_CONFIG_NAME);
	if (trashRootCache !== undefined && trashRootCache.configFile === configFile) return trashRootCache.value;
	const configured = configuredTrashRoot();
	let value = configured;
	if (value === null) {
		const records = workspaceRecordsSync();
		// 只认已知的旧默认路径；同名标题不能证明它是插件回收站。
		const registered = records.find((item) => isSamePath(item.path, legacyDefaultTrashPath()));
		value = registered?.path ?? computedTrashRoot() ?? legacyDefaultTrashPath();
	}
	trashRootCache = { configFile, value };
	return value;
}

const TRASH_SIDECAR = ".trash.json";
const TRASH_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

function trashDaysLeft(meta, now = Date.now()) {
	if (!Number.isFinite(meta?.expireAt)) return 0;
	const remaining = meta.expireAt - now;
	if (remaining <= 0) return 0;
	return Math.max(0, Math.round(remaining / (24 * 60 * 60 * 1000)));
}

/** 找到（或建出）回收站工作区；没有它也能工作，只是会话暂时不在侧栏。 */

async function readTrashSidecar(dir) {
	try {
		const parsed = JSON.parse(await readFile(join(dir, TRASH_SIDECAR), "utf8"));
		return parsed !== null && typeof parsed === "object" ? parsed : undefined;
	} catch {
		return undefined;
	}
}

async function writeJsonAtomic(file, data) {
	const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
	try {
		await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
		await renameWithTransientRetry(tmp, file, { acceptLanded: true });
		return true;
	} catch {
		await rm(tmp, { force: true }).catch(() => {});
		return false;
	}
}

async function writeTrashSidecar(dir, data) {
	return await writeJsonAtomic(join(dir, TRASH_SIDECAR), data);
}

const RETIRED_RESTORE_MARKER_RE = /^\.(?:trash|move)\.restored-\d+-[0-9a-f-]+\.json$/u;

/** 恢复时先作废旧移动标记，再退休回收侧车；旧 .move.json 绝不能把已恢复会话再次搬走。 */
async function retireTrashSidecar(dir, sessionId, logger, hooks = {}) {
	const renameImpl = hooks.rename ?? rename;
	const unlinkImpl = hooks.unlink ?? unlink;
	const active = join(dir, TRASH_SIDECAR);
	const moveActive = join(dir, MOVE_SIDECAR);
	const token = `${Date.now()}-${randomUUID()}`;
	const retired = join(dir, `.trash.restored-${token}.json`);
	const retiredMove = join(dir, `.move.restored-${token}.json`);
	const retiredFiles = [];
	const retireOne = async (source, target, required) => {
		if (!required && !(await pathExists(source))) return { ok: true, missing: true };
		try {
			await renameImpl(source, target);
			retiredFiles.push(target);
			return { ok: true, retired: true };
		} catch (error) {
			if (error?.code === "ENOENT") return { ok: true, missing: true };
			try {
				await unlinkImpl(source);
				return { ok: true, retired: false };
			} catch (unlinkError) {
				if (unlinkError?.code === "ENOENT") return { ok: true, missing: true };
				return { ok: false, message: `${error.message}；${unlinkError.message}` };
			}
		}
	};
	const moveResult = await retireOne(moveActive, retiredMove, false);
	if (!moveResult.ok) {
		logger.warn(`restore ${sessionId}: 旧移动标记退休失败，回收侧车仍保留（${moveResult.message}）`);
		return { ok: false, code: "move-retire-failed", message: moveResult.message };
	}
	const trashResult = await retireOne(active, retired, true);
	if (!trashResult.ok) {
		logger.warn(`restore ${sessionId}: 回收站标记退休失败（${trashResult.message}）`);
		return { ok: false, code: "trash-retire-failed", message: trashResult.message };
	}
	let recordRemoved = true;
	// 连前几次未能清掉的严格命名退休文件一起收尾；失败则由下次启动再扫。
	for (const file of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
		if (!file.isFile() || !RETIRED_RESTORE_MARKER_RE.test(file.name)) continue;
		try {
			await unlinkImpl(join(dir, file.name));
		} catch (error) {
			recordRemoved = false;
			logger.warn(`restore ${sessionId}: 已退休记录暂未清掉：${join(dir, file.name)}（${error.message}）`);
		}
	}
	return { ok: true, retired: trashResult.retired === true, alreadyRetired: trashResult.missing === true, moveRetired: !moveResult.missing, recordRemoved };
}

/** 启动时清掉历史退休标记；只匹配本插件严格命名，不碰会话日志或用户文件。 */
async function cleanupRetiredRestoreMarkers(ctx, logger) {
	let removed = 0;
	for (const candidate of candidateRoots(ctx)) {
		for (const project of await readdir(candidate.root, { withFileTypes: true }).catch(() => [])) {
			if (!project.isDirectory()) continue;
			for (const session of await readdir(join(candidate.root, project.name), { withFileTypes: true }).catch(() => [])) {
				if (!session.isDirectory() || session.name.startsWith(".")) continue;
				const dir = join(candidate.root, project.name, session.name);
				for (const file of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
					if (!file.isFile() || !RETIRED_RESTORE_MARKER_RE.test(file.name)) continue;
					try {
						await unlink(join(dir, file.name));
						removed += 1;
					} catch (error) {
						logger.warn(`retired marker cleanup deferred: ${join(dir, file.name)}（${error.message}）`);
					}
				}
			}
		}
	}
	return removed;
}

/** 扫出所有带 .trash.json 的会话目录。 */
/** 严格校验 sidecar：只有本插件写的、字段齐全的记录才算回收站条目。 */function isTrashSidecarValid(meta, dirName) {
	if (meta === null || typeof meta !== "object") return false;
	if (meta.version !== 1 && meta.version !== 2) return false;
	if (typeof meta.sessionId !== "string" || !SESSION_ID_RE.test(meta.sessionId)) return false;
	if (typeof dirName === "string" && dirName !== meta.sessionId && dirName !== encodeSegment(meta.sessionId)) return false;
	if (!Number.isFinite(meta.expireAt) || meta.expireAt <= 0) return false;
	if (!Number.isFinite(meta.deletedAt)) return false;
	if (typeof meta.originalCwd !== "string" || !isAbsolute(meta.originalCwd)) return false;
	if (isSamePath(meta.originalCwd, trashWorkspacePath())) return false;
	if (meta.originalDir !== undefined) {
		if (typeof meta.originalDir !== "string" || !isAbsolute(meta.originalDir)) return false;
		if (basename(meta.originalDir) !== meta.sessionId && basename(meta.originalDir) !== encodeSegment(meta.sessionId)) return false;
		if (!isSamePath(basename(dirname(meta.originalDir)), projectKey(meta.originalCwd))) return false;
	}
	return true;
}

/** 从回收站工作区的 sessionIds 兜底找出条目（sidecar 扫描可能因为 root 不同而漏掉）。 */

async function scanTrashed(ctx) {
	const items = [];
	for (const candidate of candidateRoots(ctx)) {
		let projects;
		try {
			projects = await readdir(candidate.root, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const project of projects) {
			if (!project.isDirectory()) continue;
			const projectDir = join(candidate.root, project.name);
			let sessions;
			try {
				sessions = await readdir(projectDir, { withFileTypes: true });
			} catch {
				continue;
			}
			for (const session of sessions) {
				if (!session.isDirectory()) continue;
				const dir = join(projectDir, session.name);
				const meta = await readTrashSidecar(dir);
				if (meta === undefined) continue;
				if (!isTrashSidecarValid(meta, session.name)) {
					continue;
				}
				// 不按 ID 去重：重复回收条目必须由写操作明确阻断，而不是悄悄选第一份。
				items.push({ dir, meta });
			}
		}
	}
	return items;
}

/**
 * 在宿主登记表加载前收敛回收条目的重复 membership。
 * 只处理有有效侧车且会话头能明确指认原工作区或回收站的目录；冲突或读不懂时不动账本。
 */
async function syncReconciledMembershipInMemory(ctx, entry, keepId, keepPath, logger) {
	const registry = ctx.get?.("workspaceRegistry");
	if (registry === undefined || registry === null || typeof registry.list !== "function") return { ok: true, mode: "disk-only" };
	const sessionId = entry.meta.sessionId;
	try {
		// 先让公开索引读取磁盘上的新会话头，再走公开 attach；只有旧缓存仍拒绝时才用受能力检测的兜底。
		await reindexSession(ctx, entry.dir, logger);
		let attached = await attachToWorkspace(ctx, keepId, sessionId, logger);
		if (!attached) {
			const force = await forceWorkspaceMembership(ctx, sessionId, keepId, logger);
			attached = force.ok === true;
			if (!attached) logger.warn(`reconcile ${sessionId}: 内存登记兜底不可用（${force.reason}）`);
		}
		if (attached) await detachFromOtherWorkspaces(ctx, sessionId, keepId, logger);
		const list = registry.list();
		const owners = list.filter((workspace) => workspaceHasSession(workspace, sessionId)).map((workspace) => workspace.id);
		const target = list.find((workspace) => workspace.id === keepId);
		const pathsReady = !(registry.sessionPaths instanceof Map) ||
			(isSamePath(registry.sessionPaths.get(sessionId), target?.path ?? keepPath));
		let rawOwners;
		if (typeof registry.table?.entries === "function") {
			rawOwners = [...registry.table.entries()].filter(([, record]) => record?.sessionIds?.includes(sessionId) === true).map(([id]) => id);
		}
		const rawReady = rawOwners === undefined || (rawOwners.length === 1 && rawOwners[0] === keepId);
		const ok = owners.length === 1 && owners[0] === keepId && pathsReady && rawReady;
		if (!ok) logger.warn(`reconcile ${sessionId}: 内存回读未收敛 owners=${owners.join(",")} raw=${rawOwners?.join(",") ?? "n/a"} paths=${pathsReady}`);
		return { ok, mode: attached ? "runtime" : "unavailable" };
	} catch (error) {
		logger.warn(`reconcile ${sessionId}: 内存登记同步失败：${error.message}`);
		return { ok: false, mode: "failed", message: error.message };
	}
}

function sessionDirectoryMatchesCwd(ctx, dir, cwd) {
	if (typeof cwd !== "string" || cwd === "") return false;
	return candidateRoots(ctx).some((candidate) => isSamePath(dir, join(candidate.root, projectKey(cwd), basename(dir))));
}

/** 旧版缺 originalDir 时可推导；一旦提供就必须同时匹配存储根、原 cwd 工程和会话身份。 */
function validatedOriginalDir(ctx, meta) {
	if (meta?.originalDir === undefined) return undefined;
	const dir = meta.originalDir;
	if (typeof dir !== "string" || !isAbsolute(dir) || typeof meta.originalCwd !== "string") throw new Error("回收站记录中的 originalDir 无效");
	const valid = candidateRoots(ctx).some((candidate) =>
		isSamePath(dirname(dir), join(candidate.root, projectKey(meta.originalCwd))) &&
		(basename(dir) === meta.sessionId || basename(dir) === encodeSegment(meta.sessionId)));
	if (!valid) throw new Error("回收站记录中的 originalDir 越出会话存储根或与原工作区不匹配，已停止恢复");
	return dir;
}

/**
 * 在宿主登记表加载前收敛回收条目的重复 membership。
 * 热加载时同时回读并同步内存；已明确请求恢复且文件确已回到原目录的条目，最后才退休侧车。
 */
async function reconcileTrashMembershipAtStartup(ctx, logger) {
	const registryFile = join(attachmentsHome(), "storages", "workspace.json");
	let data;
	try {
		data = JSON.parse(await readFile(registryFile, "utf8"));
	} catch (error) {
		if (error?.code !== "ENOENT") logger.warn(`trash membership startup reconciliation deferred: ${error.message}`);
		return { repaired: 0, skipped: "registry-unreadable" };
	}
	const tables = data?.tables?.workspaces;
	if (tables === null || typeof tables !== "object" || Array.isArray(tables)) return { repaired: 0, skipped: "invalid-registry" };
	const trashId = Object.keys(tables).find((id) => isSamePath(tables[id]?.path, trashWorkspacePath()));
	const decisions = new Map();
	for (const entry of await scanTrashed(ctx)) {
		const id = entry.meta.sessionId;
		const header = await readHeaderFromDir(entry.dir).catch(() => undefined);
		if (typeof header?.cwd !== "string") continue;
		let keepId = trashId;
		let restoredAtOriginal = false;
		const headerAtOriginal = isSamePath(header.cwd, entry.meta.originalCwd);
		let originalDir;
		try { originalDir = validatedOriginalDir(ctx, entry.meta); }
		catch (error) { logger.warn(`reconcile ${id}: ${error.message}`); continue; }
		const physicalAtOriginal = originalDir !== undefined ? isSamePath(entry.dir, originalDir) : sessionDirectoryMatchesCwd(ctx, entry.dir, entry.meta.originalCwd);
		// 只有明确的恢复意图 + 原目录 + 原 cwd 才能回到原工作区；普通有效侧车一律保留回收站归属。
		if (entry.meta.restoreRequested === true && headerAtOriginal && physicalAtOriginal) {
			const byId = tables[entry.meta.workspaceId];
			keepId = byId !== undefined && isSamePath(byId.path, entry.meta.originalCwd)
				? entry.meta.workspaceId
				: Object.keys(tables).find((workspaceId) => isSamePath(tables[workspaceId]?.path, entry.meta.workspacePath ?? entry.meta.originalCwd));
			restoredAtOriginal = true;
		}
		if (keepId === undefined || tables[keepId] === undefined) continue;
		const physicalInTrash = sessionDirectoryMatchesCwd(ctx, entry.dir, trashWorkspacePath());
		const decision = { keepId, entry, restoredAtOriginal, needsTrashRelocation: keepId === trashId && !physicalInTrash };
		if (decisions.has(id) && decisions.get(id)?.keepId !== keepId) {
			logger.warn(`trash membership reconciliation skipped ${id}: conflicting sidecars`);
			decisions.set(id, null);
		} else if (decisions.get(id) !== null) decisions.set(id, decision);
	}

	// 先收敛已加载的内存 registry，再基于最新磁盘账本做最小 membership 合并。
	// 这样宿主之后的正常持久化不会再拿旧内存覆盖刚刚修好的磁盘。
	let memoryPending = 0;
	const queued = new Set();
	const memoryResults = new Map();
	for (const [sessionId, decision] of decisions) {
		if (decision === null) continue;
		// 启动自愈会为「文件还在原目录、账本已进回收站」的活跃会话走 force 兜底；
		// 但没有文件搬移的回滚/完成动作，必须在首次 reindex 前就登记延迟归属，
		// 否则宿主随后重建 header 索引会把刚挂上的成员再次剪掉，掉进「未分组」。
		if (decision.needsTrashRelocation) {
			const targetPath = tables[decision.keepId]?.path;
			if (typeof targetPath === "string" && targetPath !== "") rememberDeferredWorkspace(sessionId, targetPath);
		}
		const memory = await syncReconciledMembershipInMemory(ctx, decision.entry, decision.keepId, tables[decision.keepId]?.path, logger);
		memoryResults.set(sessionId, memory);
		if (decision.needsTrashRelocation || !memory.ok) {
			pendingWork.add(sessionId);
			queued.add(sessionId);
		}
		if (!memory.ok) {
			memoryPending += 1;
			if (decision.restoredAtOriginal) await writeTrashSidecar(decision.entry.dir, { ...decision.entry.meta, restoreRequested: true, restoreCleanupPending: true });
		}
	}

	const latest = JSON.parse(await readFile(registryFile, "utf8"));
	const latestTables = latest?.tables?.workspaces;
	if (latestTables === null || typeof latestTables !== "object" || Array.isArray(latestTables)) throw new Error("回收站自愈重读账本时格式失效，未继续写入");
	const changed = new Set();
	for (const [sessionId, decision] of decisions) {
		if (decision === null || memoryResults.get(sessionId)?.ok !== true) continue;
		for (const [workspaceId, record] of Object.entries(latestTables)) {
			const ids = Array.isArray(record?.sessionIds) ? record.sessionIds : [];
			let nextIds;
			if (workspaceId === decision.keepId) {
				const first = ids.indexOf(sessionId);
				// 已在目标工作区时保持原位置，避免启动对账反复改动手动排序；
				// 缺失时才放到最前，重复时只保留第一份。
				nextIds = first < 0
					? [sessionId, ...ids]
					: ids.filter((id, index) => id !== sessionId || index === first);
			} else {
				nextIds = ids.filter((id) => id !== sessionId);
			}
			const sameOrder = nextIds.length === ids.length && nextIds.every((id, index) => id === ids[index]);
			if (!sameOrder) {
				latestTables[workspaceId] = { ...record, sessionIds: nextIds, updatedAt: new Date().toISOString() };
				changed.add(workspaceId);
			}
		}
	}
	let backup;
	let check = latest;
	if (changed.size > 0) {
		backup = `${registryFile}.bak-membership-${backupStamp()}-${randomUUID()}`;
		await copyFile(registryFile, backup);
		const next = { ...latest, tables: { ...latest.tables, workspaces: latestTables } };
		if (!(await writeJsonAtomic(registryFile, next))) throw new Error(`回收站重复登记修复写入失败，原账本备份在 ${backup}`);
		check = JSON.parse(await readFile(registryFile, "utf8"));
	}

	let retired = 0;
	let retireFailed = 0;
	for (const [sessionId, decision] of decisions) {
		if (decision === null || memoryResults.get(sessionId)?.ok !== true) continue;
		// 写盘后再各回读一次；两边没有同时收敛就不退休任何标记。
		const finalMemory = await syncReconciledMembershipInMemory(ctx, decision.entry, decision.keepId, tables[decision.keepId]?.path, logger);
		let diskReady = false;
		if (finalMemory.ok) {
			try {
				// 最终内存同步也可能触发宿主持久化，必须重新读磁盘，不能用同步前的 check。
				const finalCheck = JSON.parse(await readFile(registryFile, "utf8"));
				const owners = Object.entries(finalCheck?.tables?.workspaces ?? {}).filter(([, record]) => record?.sessionIds?.includes(sessionId) === true).map(([id]) => id);
				diskReady = owners.length === 1 && owners[0] === decision.keepId;
			} catch (error) {
				logger.warn(`reconcile ${sessionId}: 最终磁盘回读失败，保留重试状态（${error.message}）`);
			}
		}
		if (!finalMemory.ok || !diskReady) {
			memoryPending += 1;
			pendingWork.add(sessionId);
			queued.add(sessionId);
			if (decision.restoredAtOriginal) await writeTrashSidecar(decision.entry.dir, { ...decision.entry.meta, restoreRequested: true, restoreCleanupPending: true });
			logger.warn(`reconcile ${sessionId}: 最终回读未收敛 memory=${finalMemory.ok} disk=${diskReady}，保留重试状态`);
			continue;
		}
		if (decision.restoredAtOriginal) {
			const retirement = await retireTrashSidecar(decision.entry.dir, sessionId, logger);
			if (!retirement.ok) {
				retireFailed += 1;
				await writeTrashSidecar(decision.entry.dir, { ...decision.entry.meta, restoreRequested: true, restoreCleanupPending: true });
				pendingWork.add(sessionId);
				queued.add(sessionId);
				logger.warn(`reconcile ${sessionId}: 账本已恢复，但回收侧车退休失败，保留明确待收尾状态`);
				continue;
			}
			retired += 1;
		}
		if (!decision.needsTrashRelocation) {
			pendingWork.delete(sessionId);
			pendingRestoreRetries.delete(sessionId);
		}
	}
	const repaired = changed.size === 0 && retired === 0 ? 0 : [...decisions.values()].filter((decision) => decision !== null).length;
	if (repaired > 0 || retired > 0 || memoryPending > 0 || queued.size > 0) {
		logger.warn(`trash membership startup reconciliation: repaired=${repaired}, retired=${retired}, memoryPending=${memoryPending}, queued=${queued.size}, retireFailed=${retireFailed}; backup=${backup ?? "not-needed"}`);
		note(`启动自愈：修正 ${repaired} 条工作区登记，退休 ${retired} 条已恢复侧车${queued.size > 0 ? `，${queued.size} 条进入补搬/收尾队列` : ""}`);
	}
	return { repaired, retired, retireFailed, memoryPending, queued: queued.size, backup };
}

/** 把一个会话（连带子孙）改成属于回收站工作区。 */

// ---------------------------------------------------------------- 「移到其他工作区」的延迟标记

/**
 * 运行期把会话搬进另一个工作区时，宿主登记表的索引不会更新（它只在启动时重建），
 * 所以 `attachSession` 经常挂不上。这时不报错卡住，而是留一张 `.move.json`：
 * 下次启动、登记表就绪之前把文件搬过去，再由引导把它挂到目标工作区。
 */
const MOVE_SIDECAR = ".move.json";

async function readMoveMarker(dir) {
	try {
		const parsed = JSON.parse(await readFile(join(dir, MOVE_SIDECAR), "utf8"));
		return parsed !== null && typeof parsed === "object" ? parsed : undefined;
	} catch {
		return undefined;
	}
}

async function writeMoveMarker(dir, data) {
	if (!(await writeJsonAtomic(join(dir, MOVE_SIDECAR), data))) return false;
	// 发布后必须能读回同一条登记，不能把“写过临时文件”当作成功。
	return (await readMoveMarker(dir))?.sessionId === data.sessionId;
}

async function removeMoveMarker(dir) {
	if (typeof dir !== "string" || dir === "") return false;
	try { await unlink(join(dir, MOVE_SIDECAR)); }
	catch (error) { if (error?.code !== "ENOENT") return false; }
	return (await readMoveMarker(dir)) === undefined;
}

/** 只有账本归属已经提交后才可清除移动意图；清除失败要明说，让下次启动做空操作复核。 */
async function settleMoveMarkerAfterMembership(dir, sessionId, logger) {
	if (typeof dir !== "string" || !(await pathExists(join(dir, MOVE_SIDECAR)))) return true;
	if (await removeMoveMarker(dir)) return true;
	logger.warn(`move ${sessionId}: 工作区登记已完成，但旧 .move.json 暂未删除；下次启动将复核，不会重复搬动已到位文件`);
	return false;
}

/** 扫出所有带 `.move.json` 的会话目录（回收站里的不算：回收优先）。 */
async function scanMoveMarked(ctx) {
	const items = [];
	for (const candidate of candidateRoots(ctx)) {
		let projects;
		try {
			projects = await readdir(candidate.root, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const project of projects) {
			if (!project.isDirectory()) continue;
			const projectDir = join(candidate.root, project.name);
			let sessions;
			try {
				sessions = await readdir(projectDir, { withFileTypes: true });
			} catch {
				continue;
			}
			for (const session of sessions) {
				if (!session.isDirectory()) continue;
				const dir = join(projectDir, session.name);
				const meta = await readMoveMarker(dir);
				if (meta === undefined) continue;
				if (typeof meta.sessionId !== "string" || meta.sessionId === "") continue;
				if (meta.sessionId !== session.name && encodeSegment(meta.sessionId) !== session.name) continue;
				if (typeof meta.workspacePath !== "string" || !isAbsolute(meta.workspacePath)) continue;
				if ((await readTrashSidecar(dir)) !== undefined) continue;
				items.push({ dir, meta });
			}
		}
	}
	return items;
}

/** 从回收站恢复：cwd 改回原工作区，重新登记；连子孙一起。 */

/** 回收站里永久删除（连带子孙），顺带删原工作区里属于它的文件夹。 */
/** 读会话目录里的日志原始字节（不解压，留着后台处理）。 */
async function readSessionRaw(dir) {
	// 删除前必须完整持有本目录日志；任何读取失败都向上抛出，阻断 rm。
	// 不能用“读到的部分”继续做附件去引用，否则可能误删仍被未读内容引用的对象。
	let names;
	try {
		names = (await readdir(dir)).filter((entryName) => SESSION_LOG_RE.test(entryName));
	} catch (error) {
		throw new Error(`读取会话目录失败：${dir}（${error.message}）`, { cause: error });
	}
	const buffers = [];
	for (const name of names) {
		try {
			buffers.push(await readFile(join(dir, name)));
		} catch (error) {
			throw new Error(`读取会话日志失败：${join(dir, name)}（${error.message}）`, { cause: error });
		}
	}
	return buffers;
}

/** 附件去引用必须返回真实结果；只有全部完成后才能删除持久事务。 */
async function cleanupAfterPurge(ctx, pending, logger) {
	const results = [];
	for (const item of pending) {
		try {
			let text = "";
			for (const buffer of item.raw) {
				text += buffer.length > 3 && buffer[0] === ZSTD_MAGIC[0] && buffer[1] === ZSTD_MAGIC[1]
					? decompressZstdFrames(buffer)
					: buffer.toString("utf8");
			}
			await removeSessionScreenshots(text, logger);
			const shas = collectAttachmentShas(text);
			if (shas.size > 0) {
				const roots = candidateRoots(ctx).map((candidate) => candidate.root).filter((root) => typeof root === "string" && root !== "");
				const unreferenced = await stillReferencedElsewhere(roots, new Set(), shas, logger);
				for (const sha of unreferenced) {
					await removeAttachmentObjects(sha);
				}
			}
			results.push({ sessionId: item.sessionId, ok: true });
		} catch (error) {
			logger.warn(`post-purge cleanup ${item.sessionId} failed: ${error.message}`);
			results.push({ sessionId: item.sessionId, ok: false, message: error.message });
		}
	}
	return results;
}

const pendingPurgeTargets = new Map();
function purgeJournalRoot() { return join(attachmentsHome(), "destroyer", "purge-pending"); }

async function loadPendingPurgeTarget(sessionId) {
	let target = pendingPurgeTargets.get(sessionId);
	if (target === undefined) {
		try {
			target = await readPurgeJournal(purgeJournalRoot(), sessionId);
			pendingPurgeTargets.set(sessionId, target);
		} catch (error) {
			if (error?.code === "ENOENT") return undefined;
			throw error;
		}
	}
	return target;
}

async function completePurgedTarget(ctx, target, logger) {
	const { meta, raw, withFolders } = target;
	try {
		const bookkeeping = await detachBookkeeping(ctx, meta.sessionId, logger);
		if (!bookkeeping.ok) {
			return { ok: false, code: "cleanup-failed", directoryRemoved: true, retryable: true, message: "会话目录已删除，但工作区登记清理失败；请重试完成收尾", bookkeeping };
		}
		await forgetSessionEverywhere(ctx, meta.sessionId, logger);
		pendingWork.delete(meta.sessionId);
		let folder = { removed: false, reason: "disabled" };
		if (withFolders) {
			let text = "";
			for (const buffer of raw) {
				text += buffer.length > 3 && buffer[0] === ZSTD_MAGIC[0] && buffer[1] === ZSTD_MAGIC[1]
					? decompressZstdFrames(buffer) : buffer.toString("utf8");
			}
			const cwds = [...new Set([collectSessionCwd(text), meta.originalCwd].filter((cwd) => typeof cwd === "string" && cwd !== ""))];
			const results = [];
			for (const cwd of cwds) results.push({ cwd, ...await removeResolvedSessionWorkspaceFolder(ctx, cwd, meta.sessionId, logger) });
			// “本来就没有／已经不存在”是清理完成，不是失败。真正失败要保留具体 cwd 与原因，不能再丢 reason 后统一误报。
			const benign = (result) => result.removed === true || ["no-cwd", "not-session-folder", "missing:ENOENT", "folder-scan:ENOENT"].includes(result.reason);
			const failed = results.filter((result) => !benign(result));
			folder = {
				removed: results.some((result) => result.removed),
				reason: failed.length === 0 ? "not-session-folder" : failed.map((result) => `${result.cwd}：${result.reason}`).join("；"),
				results,
			};
		}
		await removeIgnoredBackups(meta.sessionId, logger);
		await removeSessionBackups(meta.sessionId, logger, { keepNewest: false });
		return { ok: true, sessionId: meta.sessionId, raw, folder };
	} catch (error) {
		logger.warn(`purge ${meta.sessionId}: cleanup failed after directory removal: ${error.message}`);
		return { ok: false, code: "cleanup-failed", directoryRemoved: true, retryable: true, message: `会话目录已删除，但收尾失败：${error.message}；请重试` };
	}
}

async function finalizePurgedTarget(ctx, target, logger) {
	const [cleanup] = await cleanupAfterPurge(ctx, [{ sessionId: target.meta.sessionId, raw: target.raw }], logger);
	if (cleanup?.ok !== true) return { ok: false, ...cleanup };
	try { await finishPurgeJournal(target); }
	catch (error) { logger.warn(`purge ${target.meta.sessionId}: journal cleanup deferred: ${error.message}`); return { ok: false, message: error.message }; }
	pendingPurgeTargets.delete(target.meta.sessionId);
	return { ok: true };
}

/** 重启后继续上次已获用户确认的永久删除；目录若重新出现且内容变化则冻结，不猜测删除。 */
async function recoverPendingPurges(ctx, logger) {
	let targets;
	try {
		targets = await listPurgeJournals(purgeJournalRoot(), (problem) => {
			logger.warn(`purge journal ${problem.sessionId}: ${problem.code}: ${problem.message}`);
		});
	}
	catch (error) { logger.warn(`purge journal scan failed: ${error.message}`); return { recovered: 0, failed: 1 }; }
	let recovered = 0;
	let failed = 0;
	for (const persisted of targets) {
		const id = persisted.meta.sessionId;
		await serializeSessionWrites([id], async () => {
			try {
				let target = await loadPendingPurgeTarget(id);
				if (await workPathExists(target.dir)) {
					if (isSessionLive(ctx, id)) throw new Error("永久删除待办中的目录重新出现且会话仍活动，已冻结自动收尾");
					const currentMeta = await readTrashSidecar(target.dir);
					const currentRaw = await readSessionRaw(target.dir);
					target = await beginPurgeJournal(purgeJournalRoot(), { meta: currentMeta, dir: target.dir, raw: currentRaw, withFolders: target.withFolders });
					await rm(target.dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 120 });
				}
				if (await workPathExists(target.dir)) throw new Error("会话目录仍存在，永久删除事务保持未完成");
				purgedSessionIds.add(id);
				target = await markPurgeDirectoryRemoved(purgeJournalRoot(), target);
				pendingPurgeTargets.set(id, target);
				const prepared = preparePurgeBookkeeping(ctx, logger);
				if (!prepared.ok) throw new Error(`工作区登记服务未就绪：${prepared.reason}`);
				const completed = await completePurgedTarget(ctx, target, logger);
				if (!completed.ok) throw new Error(completed.message);
				const finalized = await finalizePurgedTarget(ctx, target, logger);
				if (!finalized.ok) throw new Error(finalized.message ?? "附件收尾尚未完成");
				recovered += 1;
			} catch (error) {
				failed += 1;
				logger.warn(`purge journal recovery deferred for ${id}: ${error.message}`);
			}
		});
	}
	return { recovered, failed };
}

function purgeFailure(sessionId, failure, extra = {}) {
	loggerSafeNote(`purge ${sessionId}: ${failure}`);
	return { ok: false, code: "locked", message: `没能删掉这个对话：${failure}`, purged: [], ...extra };
}

function loggerSafeNote(message) {
	note(message);
}

async function purgeSessionUnlocked(ctx, sessionId, logger, { withChildren = true, withFolders = true, planned } = {}) {
	const lifecycle = purgeLifecycle();
	const all = planned?.all ?? await scanTrashed(ctx);
	const first = all.find((item) => item.meta.sessionId === sessionId);
	if (first === undefined) {
		const pendingTarget = await loadPendingPurgeTarget(sessionId);
		// /purge 不是通用硬删除入口。只有持久事务能授权“目录已删后的收尾”。
		if (pendingTarget === undefined) {
			return { ok: false, code: "not-in-trash", sessionId, purged: [], message: "这个对话不在回收站，永久删除不会处理普通工作区中的会话" };
		}
		lifecycle.begin([sessionId]);
		try {
			if (await workPathExists(pendingTarget.dir)) return { ok: false, code: "purge-target-changed", sessionId, purged: [], retryable: false, message: "永久删除中断后同 ID 目录重新出现；已停止自动删除，请检查持久事务记录" };
			purgedSessionIds.add(sessionId);
			const prepared = preparePurgeBookkeeping(ctx, logger);
			if (!prepared.ok) return { ok: false, code: "bookkeeping-unavailable", directoryRemoved: true, retryable: true, message: `无法核对工作区登记（${prepared.reason}），请重试` };
			const completed = await completePurgedTarget(ctx, pendingTarget, logger);
			if (!completed.ok) return completed;
			const finalized = await finalizePurgedTarget(ctx, pendingTarget, logger);
			if (!finalized.ok) return { ok: false, code: "cleanup-failed", directoryRemoved: true, retryable: true, message: finalized.message ?? "附件收尾尚未完成，持久事务已保留" };
			note(`purge ${sessionId}: 删除收尾重试成功`);
			return { ok: true, sessionId, purged: [sessionId], foldersRemoved: completed.folder.removed ? 1 : 0, retried: true };
		} finally {
			lifecycle.end([sessionId]);
		}
	}

	let targets;
	if (planned?.targets !== undefined) targets = planned.targets;
	else {
		const selected = await trashedOperationTargets(ctx, all, first, withChildren);
		if (selected.error !== undefined) return selected.error;
		targets = selected.targets;
	}
	// 侧车只是回收记录，不是删除授权。物理目录已在回收站，或“回收站位置索引/名单 +
	// 原路径侧车”一致且从未请求恢复，才允许删除。后者是活动会话先回收、文件待搬的正常状态。
	const trashPath = trashWorkspacePath();
	const hasTrashMembership = (id) => {
		try {
			const registry = ctx.get?.("workspaceRegistry");
			const indexedPath = registry?.sessionPaths?.get?.(id);
			// 有明确位置索引时以它为准，防止已恢复会话只靠残留名单被误删。
			if (typeof indexedPath === "string") return isSamePath(indexedPath, trashPath);
			const workspace = registry?.list?.().find((item) => isSamePath(item?.path, trashPath));
			return workspaceHasSession(workspace, id);
		} catch {
			return false;
		}
	};
	const pendingTrashIds = new Set();
	const confirmedTargets = [];
	for (const target of targets) {
		if (await isInsideTrashWorkspace(target.dir, trashPath)) {
			confirmedTargets.push(target);
			continue;
		}
		const header = await readHeaderFromDir(target.dir).catch(() => undefined);
		const pendingTrash = target.meta.restoreRequested !== true &&
			isSamePath(header?.cwd, target.meta.originalCwd) && hasTrashMembership(target.meta.sessionId);
		if (pendingTrash) {
			pendingTrashIds.add(target.meta.sessionId);
			confirmedTargets.push(target);
			continue;
		}
		if (target.meta.sessionId === sessionId) {
			return { ok: false, code: "not-in-trash", sessionId, purged: [], message: "这个对话已不在回收站（可能已恢复），未删除任何文件" };
		}
		logger.warn(`purge ${sessionId}: 子会话 ${target.meta.sessionId} 已不在回收站，跳过旧级联记录`);
	}
	targets = confirmedTargets;
	const targetIds = [...new Set(targets.map((target) => target.meta.sessionId))];
	lifecycle.begin(targetIds);
	try {
		for (const target of targets) {
			note(`purge target ${target.meta.sessionId}: dir=${target.dir}; live=${isSessionLive(ctx, target.meta.sessionId)}`);
		}
		const prepared = preparePurgeBookkeeping(ctx, logger);
		if (!prepared.ok) return purgeFailure(sessionId, `无法核对工作区登记（${prepared.reason}），未删除任何文件`, { code: "bookkeeping-unavailable" });
		// 所有目标都真正关闭后才允许删第一条，避免删到一半才发现子会话无法关闭。
		for (const id of targetIds) {
			const closed = await closeSessionForPurge(ctx, id, logger);
			if (!closed.ok) return { ...closed, sessionId, purged: [] };
		}
		// 关闭后后台可能已把待搬会话送进回收站；先跟上真实位置，再复核全部删除授权。
		for (const target of targets) {
			if (!pendingTrashIds.has(target.meta.sessionId) || await workPathExists(target.dir)) continue;
			const located = await locateSession(ctx, target.meta.sessionId);
			if (sessionAmbiguity(located) !== null || located.dirs.length !== 1) {
				return { ok: false, code: "not-in-trash", sessionId, purged: [], message: "关闭后无法唯一确认会话位置，未删除任何文件" };
			}
			target.dir = located.dirs[0];
		}
		for (const target of targets) {
			if (await isInsideTrashWorkspace(target.dir, trashPath)) continue;
			const header = await readHeaderFromDir(target.dir).catch(() => undefined);
			const stillPendingTrash = pendingTrashIds.has(target.meta.sessionId) && target.meta.restoreRequested !== true &&
				isSamePath(header?.cwd, target.meta.originalCwd) && hasTrashMembership(target.meta.sessionId);
			if (!stillPendingTrash) {
				return { ok: false, code: "not-in-trash", sessionId, purged: [], message: "关闭后回收站归属已变化，未删除任何文件" };
			}
		}

		const purged = [];
		const pending = [];
		const folderNotes = [];
		let foldersRemoved = 0;
		let failure = null;
		let failureResult = null;

		for (const target of targets) {
			const meta = target.meta;
			if (!isTrashSidecarValid(meta, target.dir.split(/[\\/]/).pop())) {
				logger.warn(`purge ${meta.sessionId}: sidecar 校验失败，跳过（不删）`);
				failure = failure ?? "sidecar 校验失败";
				continue;
			}
			const raw = await readSessionRaw(target.dir);
			let journal;
			try {
				// 必须先持久化完整 meta 与原始日志，再删除目录；崩溃后新进程据此继续收尾。
				journal = await beginPurgeJournal(purgeJournalRoot(), { meta, dir: target.dir, raw, withFolders });
				await rm(target.dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 120 });
				if (existsSync(target.dir)) throw new Error("删除调用已返回，但会话目录仍然存在");
			} catch (error) {
				if (existsSync(target.dir)) {
					logger.warn(`purge ${meta.sessionId}: rm/journal failed (${error.message})`);
					failure = failure ?? `${error.code === "purge-target-changed" ? "删除目标已变化" : `删不掉 ${target.dir}`}：${error.message}`;
					failureResult = failureResult ?? { code: error.code === "purge-target-changed" ? "purge-target-changed" : "locked", retryable: error.code !== "purge-target-changed" };
					continue;
				}
			}
			purgedSessionIds.add(meta.sessionId);
			if (journal === undefined) journal = await readPurgeJournal(purgeJournalRoot(), meta.sessionId);
			try { journal = await markPurgeDirectoryRemoved(purgeJournalRoot(), journal); }
			catch (error) { logger.warn(`purge ${meta.sessionId}: 删除阶段落盘失败，启动时仍会按原事务复核：${error.message}`); }
			pendingPurgeTargets.set(meta.sessionId, journal);
			const completed = await completePurgedTarget(ctx, journal, logger);
			if (!completed.ok) {
				failure = failure ?? completed.message;
				failureResult = failureResult ?? completed;
				continue;
			}
			const folder = completed.folder;
			if (folder.removed) foldersRemoved += 1;
			if (!["disabled", "no-cwd", "not-session-folder"].includes(folder.reason)) {
				folderNotes.push({ sessionId: meta.sessionId, reason: folder.reason ?? "独立文件夹清理失败，原因未记录" });
			}
			purged.push(meta.sessionId);
			pending.push(journal);
		}

		// 附件去引用完成前保留 journal；后台失败不会丢失重启恢复能力。
		for (const target of pending) void finalizePurgedTarget(ctx, target, logger).catch((error) => logger.warn(`purge ${target.meta.sessionId}: finalization deferred: ${error.message}`));
		if (failure !== null) {
			logger.warn(`purge ${sessionId}: ${failure}`);
			return {
				...(failureResult ?? {}),
				ok: false,
				code: failureResult?.code ?? "locked",
				message: failure,
				sessionId,
				purged,
				folderNotes,
			};
		}
		logger.info(`purged ${sessionId} (+${purged.length - 1}) from workspace trash; folders=${foldersRemoved}`);
		note(`purge ${sessionId}: 完整提交，purged=${JSON.stringify(purged)}`);
		return { ok: true, sessionId, purged, foldersRemoved, folderNotes, backupDirs: [], cleanupPending: pending.length };
	} finally {
		lifecycle.end(targetIds);
	}
}

/** 启动时清掉过期的回收站条目——和「永久删除」完全一致，连工作区文件夹一起删。 */
async function sweepWorkspaceTrash(ctx, logger) {
	let removed = 0;
	try {
		for (const item of await scanTrashed(ctx)) {
			if (item.meta.restoreRequested === true) continue;
			if (!Number.isFinite(item.meta.expireAt) || item.meta.expireAt > Date.now()) continue;
			// 还开着的会话不删：宿主攥着目录，rm 要么失败、要么删掉后被继续写回。
			// 启动清扫时明确顺延 7 天并留痕；仍不增加运行期间的周期清扫。
			if (isSessionLive(ctx, item.meta.sessionId)) {
				const deferredAt = Date.now();
				const nextMeta = {
					...item.meta,
					expireAt: deferredAt + TRASH_RETENTION_MS,
					liveDeferredAt: deferredAt,
					liveDeferCount: (item.meta.liveDeferCount ?? 0) + 1,
				};
				if (await writeTrashSidecar(item.dir, nextMeta)) {
					logger.info(`sweep: ${item.meta.sessionId} 已到期但仍在使用，已顺延 7 天`);
					note(`回收站到期续期：${item.meta.sessionId} 仍在使用，已顺延 7 天`);
				} else {
					logger.warn(`sweep: ${item.meta.sessionId} 已到期但仍在使用，写入顺延记录失败`);
					note(`回收站到期续期失败：${item.meta.sessionId} 的侧车不可写`);
				}
				continue;
			}
			const result = await purgeSession(ctx, item.meta.sessionId, logger, { withChildren: false, withFolders: true });
			if (result.ok) removed += 1;
		}
	} catch (error) {
		logger.warn(`sweep trash failed: ${error.message}`);
	}
	if (removed > 0) logger.info(`swept ${removed} expired trash item(s)`);
	return removed;
}

// ------------------------------------------------------------ 回收站工作区

const TRASH_WORKSPACE_TITLE = "回收站";

/** 两条路径是不是同一个（Windows 大小写不敏感）。 */
function isSamePath(a, b) {
	const left = typeof a === "string" ? a.replace(/[\\/]+$/, "").toLowerCase() : "";
	const right = typeof b === "string" ? b.replace(/[\\/]+$/, "").toLowerCase() : "";
	return left !== "" && left === right;
}

/**
 * 回收站必须是独立、绝对、非盘符根的目录，不能是普通工作区或其父子目录。
 * 旧默认路径和已登记且标题为「回收站」的同名记录属于历史合法身份，不强制补 marker；
 * 但同名普通工作区不会被静默接管。计算默认位置的纯函数保持原规则不变。
 */
function validateTrashRoot(wanted, workspaces = workspaceRecordsSync()) {
	if (typeof wanted !== "string" || wanted.trim() === "" || !isAbsolute(wanted)) {
		return { ok: false, reason: "invalid-absolute-path", message: `回收站路径必须是绝对路径：${String(wanted)}` };
	}
	const normalized = resolve(wanted);
	if (isSamePath(normalized, parse(normalized).root)) {
		return { ok: false, reason: "drive-root", message: `回收站不能直接使用盘符根目录：${wanted}` };
	}
	const records = Array.isArray(workspaces) ? workspaces : [];
	for (const record of records) {
		if (typeof record?.path !== "string" || !isAbsolute(record.path)) continue;
		const same = isSamePath(record.path, normalized);
		const legacy = isSamePath(record.path, legacyDefaultTrashPath());
		const recognisedTrash = legacy || (same && record?.title === TRASH_WORKSPACE_TITLE);
		if (same && !recognisedTrash) {
			return { ok: false, reason: "ordinary-workspace", message: `回收站路径与现有普通工作区「${record?.title || record?.id || "未命名"}」相同，已拒绝接管：${wanted}` };
		}
		if (recognisedTrash && same) continue;
		if (pathInsideRoot(record.path, normalized) || pathInsideRoot(normalized, record.path)) {
			return { ok: false, reason: "workspace-nesting", message: `回收站不能与现有工作区互为父子目录：${wanted} ↔ ${record.path}` };
		}
	}
	return { ok: true, path: normalized };
}

/** realpath，失败就原样返回（路径不存在时也要能比较）。 */
async function canonicalPath(path) {
	try {
		return await realpath(path);
	} catch {
		return path;
	}
}

/** 目标尚不存在时解析最近存在的父目录，防止 junction 指向普通工作区而绕过词法校验。 */
async function canonicalPathForValidation(path) {
	const tail = [];
	let current = path;
	for (;;) {
		try {
			const canonical = await realpath(current);
			return tail.length === 0 ? canonical : join(canonical, ...tail);
		} catch {
			const parent = dirname(current);
			if (parent === current) return path;
			tail.unshift(basename(current));
			current = parent;
		}
	}
}

async function validateTrashRootRuntime(wanted, workspaces = workspaceRecordsSync()) {
	const lexical = validateTrashRoot(wanted, workspaces);
	if (!lexical.ok) return lexical;
	const records = Array.isArray(workspaces) ? workspaces : [];
	const canonicalLegacy = await canonicalPathForValidation(legacyDefaultTrashPath());
	const canonicalWanted = await canonicalPathForValidation(wanted);
	const canonicalRecords = await Promise.all(records.filter((record) => typeof record?.path === "string" && isAbsolute(record.path)).map(async (record) => {
		const path = await canonicalPathForValidation(record.path);
		const legacyIdentity = isSamePath(record.path, legacyDefaultTrashPath()) || isSamePath(path, canonicalLegacy);
		return { ...record, path, title: legacyIdentity ? TRASH_WORKSPACE_TITLE : record?.title };
	}));
	return validateTrashRoot(canonicalWanted, canonicalRecords);
}

/** 会话还挂在宿主内存里？（还开着就别搬它的目录，否则会被宿主写回旧路径） */
function isSessionLive(ctx, sessionId) {
	try {
		return ctx.sessions?.get?.(sessionId) !== undefined;
	} catch {
		return false;
	}
}

/**
 * 找到（没有就建出）回收站工作区。
 *
 * 回收站是一个**真工作区**：一个真实目录，被回收的会话搬进去、cwd 指向它，
 * 侧栏里就是可展开的文件夹，而不是挂在底部的自制列表。
 * 目录必须存在，否则宿主冷启动会认为工作区根缺失。
 */
let trashWorkspaceLock = Promise.resolve();

/** 串行化：启动引导和回收请求可能同时想建这个工作区，别建出两个同名条目。 */
function ensureTrashWorkspace(ctx, logger) {
	const run = trashWorkspaceLock.then(
		() => ensureTrashWorkspaceOnce(ctx, logger),
		() => ensureTrashWorkspaceOnce(ctx, logger),
	);
	trashWorkspaceLock = run.then(
		() => undefined,
		() => undefined,
	);
	return run;
}

async function ensureTrashWorkspaceOnce(ctx, logger) {
	const registry = ctx.get?.("workspaceRegistry");
	if (registry === undefined || registry === null) return { ok: false, reason: "no-registry" };
	if (typeof registry.list !== "function" || typeof registry.create !== "function") return { ok: false, reason: "no-create" };
	const wanted = trashWorkspacePath();
	const safety = await validateTrashRootRuntime(wanted, knownWorkspaces(ctx));
	if (!safety.ok) {
		logger.warn(`trash workspace rejected: ${safety.message}`);
		note(`回收站路径安全校验失败：${safety.message}`);
		return { ok: false, reason: safety.reason, message: safety.message };
	}
	try {
		await mkdir(wanted, { recursive: true });
	} catch (error) {
		return { ok: false, reason: `mkdir-failed: ${error.message}` };
	}
	// 登记表里存的是 realpath 规范化后的路径，比较必须以它为准（.dsh 可能是 junction）。
	const canonical = await canonicalPath(wanted);
	const find = () => {
		try {
			return registry.list().find((item) => isSamePath(item?.path, canonical));
		} catch {
			return undefined;
		}
	};
	// 只按旧默认路径寻找待迁移登记；普通工作区即使同名也绝不合并且不改路径。
	const findTrashLike = () => {
		try {
			const legacy = legacyDefaultTrashPath();
			return registry.list().find((item) => isSamePath(item?.path, legacy));
		} catch {
			return undefined;
		}
	};
	installWorkspaceDeleteGuard(ctx, logger);
	let found = find();
	if (found === undefined && findTrashLike() !== undefined) {
		// 已有回收站登记但路径不是当前值：走迁移改路径，而不是新建一条同标题登记。
		await earlyMigrateTrashWorkspace(ctx, logger).catch((error) => logger.warn(`trash migrate on ensure failed: ${error.message}`));
		found = find();
	}
	if (found !== undefined) {
		await dedupeTrashWorkspacesRuntime(ctx, found.id, logger);
		await pinTrashWorkspaceLast(ctx, found.id, logger);
		return { ok: true, id: found.id, path: found.path, created: false };
	}
	let created;
	try {
		created = await registry.create(wanted, TRASH_WORKSPACE_TITLE);
	} catch (error) {
		logger.warn(`trash workspace create(path, title) failed: ${error.message} — 退回 create(path)`);
		try {
			created = await registry.create(wanted);
		} catch (fallbackError) {
			logger.warn(`trash workspace create failed: ${fallbackError.message}`);
		}
	}
	if (created !== undefined && created !== null && typeof created.id === "string") {
		await dedupeTrashWorkspacesRuntime(ctx, created.id, logger);
		await pinTrashWorkspaceLast(ctx, created.id, logger);
		logger.info(`trash workspace ready at ${created.path}`);
		return { ok: true, id: created.id, path: created.path, created: true };
	}
	for (let attempt = 0; attempt < 10; attempt += 1) {
		found = find();
		if (found !== undefined) break;
		await sleep(100);
	}
	if (found === undefined) return { ok: false, reason: "create-failed" };
	await dedupeTrashWorkspacesRuntime(ctx, found.id, logger);
	await pinTrashWorkspaceLast(ctx, found.id, logger);
	logger.info(`trash workspace ready at ${found.path}`);
	return { ok: true, id: found.id, path: found.path, created: true };
}

/**
 * 运行期去重：同一个回收站只允许一条工作区登记。
 * 2026-12-02 事故：两条登记认领同一路径 → 冷启动「workspace domain is inconsistent」→ 侧栏全空。
 * 只有路径确实是现回收站或旧默认回收站的其它条目才并入 keepId；同名不是身份凭据。
 * 会话先挂到 keepId、从重复条目摘掉，最后删重复登记（此时它已空，删除守卫会放行）。
 */
async function dedupeTrashWorkspacesRuntime(ctx, keepId, logger) {
	const registry = cordisTarget(ctx.get?.("workspaceRegistry"));
	if (registry === undefined || registry === null || typeof registry.list !== "function") return 0;
	let list;
	try {
		list = registry.list();
	} catch {
		return 0;
	}
	const trashPath = trashWorkspacePath();
	const legacy = legacyDefaultTrashPath();
	const dups = list.filter(
		(item) => item?.id !== keepId && (isSamePath(item?.path, trashPath) || isSamePath(item?.path, legacy)),
	);
	let removed = 0;
	for (const dup of dups) {
		try {
			const tableIds = registry.table?.get?.(dup.id)?.sessionIds;
			const ids = Array.isArray(dup.sessionIds) ? [...dup.sessionIds] : Array.isArray(tableIds) ? [...tableIds] : [];
			let safeToRemove = true;
			for (const sessionId of ids) {
				const attached = await attachToWorkspace(ctx, keepId, sessionId, logger);
				if (!attached) {
					// 会话未确认附到保留工作区前，绝不能删重复登记，否则它会掉出所有工作区。
					safeToRemove = false;
					logger.warn(`trash workspace dedupe: keep ${keepId}; could not attach session ${sessionId}, duplicate ${dup.id} retained`);
					break;
				}
				await detachFromOtherWorkspaces(ctx, sessionId, keepId, logger);
			}
			if (!safeToRemove) continue;
			const unguarded = registry.__destroyerUnguardedDelete ?? registry.delete;
			if (typeof unguarded === "function") {
				await unguarded.call(registry, dup.id);
				removed += 1;
				logger.warn(`trash workspace dedupe: merged duplicate ${dup.id} into ${keepId} (${ids.length} sessions)`);
			}
		} catch (error) {
			logger.warn(`trash workspace dedupe ${dup.id} failed: ${error.message}`);
		}
	}
	if (removed > 0) note(`回收站登记去重：合并了 ${removed} 条重复登记`);
	return removed;
}

/** 归档会话 ID：它们仍占工作区登记，但默认不显示在工作区里。 */
function workspaceArchivedSessionIds(registry) {
	try {
		if (Array.isArray(registry?.archivedSessionIds)) return new Set(registry.archivedSessionIds);
	} catch {}
	try {
		const global = registry?.global?.get?.();
		if (Array.isArray(global?.archivedSessionIds)) return new Set(global.archivedSessionIds);
	} catch {}
	return new Set();
}

/** 工作区实体的会话头索引；拿不到时返回空 Map，按不可见性未知处理（仍然拦截）。 */
function workspaceSessionHeaderIndex(record) {
	const headers = new Map();
	try {
		if (typeof record?.getSessionHeaders === "function") {
			for (const header of record.getSessionHeaders()) {
				if (typeof header?.id === "string") headers.set(header.id, header);
			}
		}
	} catch {}
	return headers;
}

async function countVisibleWorkspaceSessions(record, registry, ctx) {
	const ids = Array.isArray(record?.sessionIds) ? record.sessionIds : [];
	if (ids.length === 0) return 0;
	const archived = workspaceArchivedSessionIds(registry);
	const headers = workspaceSessionHeaderIndex(record);
	const candidates = ids.filter((id) => {
		if (archived.has(id)) return false;
		const origin = headers.get(id)?.origin;
		return origin !== "subagent" && origin !== "side";
	});
	if (candidates.length === 0) return 0;
	// 侧栏还会隐藏空白会话，以及没有进入 session 列表的孤儿摘要；用
	// sessionController.list() 读取与客户端同源的可见 Session 列表。
	// 服务不可用时退回 candidates，宁可拦下也不放开。
	let byId;
	try {
		const controller = ctx?.get?.("sessionController");
		if (controller === undefined || controller === null || typeof controller.list !== "function") {
			return candidates.length;
		}
		const result = await controller.list({}, new AbortController().signal);
		if (result === undefined || result === null || !Array.isArray(result.items)) return candidates.length;
		byId = new Map();
		for (const item of result.items) {
			if (item !== null && typeof item === "object" && typeof item.sessionId === "string") {
				byId.set(item.sessionId, item);
			}
		}
	} catch {
		return candidates.length;
	}
	return candidates.filter((id) => {
		const summary = byId.get(id);
		if (summary === undefined) return false;
		if (summary.blank === true) return false;
		return summary.origin !== "subagent" && summary.origin !== "side";
	}).length;
}

/**
 * 工作区删除守卫（需求 §2.8）：工作区里还有会话时不允许删除；回收站永远不允许删除。
 * 官方「删除工作区」只摘登记、会话会掉进「未分组」，所以拦在 registry.delete 这一层，
 * UI 的删除对话框会把抛出的中文原因直接展示出来，对所有客户端（含远程）都生效。
 */
function installWorkspaceDeleteGuard(ctx, logger) {
	if (hostDisposed) return false;
	try {
		const registry = cordisTarget(ctx.get?.("workspaceRegistry"));
		if (registry === undefined || registry === null || typeof registry.delete !== "function") return false;
		if (registry.__destroyerDeleteGuard === true) return true;
		const original = registry.delete;
		// 留一个未包装入口：去重合并空壳重复登记时需要绕过守卫（守卫是拦用户的，不拦自愈）。
		registry.__destroyerUnguardedDelete = original;
		const guarded = async function guardedWorkspaceDelete(id) {
			let record;
			try {
				// 读工作区服务公开视图，而不是内部原始 table：公开视图的
				// sessionIds 已按启动/运行时 canonical-cwd 索引过滤；原始表里
				// 残留的已移动/已失效会话登记会让空工作区永远删不掉。
				if (typeof registry.list === "function") {
					record = registry.list().find((item) => item?.id === id);
				}
			} catch {
				record = undefined;
			}
			if (record === undefined) {
				try {
					if (typeof registry.get === "function") record = registry.get(id);
				} catch {
					record = undefined;
				}
			}
			const title = typeof record?.title === "string" && record.title !== "" ? record.title : "这个工作区";
			if (isSamePath(record?.path, trashWorkspacePath()) || isSamePath(record?.path, legacyDefaultTrashPath())) {
				throw new Error("「回收站」由 dsh-destroyer 插件管理，不能删除；里面的会话请先恢复或永久删除。");
			}
			// 侧栏默认不显示已归档、子代理和旁路会话；这些会计入工作区登记，但
			// 用户看不到。守卫只拦真正会出现在工作区里的会话，避免空工作区卡死。
			const count = await countVisibleWorkspaceSessions(record, registry, ctx);
			if (count > 0) {
				throw new Error(`「${title}」里还有 ${count} 条会话。请先把它们移到其他工作区或移到回收站，再删除这个工作区（删除只摘登记，不会删文件）。`);
			}
			return original.call(this, id);
		};
		registry.delete = guarded;
		registry.__destroyerDeleteGuard = true;
		hostPatchCleanups.push(() => {
			if (registry.delete === guarded) registry.delete = original;
			if (registry.__destroyerDeleteGuard === true) delete registry.__destroyerDeleteGuard;
			if (registry.__destroyerUnguardedDelete === original) delete registry.__destroyerUnguardedDelete;
		});
		logger.info("workspace delete guard installed");
		return true;
	} catch (error) {
		logger.warn(`install workspace delete guard failed: ${error.message}`);
		return false;
	}
}

/**
 * 回收站永远排在所有工作区之后。
 * `registry.create()` 把新工作区插到最前面，所以建完必须再 insertBefore 一次（不带锚点 = 追加到末尾）。
 */
async function pinTrashWorkspaceLast(ctx, workspaceId, logger) {
	const registry = ctx.get?.("workspaceRegistry");
	if (registry === undefined || registry === null || typeof registry.list !== "function") return;
	if (typeof registry.insertBefore !== "function") return;
	try {
		const ids = registry.list().map((item) => item.id);
		if (ids[ids.length - 1] === workspaceId) return;
		await registry.insertBefore(workspaceId);
	} catch (error) {
		logger.warn(`pin trash workspace last failed: ${error.message}`);
	}
}

/**
 * 活跃会话只改了工作区账本、文件还留在旧工作区时，宿主仍可能按旧 header
 * 重建 sessionPaths。这里记住这段「账本领先文件」的临时归属，重建后补回，
 * 避免下一次工作区刷新拿旧索引把会话从工作区里剪掉。
 */
const deferredWorkspacePaths = new Map();

function rememberDeferredWorkspace(sessionId, workspacePath) {
	if (typeof sessionId !== "string" || sessionId === "") return;
	if (typeof workspacePath !== "string" || workspacePath === "") return;
	deferredWorkspacePaths.set(sessionId, workspacePath);
}

function forgetDeferredWorkspace(sessionId) {
	deferredWorkspacePaths.delete(sessionId);
}

function reapplyDeferredWorkspacePaths(registry) {
	const sessionPaths = registry?.sessionPaths;
	if (!(sessionPaths instanceof Map)) return;
	for (const [sessionId, workspacePath] of deferredWorkspacePaths) {
		sessionPaths.set(sessionId, workspacePath);
		registry.missingSessionPaths?.delete?.(sessionId);
		registry.invalidSessionPaths?.delete?.(sessionId);
	}
}

/**
 * DSH 的 WorkspaceEntity.mutate 会用 sessionPaths 过滤成员。宿主重新索引
 * header 后，活跃延迟搬移会话的临时路径会丢；在索引方法返回前补回，
 * 让其它工作区操作不会把它们剪进「未分组」。
 */
function installDeferredMembershipIndexGuard(ctx, logger) {
	if (hostDisposed) return false;
	try {
		const registry = cordisTarget(ctx.get?.("workspaceRegistry"));
		if (registry === undefined || registry === null || typeof registry.indexHeaders !== "function") return false;
		if (registry.__destroyerDeferredIndexGuard === true) return true;
		const original = registry.indexHeaders;
		const wrapped = async function indexHeadersWithDeferredMembership(headers, ...args) {
			const result = await original.call(this, headers, ...args);
			reapplyDeferredWorkspacePaths(registry);
			return result;
		};
		registry.indexHeaders = wrapped;
		registry.__destroyerDeferredIndexGuard = true;
		hostPatchCleanups.push(() => {
			if (registry.indexHeaders === wrapped) registry.indexHeaders = original;
			if (registry.__destroyerDeferredIndexGuard === true) delete registry.__destroyerDeferredIndexGuard;
		});
		logger?.info?.("deferred workspace membership index guard installed");
		return true;
	} catch (error) {
		logger?.warn?.(`install deferred membership index guard failed: ${error.message}`);
		return false;
	}
}

/**
 * 把会话从其它工作区摘掉。
 *
 * 关键：登记表**不会**因为会话搬了目录就自动把它从旧工作区剔除——旧工作区记的
 * sessionIds 还在，侧栏就会同时出现在两处。必须显式 detachSession。
 */
async function detachFromOtherWorkspaces(ctx, sessionId, keepWorkspaceId, logger) {
	const registry = ctx.get?.("workspaceRegistry");
	if (registry === undefined || registry === null || typeof registry.list !== "function") return 0;
	let list;
	try {
		list = registry.list();
	} catch (error) {
		logger.warn(`detach ${sessionId}: list failed (${error.message})`);
		return 0;
	}
	// 公开 detach 可能因旧实体快照静默 no-op；必须清理并回读原始表，不能留下两处登记。
	const table = registry.table;
	let rawEntries = [];
	if (table !== undefined && table !== null) {
		try {
			rawEntries = typeof table.entries === "function"
				? [...table.entries()]
				: list.map((workspace) => [workspace.id, table.get?.(workspace.id)]);
		} catch (error) {
			logger.warn(`detach ${sessionId}: raw-table read failed (${error.message})`);
		}
	}
	// 只碰确实登记了这个会话的工作区。原先无条件对每个工作区调用 detach/setTitle，
	// 会把其他工作区里索引暂时失配的活跃会话一起剪掉，正是「移入回收站后别处也进未分组」的来源。
	const affected = new Map();
	for (const workspace of list) {
		if (workspace.id === keepWorkspaceId) continue;
		if (!workspaceHasSession(workspace, sessionId)) continue;
		affected.set(workspace.id, workspace);
	}
	for (const [workspaceId, record] of rawEntries) {
		if (workspaceId === keepWorkspaceId || record?.sessionIds?.includes(sessionId) !== true) continue;
		if (affected.has(workspaceId)) continue;
		const workspace = list.find((item) => item?.id === workspaceId);
		if (workspace !== undefined) affected.set(workspaceId, workspace);
	}
	let detached = 0;
	for (const workspace of affected.values()) {
		if (typeof workspace.detachSession !== "function") continue;
		try {
			await workspace.detachSession(sessionId);
			detached += 1;
		} catch (error) {
			logger.warn(`detach ${sessionId} from ${workspace.id} failed: ${error.message}`);
		}
	}
	if (table !== undefined && table !== null && typeof table.update === "function") {
		try {
			for (const [workspaceId, record] of rawEntries) {
				if (workspaceId === keepWorkspaceId || record?.sessionIds?.includes(sessionId) !== true) continue;
				await table.update(workspaceId, (current) => {
					if (!Array.isArray(current?.sessionIds) || !current.sessionIds.includes(sessionId)) return current;
					return { ...current, sessionIds: current.sessionIds.filter((id) => id !== sessionId), updatedAt: new Date().toISOString() };
				});
			}
		} catch (error) {
			logger.warn(`detach ${sessionId}: raw-table cleanup failed (${error.message})`);
		}
	}
	for (const workspace of affected.values()) {
		if (typeof workspace.setTitle !== "function") continue;
		try { await workspace.setTitle(workspace.title); } catch (error) { logger.warn(`detach ${sessionId}: refresh ${workspace.id} failed (${error.message})`); }
	}
	const remaining = [];
	try {
		for (const workspace of registry.list()) if (workspace.id !== keepWorkspaceId && workspaceHasSession(workspace, sessionId)) remaining.push(workspace.id);
	} catch (error) {
		logger.warn(`detach ${sessionId}: membership verification failed (${error.message})`);
	}
	if (remaining.length > 0) {
		logger.warn(`detach ${sessionId}: duplicate membership remains in ${remaining.join(",")}`);
		note(`会话 ${sessionId} 仍有重复工作区登记：${remaining.join("、")}；将在启动自愈中继续清理`);
	}
	return detached;
}

/**
 * 删掉会话的投影缓存记录（`storages/session_projcache/sessions/<id>.json`）。
 *
 * 侧栏那一行就是拿这条记录渲染的：会话目录删了、工作区登记也摘了，只要这条还在，
 * 侧栏就会留下一个没有归属的空壳，掉进「未分组」——用户看到的就是「没删掉」。
 * 它是派生数据（日志才是权威），对已经不存在的会话来说永远无法重建，留着只会骗人。
 */
async function removeProjectionCacheRecord(sessionId, logger) {
	if (typeof sessionId !== "string" || sessionId === "") return false;
	const file = join(attachmentsHome(), "storages", "session_projcache", "sessions", `${sessionId}.json`);
	try {
		await rm(file, { force: true });
		return true;
	} catch (error) {
		logger.warn(`projection cache ${sessionId}: 删除失败 (${error.message})`);
		return false;
	}
}

/**
 * 磁盘上真实存在的会话 id 集合（`<root>/<工程目录>/<会话id>/`）。
 *
 * 读不到、或者一个工程目录都没数出来时返回 **null**：调用方必须放弃判断，
 * 绝不能拿一个空集合当「磁盘上什么都没有」。
 */
async function collectSessionIdsOnDisk(ctx) {
	const alive = new Set();
	let projects = 0;
	for (const candidate of candidateRoots(ctx)) {
		if (!(await isDirectory(candidate.root))) continue;
		let entries;
		try {
			entries = await readdir(candidate.root, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const project of entries) {
			if (project.isDirectory() !== true) continue;
			projects += 1;
			try {
				for (const session of await readdir(join(candidate.root, project.name), { withFileTypes: true })) {
					if (session.isDirectory()) alive.add(session.name);
				}
			} catch {
				/* 这一层读不到：不作为判断依据，跳过 */
			}
		}
	}
	return projects === 0 || alive.size === 0 ? null : alive;
}

/**
 * 清理「无主」投影缓存：会话目录早就不在了，缓存记录还留着（以前永久删除留下的空壳）。
 *
 * 保守到过分：缓存目录读不到、或者一条现存会话都没数出来，就整体放弃——
 * 绝不因为一次读盘失败就把缓存清空。
 */
async function sweepPhantomProjectionCache(ctx, logger) {
	const cacheDir = join(attachmentsHome(), "storages", "session_projcache", "sessions");
	let names;
	try {
		names = (await readdir(cacheDir)).filter((name) => name.endsWith(".json"));
	} catch {
		return { skipped: "no-cache" };
	}
	if (names.length === 0) return { skipped: "empty" };
	const alive = await collectSessionIdsOnDisk(ctx);
	if (alive === null) return { skipped: "no-sessions-on-disk" };
	const phantoms = names.map((name) => name.slice(0, -5)).filter((id) => !alive.has(id) && !isSessionLive(ctx, id));
	for (const id of phantoms) await rm(join(cacheDir, `${id}.json`), { force: true }).catch(() => {});
	if (phantoms.length > 0) {
		note(`清理无主投影缓存 ${phantoms.length} 条`);
		logger.info(`removed ${phantoms.length} phantom projection cache record(s)`);
	}
	return { removed: phantoms.length, phantoms };
}

/**
 * 本进程内已经确认删除的会话 id。
 * 侧栏持久列表的真实来源是 sessionQuery.listSessions()；只在目录复核删除后登记墓碑。
 */
const purgedSessionIds = new Set();
const purgeGuardedQueries = new WeakSet();

function filterPurgedSessionRecords(records) {
	if (!Array.isArray(records) || purgedSessionIds.size === 0) return records;
	return records.filter((record) => !purgedSessionIds.has(record?.header?.id));
}

/**
 * 在持久会话查询源上装持续过滤。这样不只是当前一次刷新，之后的重连与晚到响应
 * 也不会把已经删除的记录重新送进 ApiSessionList，再落进「未分组」。
 * ctx.sessions 是实时 SessionStore，不对它猜测调用 remove/delete/dispose 等方法。
 */
function installPurgeQueryGuard(ctx, logger) {
	if (hostDisposed) return false;
	let query;
	try {
		// 该服务不在本插件的宿主 inject 列表里，只能走 Cordis 的未检查 get()。
		query = ctx.get?.("sessionQuery");
	} catch (error) {
		logger?.warn?.(`sessionQuery unavailable for purge guard: ${error.message}`);
		return false;
	}
	if (query === undefined || query === null || typeof query.listSessions !== "function") return false;
	// 读取服务方法会得到新的代理函数；patch/身份校验都必须落在 cordis.original 的真实服务上。
	const target = cordisTarget(query);
	if (purgeGuardedQueries.has(target)) return true;
	const original = target.listSessions;
	if (typeof original !== "function") return false;
	const wrapped = async function (...args) {
		const records = await original.apply(this, args);
		return filterPurgedSessionRecords(records);
	};
	try {
		target.listSessions = wrapped;
		if (target.listSessions !== wrapped) return false;
		purgeGuardedQueries.add(target);
		hostPatchCleanups.push(() => {
			if (target.listSessions === wrapped) target.listSessions = original;
			purgeGuardedQueries.delete(target);
		});
		return true;
	} catch (error) {
		logger?.warn?.(`install sessionQuery purge guard failed: ${error.message}`);
		return false;
	}
}

/** 实时 SessionStore 里是否还留着这条会话（只观察，不调用未公开移除方法）。 */
function hostSessionListingHas(ctx, sessionId) {
	try {
		const list = ctx.sessions?.list?.();
		if (!Array.isArray(list)) return undefined;
		return list.some((item) => (typeof item === "string" ? item : (item?.id ?? item?.sessionId)) === sessionId);
	} catch {
		return undefined;
	}
}

/** 目录已删后的收尾：登记墓碑、过滤持久查询源、删投影缓存，并保留实时 Store 诊断。 */
async function forgetSessionEverywhere(ctx, sessionId, logger) {
	purgedSessionIds.add(sessionId);
	const guarded = installPurgeQueryGuard(ctx, logger);
	const host = guarded
		? { ok: true, method: "sessionQuery.listSessions.filter" }
		: { ok: false, reason: "session-query-filter-unavailable" };
	const cache = await removeProjectionCacheRecord(sessionId, logger);
	const leftover = hostSessionListingHas(ctx, sessionId);
	if (leftover === true) {
		note(`purge ${sessionId}: 实时 SessionStore 仍有记录，持久列表与客户端快照按墓碑过滤`);
		logger.info(`purge ${sessionId}: live SessionStore still contains id; persisted-list guard=${guarded}`);
	}
	return { host, cache, leftover };
}

/**
 * 诊断：宿主会话清单里有没有「磁盘上已经没有」的幽灵。
 *
 * 侧栏的会话列表来自宿主的 `session/list`；如果宿主自己的清单里还留着一条已经删掉的会话，
 * 那么无论客户端怎么刷新都会把它画出来（进「未分组」、标题掉成「未命名」）。
 * 这里只做观察，不改任何东西——先确认幽灵到底在宿主还是只在客户端。
 */
async function collectHostStoreDiag(ctx) {
	const sessions = ctx.sessions;
	if (sessions === undefined || sessions === null || typeof sessions.list !== "function") return { skipped: "no-list" };
	let list;
	try {
		list = sessions.list();
	} catch (error) {
		return { skipped: `list-failed: ${error.message}` };
	}
	if (!Array.isArray(list)) return { skipped: "not-array" };
	const ids = list
		.map((item) => (typeof item === "string" ? item : (item?.id ?? item?.sessionId)))
		.filter((id) => typeof id === "string" && id !== "");
	const alive = await collectSessionIdsOnDisk(ctx);
	if (alive === null) return { count: ids.length, skippedSeen: "no-sessions-on-disk" };
	const phantoms = ids.filter((id) => !alive.has(id));
	return { count: ids.length, phantoms };
}


/**
 * 同步改写会话投影缓存里的 cwd。
 *
 * 侧栏那一行的标题来自 DSH 的 session projection 缓存（`storages/session_projcache/sessions/<id>.json`），
 * 缓存记录的 `identity.cwd` 必须和会话头一致；我们改了会话头不跟着改缓存，整条缓存作废，
 * 界面就只能显示「未命名」——标题其实一直好好躺在缓存里。
 */
async function patchProjectionCacheCwd(sessionId, nextCwd, logger) {
	if (typeof sessionId !== "string" || sessionId === "" || typeof nextCwd !== "string" || nextCwd === "") return false;
	const file = join(attachmentsHome(), "storages", "session_projcache", "sessions", `${sessionId}.json`);
	let raw;
	try {
		raw = await readFile(file, "utf8");
	} catch {
		return false; // 没有缓存条目：不影响搬运
	}
	let data;
	try {
		data = JSON.parse(raw);
	} catch (error) {
		logger.warn(`projection cache ${sessionId}: 解析失败，跳过 (${error.message})`);
		return false;
	}
	const identity = data?.record?.identity;
	if (identity === undefined || identity === null || typeof identity !== "object") return false;
	if (isSamePath(identity.cwd, nextCwd)) return false;
	identity.cwd = nextCwd;
	try {
		const tmp = `${file}.dsd-tmp`;
		await writeFile(tmp, JSON.stringify(data), "utf8");
		await renameWithTransientRetry(tmp, file, { acceptLanded: true });
		return true;
	} catch (error) {
		logger.warn(`projection cache ${sessionId}: 写入失败 (${error.message})`);
		return false;
	}
}

/**
 * 直接把会话登记进某个工作区的账本，绕过宿主的 attach 校验。
 *
 * 为什么必须绕过：宿主只在启动时重建「会话 → 目录」索引，运行期 `attachSession` 拿的
 * 还是启动时那份缓存头，把会话搬到新目录后校验必然失败。而 `WorkspaceEntity.mutate`
 * 又会按同一份索引修剪 sessionIds，所以顺序必须是：
 *   ① 先把内部位置索引 `sessionPaths` 指向目标工作区；
 *   ② 再直接写工作区记录表，把 id 插进去；
 *   ③ 最后用 `setTitle(原标题)` 逼实体从表里重读（否则内存里还是旧快照，刷新页面就看不见）。
 *
 * 这三步用的都是 DSH 的内部字段（`registry.table` / `entities` / `sessionPaths`），
 * 不是公开接口：DSH 升级后可能失效。任何一步对不上就返回 ok:false，调用方退回
 * 「登记 + 下次启动兑现」的稳妥路径，绝不会硬写出一个坏账本。
 */
async function forceWorkspaceMembership(ctx, sessionId, workspaceId, logger) {
	installDeferredMembershipIndexGuard(ctx, logger);
	if (purgedSessionIds.has(sessionId)) return { ok: false, reason: "purged" };
	const registry = ctx.get?.("workspaceRegistry");
	if (registry === undefined || registry === null) return { ok: false, reason: "no-registry" };
	const table = registry.table;
	const entities = registry.entities;
	const sessionPaths = registry.sessionPaths;
	if (table === undefined || typeof table.update !== "function") return { ok: false, reason: "no-table" };
	if (!(entities instanceof Map)) return { ok: false, reason: "no-entities" };
	if (!(sessionPaths instanceof Map)) return { ok: false, reason: "no-session-paths" };
	const entity = entities.get(workspaceId);
	if (entity === undefined || entity === null) return { ok: false, reason: "no-entity" };
	if (typeof entity.setTitle !== "function") return { ok: false, reason: "no-set-title" };

	// ① 位置索引先指向目标，否则 mutate 会立刻把刚插进去的 id 修剪掉。
	try {
		await snapshotWorkspaceRegistry(logger);
		sessionPaths.set(sessionId, await canonicalPath(entity.path));
		registry.missingSessionPaths?.delete?.(sessionId);
		registry.invalidSessionPaths?.delete?.(sessionId);
	} catch (error) {
		return { ok: false, reason: `session-paths: ${error.message}` };
	}

	// ② 直接写工作区记录表。
	try {
		await table.update(workspaceId, (current) => {
			if (current === null || current === undefined || typeof current !== "object") return current;
			const ids = Array.isArray(current.sessionIds) ? current.sessionIds : [];
			if (ids.includes(sessionId)) return current;
			return { ...current, sessionIds: [sessionId, ...ids], updatedAt: new Date().toISOString() };
		});
	} catch (error) {
		return { ok: false, reason: `table: ${error.message}` };
	}

	// ③ 逼实体重读：setTitle 走 mutate，会把表里的最新记录换进内存快照。
	try {
		await entity.setTitle(entity.title);
	} catch (error) {
		logger.warn(`force membership ${sessionId}: refresh failed (${error.message})`);
		// 表已经写进去了，重启后依然生效；这里只影响“立刻可见”。
		return { ok: true, refreshed: false };
	}
	logger.info(`force membership: ${sessionId} -> ${entity.path}`);
	return { ok: true, refreshed: true };
}

/** 操作前备份必须已经写完、通过目录校验，且没有附件复制错误。原本就缺失的附件仍单独留痕。 */
function isReliableOperationBackup(result) {
	return result?.ok === true && result?.verified === true && (result?.attachments?.failed?.length ?? 0) === 0;
}

/** 只有用户明确设置了单会话上限，且预检／复核证明超限时，才属于策略跳过。 */
function isSessionBackupLimitSkip(result) {
	return result?.ok === true && result?.policySkip === true && result?.code === "session-size-limit";
}

/** 策略跳过不是故障：用户要求大会话不单独备份，因此允许后续移动／回收／恢复；真实故障仍阻断。 */
function isAllowedOperationBackup(result) {
	return isReliableOperationBackup(result) || isSessionBackupLimitSkip(result);
}

function operationBackupFailure(action, sessionId, backup) {
	const reason = backup?.skipped ?? (backup?.verified !== true ? "复制后校验未通过" : "附件复制失败");
	return {
		ok: false,
		code: "backup-failed",
		sessionId,
		message: `${action}前自动备份失败，未改动会话文件或工作区归属：${reason}。请检查备份盘是否在线、可写及空间是否足够后重试。`,
		backup,
	};
}

/** 路径必须仍在已知的会话根内；恢复记录中的任意绝对路径都不能成为删除授权。 */
function pathInsideRoot(root, path) {
	if (typeof path !== "string" || !isAbsolute(path)) return false;
	const rel = relative(resolve(root), resolve(path));
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

async function workPathExists(path) {
	try {
		return (await stat(path)).isDirectory();
	} catch (error) {
		if (error?.code === "ENOENT") return false;
		throw error;
	}
}

/** 跨盘事务在复制前就发布恢复记录；若连记录都写不了，源目录绝不动。 */
async function moveDirectoryWithFallback(from, to, logger, hooks = {}) {
	const renameImpl = hooks.rename ?? rename;
	const cpImpl = hooks.cp ?? cp;
	const rmImpl = hooks.rm ?? rm;
	const prepareTarget = hooks.prepareTarget;
	if (await pathExists(to)) throw new Error(`目标目录已存在，未覆盖：${to}`);
	try {
		await renameWithTransientRetry(from, to, { renameImpl });
		if (prepareTarget !== undefined) {
			try {
				await prepareTarget(to);
			} catch (error) {
				await restoreHeaderBackup(to, logger);
				try {
					await renameWithTransientRetry(to, from, { renameImpl });
				} catch (rollbackError) {
					throw new Error(`会话头写入失败且目录回滚失败：${error.message}；目标 ${to} 仍保留安全副本：${rollbackError.message}`);
				}
				throw error;
			}
		}
		return { ok: true, method: "rename" };
	} catch (error) {
		if (error?.code !== "EXDEV") throw error;
	}

	const token = randomUUID();
	const stage = join(dirname(to), `.${basename(to)}.dsd-stage-${token}`);
	const retired = join(dirname(from), `.${basename(from)}.dsd-source-${token}`);
	const receipt = join(dirname(from), `.${basename(from)}.dsd-transfer-${token}.json`);
	const sourceHeader = typeof hooks.expectedCwd === "string" ? await readHeaderFromDir(from).catch(() => undefined) : undefined;
	if (typeof hooks.expectedCwd === "string" && typeof sourceHeader?.cwd !== "string") {
		throw new Error("跨盘移动前无法读取源会话 cwd，未改动源目录");
	}
	const state = {
		version: 1,
		from,
		to,
		stage,
		retired,
		expectedCwd: hooks.expectedCwd,
		originalCwd: sourceHeader?.cwd,
		artifact: hooks.artifact,
		sessionId: hooks.sessionId,
		originalWorkspace: hooks.originalWorkspace,
		targetWorkspace: hooks.targetWorkspace,
		stageVerified: false,
		committed: false,
	};
	if (!(await writeJsonAtomic(receipt, state))) throw new Error(`无法写入跨盘恢复记录，未改动源目录：${receipt}`);
	let sourceRetired = false;
	let targetCommitted = false;
	try {
		await cpImpl(from, stage, { recursive: true, force: false, errorOnExist: true, preserveTimestamps: true });
		const verified = await verifyCopy(from, stage, logger, `跨盘移动 ${basename(from)}`);
		if (!verified.ok) throw new Error("跨盘复制后的文件数或字节数不一致，未提交移动");
		state.stageVerified = true;
		if (!(await writeJsonAtomic(receipt, state))) throw new Error("跨盘恢复记录更新失败，未退休源目录");
		// 源头保持原样；只在已校验的暂存副本上写入新 cwd。
		if (prepareTarget !== undefined) await prepareTarget(stage);
		await renameWithTransientRetry(from, retired, { renameImpl });
		sourceRetired = true;
		await renameWithTransientRetry(stage, to, { renameImpl });
		targetCommitted = true;
		state.committed = true;
		await writeJsonAtomic(receipt, state);
	} catch (error) {
		if (sourceRetired && !targetCommitted) {
			// rename 可能已经落地后才报告错误。只要目标存在或状态不明，就保留事务现场，
			// 由启动恢复回读目标身份；此时回滚并删 receipt 会制造两份看似独立的会话。
			let targetThere;
			try {
				targetThere = await workPathExists(to);
			} catch (statusError) {
				throw new Error(`${error.message}；跨盘提交结果不确定且目标状态读取失败，源退休副本、目标与恢复记录均保留：${statusError.message}；恢复记录 ${receipt}`);
			}
			if (targetThere) {
				throw new Error(`${error.message}；跨盘提交结果不确定，源退休副本 ${retired}、目标 ${to} 与恢复记录 ${receipt} 均保留，等待启动恢复核对`);
			}
			try {
				await renameWithTransientRetry(retired, from, { renameImpl });
				sourceRetired = false;
			} catch (rollbackError) {
				throw new Error(`${error.message}；源目录自动回滚也失败，完整安全副本保留在 ${retired}，恢复记录 ${receipt}：${rollbackError.message}`);
			}
		}
		if (!targetCommitted) await rmImpl(stage, { recursive: true, force: true }).catch(() => {});
		await unlink(receipt).catch(() => {});
		throw error;
	}

	try {
		await rmImpl(retired, { recursive: true, force: false, maxRetries: 3, retryDelay: 120 });
		await unlink(receipt);
	} catch (error) {
		const warning = `跨盘移动已提交，但旧位置的安全副本或恢复记录暂未清掉：${retired}（${error.message}）`;
		logger.warn(warning);
		note(warning);
		return { ok: true, method: "copy-rename", cleanupWarning: warning, retainedSourceCopy: retired, recoveryReceipt: receipt };
	}
	logger.info(`cross-device move: ${from} -> ${to} (copy, verify, rename)`);
	return { ok: true, method: "copy-rename" };
}

/** 无法安全删除的冗余副本移到明确的恢复区，不再以点目录形式永久藏在会话存储里。 */
async function exposeInterruptedCopy(path, logger, reason) {
	const recoveryRoot = join(attachmentsHome(), "destroyer", "recovery");
	const destination = join(recoveryRoot, `${new Date().toISOString().replace(/[:.]/gu, "-")}-${basename(path)}-${randomUUID()}`);
	await mkdir(recoveryRoot, { recursive: true });
	await renameWithTransientRetry(path, destination);
	await writeFile(join(destination, "RECOVERY.txt"), `这是跨盘移动中断后保留的恢复副本。\n原位置：${path}\n原因：${reason}\n确认当前会话完整后可人工删除本目录。\n`, "utf8");
	logger.warn(`cross-device recovery: 无法自动判为冗余的副本已移到可见恢复区 ${destination}（${reason}）`);
	return destination;
}

/** 注册表尚未加载时从账本回退；早期移动也必须能找到独立文件夹。 */
function knownWorkspaces(ctx) {
	let workspaces = [];
	try { workspaces = ctx.get?.("workspaceRegistry")?.list?.() ?? []; } catch { /* 使用磁盘账本 */ }
	return workspaces.length > 0 ? workspaces : workspaceRecordsSync();
}

const TRANSFER_RECEIPT_RE = /^\.(.+)\.dsd-transfer-([0-9a-f-]+)\.json$/u;

/** 会话日志 receipt 在 sessions/<project>；文件夹 receipt 在其工作区或工作区的一层子目录。 */
async function interruptedMoveReceipts(ctx) {
	const scopes = [
		{ artifact: "session", roots: candidateRoots(ctx).map((candidate) => candidate.root) },
		{ artifact: "session-folder", roots: knownWorkspaces(ctx).map((workspace) => workspace.path) },
	];
	const receipts = [];
	const seen = new Set();
	for (const scope of scopes) {
		const uniqueRoots = [...new Set(scope.roots.filter((root) => typeof root === "string" && isAbsolute(root)).map((root) => resolve(root)))];
		for (const root of uniqueRoots) {
			const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
			const dirs = scope.artifact === "session"
				? entries.filter((entry) => entry.isDirectory()).map((entry) => join(root, entry.name))
				: [root, ...entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith(".")).map((entry) => join(root, entry.name))];
			for (const dir of dirs) {
				for (const file of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
					if (!file.isFile()) continue;
					const match = TRANSFER_RECEIPT_RE.exec(file.name);
					if (match === null) continue;
					const receipt = join(dir, file.name);
					const key = receipt.toLowerCase();
					if (seen.has(key)) continue;
					seen.add(key);
					receipts.push({ receipt, token: match[2], scopeRoot: root, artifact: scope.artifact });
				}
			}
		}
	}
	return receipts;
}

/** 独立文件夹只信精确 sessionId、工作区及逻辑目录；绝不按目录名猜测身份。 */
async function validFolderRecoveryCopy(dir, state, original) {
	try {
		const marker = JSON.parse(await readFile(join(dir, ".dsh-session.json"), "utf8"));
		return marker?.sessionId === state.sessionId &&
			isSamePath(marker?.workspace, original ? state.originalWorkspace : state.targetWorkspace) &&
			isSamePath(marker?.folder, original ? state.from : state.to);
	} catch {
		return false;
	}
}

/** 只处理本插件严格命名的恢复记录；能证明冗余的副本自动清理，不能证明的移到可见恢复区。 */
async function recoverInterruptedMovesUnlocked(ctx, logger) {
	const sessionRoots = candidateRoots(ctx).map((candidate) => candidate.root);
	const workspaces = knownWorkspaces(ctx);
	const workspaceRoots = workspaces.map((workspace) => workspace.path);
	let recovered = 0;
	for (const entry of await interruptedMoveReceipts(ctx)) {
		const { receipt, token, scopeRoot, artifact } = entry;
		let validatedState;
		try {
			const state = JSON.parse(await readFile(receipt, "utf8"));
			const { from, to, stage, retired } = state;
			if (state?.version !== 1 || ![from, to, stage, retired].every((path) => typeof path === "string" && isAbsolute(path))) throw new Error("恢复记录字段不完整");
			const folder = state.artifact === "session-folder";
			if (artifact !== (folder ? "session-folder" : "session")) throw new Error("恢复记录类型与扫描区域不匹配");
			if (!folder) {
				if (![from, to].every((path) => sessionRoots.some((candidate) => pathInsideRoot(candidate, path)))) throw new Error("恢复记录指向未知存储根");
			} else {
				if (!SESSION_ID_RE.test(state.sessionId) || ![state.originalWorkspace, state.targetWorkspace].every((path) => typeof path === "string" && isAbsolute(path))) {
					throw new Error("独立文件夹恢复记录缺少身份或工作区");
				}
				if (!workspaces.some((workspace) => isSamePath(workspace.path, state.originalWorkspace) && pathInsideRoot(workspace.path, from)) ||
					!workspaces.some((workspace) => isSamePath(workspace.path, state.targetWorkspace) && pathInsideRoot(workspace.path, to)) ||
					!isSamePath(scopeRoot, state.originalWorkspace)) throw new Error("独立文件夹恢复记录指向未知工作区");
			}
			if (receipt !== join(dirname(from), `.${basename(from)}.dsd-transfer-${token}.json`) ||
				stage !== join(dirname(to), `.${basename(to)}.dsd-stage-${token}`) ||
				retired !== join(dirname(from), `.${basename(from)}.dsd-source-${token}`)) throw new Error("恢复记录路径与目录名不匹配");
			validatedState = state;
			const sourceThere = await workPathExists(from);
			const targetThere = await workPathExists(to);
			const stageThere = await workPathExists(stage);
			const retiredThere = await workPathExists(retired);
			const sourceValid = folder
				? await validFolderRecoveryCopy(from, state, true)
				: await hasSessionLog(from) && typeof (await readHeaderFromDir(from).catch(() => undefined))?.cwd === "string" &&
					(typeof state.originalCwd !== "string" || isSamePath((await readHeaderFromDir(from).catch(() => undefined))?.cwd, state.originalCwd));
			const targetValid = folder
				? await validFolderRecoveryCopy(to, state, false)
				: await hasSessionLog(to) &&
					(typeof state.expectedCwd !== "string" || isSamePath((await readHeaderFromDir(to).catch(() => undefined))?.cwd, state.expectedCwd));
			if (sourceThere && targetThere) {
				// 两份都带同一事务的原/目标身份，且复制阶段已校验，目标是权威副本。
				let duplicateProven = sourceValid && targetValid && state.stageVerified === true;
				if (!folder && typeof state.expectedCwd !== "string") {
					const [sourceDigest, targetDigest] = await Promise.all([digestTree(from), digestTree(to)]);
					duplicateProven = sourceDigest.ok && targetDigest.ok && sourceDigest.files === targetDigest.files && sourceDigest.bytes === targetDigest.bytes;
				}
				if (!duplicateProven) throw new Error("源与目标同时存在，但事务身份或复制校验不足，保留两份并等待人工核对");
				if (stageThere) await rm(stage, { recursive: true, force: false });
				if (retiredThere) await rm(retired, { recursive: true, force: false });
				await rm(from, { recursive: true, force: false });
				await unlink(receipt);
				recovered += 1;
				continue;
			}

			if (sourceThere) {
				// 源目录仍是权威；暂存副本可能已经改过归属，不能再要求逐字节一致。
				if (!sourceValid) throw new Error("源目录仍在，但日志或原归属无法确认，现场全部保留");
				if (retiredThere) {
					const [sourceDigest, retiredDigest] = await Promise.all([digestTree(from), digestTree(retired)]);
					if (sourceDigest.ok && retiredDigest.ok && sourceDigest.files === retiredDigest.files && sourceDigest.bytes === retiredDigest.bytes) {
						await rm(retired, { recursive: true, force: false });
					} else {
						await exposeInterruptedCopy(retired, logger, "源目录已恢复，但退休副本与源目录内容不同，未擅自删除");
					}
				}
				if (stageThere) await rm(stage, { recursive: true, force: false });
				await unlink(receipt);
				recovered += 1;
				continue;
			}

			if (retiredThere && !targetThere) {
				// 源退休、目标尚未提交：退休目录里是原归属，直接回滚。
				if (folder && !(await validFolderRecoveryCopy(retired, state, true))) throw new Error("退休文件夹的原归属无法确认，现场保留");
				await renameWithTransientRetry(retired, from);
				if (stageThere) await rm(stage, { recursive: true, force: false });
				await unlink(receipt);
				recovered += 1;
				continue;
			}

			if (targetThere) {
				if (!targetValid) throw new Error("目标目录无法确认完整身份，退休副本与恢复记录均保留");
				if (stageThere) await rm(stage, { recursive: true, force: false });
				if (retiredThere) await rm(retired, { recursive: true, force: false });
				await unlink(receipt);
				recovered += 1;
				continue;
			}

			if (stageThere && state.stageVerified === true && !retiredThere) {
				// 暂存是唯一副本：先恢复原 cwd／文件夹归属并回读，再搬回原位置。
				if (folder) {
					await updateOwnedSessionFolderMarker(stage, state.sessionId, state.originalWorkspace, from);
					if (!(await validFolderRecoveryCopy(stage, state, true))) throw new Error("唯一暂存文件夹的原归属回读失败，现场保留");
				} else {
					if (typeof state.expectedCwd === "string") {
						const sourceHeader = typeof state.originalCwd === "string" ? state.originalCwd : undefined;
						if (sourceHeader === undefined) throw new Error("暂存副本是唯一副本，但恢复记录缺少原 cwd，现场保留");
						await rewriteHeaderCwd(stage, sourceHeader, logger);
						const restoredHeader = await readHeaderFromDir(stage).catch(() => undefined);
						if (!isSamePath(restoredHeader?.cwd, sourceHeader)) throw new Error("唯一暂存副本的原 cwd 回读失败，现场保留");
					}
					if (!(await hasSessionLog(stage))) throw new Error("唯一暂存副本没有会话日志，现场保留");
				}
				await mkdir(dirname(from), { recursive: true });
				await renameWithTransientRetry(stage, from);
				await unlink(receipt);
				recovered += 1;
				continue;
			}
			throw new Error("没有可确认完整的源或目标副本，恢复记录与现场全部保留");
		} catch (error) {
			logger.warn(`cross-device recovery deferred for ${receipt}: ${error.message}`);
			if (validatedState !== undefined) {
				let exposed = false;
				// 不能判为冗余的隐藏副本不再永久藏起；逐个搬到可见恢复区并带上原事务记录。
				for (const hidden of [validatedState.retired, validatedState.stage]) {
					if (!(await workPathExists(hidden).catch(() => false))) continue;
					try {
						const destination = await exposeInterruptedCopy(hidden, logger, error.message);
						await copyFile(receipt, join(destination, "transfer-receipt.json"));
						exposed = true;
					} catch (exposeError) {
						logger.warn(`cross-device recovery copy exposure failed for ${hidden}: ${exposeError.message}`);
					}
				}
				if (exposed && !(await workPathExists(validatedState.retired).catch(() => false)) && !(await workPathExists(validatedState.stage).catch(() => false))) {
					await unlink(receipt).catch(() => {});
				}
			}
		}
	}
	return recovered;
}

/** 启动恢复也必须进入同一组会话写队列，不能绕过忽略、修图和移动的锁。 */
async function recoverInterruptedMoves(ctx, logger) {
	const ids = new Set();
	for (const entry of await interruptedMoveReceipts(ctx)) {
		try {
			const state = JSON.parse(await readFile(entry.receipt, "utf8"));
			if (state.artifact === "session-folder") {
				if (SESSION_ID_RE.test(state.sessionId)) ids.add(state.sessionId);
				continue;
			}
			let id;
			for (const dir of [state.from, state.to, state.retired, state.stage]) {
				if (typeof dir !== "string") continue;
				const header = await readHeaderFromDir(dir).catch(() => undefined);
				if (typeof header?.id === "string") { id = header.id; break; }
			}
			if (id ??= (typeof state.from === "string" ? basename(state.from) : undefined)) ids.add(id);
		} catch {
			// 无效记录由原恢复函数记录，不用猜测会话身份。
		}
	}
	return await serializeSessionWrites([...ids], () => recoverInterruptedMovesUnlocked(ctx, logger));
}

/** 日志与独立文件夹的总事务：单项跨盘记录负责局部原子性，总事务负责崩溃后把两者收敛到同一目标。 */
function sessionMoveTransactionRoot() {
	return join(attachmentsHome(), "destroyer", "move-transactions");
}

async function beginSessionMoveTransaction(input) {
	const token = randomUUID();
	const path = join(sessionMoveTransactionRoot(), `${input.sessionId}.${token}.json`);
	const data = { version: 2, token, createdAt: new Date().toISOString(), ...input };
	await mkdir(sessionMoveTransactionRoot(), { recursive: true });
	if (!(await writeJsonAtomic(path, data))) throw new Error("无法写入会话移动总事务记录，未移动任何目录");
	return { path, data };
}

async function endSessionMoveTransaction(transaction, logger) {
	if (transaction === undefined) return;
	try { await unlink(transaction.path); }
	catch (error) { if (error?.code !== "ENOENT") logger.warn(`总事务已提交，记录待下次启动复核：${transaction.path}（${error.message}）`); }
}

async function readValidSessionMoveTransaction(ctx, path) {
	const data = JSON.parse(await readFile(path, "utf8"));
	if (![1, 2].includes(data?.version) || !SESSION_ID_RE.test(data.sessionId) || typeof data.token !== "string") throw new Error("总事务记录字段不完整");
	const required = [data.sessionFrom, data.sessionTo, data.sourceWorkspace, data.targetWorkspace, data.sourceCwd, data.targetCwd];
	if (!required.every((item) => typeof item === "string" && isAbsolute(item))) throw new Error("总事务会话或工作区路径无效");
	const hasFolder = data.folderFrom !== undefined || data.folderTo !== undefined;
	if (hasFolder && ![data.folderFrom, data.folderTo].every((item) => typeof item === "string" && isAbsolute(item))) throw new Error("总事务独立文件夹字段不成对或无效");
	if (data.version === 1 && !hasFolder) throw new Error("旧版总事务缺少独立文件夹字段");
	if (basename(path) !== `${data.sessionId}.${data.token}.json` || !["move", "trash", "restore"].includes(data.operation)) throw new Error("总事务身份或操作类型无效");
	const sessionRoots = candidateRoots(ctx).map((candidate) => candidate.root);
	const workspaces = knownWorkspaces(ctx);
	if (![data.sessionFrom, data.sessionTo].every((item) => sessionRoots.some((root) => pathInsideRoot(root, item)))) throw new Error("总事务会话路径越出存储根");
	if (hasFolder && (!workspaces.some((workspace) => isSamePath(workspace.path, data.sourceWorkspace) && pathInsideRoot(workspace.path, data.folderFrom)) ||
		!workspaces.some((workspace) => isSamePath(workspace.path, data.targetWorkspace) && pathInsideRoot(workspace.path, data.folderTo)))) throw new Error("总事务独立文件夹路径越出已知工作区");
	if (!pathInsideRoot(data.sourceWorkspace, data.sourceCwd) || !pathInsideRoot(data.targetWorkspace, data.targetCwd)) throw new Error("总事务会话 cwd 不在对应工作区内");
	if (data.workspaceId !== undefined && typeof data.workspaceId !== "string") throw new Error("总事务目标工作区 ID 无效");
	return data;
}

async function publishRecoveredMoveIntent(data, sessionDir) {
	if (data.operation === "move" && typeof data.workspaceId === "string") {
		if (!(await writeMoveMarker(sessionDir, {
			version: 1, sessionId: data.sessionId, workspaceId: data.workspaceId, workspacePath: data.targetWorkspace,
			requestedAt: Date.now(), reason: "transaction-recovery",
		}))) throw new Error("总事务文件已就位，但目标工作区移动登记写入失败");
	}
	if (data.operation === "restore") {
		const current = await readTrashSidecar(sessionDir);
		const meta = current ?? data.trashMeta;
		if (meta === null || typeof meta !== "object" || meta?.sessionId !== data.sessionId) throw new Error("总事务恢复记录缺少原回收侧车");
		if (!(await writeTrashSidecar(sessionDir, { ...meta, restoreRequested: true }))) throw new Error("总事务恢复状态写入失败");
	}
}

/** 只要任一目标或缺源证据出现，就按用户原意图向前完成；无独立文件夹事务同样适用。 */
async function recoverSessionMoveTransaction(ctx, path, logger) {
	const data = await readValidSessionMoveTransaction(ctx, path);
	return await serializeSessionWrites([data.sessionId], async () => {
		let folderReservation;
		try {
			const hasFolder = data.folderFrom !== undefined;
			const [sourceSession, targetSession, sourceFolder, targetFolder] = await Promise.all([
				workPathExists(data.sessionFrom), workPathExists(data.sessionTo),
				hasFolder ? workPathExists(data.folderFrom) : false, hasFolder ? workPathExists(data.folderTo) : false,
			]);
			const sessionSame = isSamePath(data.sessionFrom, data.sessionTo);
			const sessionNeedsMove = sourceSession && !sessionSame;
			if (sessionNeedsMove && targetSession) throw new Error("总事务的源会话与目标会话同时存在，拒绝猜测删除");
			if (sourceFolder && targetFolder) throw new Error("总事务的源文件夹与目标文件夹同时存在，拒绝猜测删除");
			if (!sourceSession && !targetSession) throw new Error("总事务找不到可确认的会话目录，记录保留");
			if (hasFolder && !sourceFolder && !targetFolder) throw new Error("总事务找不到可确认的独立文件夹，记录保留");
			if (!sessionSame && sourceSession && !targetSession && (!hasFolder || (sourceFolder && !targetFolder))) {
				await unlink(path);
				return { ok: true, untouched: true };
			}
			if (sourceFolder) {
				folderReservation = await reserveSessionFolderDestination({ relativePath: data.folderRelativePath ?? relative(data.targetWorkspace, data.folderTo) }, data.targetWorkspace);
				if (!isSamePath(folderReservation.path, data.folderTo)) throw new Error(`总事务目标文件夹已被预留或占用：${data.folderTo}`);
			}
			if (sessionNeedsMove) {
				await mkdir(dirname(data.sessionTo), { recursive: true });
				await moveDirectoryWithFallback(data.sessionFrom, data.sessionTo, logger, {
					expectedCwd: data.targetCwd,
					prepareTarget: async (dir) => await rewriteHeaderCwd(dir, data.targetCwd, logger),
				});
			}
			if (sourceFolder) {
				await ensureFolderParent(data.folderTo);
				await moveDirectoryWithFallback(data.folderFrom, data.folderTo, logger, {
					artifact: "session-folder", sessionId: data.sessionId,
					originalWorkspace: data.sourceWorkspace, targetWorkspace: data.targetWorkspace,
					prepareTarget: async (dir) => await updateOwnedSessionFolderMarker(dir, data.sessionId, data.targetWorkspace, data.folderTo),
				});
			}
			if (hasFolder) {
				const marker = JSON.parse(await readFile(join(data.folderTo, ".dsh-session.json"), "utf8"));
				if (marker?.sessionId !== data.sessionId || !isSamePath(marker.workspace, data.targetWorkspace) || !isSamePath(marker.folder, data.folderTo)) throw new Error("总事务目标文件夹归属回读失败");
			}
			// rename 可能已落盘而改头前进程退出：启动恢复必须补写，而不是永久卡在回读失败。
			let header = await readHeaderFromDir(data.sessionTo);
			if (!isSamePath(header?.cwd, data.targetCwd)) {
				await rewriteHeaderCwd(data.sessionTo, data.targetCwd, logger);
				header = await readHeaderFromDir(data.sessionTo);
			}
			if (!isSamePath(header?.cwd, data.targetCwd)) throw new Error("总事务目标会话 cwd 回读失败");
			if (hasFolder) await redirectSessionFolderCwd(data.sessionTo, data.folderFrom, data.folderTo);
			await publishRecoveredMoveIntent(data, data.sessionTo);
			await patchProjectionCacheCwd(data.sessionId, data.targetCwd, logger);
			await reindexSession(ctx, data.sessionTo, logger);
			if (hasFolder) sessionFolderRuntime?.relocate(data.sessionId, data.targetWorkspace, data.folderTo);
			await unlink(path);
			logger.warn(`session move transaction recovered: ${data.sessionId} -> ${data.targetWorkspace}`);
			return { ok: true, recovered: true };
		} finally {
			if (folderReservation !== undefined) await folderReservation.release().catch((error) => logger.warn(`总事务文件夹预留锁释放失败：${error.message}`));
		}
	});
}

async function recoverSessionMoveTransactions(ctx, logger) {
	let entries = [];
	try { entries = await readdir(sessionMoveTransactionRoot(), { withFileTypes: true }); }
	catch (error) { if (error?.code !== "ENOENT") logger.warn(`总事务启动扫描失败：${error.message}`); return { recovered: 0, failed: 0 }; }
	let recovered = 0;
	let failed = 0;
	for (const entry of entries.filter((item) => item.isFile() && item.name.endsWith(".json")).sort((a, b) => a.name.localeCompare(b.name))) {
		const path = join(sessionMoveTransactionRoot(), entry.name);
		try {
			const result = await recoverSessionMoveTransaction(ctx, path, logger);
			if (result.recovered === true || result.untouched === true) recovered += 1;
		} catch (error) {
			failed += 1;
			logger.warn(`session-folder transaction recovery deferred for ${path}: ${error.message}`);
		}
	}
	return { recovered, failed };
}

/** 搬会话日志及其精确归属的独立文件夹；后者不是可有可无的附属品。 */
async function relocateSession(ctx, sessionId, plan, logger, locatedHint) {
	// 同一个会话写锁内，调用方刚完成的定位可安全复用；回滚等跨阶段操作仍重新扫描。
	const located = locatedHint ?? await locateSession(ctx, sessionId);
	const ambiguous = sessionAmbiguity(located);
	if (ambiguous !== null) return ambiguous;
	if (located.dirs.length === 0) return { ok: false, code: "not-found", message: "磁盘上找不到这个对话的数据" };
	const roots = candidateRoots(ctx).map((candidate) => candidate.root);
	const movedTo = [];
	const movedFolders = [];
	for (const from of located.dirs) {
		const root = roots.find((item) => pathInsideRoot(item, from));
		if (root === undefined) return { ok: false, code: "no-root", message: "定位不到会话根目录" };
		const target = plan(from, root);
		if (target === undefined || target === null) {
			movedTo.push(from);
			continue;
		}
		const sourceHeader = await readHeaderFromDir(from).catch(() => undefined);
		if (typeof sourceHeader?.cwd !== "string") return { ok: false, code: "read-failed", message: "读取源会话 cwd 失败，未移动目录" };
		const found = await findOwnedSessionFolder(sourceHeader.cwd, sessionId, knownWorkspaces(ctx));
		if (["ambiguous-folders", "scan-failed", "outside-workspace", "folder-workspace-unknown"].includes(found.reason)) {
			return { ok: false, code: "folder-ambiguous", message: `独立会话文件夹无法安全定位：${found.message ?? found.reason}；未移动会话` };
		}
		const folder = found.folder === undefined ? undefined : { ...found, relativePath: found.relativePath || basename(found.folder) };
		const desiredFolderTarget = folder === undefined ? undefined : sessionFolderDestination(folder, target.cwd);
		const sessionSame = isSamePath(from, target.dir);
		const folderSame = folder === undefined || isSamePath(folder.folder, desiredFolderTarget);
		const headerNeedsRewrite = !isSamePath(sourceHeader.cwd, target.cwd);
		// no-op 不能因为源自身已存在而改名；所有真实移动和纯改头都先写持久总事务。
		let folderTarget = desiredFolderTarget;
		let folderReservation;
		let folderMoved = false;
		let transaction;
		try {
			if (!folderSame) {
				folderReservation = await reserveSessionFolderDestination(folder, target.cwd);
				folderTarget = folderReservation.path;
			}
			if (!sessionSame || !folderSame || headerNeedsRewrite) {
				const workspaces = knownWorkspaces(ctx);
				const sourceWorkspace = folder?.workspacePath ?? workspaces.find((workspace) => pathInsideRoot(workspace.path, sourceHeader.cwd))?.path ?? sourceHeader.cwd;
				const targetWorkspace = folder !== undefined ? target.cwd : target.workspacePath ?? target.trashMeta?.workspacePath ?? workspaces.find((workspace) => pathInsideRoot(workspace.path, target.cwd))?.path ?? target.cwd;
				transaction = await beginSessionMoveTransaction({
					sessionId, operation: target.operation ?? "move", workspaceId: target.workspaceId, trashMeta: target.trashMeta,
					sessionFrom: from, sessionTo: target.dir, folderFrom: folder?.folder, folderTo: folderTarget,
					folderRelativePath: folder?.relativePath, sourceWorkspace, targetWorkspace, sourceCwd: sourceHeader.cwd, targetCwd: target.cwd,
				});
			}
			if (!sessionSame) {
				await mkdir(dirname(target.dir), { recursive: true });
				await moveDirectoryWithFallback(from, target.dir, logger, {
					expectedCwd: target.cwd,
					prepareTarget: async (dir) => await rewriteHeaderCwd(dir, target.cwd, logger),
				});
			} else if (headerNeedsRewrite) {
				await rewriteHeaderCwd(from, target.cwd, logger);
			}
			if (!folderSame) {
				await ensureFolderParent(folderTarget);
				await moveDirectoryWithFallback(folder.folder, folderTarget, logger, {
					artifact: "session-folder",
					sessionId,
					originalWorkspace: folder.workspacePath,
					targetWorkspace: target.cwd,
					prepareTarget: async (dir) => await updateOwnedSessionFolderMarker(dir, sessionId, target.cwd, folderTarget),
				});
				folderMoved = true;
				// folder.js 用 working-directory/change 记录实际 cwd；追加新位置，避免聊天仍指向旧目录。
				await redirectSessionFolderCwd(target.dir, folder.folder, folderTarget);
				movedFolders.push(folderTarget);
			}
			if (transaction !== undefined) {
				// 在意图发布前不能删除总事务：崩溃后启动恢复据此完成登记或阻止恢复项被再次回收。
				await publishRecoveredMoveIntent(transaction.data, target.dir);
				await endSessionMoveTransaction(transaction, logger);
			}
		} catch (error) {
			let rollback = "";
			let folderRolledBack = !folderMoved;
			let sessionRolledBack = sessionSame && !headerNeedsRewrite;
			if (folderMoved && await directoryExists(folderTarget)) {
				try {
					await moveDirectoryWithFallback(folderTarget, folder.folder, logger, {
						artifact: "session-folder",
						sessionId,
						originalWorkspace: target.cwd,
						targetWorkspace: folder.workspacePath,
						prepareTarget: async (dir) => await updateOwnedSessionFolderMarker(dir, sessionId, folder.workspacePath, folder.folder),
					});
					folderRolledBack = true;
					rollback = "；独立会话文件夹已回滚";
				} catch (folderRollbackError) {
					rollback = `；独立会话文件夹回滚失败：${folderRollbackError.message}`;
				}
			}
			// 源会话仍在就证明它没有被提交搬走；同名目标可能是别人的目录，绝不能仅因“存在”而回滚它。
			const sourceStillThere = !sessionSame && await directoryExists(from);
			const targetThere = !sessionSame && await directoryExists(target.dir);
			if (sourceStillThere) {
				sessionRolledBack = true;
				rollback += targetThere ? "；源会话仍在原处，同名目标未触碰" : "；源会话仍在原处";
			} else if (!sessionSame && folderRolledBack && targetThere) {
				try {
					// 先把可能已追加的新 cwd 指回原文件夹，再回滚日志目录。
					if (folderMoved) await redirectSessionFolderCwd(target.dir, folderTarget, folder.folder);
					await moveDirectoryWithFallback(target.dir, from, logger, {
						expectedCwd: sourceHeader.cwd,
						prepareTarget: async (dir) => await rewriteHeaderCwd(dir, sourceHeader.cwd, logger),
					});
					sessionRolledBack = true;
					rollback += "；会话日志已回滚到原位置";
					if (target.operation === "restore" && target.trashMeta !== undefined) await writeTrashSidecar(from, target.trashMeta);
				} catch (rollbackError) {
					rollback += `；会话日志回滚也失败：${rollbackError.message}`;
				}
			}
			if (transaction !== undefined && sessionRolledBack && folderRolledBack) await endSessionMoveTransaction(transaction, logger);
			return { ok: false, code: "move-failed", message: `会话日志或独立文件夹移动未完成：${error.message}${rollback}${transaction !== undefined && (!sessionRolledBack || !folderRolledBack) ? "；总事务记录已保留，启动时会继续收敛" : ""}` };
		} finally {
			if (folderReservation !== undefined) {
				await folderReservation.release().catch((error) => logger.warn(`独立文件夹目标预留锁清理失败（不影响已提交内容，启动时会复核失效锁）：${error.message}`));
			}
		}
		// 头改了、目录也搬了，投影缓存里的 cwd 必须跟着走，否则侧栏那行会变成「未命名」。
		await patchProjectionCacheCwd(sessionId, target.cwd, logger);
		try { sessionFolderRuntime?.relocate(sessionId, target.cwd, folderTarget); }
		catch (error) { logger.warn(`session-folder runtime relocation deferred: ${error.message}`); }
		movedTo.push(target.dir);
	}
	return { ok: true, dirs: movedTo, movedFolders };
}

async function attachToWorkspace(ctx, workspaceId, sessionId, logger) {
	if (purgedSessionIds.has(sessionId)) return false;
	const registry = ctx.get?.("workspaceRegistry");
	if (registry === undefined || registry === null || typeof registry.list !== "function") return false;
	let target;
	try {
		target = registry.list().find((item) => item.id === workspaceId);
	} catch {
		return false;
	}
	if (target === undefined || typeof target.attachSession !== "function") {
		note(`attach ${sessionId} -> ${workspaceId}: 找不到工作区或它没有 attachSession`);
		return false;
	}
	try {
		await target.attachSession(sessionId);
		// 宿主可能在旧位置索引下静默 no-op；Promise resolve 不等于真的挂进可见名单。
		if (workspaceHasSession(target, sessionId)) return true;
		logger.warn(`attach ${sessionId} -> ${workspaceId} returned without visible membership`);
		note(`attach ${sessionId} -> ${workspaceId}: 公开挂接返回后名单仍没有该会话，改用兜底登记`);
		return false;
	} catch (error) {
		logger.warn(`attach ${sessionId} -> ${workspaceId} failed: ${error.message}`);
		note(`attach ${sessionId} -> ${workspaceId} 失败: ${error.message}`);
		return false;
	}
}

/** 0.3.0 的公开账本前插：不是 pin，不改全局置顶名单；旧宿主缺少能力时交给前端视图前插。 */
async function placeSessionFirstInWorkspace(target, sessionId, logger) {
	if (typeof target?.insertSessionBefore !== "function") return { ok: false, reason: "unavailable" };
	try {
		const before = Array.isArray(target.sessionIds) ? target.sessionIds : [];
		if (!before.includes(sessionId)) return { ok: false, reason: "not-a-member" };
		if (before[0] === sessionId) return { ok: true, already: true };
		const anchor = before.find((id) => id !== sessionId);
		await target.insertSessionBefore(sessionId, anchor);
		const after = Array.isArray(target.sessionIds) ? target.sessionIds : [];
		if (after[0] !== sessionId) return { ok: false, reason: "not-confirmed" };
		return { ok: true, already: false };
	} catch (error) {
		logger.warn(`move ${sessionId}: 工作区账本前插失败：${error.message}`);
		return { ok: false, reason: error.message };
	}
}

/** 按工作区 id 找到实体并执行普通会话前插；恢复流程也走与移动相同的账本顺序。 */
async function placeSessionFirstInWorkspaceById(ctx, workspaceId, sessionId, logger) {
	const registry = ctx.get?.("workspaceRegistry");
	if (registry === undefined || registry === null || typeof registry.list !== "function") {
		return { ok: false, reason: "no-registry" };
	}
	let target;
	try {
		target = registry.list().find((item) => item?.id === workspaceId);
	} catch (error) {
		return { ok: false, reason: error.message };
	}
	if (target === undefined) return { ok: false, reason: "no-workspace" };
	return await placeSessionFirstInWorkspace(target, sessionId, logger);
}

async function reindexSession(ctx, dir, logger) {
	const registry = ctx.get?.("workspaceRegistry");
	if (registry === undefined || registry === null) return;
	const header = await readHeaderFromDir(dir).catch(() => undefined);
	if (header === undefined || purgedSessionIds.has(header.id)) return;
	try {
		// 0.3.0-rc.1 的 indexHeader(header, resolution) 需要内部解析结果；
		// 新旧版都提供 indexHeaders([header])，由宿主自己完成 cwd 解析，避免直接调用私有单条函数。
		if (typeof registry.indexHeaders === "function") await registry.indexHeaders([header]);
		else if (typeof registry.indexHeader === "function") await registry.indexHeader(header);
	} catch (error) {
		logger.warn(`indexHeader failed: ${error.message}`);
	}
}

/**
 * 尽早在登记表就绪之前把待搬的会话搬进回收站目录。
 *
 * 为什么必须抢跑：宿主的 workspaceRegistry 在启动时读一次所有会话头、之后不再刷新，
 * `attachSession` 用的就是这份缓存。等它初始化完再搬，校验一定对不上（缓存里还是旧 cwd），
 * 只能回滚——会话就卡在原工作区、还丢了归属（变成「未分组」）。
 * 所以这里只做纯文件操作（不碰登记表），抢在它初始化前把头改好，它读到的就是新路径。
 */
/**
 * 迁移之后如果登记表**已经在内存里跑着**（热重载、插件晚装配），把内存里的三处也改成新路径：
 * 会话位置索引 `sessionPaths`、工作区记录表、以及实体本身（靠 setTitle 触发重读）。
 * 任何一处对不上就放弃——下次完整重启会从磁盘读到正确的路径。
 */
function syncTrashWorkspaceInMemory(ctx, workspaceId, nextPath, sessionIds, logger) {
	const registry = ctx.get?.("workspaceRegistry");
	if (registry === undefined || registry === null) return false;
	if (!(registry.sessionPaths instanceof Map)) return false;
	try {
		for (const sessionId of sessionIds) registry.sessionPaths.set(sessionId, nextPath);
		if (typeof registry.table?.update === "function") {
			void registry.table.update(workspaceId, (current) =>
				current === null || current === undefined ? current : { ...current, path: nextPath, updatedAt: new Date().toISOString() },
			);
		}
		const entity = registry.entities?.get?.(workspaceId);
		if (entity !== undefined && entity !== null && typeof entity.setTitle === "function") entity.setTitle(entity.title);
		return true;
	} catch (error) {
		logger.warn(`trash workspace in-memory sync failed: ${error.message}`);
		return false;
	}
}

/**
 * 回收站工作区从「旧默认路径」迁到本机设置里的新路径。
 *
 * 必须在 `earlyRelocateTrash` 里、**登记表初始化之前**跑：宿主只在启动时读一次工作区账本，
 * 等它就绪再改路径，界面就会对不上。
 *
 * 顺序（全有或全无）：
 *   1. 每条已回收会话：改会话头 cwd → 目录搬到新路径对应的工程目录；
 *   2. 任何一条失败：把搬走的目录和会话头全部还原，登记表不动；
 *   3. 全部成功：备份一份 `workspace.json`，再把回收站工作区记录的 `path` 改成新路径。
 *      （改头在前、改账本在后：中途断电最坏也只是一批会话的 cwd 指向新路径、
 *       目录还在旧工程目录下——下次启动仍能被找到，不会变成「未分组」。）
 */
async function earlyMigrateTrashWorkspace(ctx, logger) {
	const nextPath = trashWorkspacePath();
	const legacyPath = legacyDefaultTrashPath();

	const registryFile = join(attachmentsHome(), "storages", "workspace.json");
	let data;
	try {
		data = JSON.parse(await readFile(registryFile, "utf8"));
	} catch {
		return { skipped: "no-registry" };
	}
	const tables = data?.tables?.workspaces;
	if (tables === null || tables === undefined || typeof tables !== "object") return { skipped: "no-tables" };
	const records = Object.entries(tables).map(([id, value]) => ({ id, path: value?.path, title: value?.title }));
	const safety = await validateTrashRootRuntime(nextPath, records);
	if (!safety.ok) {
		logger.warn(`trash migration rejected: ${safety.message}`);
		note(`回收站迁移已阻断：${safety.message}`);
		return { skipped: safety.reason, message: safety.message };
	}

	// 先去重：回收站只允许一条登记。2026-12-02 两条同路径登记曾把 workspace 域整体打崩、侧栏全空。
	// 这一步在登记表初始化之前直接改账本文件，重复条目合并成一条（会话并集、保留现路径那条）。
	const trashLikeIds = Object.entries(tables)
		.filter(([, value]) => value !== null && typeof value === "object" && typeof value.path === "string")
		.filter(([, value]) => isSamePath(value.path, nextPath) || isSamePath(value.path, legacyPath))
		.map(([id]) => id);
	if (trashLikeIds.length > 1) {
		const keep = trashLikeIds.find((id) => isSamePath(tables[id].path, nextPath)) ?? trashLikeIds[0];
		const merged = [];
		for (const id of trashLikeIds) {
			const ids = Array.isArray(tables[id].sessionIds) ? tables[id].sessionIds : [];
			for (const sid of ids) if (!merged.includes(sid)) merged.push(sid);
		}
		await copyFile(registryFile, `${registryFile}.bak-trashdedupe-${backupStamp()}`).catch(() => {});
		tables[keep] = { ...tables[keep], sessionIds: merged, updatedAt: new Date().toISOString() };
		for (const id of trashLikeIds) {
			if (id === keep) continue;
			delete tables[id];
			if (Array.isArray(data?.global?.workspaceIds)) data.global.workspaceIds = data.global.workspaceIds.filter((w) => w !== id);
		}
		try {
			const tmp = `${registryFile}.dsd-tmp`;
			await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
			await renameWithTransientRetry(tmp, registryFile, { acceptLanded: true });
			logger.warn(`trash workspace dedupe(boot): merged ${trashLikeIds.length} registrations into ${keep} (${merged.length} sessions)`);
			note(`启动自愈：合并了 ${trashLikeIds.length} 条重复的回收站登记`);
		} catch (error) {
			logger.warn(`trash workspace dedupe(boot) write failed: ${error.message}`);
			return { skipped: `dedupe-failed: ${error.message}` };
		}
	}

	// 只按当前路径或旧默认路径认已有回收站；同名标题不参与身份判断。
	let workspaceId;
	for (const [id, value] of Object.entries(tables)) {
		if (value === null || typeof value !== "object" || typeof value.path !== "string") continue;
		if (isSamePath(value.path, nextPath)) return { skipped: "already" };
		if (isSamePath(value.path, legacyPath)) workspaceId = id;
	}
	if (workspaceId === undefined) return { skipped: "no-trash-workspace" };

	await mkdir(nextPath, { recursive: true }).catch(() => {});

	const oldKey = projectKey(legacyPath);
	const newKey = projectKey(nextPath);
	const done = [];
	try {
		for (const candidate of candidateRoots(ctx)) {
			let entries;
			try {
				entries = await readdir(join(candidate.root, oldKey), { withFileTypes: true });
			} catch {
				continue;
			}
			for (const entry of entries) {
				if (entry.isDirectory() !== true) continue;
				const from = join(candidate.root, oldKey, entry.name);
				const to = join(candidate.root, newKey, entry.name);
				await mkdir(dirname(to), { recursive: true });
				await moveDirectoryWithFallback(from, to, logger, {
					expectedCwd: nextPath,
					prepareTarget: async (dir) => await rewriteHeaderCwd(dir, nextPath, logger),
				});
				done.push({ from, to, sessionId: entry.name });
			}
		}
	} catch (error) {
		for (const item of done.reverse()) {
			await moveDirectoryWithFallback(item.to, item.from, logger).catch(() => {});
			await restoreHeaderBackup(item.from, logger).catch(() => {});
		}
		logger.warn(`trash workspace migration rolled back: ${error.message}`);
		note(`回收站迁移失败已回滚：${error.message}`);
		return { skipped: `move-failed: ${error.message}` };
	}

	// 改账本之前先留一份（这个文件坏了侧栏就空了）。
	await copyFile(registryFile, `${registryFile}.bak-trashmove-${backupStamp()}`).catch(() => {});
	tables[workspaceId] = { ...tables[workspaceId], path: nextPath, updatedAt: new Date().toISOString() };
	try {
		const tmp = `${registryFile}.dsd-tmp`;
		await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
		await renameWithTransientRetry(tmp, registryFile, { acceptLanded: true });
	} catch (error) {
		for (const item of done.reverse()) {
			await moveDirectoryWithFallback(item.to, item.from, logger).catch(() => {});
			await restoreHeaderBackup(item.from, logger).catch(() => {});
		}
		logger.warn(`trash workspace migration: registry write failed, rolled back (${error.message})`);
		return { skipped: `registry-failed: ${error.message}` };
	}

	for (const item of done) await patchProjectionCacheCwd(item.sessionId, nextPath, logger);
	const synced = syncTrashWorkspaceInMemory(ctx, workspaceId, nextPath, done.map((item) => item.sessionId), logger);
	note(`early: 回收站工作区已迁到 ${nextPath}（${done.length} 条会话${synced ? "，内存已同步" : ""}）`);
	logger.info(`trash workspace migrated: ${legacyPath} -> ${nextPath} (${done.length} sessions, synced=${synced})`);
	return { moved: workspaceId, from: legacyPath, to: nextPath, sessions: done.length, synced };
}

async function earlyRelocateTrash(ctx, logger) {
	const earlySafety = await validateTrashRootRuntime(trashWorkspacePath(), knownWorkspaces(ctx));
	if (!earlySafety.ok) {
		logger.warn(`early trash relocation rejected: ${earlySafety.message}`);
		note(`启动回收补搬已阻断：${earlySafety.message}`);
		return 0;
	}
	// 换过回收站路径的话先把整个工作区迁过去（登记表还没初始化，正好）。
	const migrationIds = (await scanTrashed(ctx)).map((entry) => entry.meta.sessionId);
	await serializeSessionWrites(migrationIds, () => earlyMigrateTrashWorkspace(ctx, logger)).catch((error) =>
		logger.warn(`trash workspace migration failed: ${error.message}`),
	);
	const trashPath = trashWorkspacePath();
	const moved = [];
	let skippedLive = 0;
	let failed = 0;
	for (const entry of await scanTrashed(ctx)) {
		const sessionId = entry.meta.sessionId;
		if (await isInsideTrashWorkspace(entry.dir, trashPath)) continue;
		const result = await serializeSessionWrites([sessionId], async () => {
			const fresh = (await scanTrashed(ctx)).filter((item) => item.meta.sessionId === sessionId);
			if (fresh.length === 0) return { ok: true, alreadyGone: true };
			if (fresh.length !== 1) return { ok: false, message: "找到多个同 ID 回收条目，未补搬" };
			if (await isInsideTrashWorkspace(fresh[0].dir, trashPath)) return { ok: true, alreadyThere: true };
			if (fresh[0].meta.restoreRequested === true) return { ok: false, message: "已请求恢复，不再向回收站补搬" };
			if (isSessionLive(ctx, sessionId)) {
				skippedLive += 1;
				return { ok: false, code: "live", message: "会话仍存活" };
			}
			const plan = (from, root) => ({ cwd: trashPath, dir: join(root, projectKey(trashPath), basename(from)), operation: "trash" });
			return await relocateSession(ctx, sessionId, plan, logger);
		});
		if (result.ok && result.alreadyGone !== true && result.alreadyThere !== true) moved.push(sessionId);
		else if (!result.ok && result.code !== "live") {
			failed += 1;
			logger.warn(`early relocate ${sessionId} failed: ${result.message}`);
		}
	}
	if (moved.length > 0 || failed > 0) {
		note(`early: 抢跑搬走 ${moved.length} 条（跳过存活 ${skippedLive}，失败 ${failed}）`);
		logger.info(`early relocate: moved ${moved.length}, skipped ${skippedLive} live, ${failed} failed`);
	}

	// 登记过的「移到其他工作区」也在这一步兑现：同样只做文件操作。
	// 先拿到一份可解析的登记表快照；快照不可读时全部延后，绝不能猜目标或落入未分组。
	const moveMoved = [];
	let workspaceSnapshot;
	try {
		const registryFile = join(attachmentsHome(), "storages", "workspace.json");
		const data = JSON.parse(await readFile(registryFile, "utf8"));
		const tables = data?.tables?.workspaces;
		if (tables === null || typeof tables !== "object" || Array.isArray(tables)) throw new Error("workspaces 表结构无效");
		workspaceSnapshot = Object.entries(tables).map(([id, record]) => ({ id, path: record?.path }));
	} catch (error) {
		logger.warn(`early move deferred: 工作区登记表不可读（${error.message}）`);
	}
	for (const entry of await scanMoveMarked(ctx)) {
		if (workspaceSnapshot === undefined) break;
		const sessionId = entry.meta.sessionId;
		const result = await serializeSessionWrites([sessionId], async () => {
			// 等待其它写操作后重读当前标记；旧 entry.dir 可能已经失效。
			const current = (await scanMoveMarked(ctx)).filter((item) => item.meta.sessionId === sessionId);
			if (current.length === 0) return { ok: true, alreadyGone: true };
			if (current.length !== 1) return { ok: false, message: "找到多个待移动目录，未处理" };
			const actual = current[0];
			const targetCwd = actual.meta.workspacePath;
			const target = workspaceSnapshot.find((item) => item.id === actual.meta.workspaceId);
			let targetValid = target !== undefined && typeof target.path === "string" && isSamePath(target.path, targetCwd);
			try {
				targetValid = targetValid && (await workPathExists(target.path));
			} catch (error) {
				return { ok: false, message: `目标目录不可读：${error.message}` };
			}
			if (!targetValid) {
				// 目标已明确删除/换路径：只取消当前这条失效登记，文件和会话头留在原处。
				const stale = join(actual.dir, `.move.stale-${Date.now()}-${randomUUID()}.json`);
				try {
					await renameWithTransientRetry(join(actual.dir, MOVE_SIDECAR), stale, { acceptLanded: true });
					await unlink(stale);
					logger.warn(`early move ${sessionId}: 目标工作区已不存在，已取消失效移动登记，原会话未改动`);
				} catch (error) {
					if (error?.code !== "ENOENT") return { ok: false, message: `失效标记退休失败：${error.message}` };
				}
				return { ok: false, code: "stale-target", message: "目标工作区已不存在" };
			}
			if (isSessionLive(ctx, sessionId)) return { ok: false, code: "live", message: "会话仍存活" };
			const header = await readHeaderFromDir(actual.dir).catch(() => undefined);
			if (typeof header?.cwd === "string" && isSamePath(header.cwd, targetCwd)) return { ok: true, alreadyThere: true };
			const plan = (from, root) => ({ cwd: targetCwd, dir: join(root, projectKey(targetCwd), basename(from)), operation: "move", workspaceId: actual.meta.workspaceId });
			return await relocateSession(ctx, sessionId, plan, logger);
		});
		if (result.ok && result.alreadyGone !== true && result.alreadyThere !== true) moveMoved.push(sessionId);
		else if (!result.ok) logger.warn(`early move ${sessionId} failed: ${result.message}`);
	}
	if (moveMoved.length > 0) {
		note(`early: 兑现 ${moveMoved.length} 条待移动会话`);
		logger.info(`early move: relocated ${moveMoved.length} pending move(s)`);
	}
	return moved.length + moveMoved.length;
}

/** 只有物理目录和会话头都在回收站才算“已就位”；交叉状态必须进入修复路径。 */
async function isInsideTrashWorkspace(dir, trashPath) {
	const physical = isSamePath(basename(dirname(dir)), projectKey(trashPath));
	if (!physical) return false;
	const header = await readHeaderFromDir(dir).catch(() => undefined);
	if (typeof header?.cwd !== "string") return false;
	return isSamePath(await canonicalPath(header.cwd), await canonicalPath(trashPath));
}

// ---------------------------------------------------------------- 备份

/**
 * 备份只做「被动到的那一份」：移动/删除之前把会话目录复制一份，加上工作区账本快照。
 *
 * 按操作备份始终包含会话日志及引用附件；独立文件夹可单独开关，其旧 maxBytes 不再生效。
 * 整份按操作／手动备份仍受 backup.maxSessionBytes 控制；每日全量快照不受此单项上限影响。
 * 自动副本按会话保留最新 2 份；手动副本仍保留 15 天。新副本校验可靠后才淘汰旧副本。
 */
const BACKUP_DEFAULTS = {
	/** 每个会话的自动按操作备份保留最新 2 份，跨日期累计，不按天数删除。 */
	keepCopies: 2,
	/** 用户从菜单明确点击「备份这个对话」的副本保留 15 天。 */
	manualKeepDays: 15,
	keepRegistrySnapshots: 30,
	/** 连续失败到几次才提示；默认 1 = 每次失败都提示。 */
	failureThreshold: 1,
	/** 单个会话的单独备份上限；null / 0 / 省略均为默认不限。也接受 "4GB" 等写法。 */
	maxSessionBytes: null,
	/** 默认备份独立文件夹；真实读取或磁盘错误仍安全失败，不按预设体积拒绝。 */
	sessionFolders: { enabled: true },
};
let backupConfig = { ...BACKUP_DEFAULTS, sessionFolders: { ...BACKUP_DEFAULTS.sessionFolders } };

function sessionFolderBackupPolicy() {
	const configured = backupConfig.sessionFolders !== null && typeof backupConfig.sessionFolders === "object" ? backupConfig.sessionFolders : {};
	// 兼容读取旧配置，但 maxBytes 从 v1.6.21 起不再参与任何允许/跳过判断。
	return { enabled: configured.enabled !== false };
}

/** 单会话上限只作用于 ops 下的按操作／手动备份；null 表示完全关闭此策略。 */
function parseSessionBackupMaxBytes(configured) {
	if (configured === undefined || configured === null || configured === false || configured === "" || configured === 0) return { value: null, invalid: false };
	if (typeof configured === "number") {
		return Number.isSafeInteger(configured) && configured > 0 ? { value: configured, invalid: false } : { value: null, invalid: true };
	}
	if (typeof configured !== "string") return { value: null, invalid: true };
	const match = /^\s*(\d+(?:\.\d+)?)\s*(b|k|kb|kib|m|mb|mib|g|gb|gib|t|tb|tib)?\s*$/iu.exec(configured);
	if (match === null) return { value: null, invalid: true };
	const units = {
		b: 1, k: 1024, kb: 1024, kib: 1024,
		m: 1024 ** 2, mb: 1024 ** 2, mib: 1024 ** 2,
		g: 1024 ** 3, gb: 1024 ** 3, gib: 1024 ** 3,
		t: 1024 ** 4, tb: 1024 ** 4, tib: 1024 ** 4,
	};
	const bytes = Math.round(Number(match[1]) * (units[match[2]?.toLowerCase() ?? "b"] ?? 1));
	if (bytes === 0) return { value: null, invalid: false };
	return Number.isSafeInteger(bytes) && bytes > 0 ? { value: bytes, invalid: false } : { value: null, invalid: true };
}

function sessionBackupMaxBytes() {
	return parseSessionBackupMaxBytes(backupConfig.maxSessionBytes).value;
}

/** 无效值不能悄悄变成“不限”：保留兼容行为，但必须把真实生效策略说清楚。 */
function validateSessionBackupConfig(logger) {
	const configured = backupConfig.maxSessionBytes;
	if (!parseSessionBackupMaxBytes(configured).invalid) return true;
	const message = `backup.maxSessionBytes=${String(configured)} 无法识别；本次按“不限”运行。请改为字节数或 4GB / 4G / 512MiB，null 表示不限。`;
	logger.warn(message);
	note(message);
	return false;
}

function positiveInteger(value, fallback) {
	const configured = Math.floor(Number(value));
	return Number.isFinite(configured) && configured > 0 ? configured : fallback;
}

function manualKeepDays() {
	const configured = Number(backupConfig.manualKeepDays);
	return Number.isFinite(configured) && configured > 0 ? configured : BACKUP_DEFAULTS.manualKeepDays;
}

/** 旧 keepDays/perSessionPerDay 配置不再驱动自动副本删除；坏配置安全回退为 2。 */
function backupKeepCopies() {
	return positiveInteger(backupConfig.keepCopies, BACKUP_DEFAULTS.keepCopies);
}

/**
 * 本机设置（不写进插件源码）：`~/.dsh/destroyer.local.json`。
 * 换备份盘这类「只对这台机器成立」的配置放这里，插件升级不会覆盖。
 * 形如 `{ "backup": { "root": "D:\\备份\\ops", "snapshot": { "root": "D:\\备份\\daily" } } }`
 */
const LOCAL_CONFIG_NAME = "destroyer.local.json";
/** 改名前（包名还是 dsh-session-delete 时）的设置文件，读到了就搬成新名字。 */
const LEGACY_LOCAL_CONFIG_NAME = "session-delete.local.json";

async function loadLocalConfig(logger) {
	const file = join(attachmentsHome(), LOCAL_CONFIG_NAME);
	let parsed;
	let migratedFrom;
	try {
		parsed = JSON.parse(await readFile(file, "utf8"));
	} catch (error) {
		if (error?.code !== "ENOENT") {
			logger.warn(`local config ${file}: ${error.message}`);
			return false;
		}
		const legacyFile = join(attachmentsHome(), LEGACY_LOCAL_CONFIG_NAME);
		try {
			parsed = JSON.parse(await readFile(legacyFile, "utf8"));
			migratedFrom = legacyFile;
		} catch (legacyError) {
			if (legacyError?.code !== "ENOENT") logger.warn(`local config ${legacyFile}: ${legacyError.message}`);
			return false;
		}
	}
	if (parsed === null || typeof parsed !== "object") return false;
	if (migratedFrom !== undefined) {
		try {
			await writeLocalConfigFile(parsed);
			logger.info(`local config migrated: ${migratedFrom} -> ${file}`);
			note(`本机设置已迁移到新文件名 ${LOCAL_CONFIG_NAME}`);
		} catch (migrationError) {
			logger.warn(`local config migration failed: ${migrationError.message}`);
		}
	}
	if (parsed.backup !== null && typeof parsed.backup === "object") {
		const { snapshot, sessionFolders, ...rest } = parsed.backup;
		backupConfig = { ...backupConfig, ...rest };
		if (snapshot !== undefined && snapshot !== null && typeof snapshot === "object") {
			backupConfig.snapshot = { ...(backupConfig.snapshot ?? {}), ...snapshot };
		}
		if (sessionFolders !== undefined && sessionFolders !== null && typeof sessionFolders === "object") {
			backupConfig.sessionFolders = { ...(backupConfig.sessionFolders ?? {}), ...sessionFolders };
		}
	}
	validateSessionBackupConfig(logger);
	warnLegacySnapshotRetention(logger);
	logger.info(`local config loaded from ${file}`);
	return true;
}

/** 备份的默认家目录：放在 DSH 数据目录下，**不在插件目录里**。 */
function backupHome() {
	return join(attachmentsHome(), "backups", "destroyer");
}

function backupRoot() {
	const configured = backupConfig.root;
	return typeof configured === "string" && configured !== "" ? configured : join(backupHome(), "ops");
}

/**
 * 备份目录里的恢复说明。写这个的目的是：出问题时哪怕换一个全新的会话/助手，
 * 也能照着它把文件放回正确位置，不用猜。
 */
const RESTORE_GUIDE = `# 从这里恢复（RESTORE）

这些是 dsh-destroyer 自动留下的备份。备份就是普通目录，没有任何打包/加密。

## 先决条件

**先完全退出 DSH**。运行中的宿主会把内存里的状态写回磁盘，覆盖你刚恢复的文件。

## 一、按操作备份（ops/<时间戳>-<会话id>/）

每个目录里有：

- \`manifest.json\` —— 关键信息：\`sessionId\`、\`originalDir\`（原来在磁盘上的完整路径）、
  \`originalCwd\`（会话当时的 cwd）、\`title\`、\`reason\`（trash/move/purge/…）、\`files\`、\`bytes\`、
  \`verified\`、\`attachments\`
- 会话日志本身（\`session*.jsonl.zst\` 等）以及 \`.trash.json\`（如果备份时它已存在）
- \`attachments/v1/objects/<前两位>/<sha>\` —— 这个会话引用到的图片附件
- \`attachments/v1/file-objects/<前两位>/<sha>\` 与 \`attachments/v1/files/<前两位>/<sha>/<文件名>\` —— 文件附件及其显示名别名

恢复一个会话（推荐直接使用备份根目录旁的脚本）：

\`\`\`bash
node restore.mjs "ops/<时间戳>-<会话id>"
\`\`\`

恢复脚本依赖同目录的 \`session-folders.js\`；插件会在启动时把两个文件一起刷新到备份根目录，
复制备份时请把这两个文件一起带走，不要只拿 \`restore.mjs\`。

脚本只接受 \`manifest.verified === true\` 且没有附件复制失败的副本；会复制会话与附件、
先备份工作区账本，再更新归属：找到目标工作区时确保会话只归属该工作区；找不到目标时保留原归属，仅清除归档。
会话与附件先写同目录临时文件，流式校验后原子无覆盖发布；独立文件夹写入带事务归属的唯一暂存。
可捕获异常会回滚本次新增内容。若进程被强杀或电脑中断，保持 DSH 完全退出，**重复同一条命令**：
脚本会从 \`~/.dsh/destroyer/restore-transactions/\` 读取原事务，复核已发布内容并续跑，
只清理能证明属于该事务的暂存，不覆盖冲突文件，也不要求手工删除归属标记。
加 \`--dry-run\` 可预演；预演不创建目录、事务或预留锁，也不会回收过期锁。

如果遇到旧版本留下的中断事务（当时还没有备份正文指纹），脚本会暂停，不会自动绑定当前备份正文。确认这份备份完整可信后，在同一条命令后加 \`--adopt-legacy-transaction\` 再执行一次。

**回收/恢复前副本特殊规则**：若目录里有 \`.trash.json\`，真正目的地是该侧车的
\`originalDir\`，不是 manifest 记录的备份时回收站目录。脚本会排除 \`.trash.json\` 和
\`.move.json\`，避免恢复后仍被当作回收站条目。若真正的回收站源目录还在，请先启动 DSH，
从插件里点「从回收站恢复」，不要用备份制造第二份。

**独立会话文件夹**：按操作备份默认把它放在 \`session-folder/\`，原工作区与相对路径记录在
\`manifest.sessionFolder\`；恢复脚本会一并还原文件夹、更新 \`.dsh-session.json\` 归属，必要时追加新的
\`working-directory/change\`。全量快照中的 \`session-folder-*\` 来源也在 \`manifest.sessionFolders\`
记录原工作区、相对路径与 sessionId，整机回滚时按该映射放回原位置，不要当作普通 sessions 目录。
\`backup.sessionFolders.enabled=false\` 可关闭文件夹备份；文件夹自身旧 \`maxBytes\` 不再生效。
可用 \`backup.maxSessionBytes\` 设置整份单会话备份上限（如 \`"4GB"\`），默认 \`null\` 不限；超限只跳过本次单独备份，原操作继续，每日全量不受影响。
真实读取失败、校验失败或磁盘不足仍安全失败；只有显式关闭文件夹才记入 \`manifest.sessionFoldersSkipped\`。
恢复目标同名时自动选择「名称 2」「名称 3」，用跨进程预留避免碰撞，并更新实际 cwd；\`--dry-run\` 不创建目录或锁。

手工恢复时也必须遵守以上规则；最后启动 DSH 检查侧栏。

## 二、每日全量快照（daily/<YYYYMMDD>/）

目录结构就是原样镜像：

- \`sessions/\` —— 对应 \`~/.dsh/sessions/\`
- \`attachments/\` —— 对应 \`~/.dsh/attachments/\`
- \`registry/\` —— 对应 \`~/.dsh/storages/*.json\`（含 \`workspace.json\`）
- \`profile/\`、\`plugin-*\` —— 对应 profile 配置与本地插件源码（不含 node_modules）
- \`changes.json\` —— 和上一份快照比，新增/改动/删除了哪些会话
- \`manifest.json\` —— 每个来源的文件数/字节数、逐文件 SHA-256 内容校验结果、是否可用硬链接

整机回滚：把上面几个目录分别复制回对应位置即可。

**只想找回某一个会话**：从 \`sessions/<工程目录>/<会话id>/\` 把目录复制回
\`~/.dsh/sessions/<工程目录>/<会话id>/\`，再按上面第 4 步把它挂回工作区。

## 注意

- 带 \`.incomplete\` 标记的目录 = 备份跑到一半被打断，**不可用**，别拿来恢复。
- 恢复前建议先复制一份 \`~/.dsh/storages/workspace.json\`，改坏了可以退回。
- 附件按内容命名（sha256），恢复时流式复核内容。同名同内容才复用；同名不同内容会拒绝，绝不覆盖已有附件。
`;

const RESTORE_SCRIPT_FILES = ["restore.mjs", "session-folders.js"];

/** 把恢复说明写进备份目录（内容不变就不重写）。 */
async function ensureRestoreGuide(logger) {
	const targets = new Set([backupRoot(), snapshotRoot()]);
	for (const root of targets) {
		try {
			await mkdir(root, { recursive: true });
			const file = join(root, "RESTORE.md");
			let existing;
			try {
				existing = await readFile(file, "utf8");
			} catch {
				existing = undefined;
			}
			if (existing !== RESTORE_GUIDE) {
				await writeFile(file, RESTORE_GUIDE, "utf8");
				logger.info(`restore guide written to ${file}`);
			}
			// 恢复脚本及其依赖必须一起刷新；单独复制 restore.mjs 会在真正恢复时 ERR_MODULE_NOT_FOUND。
			for (const name of RESTORE_SCRIPT_FILES) {
				const source = await readFile(join(PLUGIN_DIR, name));
				let installed;
				try {
					installed = await readFile(join(root, name));
				} catch {
					installed = undefined;
				}
				if (!installed || !installed.equals(source)) {
					await writeFile(join(root, name), source);
					logger.info(`restore script refreshed at ${join(root, name)}`);
				}
			}
		} catch (error) {
			logger.warn(`写恢复说明失败（${root}）：${error.message}`);
		}
	}
}

/** 备份清单：写备份时顺手更新，列表就不用每次去翻所有目录。 */
const BACKUP_INDEX = "index.json";

async function readBackupIndex() {
	try {
		const parsed = JSON.parse(await readFile(join(backupRoot(), BACKUP_INDEX), "utf8"));
		return Array.isArray(parsed?.items) ? parsed.items : [];
	} catch {
		return [];
	}
}

async function writeBackupIndex(items) {
	try {
		await mkdir(backupRoot(), { recursive: true });
		await writeFile(join(backupRoot(), BACKUP_INDEX), `${JSON.stringify({ at: new Date().toISOString(), items }, null, 2)}\n`, "utf8");
		return true;
	} catch {
		return false;
	}
}

/** 新增/更新一条清单记录（备份完成时调用）。 */
async function upsertBackupIndexEntry(entry) {
	const items = (await readBackupIndex()).filter((item) => item.name !== entry.name);
	items.push(entry);
	items.sort((a, b) => (String(a.name) < String(b.name) ? -1 : 1));
	await writeBackupIndex(items);
}

/** 全量重建清单（清理/删除之后用）。`registry/` 这类保留目录不算备份。 */
async function rebuildBackupIndex() {
	const root = backupRoot();
	let names;
	try {
		names = (await readdir(root, { withFileTypes: true }))
			.filter((entry) => isOpsBackupDirectory(entry))
			.map((entry) => entry.name)
			.sort();
	} catch {
		return [];
	}
	const items = [];
	for (const name of names) {
		const path = join(root, name);
		let manifest;
		try {
			manifest = JSON.parse(await readFile(join(path, "manifest.json"), "utf8"));
		} catch {
			manifest = undefined;
		}
		items.push({
			name,
			path,
			sessionId: manifest?.sessionId,
			reason: manifest?.reason,
			keepDays: manifest?.reason === "manual"
				? (typeof manifest?.keepDays === "number" && manifest.keepDays > 0 ? manifest.keepDays : manualKeepDays())
				: undefined,
			keepCopies: manifest?.reason === "manual" ? undefined : backupKeepCopies(),
			at: manifest?.at,
			title: manifest?.title,
			workspaceId: manifest?.workspaceId,
			workspacePath: manifest?.workspacePath,
			bytes: typeof manifest?.bytes === "number" ? manifest.bytes : await dirSizeOf(path),
			verified: manifest?.verified === true,
			attachments: Array.isArray(manifest?.attachments?.copied) ? manifest.attachments.copied.length : 0,
			attachmentsMissing: typeof manifest?.attachmentsMissing === "number" ? manifest.attachmentsMissing : (manifest?.attachments?.missing?.length ?? 0),
			incomplete: await stat(join(path, ".incomplete")).then(() => true).catch(() => false),
		});
	}
	await writeBackupIndex(items);
	return items;
}

/** 路径是不是在插件目录里面（用来提示“备份放这儿容易丢”）。 */
function isInsidePluginDir(path) {
	try {
		const plugin = dirname(fileURLToPath(import.meta.url)).replace(/[\\/]+$/, "").toLowerCase();
		const target = String(path).replace(/[\\/]+$/, "").toLowerCase();
		return target === plugin || target.startsWith(`${plugin}\\`) || target.startsWith(`${plugin}/`);
	} catch {
		return false;
	}
}

/** 备份放错位置（比如放回插件目录）时给个明确提醒。 */
function backupWarnings() {
	const warnings = [];
	if (isInsidePluginDir(backupRoot())) {
		warnings.push({
			scope: "ops",
			message: "按操作备份目录在插件目录里：重装/升级插件可能把它一起删掉，建议用 backup.root 指到别处",
		});
	}
	if (isInsidePluginDir(snapshotRoot())) {
		warnings.push({
			scope: "snapshots",
			message: "每日快照目录在插件目录里：重装/升级插件可能把它一起删掉，建议用 backup.snapshot.root 指到别处",
		});
	}
	return warnings;
}

/**
 * 老版本把备份放在插件目录里：升级后搬出来，别让重装插件把备份一起带走。
 * 只搬**默认位置**（用户自己配了 root 就不动）。
 */
async function migrateLegacyBackupHome(logger) {
	if (typeof backupConfig.root === "string" && backupConfig.root !== "") return { moved: false, reason: "custom-root" };
	const legacy = join(PLUGIN_DIR, "backups");
	let info;
	try {
		info = await stat(legacy);
	} catch {
		return { moved: false, reason: "none" };
	}
	if (info.isDirectory() !== true) return { moved: false, reason: "not-dir" };
	const target = backupHome();
	try {
		await mkdir(target, { recursive: true });
		for (const entry of await readdir(legacy, { withFileTypes: true })) {
			const from = join(legacy, entry.name);
			const to = join(target, entry.name);
			await rm(to, { recursive: true, force: true }).catch(() => {});
			await cp(from, to, { recursive: true, force: true });
		}
		await rm(legacy, { recursive: true, force: true });
		logger.info(`backups migrated out of the plugin directory -> ${target}`);
		note(`旧备份已从插件目录迁到 ${target}`);
		return { moved: true, from: legacy, to: target };
	} catch (error) {
		logger.warn(`备份迁移失败（原目录 ${legacy} 保留原样）：${error.message}`);
		return { moved: false, reason: error.message };
	}
}

async function sha256File(path) {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path)) hash.update(chunk);
	return hash.digest("hex");
}

function digestResult(files, bytes, ok, hashes, withContent) {
	const result = { files, bytes, ok };
	// 哈希只用于本次比较，不塞进 manifest；大型快照不会因此多出巨大的 JSON 清单。
	if (withContent) Object.defineProperty(result, "hashes", { value: hashes, enumerable: false });
	return result;
}

/** 只统计一层 `*.json`；withContent=true 时同时流式计算每文件 SHA-256。 */
async function digestTopLevelJson(dir, withContent = false) {
	let files = 0;
	let bytes = 0;
	let ok = true;
	const hashes = {};
	let entries;
	try { entries = await readdir(dir, { withFileTypes: true }); }
	catch { return digestResult(files, bytes, false, hashes, withContent); }
	for (const entry of entries) {
		if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
		try {
			const path = join(dir, entry.name);
			const info = await stat(path);
			files += 1;
			bytes += info.size;
			if (withContent) hashes[entry.name] = await sha256File(path);
		} catch { ok = false; }
	}
	return digestResult(files, bytes, ok, hashes, withContent);
}

/** 递归统计目录；内容校验模式比较相对路径与 SHA-256，不再把同大小损坏当成可靠副本。 */
async function digestTree(dir, ignore, withContent = false, prefix = "") {
	let ok = true;
	const hashes = {};
	const pending = [];
	async function collect(current, relativePrefix) {
		let entries;
		try { entries = await readdir(current, { withFileTypes: true }); }
		catch { ok = false; return; }
		for (const entry of entries) {
			if (ignore !== undefined && ignore.has(entry.name.toLowerCase())) continue;
			const target = join(current, entry.name);
			const name = relativePrefix === "" ? entry.name : join(relativePrefix, entry.name);
			if (entry.isDirectory()) await collect(target, name);
			else pending.push({ target, name });
		}
	}
	await collect(dir, prefix);
	const results = await mapWithConcurrency(pending, 6, async (item) => {
		try {
			const info = await stat(item.target);
			return { ok: true, name: item.name, bytes: info.size, hash: withContent ? await sha256File(item.target) : undefined };
		} catch {
			return { ok: false };
		}
	});
	let files = 0;
	let bytes = 0;
	for (const result of results) {
		if (!result.ok) { ok = false; continue; }
		files += 1;
		bytes += result.bytes;
		if (withContent) hashes[result.name] = result.hash;
	}
	return digestResult(files, bytes, ok, hashes, withContent);
}

function sameContentDigest(left, right) {
	if (!left.ok || !right.ok || left.files !== right.files || left.bytes !== right.bytes) return false;
	const leftHashes = left.hashes ?? {};
	const rightHashes = right.hashes ?? {};
	const leftNames = Object.keys(leftHashes);
	const rightNames = Object.keys(rightHashes);
	return leftNames.length === left.files && rightNames.length === right.files &&
		leftNames.every((name) => leftHashes[name] === rightHashes[name]);
}

/**
 * 备份失败记录：成功不打扰，失败**连续 N 次**才提示一次，中间合并成一条。
 * 偶发一次（比如某个文件正被占用）不值得弹窗；连续失败才说明备份盘真的有问题。
 */
const backupFailures = [];
let consecutiveFailures = 0;
let failureStreak = null;

function failureThreshold() {
	const value = Number(backupConfig.failureThreshold);
	return Number.isFinite(value) && value > 0 ? Math.floor(value) : 3;
}

/** 备份成功一次就把连败计数清掉。 */
function recordBackupSuccess() {
	if (consecutiveFailures > 0) note(`备份恢复成功，连败计数清零（之前 ${consecutiveFailures} 次）`);
	consecutiveFailures = 0;
	failureStreak = null;
}

function recordBackupFailure(scope, reason, extra = {}) {
	const at = Date.now();
	const entry = { at, scope, reason: String(reason ?? "未知原因"), ...extra };
	backupFailures.push(entry);
	while (backupFailures.length > 20) backupFailures.shift();
	consecutiveFailures += 1;
	if (failureStreak === null) {
		failureStreak = { firstAt: at, lastAt: at, count: 0, scopes: [], reasons: [] };
	}
	failureStreak.count = consecutiveFailures;
	failureStreak.lastAt = at;
	if (!failureStreak.scopes.includes(entry.scope)) failureStreak.scopes.push(entry.scope);
	if (failureStreak.reasons.length < 3) failureStreak.reasons.push(entry.reason);
	note(`备份失败[${entry.scope}](${consecutiveFailures})：${entry.reason}`);
	return entry;
}

/** 给界面看的提示：只有连续失败达到阈值才返回（合并后的一条）。 */
function backupFailureNotice() {
	if (failureStreak === null) return null;
	if (failureStreak.count < failureThreshold()) return null;
	return {
		...failureStreak,
		threshold: failureThreshold(),
	};
}

/** 取某次操作期间新增的失败记录（成功就是空数组）。 */
function failuresSince(mark) {
	return backupFailures.slice(mark);
}

/** 复制后按相对路径逐文件 SHA-256 校验，同时保留文件数与字节诊断。 */
async function verifyCopy(srcDir, dstDir, logger, label, ignore) {
	const [src, dst] = await Promise.all([digestTree(srcDir, ignore, true), digestTree(dstDir, ignore, true)]);
	const ok = sameContentDigest(src, dst);
	if (!ok) logger.warn(`verify ${label} 内容不一致：源 ${src.files} 个文件/${src.bytes}B，备份 ${dst.files} 个文件/${dst.bytes}B（SHA-256 比较）`);
	return { ok, contentVerified: ok, src, dst };
}

/** 这个卷支不支持硬链接（不支持就别白试，直接复制）。 */
async function probeHardlink(dir, logger) {
	const probeDir = join(dir, ".linkprobe");
	try {
		await mkdir(probeDir, { recursive: true });
		const a = join(probeDir, "a");
		const b = join(probeDir, "b");
		await writeFile(a, "x", "utf8");
		await link(a, b);
		await rm(probeDir, { recursive: true, force: true });
		return true;
	} catch (error) {
		await rm(probeDir, { recursive: true, force: true }).catch(() => {});
		logger.warn(`备份盘不支持硬链接（${error.code ?? error.message}）：去重关闭，每天会完整复制，占用更大`);
		return false;
	}
}

/** 列出文件附件显示名目录里的普通文件；软链接或其它类型拒绝，避免备份跟随到目录外。 */
async function listAttachmentAliasFiles(root) {
	const files = [];
	async function walk(dir, prefix) {
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			const relativePath = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
			const target = join(dir, entry.name);
			if (entry.isDirectory()) await walk(target, relativePath);
			else if (entry.isFile()) files.push(relativePath);
			else throw new Error(`附件别名目录包含不支持的条目：${target}`);
		}
	}
	await walk(root, "");
	return files;
}

async function attachmentStat(path) {
	try {
		return await stat(path);
	} catch (error) {
		if (error?.code === "ENOENT") return undefined;
		throw error;
	}
}

/** 复制并回读校验一个附件文件；任何内容不一致都不能把它算成已备份。 */
async function copyAttachmentFileVerified(source, destination, sha) {
	await mkdir(dirname(destination), { recursive: true });
	await cp(source, destination, { force: true });
	const actualSha = await sha256File(destination);
	if (actualSha !== sha) throw new Error(`附件 SHA-256 回读不一致：期望 ${sha}，实际 ${actualSha}`);
}

/**
 * 把会话引用到的附件一起复制进备份。
 * 图片在 v1/objects；文件附件同时涉及规范对象 v1/file-objects 与显示名别名 v1/files，
 * 三处都按原相对布局保存，恢复时直接拷回即可。只依据会话日志里出现的 sha256 引用。
 */
async function copySessionAttachments(dir, targetRoot, logger) {
	let shas;
	const copied = [];
	const missing = [];
	const failed = [];
	try {
		shas = collectAttachmentShas(await readSessionText(dir));
	} catch (error) {
		// 读不了日志就不知道有哪些附件，不能把“没有解析到”误报成完整备份。
		failed.push({ sha: null, message: `会话日志解析失败：${error.message}` });
		logger.warn(`读取会话附件引用失败：${error.message}`);
		return { copied, missing, failed, total: 0 };
	}
	if (shas.size === 0) return { copied, missing, failed, total: 0 };
	for (const sha of shas) {
		try {
			let found = false;
			const prefix = sha.slice(0, 2);
			const imageSource = attachmentObjectPath(sha);
			const fileObjectSource = attachmentFileObjectPath(sha);
			const aliasSource = attachmentFileAliasDir(sha);
			for (const [source, relativePath] of [
				[imageSource, join("v1", "objects", prefix, sha)],
				[fileObjectSource, join("v1", "file-objects", prefix, sha)],
			]) {
				const info = await attachmentStat(source);
				if (info === undefined) continue;
				if (!info.isFile()) throw new Error(`附件对象不是普通文件：${source}`);
				found = true;
				await copyAttachmentFileVerified(source, join(targetRoot, "attachments", relativePath), sha);
			}
			const aliasInfo = await attachmentStat(aliasSource);
			if (aliasInfo !== undefined) {
				if (!aliasInfo.isDirectory()) throw new Error(`文件附件别名路径不是目录：${aliasSource}`);
				const aliasFiles = await listAttachmentAliasFiles(aliasSource);
				for (const relativePath of aliasFiles) {
					found = true;
					await copyAttachmentFileVerified(
						join(aliasSource, relativePath),
						join(targetRoot, "attachments", "v1", "files", prefix, sha, relativePath),
						sha,
					);
				}
			}
			if (!found) {
				// 源对象在操作前就不存在，沿用“缺失附件”留痕。
				missing.push(sha);
				continue;
			}
			copied.push(sha);
		} catch (error) {
			failed.push({ sha, message: error.message });
			logger.warn(`附件 ${sha} 备份失败：${error.message}`);
		}
	}
	return { copied, missing, failed, total: copied.length };
}

/** 上限预检只统计真实存在且可读的引用附件；文件附件的规范对象和显示名别名都计入备份体积。 */
async function referencedSessionAttachmentBytes(dir) {
	const shas = collectAttachmentShas(await readSessionText(dir));
	let total = 0;
	for (const sha of shas) {
		for (const source of [attachmentObjectPath(sha), attachmentFileObjectPath(sha)]) {
			let info;
			try {
				info = await attachmentStat(source);
			} catch (error) {
				throw new Error(`无法读取会话引用附件 ${sha} 的大小：${error.message}`, { cause: error });
			}
			if (info === undefined) continue;
			if (!info.isFile()) throw new Error(`会话引用附件不是普通文件，无法完整计量：${source}`);
			total += info.size;
		}
		const aliasSource = attachmentFileAliasDir(sha);
		let aliasInfo;
		try {
			aliasInfo = await attachmentStat(aliasSource);
		} catch (error) {
			throw new Error(`无法读取会话引用附件 ${sha} 的别名目录大小：${error.message}`, { cause: error });
		}
		if (aliasInfo !== undefined) {
			if (!aliasInfo.isDirectory()) throw new Error(`会话引用附件别名路径不是目录：${aliasSource}`);
			let aliasFiles;
			try {
				aliasFiles = await listAttachmentAliasFiles(aliasSource);
			} catch (error) {
				throw new Error(`无法枚举会话引用附件 ${sha} 的显示名：${error.message}`, { cause: error });
			}
			for (const relativePath of aliasFiles) {
				const info = await stat(join(aliasSource, relativePath));
				if (!info.isFile()) throw new Error(`会话引用附件别名不是普通文件：${join(aliasSource, relativePath)}`);
				total += info.size;
			}
		}
		if (!Number.isSafeInteger(total)) throw new Error("会话引用附件总字节数超出安全计量范围");
	}
	return total;
}

/** 这是用户主动配置的策略结果，不写失败记录、不生成备份目录、不淘汰已有可靠副本。 */
function sessionBackupLimitResult(sessionId, bytes, maxBytes, logger, extra = {}) {
	const message = `单会话待备份内容为 ${bytes} 字节，超过上限 ${maxBytes} 字节，已按设置跳过本次单独备份`;
	logger.info(`backup ${sessionId}: ${message}`);
	return { ...extra, ok: true, verified: false, policySkip: true, code: "session-size-limit", skipped: message, bytes, maxBytes };
}

/** 独立文件夹体积与文件数必须严格计量：任何扫描/读取失败都不能按 0 放行。 */
async function strictDirectoryStats(dir) {
	let bytes = 0;
	let files = 0;
	for (const entry of await readdir(dir, { withFileTypes: true })) {
		const target = join(dir, entry.name);
		if (entry.isDirectory()) {
			const child = await strictDirectoryStats(target);
			bytes += child.bytes;
			files += child.files;
		} else {
			bytes += (await stat(target)).size;
			files += 1;
		}
		if (!Number.isSafeInteger(bytes) || !Number.isSafeInteger(files)) throw new Error(`目录体积或文件数超出安全计量范围：${dir}`);
	}
	return { bytes, files };
}
async function strictDirectorySize(dir) {
	return (await strictDirectoryStats(dir)).bytes;
}

/** 递归算目录大小（字节）；只用于完成后的展示统计，不参与备份安全判定。 */
async function dirSizeOf(dir) {
	let total = 0;
	let entries;
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch {
		return 0;
	}
	for (const entry of entries) {
		const target = join(dir, entry.name);
		if (entry.isDirectory()) total += await dirSizeOf(target);
		else {
			try {
				total += (await stat(target)).size;
			} catch {
				/* 读不到就当 0 */
			}
		}
	}
	return total;
}

/** 时间戳前缀，保证目录名天然按时间排序。 */
function backupStamp(now = new Date()) {
	const pad = (value) => String(value).padStart(2, "0");
	return (
		`${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
		`${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-` +
		`${String(now.getMilliseconds()).padStart(3, "0")}`
	);
}

/** 4 位随机后缀：同一毫秒里并发两次也不会撞名、合并成一份错误备份。 */
function backupSuffix() {
	return Math.random().toString(36).slice(2, 6).padEnd(4, "0");
}

/**
 * ops 根目录下这些子目录**不是**「按操作备份」：
 * `registry/` 是工作区登记表快照，有自己的保留策略（keepRegistrySnapshots），
 * 绝不能跟着「按天清理」一起被端掉。
 */
const OPS_RESERVED_DIRS = new Set(["registry"]);
const isOpsBackupDirectory = (entry) => entry.isDirectory() &&
	!OPS_RESERVED_DIRS.has(entry.name.toLowerCase()) && !entry.name.toLowerCase().startsWith(".dsd-backup.lock");

async function readBackupManifest(path) {
	try {
		const manifest = JSON.parse(await readFile(join(path, "manifest.json"), "utf8"));
		return manifest !== null && typeof manifest === "object" ? manifest : undefined;
	} catch {
		return undefined;
	}
}

function backupOrder(a, b) {
	const aTime = Date.parse(a.manifest?.at);
	const bTime = Date.parse(b.manifest?.at);
	const aValid = Number.isFinite(aTime);
	const bValid = Number.isFinite(bTime);
	if (aValid && bValid && aTime !== bTime) return aTime - bTime;
	if (aValid !== bValid) return aValid ? 1 : -1;
	return a.name.localeCompare(b.name);
}

function reliableOperationManifest(manifest, incomplete) {
	return incomplete !== true && typeof manifest?.sessionId === "string" && manifest.sessionId !== "" &&
		manifest.verified === true && !(Number(manifest.attachmentsFailed) > 0) &&
		!(Array.isArray(manifest.attachments?.failed) && manifest.attachments.failed.length > 0);
}

/** 按操作备份只从同会话的可靠单独备份去重；不可靠半成品、全量快照和活动源都不是链接来源。 */
async function latestReliableSessionBackup(sessionId) {
	const root = backupRoot();
	let entries;
	try { entries = await readdir(root, { withFileTypes: true }); }
	catch (error) { if (error?.code === "ENOENT") return undefined; throw error; }
	const candidates = [];
	for (const entry of entries) {
		if (!isOpsBackupDirectory(entry)) continue;
		const path = join(root, entry.name);
		const manifest = await readBackupManifest(path);
		if (manifest?.sessionId !== sessionId) continue;
		const incomplete = await stat(join(path, ".incomplete")).then(() => true).catch(() => false);
		if (reliableOperationManifest(manifest, incomplete)) candidates.push({ name: entry.name, path, manifest });
	}
	candidates.sort(backupOrder);
	return candidates.at(-1);
}

/**
 * 先把当前内容完整复制并校验，再把内容相同的文件换成上一可靠副本的硬链接。
 * 临时链接先回读哈希、再原子替换；链接或替换失败时原复制文件保持不动。
 */
async function hardlinkIdenticalBackupFiles(target, previous, logger) {
	const [current, source] = await Promise.all([digestTree(target, undefined, true), digestTree(previous, undefined, true)]);
	const result = { strategy: "verified-previous-backup", previousBackup: basename(previous), eligible: 0, linked: 0, failed: 0 };
	if (!current.ok || !source.ok) {
		result.reason = "current-or-previous-unreadable";
		return result;
	}
	let lastError;
	for (const [name, hash] of Object.entries(current.hashes ?? {})) {
		// 管理文件每次都可能变化；只有相对路径与内容哈希都相同的有效负载才参与。
		if (name === ".incomplete" || name === "manifest.json" || source.hashes?.[name] !== hash) continue;
		result.eligible += 1;
		const destination = join(target, name);
		const temporary = `${destination}.dsd-link-${process.pid}-${randomUUID()}`;
		let originalMode;
		try {
			await link(join(previous, name), temporary);
			if (await sha256File(temporary) !== hash) throw new Error("硬链接回读哈希不一致");
			// Windows 的 rename 不能直接覆盖只读目标；只临时清掉目标副本的只读位，
			// 链接成功后目标继承上一份快照的 inode（也就继承其属性）。
			const destinationInfo = await stat(destination);
			if ((destinationInfo.mode & 0o200) === 0) {
				originalMode = destinationInfo.mode;
				await chmod(destination, destinationInfo.mode | 0o200);
			}
			await renameWithTransientRetry(temporary, destination, { acceptLanded: true });
			result.linked += 1;
		} catch (error) {
			result.failed += 1;
			lastError = error;
			await rm(temporary, { force: true }).catch(() => {});
			if (originalMode !== undefined) await chmod(destination, originalMode).catch(() => {});
		}
	}
	if (result.failed > 0) {
		result.reason = lastError?.message ?? "hardlink-failed";
		logger.warn(`备份有 ${result.failed} 个文件未能硬链接，已保留完整复制文件：${result.reason}`);
	}
	return result;
}

/** 删除失败必须留痕，且不能把失败计成已清理。 */
async function removeBackupDirectory(path, logger, label) {
	try {
		await rm(path, { recursive: true, force: true });
		if (await stat(path).then(() => true).catch(() => false)) throw new Error("目录仍存在");
		return true;
	} catch (error) {
		logger.warn(`删除${label}失败（保留原目录）：${path}: ${error.message}`);
		return false;
	}
}

/** 自动副本按会话保留最新 2 份可靠副本；手动副本仍按 15 天清理。 */
async function pruneBackupsUnlocked(logger) {
	const root = backupRoot();
	let names;
	try {
		names = (await readdir(root, { withFileTypes: true }))
			.filter((entry) => isOpsBackupDirectory(entry))
			.map((entry) => entry.name);
	} catch {
		return 0;
	}
	const items = [];
	for (const name of names.sort()) {
		const path = join(root, name);
		const manifest = await readBackupManifest(path);
		const incomplete = await stat(join(path, ".incomplete")).then(() => true).catch(() => false);
		items.push({ name, path, manifest, incomplete });
	}
	const victims = new Set();
	const automaticBySession = new Map();
	const unreliableBySession = new Map();
	for (const item of items) {
		const { manifest } = item;
		if (manifest?.reason === "manual") {
			const recorded = Number(manifest.keepDays);
			const keepDays = Number.isFinite(recorded) && recorded > 0 ? recorded : manualKeepDays();
			const info = await stat(item.path).catch(() => undefined);
			// 时间读不到时保守保留；只有明确超过 15 天的手动副本才到期。
			if (info !== undefined && Date.now() - info.mtimeMs > keepDays * 24 * 60 * 60 * 1000) victims.add(item.name);
			continue;
		}
		// manifest 缺失或损坏时，只从本插件严格的目录命名恢复分组；陌生目录一律不碰。
		const generated = /^(\d{8}-\d{6}-\d{3})-([A-Za-z0-9][A-Za-z0-9._~-]{0,199})-([a-z0-9]{4})$/u.exec(item.name);
		const sessionId = typeof manifest?.sessionId === "string" && manifest.sessionId !== ""
			? manifest.sessionId
			: generated?.[2];
		if (sessionId === undefined) continue;
		if (!reliableOperationManifest(manifest, item.incomplete)) {
			// 每组只留最新一份不可读副本诊断；只要有更新的副本，旧损坏目录就不会无限积累。
			// 唯一一份不可读副本仍保留，避免“清理”删掉最后一个可能能抢救数据的副本。
			const group = unreliableBySession.get(sessionId) ?? [];
			group.push(item);
			unreliableBySession.set(sessionId, group);
			continue;
		}
		const group = automaticBySession.get(sessionId) ?? [];
		group.push(item);
		automaticBySession.set(sessionId, group);
	}
	const limit = backupKeepCopies();
	for (const group of automaticBySession.values()) {
		group.sort(backupOrder);
		for (const stale of group.slice(0, Math.max(0, group.length - limit))) victims.add(stale.name);
	}
	for (const group of unreliableBySession.values()) {
		group.sort(backupOrder);
		for (const stale of group.slice(0, -1)) victims.add(stale.name);
	}
	let removed = 0;
	for (const item of items) {
		if (!victims.has(item.name)) continue;
		if (await removeBackupDirectory(item.path, logger, `旧备份 ${item.name}`)) removed += 1;
	}
	if (removed > 0) logger.info(`pruned ${removed} backup(s) (每个会话 ${limit} 份可靠自动副本；手动副本按保留期)`);
	// 顺手清掉历史遗留的 <名字>.incomplete 散文件；失败不伪报成功。
	try {
		for (const entry of await readdir(root, { withFileTypes: true })) {
			if (entry.isFile() && entry.name.endsWith(".incomplete")) {
				await rm(join(root, entry.name), { force: true }).catch((error) => logger.warn(`清理残缺标记失败：${error.message}`));
			}
		}
	} catch {
		/* 根目录暂不可读时保留现场 */
	}
	if (removed > 0) await rebuildBackupIndex();
	return removed;
}

function pruneBackups(logger) {
	return withBackupRootLock(backupRoot(), () => pruneBackupsUnlocked(logger))
		.catch((error) => {
			logger.warn(`备份清理失败，保留现场：${error.message}`);
			return 0;
		});
}

/**
 * 把一份会话目录（含它引用的附件）复制进备份区，并**校验复制结果**。
 * 返回 { ok, dir, bytes, verified, attachments }。ok:true 且 verified:true 才表示副本已写完并登记。
 * 用户设置 maxSessionBytes 后，超限会返回 policySkip:true，不生成副本，也不阻断原操作。
 * 真实失败只记日志并返回 ok:false；移动、回收、恢复仍必须阻断后续修改。
 */
async function backupSessionDirUnlocked(dir, meta, reason, logger, ctx) {
	const sessionId = typeof meta?.sessionId === "string" && meta.sessionId !== "" ? meta.sessionId : basename(dir);
	const name = `${backupStamp()}-${sessionId}-${backupSuffix()}`;
	const target = join(backupRoot(), name);
	const maxSessionBytes = sessionBackupMaxBytes();
	let sessionFolder;
	let sessionFolderSkipped;
	let folderFailure;
	const folderPolicy = sessionFolderBackupPolicy();
	if (ctx !== undefined) {
		const header = await readHeaderFromDir(dir).catch(() => undefined);
		const found = await findOwnedSessionFolder(header?.cwd, sessionId, knownWorkspaces(ctx));
		if (["ambiguous-folders", "scan-failed", "outside-workspace", "folder-workspace-unknown"].includes(found.reason)) folderFailure = found.message ?? found.reason;
		if (found.folder !== undefined) {
			const item = { ...found, relativePath: found.relativePath || basename(found.folder) };
			if (folderPolicy.enabled) sessionFolder = item;
			else sessionFolderSkipped = { path: item.folder, workspacePath: item.workspacePath, relativePath: item.relativePath, sessionId, reason: "disabled" };
		}
	}
	// 未完成标记放在备份目录**里面**：中途断电就留着，列表据此判定“不可用”。
	const pendingMarker = join(target, ".incomplete");
	try {
		if (folderFailure !== undefined) throw new Error(`独立会话文件夹备份前校验失败：${folderFailure}`);
		if (sessionFolder !== undefined) {
			// 文件数与字节都写入 manifest，供离线恢复独立复核；读取失败仍安全失败。
			sessionFolder = { ...sessionFolder, ...await strictDirectoryStats(sessionFolder.folder) };
		}
		// 无论是否设置单会话上限都先严格计量，再检查目标盘；任何读取失败都不能按 0 放行。
		const sessionBytes = await strictDirectorySize(dir);
		const attachmentBytes = await referencedSessionAttachmentBytes(dir);
		const estimatedBytes = sessionBytes + attachmentBytes + (sessionFolder?.bytes ?? 0);
		if (!Number.isSafeInteger(estimatedBytes)) throw new Error("单会话待备份总字节数超出安全计量范围");
		if (maxSessionBytes !== null && estimatedBytes > maxSessionBytes) {
			return sessionBackupLimitResult(sessionId, estimatedBytes, maxSessionBytes, logger);
		}
		// 预检发生在创建本次暂存目录和淘汰旧副本之前；失败时原操作会被可靠阻断。
		await preflightSessionBackupSpace(backupRoot(), estimatedBytes);
		await mkdir(target, { recursive: true });
		await writeFile(pendingMarker, new Date().toISOString(), "utf8");
		await cp(dir, target, { recursive: true, force: true, errorOnExist: false });
		// 先校验会话目录本身（此时 target 里还没有附件，摘数才对得上）。
		const verified = await verifyCopy(dir, target, logger, `${sessionId} 会话目录`, new Set([".incomplete"]));
		let folderVerified = true;
		if (sessionFolder !== undefined) {
			const folderTarget = join(target, "session-folder");
			await cp(sessionFolder.folder, folderTarget, { recursive: true, force: false, errorOnExist: true });
			folderVerified = (await verifyCopy(sessionFolder.folder, folderTarget, logger, `${sessionId} 独立会话文件夹`)).ok;
			// 上限预检使用复制前统计；manifest 必须以最终副本为准，避免活动期间源变化造成恢复误拒。
			sessionFolder = { ...sessionFolder, ...await strictDirectoryStats(folderTarget) };
		}
		const attachments = await copySessionAttachments(dir, target, logger);
		let hardlinks;
		if (verified.ok && folderVerified && attachments.failed.length === 0) {
			try {
				const previous = await latestReliableSessionBackup(sessionId);
				if (previous !== undefined) hardlinks = await hardlinkIdenticalBackupFiles(target, previous.path, logger);
			} catch (error) {
				// 去重只是空间优化；新副本已经真实复制，不能让链接能力或旧副本读取问题拖垮本次备份。
				hardlinks = { strategy: "verified-previous-backup", eligible: 0, linked: 0, failed: 0, reason: error.message };
				logger.warn(`备份硬链接去重已跳过，完整复制仍保留：${error.message}`);
			}
		}
		// 启用上限时排除 .incomplete 管理标记，保证“恰好等于上限”仍能备份。
		const digest = await digestTree(target, maxSessionBytes === null ? undefined : new Set([".incomplete"]));
		// 活动会话可能在预检后增长；只有复制与附件均正常时才允许按实际内容超限跳过，不能掩盖真实故障。
		if (maxSessionBytes !== null && digest.ok && verified.ok && folderVerified && attachments.failed.length === 0 && digest.bytes > maxSessionBytes) {
			await rm(target, { recursive: true, force: true });
			return sessionBackupLimitResult(sessionId, digest.bytes, maxSessionBytes, logger, { attachments });
		}
		const manual = reason === "manual";
		const keepDays = manual ? manualKeepDays() : undefined;
		const keepCopies = manual ? undefined : backupKeepCopies();
		await writeFile(join(target, "manifest.json"), `${JSON.stringify({
			version: 4,
			at: new Date().toISOString(),
			name,
			reason,
			keepDays,
			keepCopies,
			sessionId,
			originalDir: dir,
			originalCwd: typeof meta?.originalCwd === "string" ? meta.originalCwd : undefined,
			workspaceId: typeof meta?.workspaceId === "string" ? meta.workspaceId : undefined,
			workspacePath: typeof meta?.workspacePath === "string" ? meta.workspacePath : undefined,
			sessionFolder: sessionFolder === undefined ? undefined : {
				path: sessionFolder.folder,
				workspacePath: sessionFolder.workspacePath,
				relativePath: sessionFolder.relativePath,
				files: sessionFolder.files,
				bytes: sessionFolder.bytes,
			},
			sessionFolderSkipped,
			sessionFolderPolicy: folderPolicy,
			sessionFolderVerified: folderVerified,
			hardlinks,
			title: typeof meta?.title === "string" ? meta.title : undefined,
			deletedAt: meta?.deletedAt,
			expireAt: meta?.expireAt,
			files: digest.files,
			bytes: digest.bytes,
			verified: verified.ok && folderVerified,
			attachments: { copied: attachments.copied, missing: attachments.missing, failed: attachments.failed },
			// 原本就缺失的源附件与本次真实复制失败分开记录；后者会阻断移动、回收和恢复。
			attachmentsMissing: attachments.missing.length,
			attachmentsFailed: attachments.failed.length,
		}, null, 2)}\n`, "utf8");
		let incomplete = true;
		try {
			await rm(pendingMarker, { force: true });
			incomplete = await stat(pendingMarker).then(() => true).catch(() => false);
		} catch {
			incomplete = true;
		}
		const reliable = verified.ok && folderVerified && attachments.failed.length === 0 && !incomplete;
		if (!verified.ok || !folderVerified) {
			recordBackupFailure(reason, "会话目录或独立文件夹复制校验不一致", { sessionId });
		} else if (attachments.failed.length > 0) {
			recordBackupFailure(reason, `有 ${attachments.failed.length} 个附件或附件引用复制失败`, { sessionId });
		} else if (incomplete) {
			recordBackupFailure(reason, "未完成标记无法移除，副本按不可靠处理", { sessionId });
		} else {
			recordBackupSuccess();
		}
		const manifest = JSON.parse(await readFile(join(target, "manifest.json"), "utf8"));
		manifest.verified = reliable;
		manifest.incomplete = incomplete;
		await writeFile(join(target, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
		logger.info(
			`backed up ${sessionId} (${(digest.bytes / 1024).toFixed(0)}KB, ${attachments.copied.length} 附件, verified=${reliable}, attachmentFailures=${attachments.failed.length}) -> ${target} [${reason}]`,
		);
		await upsertBackupIndexEntry({
			name,
			path: target,
			sessionId,
			reason,
			keepDays,
			keepCopies,
			at: manifest.at,
			title: manifest.title,
			workspaceId: manifest.workspaceId,
			workspacePath: manifest.workspacePath,
			bytes: digest.bytes,
			verified: reliable,
			attachments: attachments.copied.length,
			attachmentsMissing: attachments.missing.length,
			attachmentsFailed: attachments.failed.length,
			incomplete,
		});
		// 新副本校验可靠后才淘汰该会话最旧的可靠副本；手动副本不参与两份上限。
		await pruneBackups(logger);
		return { ok: true, dir: target, bytes: digest.bytes, verified: reliable, keepDays, keepCopies, attachments, sessionFolder, hardlinks };
	} catch (error) {
		// 失败就把半成品清掉：留在那儿的目录会被当成一份「旧备份」占名额、占盘、还让清单对不上。
		await rm(target, { recursive: true, force: true }).catch(() => {});
		logger.warn(`backup ${sessionId} failed: ${error.message}`);
		recordBackupFailure(reason, error.message, { sessionId });
		return { ok: false, skipped: error.message, code: error?.code };
	}
}

function backupSessionDir(dir, meta, reason, logger, ctx) {
	return withBackupRootLock(backupRoot(), () => backupSessionDirUnlocked(dir, meta, reason, logger, ctx))
		.catch((error) => {
			const sessionId = meta?.sessionId ?? basename(dir);
			logger.warn(`backup ${sessionId} failed: ${error.message}`);
			recordBackupFailure(reason, error.message, { sessionId });
			return { ok: false, skipped: error.message, code: error?.code };
		});
}

/**
 * 只遍历单独备份根目录，删除某个对话的历史备份；绝不访问全量快照目录。
 * 通用调用默认保留最新一份；永久删除调用方显式传 keepNewest: false，清空手动及自动单独备份。
 */
async function removeSessionBackupsUnlocked(sessionId, logger, { keepNewest = true } = {}) {
	const root = backupRoot();
	let names;
	try {
		names = (await readdir(root, { withFileTypes: true }))
			.filter((entry) => isOpsBackupDirectory(entry))
			.map((entry) => entry.name)
			.sort();
	} catch {
		return 0;
	}
	const matches = [];
	for (const name of names) {
		const path = join(root, name);
		const manifest = await readBackupManifest(path);
		// 优先使用 manifest 的精确 ID；不为“前缀相似”的其它会话误删备份。
		if (manifest !== undefined) {
			if (manifest.sessionId === sessionId) matches.push({ name, path, manifest });
			continue;
		}
		// 仅给没有 manifest 的旧副本做严格的目录名解析，不再用 includes 模糊匹配。
		const parsed = name.match(/^\d{8}-\d{6}-\d{3}-(.+)-[A-Za-z0-9]{4}$/);
		if (parsed?.[1] === sessionId) matches.push({ name, path, manifest });
	}
	matches.sort(backupOrder);
	const victims = keepNewest ? matches.slice(0, Math.max(0, matches.length - 1)) : matches;
	let removed = 0;
	for (const item of victims) {
		if (await removeBackupDirectory(item.path, logger, `会话 ${sessionId} 的单独备份`)) removed += 1;
	}
	if (removed > 0) logger.info(`removed ${removed} old backup(s) of ${sessionId}`);
	if (removed > 0) await rebuildBackupIndex();
	return removed;
}

function removeSessionBackups(sessionId, logger, options = {}) {
	return withBackupRootLock(backupRoot(), () => removeSessionBackupsUnlocked(sessionId, logger, options));
}

/** 工作区账本快照：写记录之前先存一份，坏了能手工还原。 */
async function snapshotWorkspaceRegistryUnlocked(logger, force = false) {
	const source = join(attachmentsHome(), "storages", "workspace.json");
	let info;
	try {
		info = await stat(source);
	} catch {
		return { ok: false, skipped: "missing" };
	}
	const dir = join(backupRoot(), "registry");
	try {
		const existing = (await readdir(dir).catch(() => [])).filter((name) => name.endsWith(".json")).sort();
		if (!force && existing.length > 0) {
			const newest = join(dir, existing[existing.length - 1]);
			const newestInfo = await stat(newest).catch(() => undefined);
			// 一分钟内不重复存，避免一次操作里存出十几个副本
			if (newestInfo !== undefined && Date.now() - newestInfo.mtimeMs < 60_000) return { ok: true, skipped: "fresh", path: newest };
		}
		await mkdir(dir, { recursive: true });
		const target = join(dir, `${backupStamp()}-workspace.json`);
		await copyFile(source, target);
		const all = (await readdir(dir)).filter((name) => name.endsWith(".json")).sort();
		const keep = Math.max(1, backupConfig.keepRegistrySnapshots);
		for (const name of all.slice(0, Math.max(0, all.length - keep))) {
			await rm(join(dir, name), { force: true }).catch(() => {});
		}
		logger.info(`workspace registry snapshot -> ${target} (${(info.size / 1024).toFixed(0)}KB)`);
		recordBackupSuccess();
		return { ok: true, path: target, bytes: info.size };
	} catch (error) {
		logger.warn(`registry snapshot failed: ${error.message}`);
		recordBackupFailure("registry", error.message);
		return { ok: false, skipped: error.message };
	}
}

function snapshotWorkspaceRegistry(logger, force = false) {
	return withBackupRootLock(backupRoot(), () => snapshotWorkspaceRegistryUnlocked(logger, force))
		.catch((error) => {
			logger.warn(`registry snapshot failed: ${error.message}`);
			recordBackupFailure("registry", error.message);
			return { ok: false, skipped: error.message, code: error?.code };
		});
}

/** 列出备份（给诊断接口和菜单用）。
 *
 * 清单只是缓存：**目录才是真相**。
 *  - 清单里记的绝对路径不可信（换盘符 / 搬过备份盘之后，旧路径必然失效），一律按「当前 root + 名字」重算；
 *  - 盘上有、清单里没有的（进程在写 manifest 之后、写清单之前被杀），这一趟就补进来看不见——重建成全量。
 */
async function listBackups() {
	const root = backupRoot();
	let dirNames = null;
	try {
		dirNames = (await readdir(root, { withFileTypes: true }))
			.filter((entry) => isOpsBackupDirectory(entry))
			.map((entry) => entry.name);
	} catch {
		dirNames = null;
	}
	const indexExists = await stat(join(root, BACKUP_INDEX)).then(() => true).catch(() => false);
	let items = indexExists ? await readBackupIndex() : await rebuildBackupIndex();
	// 清单和目录对不上（漏记）就整体重建：宁可多读几个 manifest，也不要让一份真实备份永远看不见。
	// 只有「盘上有、且确实带着 manifest」才算漏记——否则一个没有 manifest 的杂目录会让每次列表都重建一遍。
	if (indexExists && dirNames !== null) {
		const inIndex = new Set(items.map((item) => String(item?.name)));
		for (const name of dirNames) {
			if (inIndex.has(name)) continue;
			if (await stat(join(root, name, "manifest.json")).then(() => true).catch(() => false)) {
				items = await rebuildBackupIndex();
				break;
			}
		}
	}
	const alive = [];
	let stale = false;
	for (const item of items) {
		const name = String(item.name ?? "");
		if (name === "") continue;
		const path = join(root, name);
		const exists = await stat(join(path, "manifest.json")).then(() => true).catch(() => false);
		if (!exists) {
			stale = true;
			continue;
		}
		alive.push({ ...item, path, integrity: item.verified === true ? "ok" : "unverified" });
	}
	if (stale) await writeBackupIndex(alive);
	return { root, items: alive };
}

// ---------------------------------------------------------------- 每日全量快照

/**
 * 每天第一次启动时做一次完整快照：会话日志 + 附件 + 账本 + 插件本体。
 *
 * 设计要点：
 *  - **会话日志等可能原地改写的来源每天真实复制**，不做跨快照硬链接；否则活动日志继续
 *    写入时会把“历史快照”一起改变。
 *  - 只有内容寻址的 `attachments` 来源允许跨快照硬链接：与**上一份快照**里的副本
 *    大小/时间完全一致时才链接，否则复制。它们通常不可变。
 *  - 默认落在 DSH 数据目录的 backups/destroyer/snapshots/，可通过 backup.snapshot.root 改到其它盘。
 */
const SNAPSHOT_DEFAULTS = {
	/** 默认每天首次启动备份一次；本机设置里的 enabled:false 始终优先，可自行关闭。 */
	enabled: true,
	/** 只保留最新 3 份可靠全量快照（约 3 天）；旧 keepDays/keep 不再驱动删除。 */
	keepCopies: 3,
	includeAttachments: true,
	includePlugins: true,
};

/** 运行时开关存在 ~/.dsh/destroyer.local.json，覆盖配置文件里的默认值。 */
let snapshotEnabledOverride;

function snapshotConfig() {
	const configured = backupConfig?.snapshot;
	const base = { ...SNAPSHOT_DEFAULTS, ...(configured !== null && typeof configured === "object" ? configured : {}) };
	if (typeof snapshotEnabledOverride === "boolean") base.enabled = snapshotEnabledOverride;
	return base;
}

function snapshotKeepCopies() {
	return positiveInteger(snapshotConfig().keepCopies, SNAPSHOT_DEFAULTS.keepCopies);
}

function legacySnapshotRetentionState() {
	const configured = backupConfig?.snapshot;
	const ignoredKeys = configured !== null && typeof configured === "object"
		? ["keep", "keepDays"].filter((key) => Object.prototype.hasOwnProperty.call(configured, key))
		: [];
	const keepCopies = snapshotKeepCopies();
	const warnings = ignoredKeys.map((key) => `backup.snapshot.${key} 已废弃并被忽略；全量快照只按可靠副本份数保留，当前实际 keepCopies=${keepCopies}。请改用 backup.snapshot.keepCopies。`);
	return { ignoredKeys, keepCopies, warnings };
}

function warnLegacySnapshotRetention(logger) {
	for (const message of legacySnapshotRetentionState().warnings) {
		logger.warn(message);
		note(message);
	}
}

/** 老版本把开关存在**插件目录**里：升级/重装插件就把它带走了，每天备份会静默停掉。 */
const SNAPSHOT_TOGGLE_FILE = ".snapshot-enabled.json";

/** 只有文件不存在才等价于空设置；损坏、权限和 I/O 错误都必须阻断写入。 */
async function readLocalConfigFile() {
	const file = join(attachmentsHome(), LOCAL_CONFIG_NAME);
	let text;
	try {
		text = await readFile(file, "utf8");
	} catch (error) {
		if (error?.code === "ENOENT") return {};
		throw error;
	}
	const parsed = JSON.parse(text);
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`${LOCAL_CONFIG_NAME} 必须是 JSON 对象，未修改原配置`);
	}
	return parsed;
}

/** 唯一临时文件 + rename；失败保留原配置并清理本次残留。 */
async function writeLocalConfigFile(data) {
	const file = join(attachmentsHome(), LOCAL_CONFIG_NAME);
	await mkdir(dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
	try {
		await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
		await renameWithTransientRetry(tmp, file, { acceptLanded: true });
	} catch (error) {
		await rm(tmp, { force: true }).catch(() => {});
		throw error;
	}
}

/**
 * 启动时读快照开关：以 `~/.dsh/destroyer.local.json` 的 `backup.snapshot.enabled` 为准。
 * 插件目录里遗留的 `.snapshot-enabled.json` 会被搬进本机设置、然后删掉（升级不再丢开关）。
 */
async function loadSnapshotToggle(logger) {
	const legacyFile = join(PLUGIN_DIR, SNAPSHOT_TOGGLE_FILE);
	let legacyEnabled;
	try {
		const saved = JSON.parse(await readFile(legacyFile, "utf8"));
		if (typeof saved?.enabled === "boolean") legacyEnabled = saved.enabled;
	} catch {
		/* 没有旧文件就是没设过 */
	}
	if (legacyEnabled === undefined) return;
	try {
		const data = await readLocalConfigFile();
		const backup = data.backup !== null && typeof data.backup === "object" ? { ...data.backup } : {};
		const snapshot = backup.snapshot !== null && typeof backup.snapshot === "object" ? { ...backup.snapshot } : {};
		if (typeof snapshot.enabled !== "boolean") {
			snapshot.enabled = legacyEnabled;
			backup.snapshot = snapshot;
			data.backup = backup;
			await writeLocalConfigFile(data);
			if (backupConfig.snapshot === null || typeof backupConfig.snapshot !== "object") backupConfig.snapshot = {};
			backupConfig.snapshot.enabled = legacyEnabled;
			note(`快照开关已从插件目录搬进本机设置：enabled=${legacyEnabled}`);
			logger?.info?.(`snapshot toggle migrated into ${LOCAL_CONFIG_NAME}: ${legacyEnabled}`);
		}
		await rm(legacyFile, { force: true }).catch(() => {});
	} catch (error) {
		logger?.warn?.(`迁移快照开关失败（旧文件保留）：${error.message}`);
	}
}

/** 开关写进本机设置：插件目录不再存任何状态，升级/重装都不会丢。 */
async function saveSnapshotToggle(enabled) {
	const nextEnabled = enabled === true;
	try {
		const data = await readLocalConfigFile();
		const backup = data.backup !== null && typeof data.backup === "object" && !Array.isArray(data.backup) ? { ...data.backup } : {};
		const snapshot = backup.snapshot !== null && typeof backup.snapshot === "object" && !Array.isArray(backup.snapshot) ? { ...backup.snapshot } : {};
		snapshot.enabled = nextEnabled;
		backup.snapshot = snapshot;
		data.backup = backup;
		await writeLocalConfigFile(data);
		// 只有磁盘发布成功后才改变运行时状态；失败时调用方看到的仍是旧开关。
		snapshotEnabledOverride = nextEnabled;
		if (backupConfig.snapshot === null || typeof backupConfig.snapshot !== "object") backupConfig.snapshot = {};
		backupConfig.snapshot.enabled = nextEnabled;
		return true;
	} catch (error) {
		note(`写快照开关失败：${error.message}`);
		return false;
	}
}

function snapshotRoot() {
	const configured = snapshotConfig().root;
	return typeof configured === "string" && configured !== "" ? configured : join(backupHome(), "snapshots");
}

function todayKey(now = new Date()) {
	const pad = (value) => String(value).padStart(2, "0");
	return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
}

const SNAPSHOT_MARKER = ".last-full.json";

async function readSnapshotMarker() {
	try {
		return JSON.parse(await readFile(join(snapshotRoot(), SNAPSHOT_MARKER), "utf8"));
	} catch {
		return undefined;
	}
}

async function writeSnapshotMarker(data) {
	try {
		await mkdir(snapshotRoot(), { recursive: true });
		await writeFile(join(snapshotRoot(), SNAPSHOT_MARKER), `${JSON.stringify(data, null, 2)}\n`, "utf8");
		return true;
	} catch {
		return false;
	}
}

/**
 * 只有上一份可靠快照里的同路径副本与当前源文件 SHA-256 完全一致，才把它硬链接进新快照。
 * 只 link(previous, destination)，绝不 link(source, destination)：历史副本和活动源必须保持独立，
 * 否则活动日志、账本或用户文件改写时会把之前的快照一起改坏。
 */
async function linkPreviousIfSameContent(source, previous, destination, sourceInfo, previousInfo) {
	if (!previousInfo.isFile() || previousInfo.size !== sourceInfo.size) return false;
	// 来源与上一份副本意外落到同一个 inode 时，宁可复制断开共享，也不能把活动源带进快照。
	if (previousInfo.dev === sourceInfo.dev && previousInfo.ino === sourceInfo.ino) return false;
	const [sourceHash, previousHash] = await Promise.all([sha256File(source), sha256File(previous)]);
	if (sourceHash !== previousHash) return false;
	await unlink(destination).catch(() => {});
	await link(previous, destination);
	return true;
}

/**
 * 把 srcRoot 镜像到 dstRoot：与上一份快照同路径副本内容完全一致才硬链接，否则复制当前源文件。
 * 全部来源都适用；永远不会把活动源文件直接硬链接进来。
 * 返回 { files, linkEligible, linked, copied, failed, bytes }。
 */
async function mirrorTree(srcRoot, dstRoot, prevRoot, stats, linkable = true, exclude) {
	let entries;
	try {
		entries = await readdir(srcRoot, { withFileTypes: true });
	} catch {
		return stats;
	}
	await mkdir(dstRoot, { recursive: true }).catch(() => {});
	for (const entry of entries) {
		if (exclude !== undefined && exclude.has(entry.name.toLowerCase())) continue;
		const src = join(srcRoot, entry.name);
		const dst = join(dstRoot, entry.name);
		if (entry.isDirectory()) {
			await mirrorTree(src, dst, prevRoot === undefined ? undefined : join(prevRoot, entry.name), stats, linkable, exclude);
			continue;
		}
		if (!entry.isFile()) continue;
		stats.files += 1;
		if (linkable) stats.linkEligible += 1;
		let info;
		try {
			info = await stat(src);
		} catch {
			continue;
		}
		// 上份快照里同一个文件先比大小，再逐文件比 SHA-256；完全相同才复用副本的 inode。
		if (linkable && prevRoot !== undefined) {
			const previous = join(prevRoot, entry.name);
			try {
				const prevInfo = await stat(previous);
				if (await linkPreviousIfSameContent(src, previous, dst, info, prevInfo)) {
					stats.linked += 1;
					stats.bytes += 0;
					continue;
				}
			} catch {
				/* 上一份没有它（或者是跨盘不支持硬链接）→ 走复制 */
			}
		}
		try {
			await cp(src, dst, { force: true });
			stats.copied += 1;
			stats.bytes += info.size;
		} catch (error) {
			stats.failed += 1;
			void error;
		}
	}
	return stats;
}

/** 本次要备份哪些根目录；ENOENT 是空来源，权限、JSON 与其它 I/O 错误仍使快照不可靠。 */
async function collectSnapshotSources(ctx) {
	const home = attachmentsHome();
	const sources = [];
	const errors = [];
	const push = (name, path, filesOnly = false, exclude) => {
		if (typeof path === "string" && path !== "") sources.push({ name, path, filesOnly, exclude });
	};
	// profile 里这些是依赖/缓存，不是“我的配置”，备份它们纯属浪费（node_modules 就有 45MB）。
	const PROFILE_EXCLUDE = new Set([
		"node_modules",
		".pnpm",
		".dsh-market",
		".plugin-manager",
		"logs",
		".cache",
		"backups",
	]);
	push("sessions", join(home, "sessions"));
	const config = snapshotConfig();
	if (config.includeAttachments === true) push("attachments", join(home, "attachments"));
	// 忽略整轮留的原文 Markdown 也是用户数据；全量快照要一起保留。
	push("ignored-turns", join(home, "ignored-turns"));
	// storages 只备份顶层的 *.json（workspace.json / schedule.json …）；
	// session_projcache 这类派生数据不进备份。
	push("registry", join(home, "storages"), true);
	if (config.includePlugins === true) {
		const profilesRoot = join(home, "profiles");
		let profileNames = [];
		try {
			profileNames = (await readdir(profilesRoot, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
		} catch (error) {
			if (error?.code !== "ENOENT") errors.push({ source: "plugin-sources", path: profilesRoot, message: error.message, code: error?.code });
		}
		const envProfile = process.env.DSH_PROFILE;
		if (typeof envProfile === "string" && envProfile !== "" && !profileNames.includes(envProfile)) profileNames.push(envProfile);
		for (const profileName of profileNames) {
			const profileDir = join(profilesRoot, profileName);
			const sourceName = `profile-${profileName.replace(/[^A-Za-z0-9._-]/g, "_")}`;
			push(sourceName, profileDir, false, PROFILE_EXCLUDE);
			try {
				const manifest = JSON.parse(await readFile(join(profileDir, "package.json"), "utf8"));
				const deps = manifest?.dependencies ?? {};
				for (const [name, spec] of Object.entries(deps)) {
					if (typeof spec !== "string" || !spec.startsWith("link:")) continue;
					const target = spec.slice(5);
					push(`plugin-${name.replace(/[^A-Za-z0-9._-]/g, "_")}`, isAbsolute(target) ? target : join(profileDir, target));
				}
			} catch (error) {
				if (error?.code !== "ENOENT") errors.push({ source: sourceName, path: join(profileDir, "package.json"), message: error.message, code: error?.code });
			}
		}
	}
	const workspaces = knownWorkspaces(ctx);
	const skipped = [];
	const folderPolicy = sessionFolderBackupPolicy();
	const seenRoots = new Set();
	let folderIndex = 0;
	for (const workspace of workspaces) {
		if (typeof workspace?.path !== "string" || workspace.path === "" || seenRoots.has(workspace.path.toLowerCase())) continue;
		seenRoots.add(workspace.path.toLowerCase());
		const found = await listOwnedSessionFolders(workspace);
		for (const error of found.errors) {
			const source = `session-folder-scan-${folderIndex++}`;
			errors.push({ ...error, source, workspacePath: workspace.path });
		}
		for (const item of found.items) {
			const safeId = item.sessionId.replace(/[^A-Za-z0-9._-]/gu, "_").slice(0, 100);
			const name = `session-folder-${folderIndex++}-${safeId}`;
			if (!folderPolicy.enabled) {
				skipped.push({ ...item, reason: "disabled" });
				continue;
			}
			try {
				// 只记录真实体积；不设单项或总量上限，也不静默跳过大文件夹。
				const bytes = await strictDirectorySize(item.path);
				sources.push({ name, path: item.path, sessionFolder: { ...item, bytes } });
			} catch (error) {
				// 无法严格计量不是“0 字节”：让整份快照校验失败并留下具体原因。
				errors.push({ source: name, path: item.path, workspacePath: item.workspacePath, sessionId: item.sessionId, message: `独立文件夹体积读取失败：${error.message}`, code: error?.code });
			}
		}
	}
	return { sources, errors, skipped };
}

/** 只镜像一层文件（storages 用：只要顶层 *.json，不要子目录）。 */
async function mirrorFilesOnly(srcRoot, dstRoot, prevRoot, stats, linkable = true) {
	let entries;
	try {
		entries = await readdir(srcRoot, { withFileTypes: true });
	} catch {
		return stats;
	}
	await mkdir(dstRoot, { recursive: true }).catch(() => {});
	for (const entry of entries) {
		if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
		const src = join(srcRoot, entry.name);
		const dst = join(dstRoot, entry.name);
		stats.files += 1;
		if (linkable) stats.linkEligible += 1;
		let info;
		try {
			info = await stat(src);
		} catch {
			continue;
		}
		if (linkable && prevRoot !== undefined) {
			const previous = join(prevRoot, entry.name);
			try {
				const prevInfo = await stat(previous);
				if (await linkPreviousIfSameContent(src, previous, dst, info, prevInfo)) {
					stats.linked += 1;
					continue;
				}
			} catch {
				/* 走复制 */
			}
		}
		try {
			await cp(src, dst, { force: true });
			stats.copied += 1;
			stats.bytes += info.size;
		} catch {
			stats.failed += 1;
		}
	}
	return stats;
}

/** 单个来源的源/副本文件数与字节数一致性；只有明确的 ENOENT 可作为空来源通过。 */
async function verifySnapshotSource(source, dst) {
	let sourceInfo;
	try {
		sourceInfo = await stat(source.path);
	} catch (error) {
		if (error?.code === "ENOENT") {
			const copied = await digestTree(dst);
			// 目标可能根本没创建（空目录也可能复制出 0 个文件）；两者都是合法空来源。
			const emptyCopy = copied.ok ? copied.files === 0 && copied.bytes === 0 : !(await pathExists(dst));
			const expected = { files: 0, bytes: 0, ok: true, absent: true };
			return { ok: emptyCopy, sourceIsDir: false, absent: true, expected, copied, matches: emptyCopy };
		}
		const expected = { files: 0, bytes: 0, ok: false, error: error.message, code: error?.code };
		const copied = await digestTree(dst);
		return { ok: false, sourceIsDir: false, absent: false, expected, copied, matches: false };
	}
	const sourceIsDir = sourceInfo.isDirectory();
	if (!sourceIsDir) {
		const expected = { files: 0, bytes: 0, ok: false, error: "来源存在但不是目录" };
		const copied = await digestTree(dst);
		return { ok: false, sourceIsDir, absent: false, expected, copied, matches: false };
	}
	const expected = source.filesOnly === true ? await digestTopLevelJson(source.path, true) : await digestTree(source.path, source.exclude, true);
	const copied = await digestTree(dst, undefined, true);
	const matches = sameContentDigest(expected, copied);
	return { ok: matches, contentVerified: matches, sourceIsDir, absent: false, expected, copied, matches };
}

/** 会话清单：sessionId → 体积/文件数，用来算 changes.json。 */
async function inventorySessions(sessionsRoot) {
	const inventory = new Map();
	let projects;
	try {
		projects = await readdir(sessionsRoot, { withFileTypes: true });
	} catch {
		return inventory;
	}
	for (const project of projects) {
		if (!project.isDirectory()) continue;
		const projectDir = join(sessionsRoot, project.name);
		let sessions;
		try {
			sessions = await readdir(projectDir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const session of sessions) {
			if (!session.isDirectory()) continue;
			const digest = await digestTree(join(projectDir, session.name));
			inventory.set(session.name, { bytes: digest.bytes, files: digest.files });
		}
	}
	return inventory;
}

/** 两份会话清单的差异。 */
function diffInventory(previous, current) {
	const added = [];
	const changed = [];
	const removed = [];
	for (const [id, info] of current) {
		const before = previous.get(id);
		if (before === undefined) added.push(id);
		else if (before.bytes !== info.bytes || before.files !== info.files) changed.push(id);
	}
	for (const id of previous.keys()) if (!current.has(id)) removed.push(id);
	return { added, changed, removed };
}

/** 同一条警告只提示一次（存在快照根目录的 .warned.json 里）。 */
async function warnOnce(key, message) {
	const file = join(snapshotRoot(), ".warned.json");
	let warned = {};
	try {
		warned = JSON.parse(await readFile(file, "utf8")) ?? {};
	} catch {
		warned = {};
	}
	if (typeof warned[key] === "string") return false;
	warned[key] = new Date().toISOString();
	warned[`${key}:message`] = message;
	await mkdir(snapshotRoot(), { recursive: true }).catch(() => {});
	await writeFile(file, `${JSON.stringify(warned, null, 2)}\n`, "utf8").catch(() => {});
	return true;
}

/** 备份健康报告：一行看完「有没有在备份、坏了没有」。 */
async function backupHealth(logger) {
	const config = snapshotConfig();
	const backups = await listBackups().catch(() => ({ items: [] }));
	const opsItems = backups.items ?? [];
	const opsLatest = opsItems.length > 0 ? opsItems[opsItems.length - 1] : undefined;
	const dailyRoot = join(snapshotRoot(), "daily");
	let snapshots = [];
	try {
		const names = (await readdir(dailyRoot, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
		for (const name of names) {
			const path = join(dailyRoot, name);
			let manifest;
			try {
				manifest = JSON.parse(await readFile(join(path, "manifest.json"), "utf8"));
			} catch {
				manifest = undefined;
			}
			snapshots.push({
				name,
				path,
				at: typeof manifest?.at === "string" ? manifest.at : undefined,
				bytes: typeof manifest?.totalBytes === "number" ? manifest.totalBytes : await dirSizeOf(path),
				verified: manifest?.verified === true,
				linkRatio: manifest?.linkRatio,
				// 必须带出来：下面算「存储方式」时靠它判断这份快照到底有没有用硬链接（以前漏了，永远显示 hardlink）。
				hardlinks: manifest?.hardlinks,
				sourcesMissing: Array.isArray(manifest?.sourcesMissing) ? manifest.sourcesMissing : [],
				copyFailed: typeof manifest?.copyFailed === "number" ? manifest.copyFailed : 0,
				incomplete: await stat(join(path, ".incomplete")).then(() => true).catch(() => false),
			});
		}
	} catch {
		snapshots = [];
	}
	const incompleteCount = snapshots.filter((item) => item.incomplete === true).length;
	const usable = snapshots.filter((item) => item.incomplete !== true && item.verified === true && item.copyFailed === 0 && item.sourcesMissing.length === 0);
	const unverifiedCount = snapshots.length - incompleteCount - usable.length;
	let warned = {};
	try {
		warned = JSON.parse(await readFile(join(snapshotRoot(), ".warned.json"), "utf8")) ?? {};
	} catch {
		warned = {};
	}
	const warningMessages = Object.keys(warned)
		.filter((key) => key.endsWith(":message"))
		.map((key) => warned[key]);
	const retention = legacySnapshotRetentionState();
	return {
		at: new Date().toISOString(),
		snapshotEnabled: config.enabled === true,
		ops: {
			root: backupRoot(),
			count: opsItems.length,
			totalBytes: opsItems.reduce((sum, item) => sum + (item.bytes ?? 0), 0),
			latestAt: opsLatest?.at,
			unverified: opsItems.filter((item) => item.verified !== true).length,
		},
		snapshots: {
			root: snapshotRoot(),
			enabled: config.enabled === true,
			keepCopies: retention.keepCopies,
			ignoredLegacyKeys: retention.ignoredKeys,
			count: usable.length,
			incomplete: incompleteCount,
			unverified: unverifiedCount,
			totalBytes: usable.reduce((sum, item) => sum + (item.bytes ?? 0), 0),
			latest: usable.length > 0 ? usable[usable.length - 1] : undefined,
			lastRun: await readSnapshotMarker(),
		},
		// 存储方式：hardlink = 每份仍是完整目录树，未变化文件跨快照去重；full-copy = 每份完整复制。
		dedupe: usable.length > 0 && usable[usable.length - 1].hardlinks === false ? "full-copy" : usable.length > 0 ? "hardlink" : "unknown",
		consecutiveFailures,
		threshold: failureThreshold(),
		lastFailure: backupFailures.length > 0 ? backupFailures[backupFailures.length - 1] : null,
		warnings: [...warningMessages, ...retention.warnings],
		config: { keepCopies: backupKeepCopies(), manualKeepDays: manualKeepDays(), snapshotKeepCopies: retention.keepCopies, snapshotIgnoredLegacyKeys: retention.ignoredKeys, failureThreshold: failureThreshold() },
	};
}

async function measureSnapshotSource(source) {
	let bytes = 0;
	async function addFile(path) {
		const info = await stat(path);
		if (!info.isFile()) return;
		bytes += info.size;
		if (!Number.isSafeInteger(bytes)) throw new Error(`备份来源体积超出安全范围：${source.path}`);
	}
	async function walk(dir) {
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			if (source.exclude?.has(entry.name.toLowerCase())) continue;
			const path = join(dir, entry.name);
			if (entry.isDirectory()) await walk(path);
			else if (entry.isFile()) await addFile(path);
		}
	}
	try {
		if (source.filesOnly === true) {
			for (const entry of await readdir(source.path, { withFileTypes: true })) {
				if (entry.isFile() && entry.name.endsWith(".json")) await addFile(join(source.path, entry.name));
			}
		} else {
			await walk(source.path);
		}
	} catch (error) {
		if (error?.code !== "ENOENT") throw new Error(`无法估算备份来源 ${source.name}：${error.message}`, { cause: error });
	}
	return bytes;
}

/** 全量备份只按“备份总量不超过目标盘可用空间的一半”做保守预检；硬链接只会让实际占用更小。 */
async function estimateSnapshotBytes(sources) {
	let total = 0;
	for (const source of sources) {
		total += await measureSnapshotSource(source);
		if (!Number.isSafeInteger(total)) throw new Error("备份总量超出安全计量范围");
	}
	return total;
}

async function snapshotFreeBytes(root) {
	await mkdir(root, { recursive: true });
	const info = await statfs(root);
	const blockSize = Number(info.bsize);
	const available = Number(Number.isFinite(info.bavail) ? info.bavail : info.bfree);
	if (!Number.isFinite(blockSize) || blockSize <= 0 || !Number.isFinite(available) || available < 0) {
		throw new Error("无法读取备份目标盘的可用空间");
	}
	const bytes = available * blockSize;
	if (!Number.isSafeInteger(bytes)) throw new Error("备份目标盘可用空间超出安全范围");
	return bytes;
}

function formatGigabytes(bytes) {
	return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

function hasEnoughSnapshotSpace(estimatedBytes, freeBytes) {
	return Number.isSafeInteger(estimatedBytes) && Number.isSafeInteger(freeBytes) && estimatedBytes <= Math.floor(freeBytes / 2);
}

function sessionBackupSpaceError(estimatedBytes, freeBytes) {
	if (hasEnoughSnapshotSpace(estimatedBytes, freeBytes)) return undefined;
	return new Error(`按操作/手动备份已取消：预计备份 ${formatGigabytes(estimatedBytes)}，目标盘可用 ${formatGigabytes(freeBytes)}；预计量超过可用空间的一半，未创建新副本，旧副本未删除`);
}

async function preflightSessionBackupSpace(root, estimatedBytes) {
	let freeBytes;
	try {
		freeBytes = await snapshotFreeBytes(root);
	} catch (error) {
		throw new Error(`按操作/手动备份空间预检失败：${error.message}；未创建新副本，旧副本未删除`, { cause: error });
	}
	const failure = sessionBackupSpaceError(estimatedBytes, freeBytes);
	if (failure !== undefined) throw failure;
	return { estimatedBytes, freeBytes };
}

/** 每次启动维护都会清理多余可靠快照；每日首次启动再生成一份，同一天重复启动跳过生成。 */
async function performDailySnapshotUnlocked(ctx, logger, { force = false, dateKey } = {}) {
	const root = snapshotRoot();
	await recoverSnapshotWorkdirs(root, logger);
	const config = snapshotConfig();
	if (config.enabled !== true) {
		// 关闭的是“每天新建”，不是“启动维护”：旧快照仍按数量上限清理。
		await pruneSnapshots(logger);
		return { ok: false, skipped: "disabled" };
	}
	const marker = await readSnapshotMarker();
	const key = typeof dateKey === "string" && dateKey !== "" ? dateKey : todayKey();
	const dailyRoot = join(root, "daily");
	const finalTarget = join(dailyRoot, key);
	let reliableAll = await listReliableSnapshots();
	// 标记只是缓存：当天可靠目录真的还在才跳过；被外部删除或校验失效时必须补跑。
	if (!force && marker !== undefined && marker.date === key && reliableAll.some((item) => item.name === key)) {
		await pruneSnapshots(logger);
		return { ok: false, skipped: "already", date: key };
	}
	let collected;
	let estimatedBytes;
	let freeBytes;
	try {
		collected = await collectSnapshotSources(ctx);
		estimatedBytes = await estimateSnapshotBytes(collected.sources);
		freeBytes = await snapshotFreeBytes(root);
	} catch (error) {
		const why = `全量备份已取消：无法完成磁盘空间预检（${error.message}）；旧快照未删除`;
		recordBackupFailure("snapshot", why, { date: key });
		await writeFile(join(root, ".last-failed.json"), `${JSON.stringify({ version: 3, date: key, at: new Date().toISOString(), code: "space-check-failed", error: why }, null, 2)}\n`, "utf8").catch(() => {});
		await writeDiagFile(ctx, logger, `snapshot-${key}-space-check-failed`);
		logger.warn(why);
		note(why);
		return { ok: false, code: "space-check-failed", skipped: true, date: key, message: why };
	}
	if (!hasEnoughSnapshotSpace(estimatedBytes, freeBytes)) {
		const why = `全量备份已取消：预计备份总量 ${formatGigabytes(estimatedBytes)}，目标盘可用 ${formatGigabytes(freeBytes)}；备份总量超过可用空间的一半，旧快照未删除`;
		recordBackupFailure("snapshot", why, { date: key });
		await writeFile(join(root, ".last-failed.json"), `${JSON.stringify({ version: 3, date: key, at: new Date().toISOString(), code: "insufficient-space", error: why, estimatedBytes, freeBytes }, null, 2)}\n`, "utf8").catch(() => {});
		await writeDiagFile(ctx, logger, `snapshot-${key}-insufficient-space`);
		logger.warn(why);
		note(why);
		return { ok: false, code: "insufficient-space", skipped: true, date: key, estimatedBytes, freeBytes, message: why };
	}
	// 只有预检通过后才清理旧快照；避免空间不足时先删掉旧副本。
	await pruneSnapshots(logger);
	reliableAll = await listReliableSnapshots();
	// 先在独立暂存区完整构建；同一天强制重跑也不能先毁掉已有的可靠副本。
	const target = join(root, ".staging", `${key}-${Date.now()}-${backupSuffix()}`);
	// 上一份可靠快照（用来做硬链接去重），未校验或残缺副本不作来源。
	const reliable = reliableAll.filter((item) => item.name !== key);
	const previous = reliable.length > 0 ? reliable[reliable.length - 1].path : undefined;

	await mkdir(target, { recursive: true });
	// 未完成标记：跑完才去掉，中途断电不会被当成可用快照。
	const incomplete = join(target, ".incomplete");
	await writeFile(incomplete, new Date().toISOString(), "utf8").catch(() => {});
	const canLink = await probeHardlink(target, logger);
	const stats = { files: 0, linkEligible: 0, linked: 0, copied: 0, failed: 0, bytes: 0 };
	const started = Date.now();
	const { sources, errors: sourceErrors, skipped: sessionFoldersSkipped } = collected;
	const done = [];
	const digests = {};
	const sourceDigests = {};
	const missingSources = [...new Set(sourceErrors.map((item) => item.source))];
	const sourcesAbsent = [];
	const shortSources = [];
	const verify = {};
	for (const source of sources) {
		const dst = join(target, source.name);
		const prev = previous === undefined ? undefined : join(previous, source.name);
		const failedBefore = stats.failed;
		// 所有来源都先做逐文件 SHA-256 比较；只有上一份快照的同路径副本与当前源内容完全一致才复用 inode。
		// 活动源从不直接链接；会话日志、账本等改写时自然走复制。
		const linkable = canLink;
		if (source.filesOnly === true) await mirrorFilesOnly(source.path, dst, prev, stats, linkable);
		else await mirrorTree(source.path, dst, prev, stats, linkable, source.exclude);
		const result = await verifySnapshotSource(source, dst);
		const { copied, expected, sourceIsDir } = result;
		digests[source.name] = copied;
		sourceDigests[source.name] = expected;
		if (result.absent === true) sourcesAbsent.push(source.name);
		if (result.absent !== true && (!sourceIsDir || (expected.ok && expected.files > 0 && copied.files === 0))) {
			if (!missingSources.includes(source.name)) missingSources.push(source.name);
		}
		if (!result.matches) {
			shortSources.push({
				source: source.name,
				files: expected.files,
				copied: copied.files,
				bytes: expected.bytes,
				copiedBytes: copied.bytes,
				readFailed: result.absent !== true && (!sourceIsDir || !expected.ok || !copied.ok),
				copyFailed: stats.failed - failedBefore,
			});
		}
		verify[source.name] = result.ok;
		done.push(source.name);
	}
	// 不备份派生的投影缓存目录
	await rm(join(target, "registry", "session_projcache"), { recursive: true, force: true }).catch(() => {});

	// 变更清单：和上一份快照比，哪些会话新增/变了/没了
	let changes;
	try {
		const currentInventory = await inventorySessions(join(target, "sessions"));
		const previousInventory = previous === undefined ? new Map() : await inventorySessions(join(previous, "sessions"));
		const diff = diffInventory(previousInventory, currentInventory);
		const firstSnapshot = previous === undefined;
		changes = {
			at: new Date().toISOString(),
			firstSnapshot,
			note: firstSnapshot ? "这是第一份快照，下面列的是快照里已有的全部会话，不是新增" : "与上一份快照相比的差异",
			date: key,
			previous: previous === undefined ? null : basename(previous),
			watched: currentInventory.size,
			added: diff.added,
			changed: diff.changed,
			removed: diff.removed,
		};
		await writeFile(join(target, "changes.json"), `${JSON.stringify(changes, null, 2)}\n`, "utf8");
	} catch (error) {
		logger.warn(`changes.json 生成失败：${error.message}`);
	}

	// 校验：**不再拿备份跟它自己比**（那种比较永远相等，证明不了任何事）。
	// 真正能说明「备到了」的只有三件事：复制过程一次都没报错、每个来源确实产出了文件、没有哪个来源的文件数莫名比源少。
	let verifiedOk = stats.failed === 0 && missingSources.length === 0 && shortSources.length === 0;
	for (const ok of Object.values(verify)) {
		if (ok !== true) verifiedOk = false;
	}

	// 抽样恢复演练：把 2 个会话复制到临时目录、比对文件数与字节数，证明这份备份真能读回来。
	const rehearsal = [];
	try {
		const sessionPicks = [];
		for (const project of await readdir(join(target, "sessions"), { withFileTypes: true })) {
			if (!project.isDirectory()) continue;
			for (const session of await readdir(join(target, "sessions", project.name), { withFileTypes: true })) {
				if (session.isDirectory()) sessionPicks.push(join(target, "sessions", project.name, session.name));
				if (sessionPicks.length >= 2) break;
			}
			if (sessionPicks.length >= 2) break;
		}
		for (const pick of sessionPicks) {
			const probe = join(snapshotRoot(), ".rehearsal", `${Date.now()}-${basename(pick)}`);
			try {
				await cp(pick, probe, { recursive: true, force: true });
				const [source, copy] = await Promise.all([digestTree(pick), digestTree(probe)]);
				rehearsal.push({ session: basename(pick), ok: source.ok && copy.ok && source.files === copy.files && source.bytes === copy.bytes });
			} catch (error) {
				rehearsal.push({ session: basename(pick), ok: false, error: error.message });
			} finally {
				await rm(probe, { recursive: true, force: true }).catch(() => {});
			}
		}
		await rm(join(snapshotRoot(), ".rehearsal"), { recursive: true, force: true }).catch(() => {});
	} catch (error) {
		rehearsal.push({ session: null, ok: false, error: error.message });
	}
	const rehearsalOk = rehearsal.length === 0 || rehearsal.every((item) => item.ok === true);
	verifiedOk = verifiedOk && rehearsalOk;

	const totalBytes = await dirSizeOf(target);
	const linkRatio = stats.linkEligible > 0 ? Number((stats.linked / stats.linkEligible).toFixed(3)) : 0;
	// 只按可链接的附件计算去重比例，真实复制的日志/账本不会造成误报。
	const linkAnomaly = previous !== undefined && stats.linkEligible >= 20 && linkRatio < 0.2;
	const manifest = {
		version: 3,
		date: key,
		at: new Date().toISOString(),
		path: finalTarget,
		totalBytes,
		hardlinks: canLink,
		linkRatio,
		linkAnomaly,
		sourcesMissing: missingSources,
		sourcesAbsent,
		sourceErrors,
		sourcesShort: shortSources,
		copyFailed: stats.failed,
		rehearsal,
		rehearsalOk,
		verified: verifiedOk,
		sources: digests,
		sourceTotals: sourceDigests,
		sessionFolders: sources.filter((source) => source.sessionFolder !== undefined).map((source) => ({ source: source.name, ...source.sessionFolder })),
		sessionFoldersSkipped,
		sessionFolderPolicy: sessionFolderBackupPolicy(),
		verify,
		stats,
		changes: changes === undefined ? null : { added: changes.added.length, changed: changes.changed.length, removed: changes.removed.length },
		ms: Date.now() - started,
	};
	await writeFile(join(target, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
	if (!verifiedOk) {
		// 只有“复制无读写错误、但源统计在复制期间变化”才允许有界重试。
		// 权限、缺来源和恢复演练失败都应立即报告，重试只会拖延并制造重复暂存。
		const sourceChanged = rehearsalOk && stats.failed === 0 && missingSources.length === 0 && shortSources.length > 0 &&
			shortSources.every((item) => item.readFailed !== true && item.copyFailed === 0);
		const mismatch = shortSources.map((item) => `${item.source} 文件 ${item.copied}/${item.files}，字节 ${item.copiedBytes}/${item.bytes}`).join("、");
		const why = !rehearsalOk
			? "抽样恢复演练失败：有会话从快照里读不回来"
			: missingSources.length > 0
				? `这些来源没备到：${missingSources.join("、")}`
				: stats.failed > 0
					? `${stats.failed} 个文件复制失败（被占用/权限不足）`
					: sourceChanged ? `来源在复制期间变化：${mismatch}` : `来源校验不一致：${mismatch}`;
		recordBackupFailure("snapshot", why, { date: key });
		await writeFile(join(root, ".last-failed.json"), `${JSON.stringify({ ...manifest, path: target, error: why, retryable: sourceChanged }, null, 2)}\n`, "utf8").catch(() => {});
		logger.warn(`daily snapshot ${key} rejected: ${why}; staged copy retained at ${target}`);
		await writeDiagFile(ctx, logger, `snapshot-${key}-failed`);
		return { ok: false, code: sourceChanged ? "source-changed" : "verification-failed", retryable: sourceChanged, date: key, path: target, totalBytes, stats, verified: false, rehearsalOk, missingSources, changes, message: why };
	}

	// 只有新快照全部校验通过才提交。强制重跑同一天时，先把旧副本移到退休区，再提交新副本。
	await rm(incomplete, { force: true });
	if (await stat(incomplete).then(() => true).catch(() => false)) throw new Error("无法移除快照未完成标记，已取消提交");
	await mkdir(dailyRoot, { recursive: true });
	let retired;
	if (await stat(finalTarget).then(() => true).catch(() => false)) {
		retired = join(root, ".retiring", `${key}-${Date.now()}-${backupSuffix()}`);
		await mkdir(dirname(retired), { recursive: true });
		await renameWithTransientRetry(finalTarget, retired);
		try {
			await renameWithTransientRetry(target, finalTarget);
		} catch (error) {
			await renameWithTransientRetry(retired, finalTarget).catch((rollbackError) => {
				logger.error(`恢复当天旧快照失败：${rollbackError.message}`);
			});
			throw error;
		}
		if (retired !== undefined) await removeBackupDirectory(retired, logger, `被替换的当天旧快照 ${key}`);
	} else {
		await renameWithTransientRetry(target, finalTarget);
	}
	recordBackupSuccess();
	// 可靠快照已提交，旧失败记录不再代表当前状态；清理失败只留警告，不倒置成功结果。
	await rm(join(root, ".last-failed.json"), { force: true }).catch((error) => {
		logger.warn(`daily snapshot ${key}: 旧失败记录暂未清掉（${error.message}）`);
	});
	if (linkAnomaly) {
		const fresh = await warnOnce("link-anomaly", `快照去重失效：这次只链接了 ${stats.linked}/${stats.files} 个文件`);
		if (fresh) logger.warn("快照硬链接比例异常，已提示一次");
	}
	// C 已提交且可靠，此刻才允许淘汰最旧的 A。
	await pruneSnapshots(logger);
	await writeSnapshotMarker({ date: key, at: manifest.at, path: finalTarget, totalBytes, sources: done, stats, ms: manifest.ms, verified: true });
	logger.info(
		`daily snapshot ${key}: ${(totalBytes / 1048576).toFixed(1)}MB ` +
			`(copied ${stats.copied}, linked ${stats.linked}, failed ${stats.failed}, verified=true) in ${manifest.ms}ms`,
	);
	note(`快照 ${key}: ${(totalBytes / 1048576).toFixed(1)}MB，复制 ${stats.copied} 链接 ${stats.linked} 校验=true${sessionFoldersSkipped.length > 0 ? `，独立文件夹按策略跳过 ${sessionFoldersSkipped.length} 个（详见 manifest）` : ""}`);
	// 把这次快照写进 diag.json：出问题时不用再靠 .last-full.json 反推
	await writeDiagFile(ctx, logger, `snapshot-${key}`);
	return { ok: true, date: key, path: finalTarget, totalBytes, stats, verified: true, rehearsalOk, missingSources, sessionFoldersSkipped, changes };
}

/** 暂存恢复、构建、提交和淘汰共用一个跨实例根锁；活锁不被另一实例清理。 */
function performDailySnapshot(ctx, logger, options = {}) {
	return withBackupRootLock(snapshotRoot(), () => performDailySnapshotUnlocked(ctx, logger, options));
}

async function listReliableSnapshots() {
	const dailyRoot = join(snapshotRoot(), "daily");
	let names;
	try {
		names = (await readdir(dailyRoot, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
	} catch {
		return [];
	}
	const reliable = [];
	for (const name of names) {
		const path = join(dailyRoot, name);
		const manifest = await readBackupManifest(path);
		const incomplete = await stat(join(path, ".incomplete")).then(() => true).catch(() => false);
		if (incomplete || manifest?.verified !== true || manifest?.rehearsalOk === false || Number(manifest?.copyFailed) > 0 ||
			(Array.isArray(manifest?.sourcesMissing) && manifest.sourcesMissing.length > 0)) continue;
		reliable.push({ name, path, manifest });
	}
	return reliable.sort(backupOrder);
}

/** 完整可靠快照默认保留最新 3 份；目录时间不影响保留，永久删除会话也不会进入这里。 */
async function pruneSnapshots(logger) {
	const dailyRoot = join(snapshotRoot(), "daily");
	let names;
	try {
		names = (await readdir(dailyRoot, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
	} catch {
		return 0;
	}
	let removed = 0;
	for (const name of names) {
		const path = join(dailyRoot, name);
		const incomplete = await stat(join(path, ".incomplete")).then(() => true).catch(() => false);
		// 当前运行只写独立暂存区；daily 里的残缺项只可能是旧版遗留，可安全清理。
		if (incomplete && await removeBackupDirectory(path, logger, `残缺快照 ${name}`)) removed += 1;
	}
	const reliable = await listReliableSnapshots();
	const limit = snapshotKeepCopies();
	for (const stale of reliable.slice(0, Math.max(0, reliable.length - limit))) {
		if (await removeBackupDirectory(stale.path, logger, `旧全量快照 ${stale.name}`)) removed += 1;
	}
	if (removed > 0) logger.info(`pruned ${removed} snapshot(s) (保留最新 ${limit} 份可靠快照，并清理旧版残缺项)`);
	return removed;
}

async function reliableSnapshotDirectory(path) {
	const manifest = await readBackupManifest(path);
	const incomplete = await stat(join(path, ".incomplete")).then(() => true).catch(() => false);
	return !incomplete && manifest?.verified === true && manifest?.rehearsalOk !== false && !(Number(manifest?.copyFailed) > 0) &&
		!(Array.isArray(manifest?.sourcesMissing) && manifest.sourcesMissing.length > 0);
}

/** 已校验候选优先于同 key 的残缺 daily；先退休坏副本，提升失败则回滚，绝不直接删唯一可靠候选。 */
async function promoteReliableSnapshot(root, candidate, finalTarget, logger, label) {
	if (!(await reliableSnapshotDirectory(candidate))) return false;
	let rejected;
	if (await pathExists(finalTarget)) {
		if (await reliableSnapshotDirectory(finalTarget)) {
			await removeBackupDirectory(candidate, logger, `重复的${label}`);
			return true;
		}
		rejected = join(root, ".retiring", `rejected-${Date.now()}-${randomUUID()}`);
		await mkdir(dirname(rejected), { recursive: true });
		await renameWithTransientRetry(finalTarget, rejected, { acceptLanded: true });
	}
	try {
		await mkdir(dirname(finalTarget), { recursive: true });
		await renameWithTransientRetry(candidate, finalTarget, { acceptLanded: true });
		if (!(await reliableSnapshotDirectory(finalTarget))) throw new Error("提升后的快照 manifest 回读不可靠");
		if (rejected !== undefined) await removeBackupDirectory(rejected, logger, "被可靠暂存副本替换的残缺快照");
		return true;
	} catch (error) {
		if (rejected !== undefined && !(await pathExists(finalTarget)) && await pathExists(rejected)) {
			await renameWithTransientRetry(rejected, finalTarget, { acceptLanded: true }).catch((rollbackError) => logger.warn(`残缺快照回滚也失败，两个现场均保留：${rollbackError.message}`));
		}
		logger.warn(`${label}提升失败，可靠候选仍保留：${error.message}`);
		return false;
	}
}

/** 恢复上次进程中断留下的暂存/退休目录；只有已完整校验的暂存副本才可补交。 */
async function recoverSnapshotWorkdirs(root, logger) {
	const stagingRoot = join(root, ".staging");
	const retiringRoot = join(root, ".retiring");
	let promoted = 0;
	for (const entry of await readdir(stagingRoot, { withFileTypes: true }).catch(() => [])) {
		if (!entry.isDirectory()) continue;
		const path = join(stagingRoot, entry.name);
		const key = entry.name.split("-")[0];
		if (await reliableSnapshotDirectory(path)) {
			if (await promoteReliableSnapshot(root, path, join(root, "daily", key), logger, `暂存快照 ${entry.name}`)) promoted += 1;
		} else {
			await removeBackupDirectory(path, logger, `未提交暂存快照 ${entry.name}`);
		}
	}
	for (const entry of await readdir(retiringRoot, { withFileTypes: true }).catch(() => [])) {
		if (!entry.isDirectory()) continue;
		const path = join(retiringRoot, entry.name);
		if (entry.name.startsWith("rejected-")) {
			// 被可靠暂存替换掉的坏 daily 只有在可靠 final 已落盘后才可清；否则保留唯一现场。
			const rejectedManifest = await readBackupManifest(path);
			const key = typeof rejectedManifest?.date === "string" && /^\d{8}$/u.test(rejectedManifest.date) ? rejectedManifest.date : undefined;
			const finalTarget = key === undefined ? undefined : join(root, "daily", key);
			if (finalTarget !== undefined && await reliableSnapshotDirectory(finalTarget)) {
				await removeBackupDirectory(path, logger, `已替换的残缺快照 ${entry.name}`);
			} else {
				logger.warn(`残缺退休快照没有可靠 daily 接替，保留现场供人工检查：${entry.name}`);
			}
			continue;
		}
		const key = entry.name.split("-")[0];
		const finalTarget = join(root, "daily", key);
		if (await reliableSnapshotDirectory(path)) {
			if (await promoteReliableSnapshot(root, path, finalTarget, logger, `退休快照 ${entry.name}`)) promoted += 1;
		} else if (await reliableSnapshotDirectory(finalTarget)) {
			await removeBackupDirectory(path, logger, `已替换的退休快照 ${entry.name}`);
		} else {
			logger.warn(`退休快照与现有 daily 都不可靠，保留两个现场供人工检查：${entry.name}`);
		}
	}
	return { promoted };
}

/** 瞬态来源变化总尝试 3 次，默认在 2 秒、10 秒后重试；其它错误立即返回或抛出。 */
async function runSnapshotAttempts(operation, logger, retryDelays = [2000, 10000]) {
	const delays = Array.isArray(retryDelays) ? retryDelays.slice(0, 2).map((value) => Math.max(0, Number(value) || 0)) : [2000, 10000];
	while (delays.length < 2) delays.push(delays.length === 0 ? 2000 : 10000);
	for (let attempt = 0; attempt < 3; attempt += 1) {
		const result = await operation(attempt);
		if (result?.code !== "source-changed" || result?.retryable !== true) return attempt > 0 ? { ...result, attempts: attempt + 1 } : result;
		if (attempt < 2) {
			logger.warn(`daily snapshot source changed (attempt ${attempt + 1}/3); retrying in ${delays[attempt]}ms`);
			await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
			continue;
		}
		const message = "来源持续变化，3 次全量快照都未获得一致副本；请暂停正在生成的回复后重试。此次不是磁盘读写或恢复演练错误。";
		logger.warn(`daily snapshot retry exhausted: ${message}`);
		const failedPath = join(snapshotRoot(), ".last-failed.json");
		const previous = JSON.parse(await readFile(failedPath, "utf8").catch(() => "{}"));
		await writeFile(failedPath, `${JSON.stringify({ ...previous, error: message, attempts: 3, retryable: false }, null, 2)}\n`, "utf8").catch(() => {});
		return { ...result, code: "source-changed", retryable: false, attempts: 3, message };
	}
	throw new Error("快照重试控制异常");
}

/** 启动与手动触发共用一条队列，禁止并发写同一个快照根。 */
let snapshotQueue = Promise.resolve();
function runDailySnapshot(ctx, logger, options = {}) {
	const run = snapshotQueue.then(() => runSnapshotAttempts(
		() => performDailySnapshot(ctx, logger, options),
		logger,
		options.retryDelays,
	));
	snapshotQueue = run.catch(() => {});
	return run;
}

/** 启动时触发一次（不阻塞装配）。 */
function scheduleDailySnapshot(ctx, logger) {
	const timer = setTimeout(() => {
		void runDailySnapshot(ctx, logger).catch((error) => {
			logger.warn(`daily snapshot failed: ${error.message}`);
			recordBackupFailure("snapshot", error.message);
		});
	}, 8000);
	timer.unref?.();
	try {
		ctx.effect?.(() => () => clearTimeout(timer));
	} catch {
		/* 没有 effect 也无所谓 */
	}
}

// ---------------------------------------------------------------- 自诊断

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url));
/**
 * 自诊断落盘**不写插件目录**：市场装的包在 `node_modules` 里，升级会覆盖、只读 profile 会失败，
 * 而且诊断内容（会话 id、工作区路径）不该跟着包一起分发。放 DSH 数据目录。
 */
function diagFilePath() {
	return join(attachmentsHome(), "destroyer", "diag.json");
}
/** 最近一次启动/回收里的关键步骤与失败原因，跟快照一起落盘，省得再要日志。 */
const diagNotes = [];
function note(message) {
	if (diagNotes.length >= 60) diagNotes.shift();
	diagNotes.push(`${new Date().toISOString()} ${message}`);
}

/** 把「登记表 vs 磁盘」的真实对应关系收集成一份快照（诊断接口与 diag.json 共用）。 */
async function collectDiag(ctx) {
	const registry = ctx.get?.("workspaceRegistry");
	const trashPath = trashWorkspacePath();
	let workspaces = [];
	try {
		workspaces = (registry?.list?.() ?? []).map((workspace) => ({
			id: workspace.id,
			title: workspace.title,
			path: workspace.path,
			sessionIds: [...(workspace.sessionIds ?? [])],
		}));
	} catch (error) {
		workspaces = [{ error: String(error?.message ?? error) }];
	}
	let rawWorkspaces = [];
	try {
		rawWorkspaces = typeof registry?.table?.entries === "function"
			? [...registry.table.entries()].map(([id, record]) => ({ id, path: record?.path, sessionIds: [...(record?.sessionIds ?? [])] }))
			: [];
	} catch (error) {
		rawWorkspaces = [{ error: String(error?.message ?? error) }];
	}
	const trashWorkspace = workspaces.find((item) => isSamePath(item.path, trashPath)) ?? null;
	const others = new Set();
	for (const workspace of workspaces) {
		if (isSamePath(workspace.path, trashPath)) continue;
		for (const id of workspace.sessionIds ?? []) others.add(id);
	}
	const items = [];
	try {
		for (const entry of await scanTrashed(ctx)) {
			const id = entry.meta.sessionId;
			const header = await readHeaderFromDir(entry.dir).catch(() => undefined);
			items.push({
				sessionId: id,
				dir: entry.dir,
				headerCwd: typeof header?.cwd === "string" ? header.cwd : null,
				locatedInTrashDir: header !== undefined && isSamePath(header.cwd, trashPath),
				inTrashWorkspace: trashWorkspace !== null && (trashWorkspace.sessionIds ?? []).includes(id),
				inOtherWorkspaces: others.has(id),
				live: isSessionLive(ctx, id),
				originalCwd: entry.meta.originalCwd,
				originalDir: entry.meta.originalDir,
			});
		}
	} catch (error) {
		items.push({ error: String(error?.message ?? error) });
	}
	return {
		ok: true,
		trashPath,
		trashWorkspace,
		workspaces,
		rawWorkspaces,
		items,
		lifecycle: purgeLifecycle().diagnostics(),
		pendingPurgeIds: [...pendingPurgeTargets.keys()],
		// 宿主自己的会话清单里有没有「磁盘上已经没有」的幽灵（有的话侧栏无论如何刷新都会画出来）
		hostStore: await collectHostStoreDiag(ctx),
		notes: [...diagNotes],
	};
}

/** 落成插件目录里的 diag.json：出问题时直接读文件，不用让用户复制接口返回。 */
let lastDiagWriteAt = 0;
async function writeDiagFile(ctx, logger, trigger) {
	// 启动引导、打开侧栏、每次快照都会触发；10 秒内合并成一次，别让轮询天天重写。
	const now = Date.now();
	if (now - lastDiagWriteAt < 10_000) return;
	lastDiagWriteAt = now;
	try {
		const snapshot = await collectDiag(ctx);
		const file = diagFilePath();
		await mkdir(dirname(file), { recursive: true }).catch(() => {});
		await writeFile(file, `${JSON.stringify({ at: new Date().toISOString(), trigger, ...snapshot }, null, 2)}\n`, "utf8");
	} catch (error) {
		logger.warn(`write diag.json failed: ${error.message}`);
	}
}

/**
 * 把一条已回收的会话搬进回收站工作区。
 *
 * 全有或全无：先搬文件，再挂工作区；挂不上就**把文件搬回去**，让它留在原工作区（置灰）。
 * 绝不能留下「文件搬走了、却没挂到任何工作区」的半成品——那会变成「未分组」里的孤儿。
 * 挂不上的原因是宿主只在启动时重建会话头索引，重启后由引导补搬。
 */
async function relocateIntoTrash(ctx, entry, ws, logger) {
	const sessionId = entry.meta.sessionId;
	const alreadyThere = await isInsideTrashWorkspace(entry.dir, ws.path);
	let dir = entry.dir;
	let movedNow = false;
	if (!alreadyThere) {
		const plan = (from, root) => ({ cwd: ws.path, dir: join(root, projectKey(ws.path), basename(from)), operation: "trash" });
		const result = await relocateSession(ctx, sessionId, plan, logger);
		if (!result.ok) return result;
		dir = result.dirs[0] ?? entry.dir;
		movedNow = true;
	}
	// 先走公开接口；挂不上就绕过校验直接写账本（否则只能等重启）。
	let attached = await attachToWorkspace(ctx, ws.id, sessionId, logger);
	let forced = false;
	if (!attached) {
		const force = await forceWorkspaceMembership(ctx, sessionId, ws.id, logger);
		if (force.ok === true) {
			attached = true;
			forced = true;
			note(`trash ${sessionId}: 直接写账本挂进回收站（refreshed=${force.refreshed}）`);
		}
	}
	if (!attached) {
		if (movedNow) {
			const revert = planBackToOriginal(ctx, entry.meta);
			const back = await relocateSession(ctx, sessionId, revert, logger);
			if (!back.ok) {
				logger.warn(`trash ${sessionId}: 挂不上也搬不回去（${back.message}）`);
			} else {
				// 搬回去之后必须挂回原工作区，否则它会掉进「未分组」——那是最糟的状态。
				await attachBackToOriginalWorkspace(ctx, entry.meta, logger);
			}
		}
		return {
			ok: false,
			code: "attach-failed",
			message: "宿主还没认到它的新位置，下次启动 DSH 时会自动搬进回收站",
		};
	}
	// 挂上之后再摘旧工作区：反了就摘成孤儿。
	await detachFromOtherWorkspaces(ctx, sessionId, ws.id, logger);
	await reindexSession(ctx, dir, logger);
	forgetDeferredWorkspace(sessionId);
	return { ok: true, attached: true, forced, moved: movedNow };
}

/** 搬回原处（不能挂上回收站时用来回滚）。 */
function planBackToOriginal(ctx, meta) {
	const originalCwd = typeof meta.originalCwd === "string" ? meta.originalCwd : "";
	const originalDir = validatedOriginalDir(ctx, meta);
	return (from, root) => ({
		cwd: originalCwd,
		dir: originalDir !== undefined ? originalDir : join(root, projectKey(originalCwd), basename(from)),
	});
}

function workspaceHasSession(workspace, sessionId) {
	return Array.isArray(workspace?.sessionIds) && workspace.sessionIds.includes(sessionId);
}

/** 给恢复结果附上明确目的地；即使工作区暂时不可用，也返回侧车里记录的路径。 */
function originalWorkspaceDestination(ctx, meta) {
	let target;
	try {
		const list = ctx.get?.("workspaceRegistry")?.list?.() ?? [];
		if (typeof meta.workspaceId === "string") target = list.find((item) => item.id === meta.workspaceId);
		if (target === undefined && typeof meta.workspacePath === "string" && meta.workspacePath !== "") {
			target = list.find((item) => isSamePath(item?.path, meta.workspacePath));
		}
		if (target === undefined && typeof meta.originalCwd === "string" && meta.originalCwd !== "") {
			target = list.find((item) => isSamePath(item?.path, meta.originalCwd));
		}
	} catch {
		/* 用侧车内的目的地兜底 */
	}
	return {
		workspaceId: target?.id ?? meta.workspaceId,
		workspacePath: target?.path ?? meta.workspacePath ?? meta.originalCwd,
		workspaceTitle: target?.title ?? meta.workspacePath ?? meta.originalCwd,
	};
}

/** 恢复时挂回原来的工作区；原工作区没了就按记录的路径重建（目录还在的前提下）。 */
async function attachBackToOriginalWorkspace(ctx, meta, logger) {
	const registry = ctx.get?.("workspaceRegistry");
	if (registry === undefined || registry === null || typeof registry.list !== "function") return { attached: false };
	try {
		// 回收时已经取消归档；这里再做一次幂等兜底，避免旧条目或宿主状态回写把恢复项藏进归档。
		if (typeof registry.unarchiveSession === "function") await registry.unarchiveSession(meta.sessionId);
	} catch (error) {
		logger.warn(`restore ${meta.sessionId}: unarchive failed (${error.message})`);
	}
	const list = () => {
		try {
			return registry.list();
		} catch {
			return [];
		}
	};
	let target;
	if (typeof meta.workspaceId === "string") target = list().find((item) => item.id === meta.workspaceId);
	if (target === undefined && typeof meta.workspacePath === "string" && meta.workspacePath !== "") {
		target = list().find((item) => isSamePath(item?.path, meta.workspacePath));
		if (target === undefined && typeof registry.create === "function" && (await isDirectory(meta.workspacePath))) {
			try {
				await registry.create(meta.workspacePath, basename(meta.workspacePath) || "工作区");
			} catch (error) {
				logger.warn(`restore: recreate workspace failed (${error.message})`);
			}
			for (let attempt = 0; attempt < 10; attempt += 1) {
				target = list().find((item) => isSamePath(item?.path, meta.workspacePath));
				if (target !== undefined) break;
				await sleep(100);
			}
		}
	}
	// 老版本的侧车没有 workspaceId/workspacePath：用原始 cwd 反查所属工作区。
	if (target === undefined && typeof meta.originalCwd === "string" && meta.originalCwd !== "") {
		target = list().find((item) => isSamePath(item?.path, meta.originalCwd));
	}
	if (target === undefined || typeof target.attachSession !== "function") return { attached: false, reason: "no-workspace" };
	let attachError;
	try {
		await target.attachSession(meta.sessionId);
		// attachSession 可能正常返回、却被旧位置索引静默修剪；只有实体里真的出现才算挂上。
		if (workspaceHasSession(target, meta.sessionId)) {
			return { attached: true, workspaceId: target.id, workspacePath: target.path, workspaceTitle: target.title };
		}
		attachError = "attachSession 返回后，原工作区的可见列表里仍没有这个会话";
		logger.warn(`restore: ${attachError} (${meta.sessionId})`);
	} catch (error) {
		attachError = error.message;
		logger.warn(`restore: attach failed (${error.message})`);
	}
	// 公开接口被旧索引挡住或静默忽略时，直接写账本兜底，并再次回读实体。
	const force = await forceWorkspaceMembership(ctx, meta.sessionId, target.id, logger);
	if (force.ok === true && workspaceHasSession(target, meta.sessionId)) {
		return { attached: true, workspaceId: target.id, workspacePath: target.path, workspaceTitle: target.title, forced: true };
	}
	return {
		attached: false,
		workspaceId: target.id,
		workspacePath: target.path,
		workspaceTitle: target.title,
		reason: force.ok === true ? "原工作区还未显示这个会话，已保留回收站记录供重试" : (force.reason ?? attachError),
	};
}

/** 等宿主放开的条目（还开着的会话搬不动，也不能硬搬）。 */
const pendingWork = new Set();
/** 恢复收尾的重试状态只保留在本进程；暂停后由手动重试或下次启动复位。 */
const pendingRestoreRetries = new Map();
const RESTORE_RETRY_DELAYS_MS = [0, 30_000, 120_000, 600_000, 1_800_000];

/**
 * 回收一个会话（连带子孙）：
 *   1. 先写 `.trash.json` 侧车 —— 元数据、原始位置、到期时间都在里面；
 *   2. 再把它搬进「回收站」工作区 —— 侧栏里就是一个文件夹，原工作区不再有它。
 * 会话还挂在宿主内存里时先不搬（搬走会让它写丢），只记账，等宿主放开后由后台补搬。
 */
async function trashSessionUnlocked(ctx, sessionId, logger, { title, withChildren = true, plannedChildren } = {}) {
	let children = Array.isArray(plannedChildren) ? plannedChildren : [];
	if (withChildren && !Array.isArray(plannedChildren)) {
		try {
			children = await descendantIds(ctx, sessionId, logger);
		} catch (error) {
			return descendantsUnavailable(error);
		}
	}
	const ids = [sessionId, ...children];
	const trashed = [];
	const plans = [];
	let alreadyInTrash = false;

	// 第一阶段只读并收集计划，不写侧车、不改归属。父子会话一起预检，避免中途才发现备份不可用。
	for (const id of ids) {
		const located = await locateSession(ctx, id);
		const ambiguous = sessionAmbiguity(located);
		if (ambiguous !== null) return ambiguous;
		if (located.dirs.length === 0) {
			if (id === sessionId) return { ok: false, code: "not-found", message: "磁盘上找不到这个对话的数据" };
			continue;
		}
		const previous = await sessionNeighbors(ctx, id);
		if (previous.error !== undefined) return descendantsUnavailable(previous.error);
		const slot = findWorkspaceSlot(ctx, id);
		for (const dir of located.dirs) {
			const sidecar = await readTrashSidecar(dir);
			if (isTrashSidecarValid(sidecar, basename(dir))) {
				if (sidecar.restoreRequested === true) {
					if (id === sessionId) alreadyInTrash = true;
					continue;
				}
				// “already” 也纳入后续搬移和登记回读，修复活动会话只写了侧车却从未进回收站的状态。
				plans.push({ id, dir, previous, slot, originalCwd: sidecar.originalCwd, existingMeta: sidecar });
				continue;
			}
			const header = await readHeaderFromDir(dir).catch(() => undefined);
			const originalCwd = typeof header?.cwd === "string" ? header.cwd : "";
			if (originalCwd === "") {
				logger.warn(`trash ${id}: 读不到会话头里的 cwd，停止操作 ${dir}`);
				return { ok: false, code: "read-failed", message: `无法读取 ${id} 的会话头，未做任何修改` };
			}
			if (isSamePath(await canonicalPath(originalCwd), await canonicalPath(trashWorkspacePath()))) {
				if (id === sessionId) {
					return { ok: false, code: "in-trash-workspace", message: "这个对话就在回收站里，要清掉它请用「永久删除」" };
				}
				continue;
			}
			plans.push({ id, dir, previous, slot, originalCwd });
		}
	}

	if (plans.length === 0) {
		if (alreadyInTrash) return { ok: true, sessionId, already: true, children: [], trashed: [] };
		return { ok: false, code: "read-failed", message: "没有可安全回收的会话目录，未写入回收站记录" };
	}

	// 所有目标都取得可靠备份，或符合用户显式设置的超限跳过策略后，才允许进入写入阶段。
	const backupPolicySkips = [];
	for (const plan of plans) {
		const backup = await backupSessionDir(
			plan.dir,
			{
				sessionId: plan.id,
				title: plan.id === sessionId && typeof title === "string" ? title : "",
				workspaceId: plan.slot.workspaceId,
				workspacePath: plan.slot.workspacePath,
			},
			"trash",
			logger,
			ctx,
		);
		if (isSessionBackupLimitSkip(backup)) backupPolicySkips.push({ sessionId: plan.id, bytes: backup.bytes, maxBytes: backup.maxBytes, message: backup.skipped });
		if (!isAllowedOperationBackup(backup)) return operationBackupFailure("移入回收站", plan.id, backup);
	}

	// 第二阶段只写本次新侧车；若某一条写失败，尽力撤掉本次已写的其它新侧车，不搬文件、不改归属。
	const written = [];
	for (const plan of plans) {
		if (plan.existingMeta !== undefined) {
			plan.meta = plan.existingMeta;
			if (!trashed.includes(plan.id)) trashed.push(plan.id);
			continue;
		}
		const now = Date.now();
		plan.meta = {
			version: 2,
			sessionId: plan.id,
			title: plan.id === sessionId ? (typeof title === "string" ? title : "") : "",
			deletedAt: now,
			expireAt: now + TRASH_RETENTION_MS,
			originalCwd: plan.originalCwd,
			originalDir: plan.dir,
			workspaceId: plan.slot.workspaceId,
			workspacePath: plan.slot.workspacePath,
			workspaceIndex: plan.slot.workspaceIndex,
			anchorId: plan.slot.anchorId,
			parentId: plan.previous.parentId,
			childIds: plan.id === sessionId ? children : [],
		};
		const ok = await writeTrashSidecar(plan.dir, plan.meta);
		if (!ok) {
			for (const dir of written) await unlink(join(dir, TRASH_SIDECAR)).catch(() => {});
			return { ok: false, code: "sidecar-failed", message: "写回收站记录失败，已保留备份并取消本次后续操作" };
		}
		written.push(plan.dir);
		if (!trashed.includes(plan.id)) trashed.push(plan.id);
	}

	if (trashed.length === 0) {
		return { ok: true, sessionId, already: true, children: [], trashed: [] };
	}

	// 归档会话进回收站必须先取消归档：否则它还躺在注册表的归档集里，
	// 回收站工作区里看不到它（看起来像「回收站把会话弄丢了」）。主会话与子孙一起处理。
	const registryForUnarchive = ctx.get?.("workspaceRegistry");
	for (const id of trashed) {
		try {
			if (typeof registryForUnarchive?.unarchiveSession === "function") await registryForUnarchive.unarchiveSession(id);
		} catch (error) {
			logger.warn(`trash ${id}: unarchive failed (${error.message})`);
		}
	}

	// 侧车写好之后才搬：搬失败这条会话仍在原处（会被置灰），等宿主放开或下次启动再补。
	const ws = await ensureTrashWorkspace(ctx, logger);
	let moved = 0;
	let attached = 0;
	let moveError;
	const pending = [];
	const liveTrashed = [];
	if (ws.ok) {
		// 刚写好的计划就是权威条目，直接复用；/trash 不再为同一请求做第二遍全量扫描。
		const entries = plans.map((plan) => ({ dir: plan.dir, meta: plan.meta }));
		for (const id of trashed) {
			const entry = entries.find((item) => item.meta.sessionId === id);
			if (entry === undefined) {
				moveError = moveError ?? "找不到刚写下的回收站记录";
				pending.push(id);
				continue;
			}
			if (isSessionLive(ctx, id)) {
				// 开着的会话不能搬目录（宿主攥着旧路径，搬完会写丢）。
				// 但账本可以立刻改：让它当场离开原工作区、当场出现在回收站，
				// 文件等它被释放（或下次启动）后再搬。位置索引同步指过去，账本才不会自相矛盾。
				const force = await forceWorkspaceMembership(ctx, id, ws.id, logger);
				if (force.ok === true) {
					rememberDeferredWorkspace(id, ws.path);
					await detachFromOtherWorkspaces(ctx, id, ws.id, logger);
					liveTrashed.push(id);
					note(`trash ${id}: 会话开着，已先改账本（文件待搬）`);
				} else {
					moveError = moveError ?? `会话开着且无法改账本：${force.reason}`;
				}
				pending.push(id);
				continue;
			}
			const result = await relocateIntoTrash(ctx, entry, ws, logger);
			if (result.ok === true) {
				moved += 1;
				if (result.attached === true) attached += 1;
				else pending.push(id);
			} else {
				pending.push(id);
				moveError = moveError ?? result.message;
			}
		}
	} else {
		moveError = ws.reason;
		pending.push(...trashed);
	}
	for (const id of pending) pendingWork.add(id);

	logger.info(`trashed ${sessionId} (+${trashed.length - 1}); moved=${moved} attached=${attached} live=${liveTrashed.length} pending=${pending.length}`);
	return {
		ok: true,
		sessionId,
		children: trashed.filter((id) => id !== sessionId),
		trashed,
		moved,
		attached,
		liveTrashed,
		pending,
		moveError,
		backupPolicySkips,
		trashPath: ws.ok ? ws.path : undefined,
	};
}

/**
 * 从回收站恢复：把会话搬回原来的目录与 cwd，再删掉侧车。
 * 搬不回去就保持回收站状态——宁可没恢复，也不能留下一个搬了一半的会话。
 */
async function restoreSessionUnlocked(ctx, sessionId, logger, { withChildren = true, planned } = {}) {
	const all = planned?.all ?? await scanTrashed(ctx);
	const first = all.find((item) => item.meta.sessionId === sessionId);
	if (first === undefined) return { ok: false, code: "not-in-trash", message: "回收站里没有这个对话" };

	let targets;
	if (planned?.targets !== undefined) targets = planned.targets;
	else {
		const selected = await trashedOperationTargets(ctx, all, first, withChildren);
		if (selected.error !== undefined) return selected.error;
		targets = selected.targets;
	}

	const restored = [];
	const pending = [];
	const pendingLive = [];
	const pendingAttach = [];
	const failures = [];
	const backupPolicySkips = [];
	for (const entry of targets) {
		const meta = { ...entry.meta, restoreRequested: true };
		const originalCwd = typeof meta.originalCwd === "string" ? meta.originalCwd : "";
		let originalDir;
		try {
			if (originalCwd === "") throw new Error("回收站记录里没有原始路径");
			originalDir = validatedOriginalDir(ctx, meta);
			// 用户点击恢复后、备份和任何搬动之前先持久化意图；到期清扫与回收抢跑都必须避开。
			if (!(await writeTrashSidecar(entry.dir, meta))) throw new Error("无法持久写入恢复状态，未移动任何文件");
			entry.meta = meta;
		} catch (error) {
			failures.push({ sessionId: meta.sessionId, message: error.message });
			continue;
		}
		const header = await readHeaderFromDir(entry.dir).catch(() => undefined);
		const physicalAtOriginal = originalDir !== undefined ? isSamePath(entry.dir, originalDir) : sessionDirectoryMatchesCwd(ctx, entry.dir, originalCwd);
		const needsRelocate = !physicalAtOriginal || !isSamePath(header?.cwd, originalCwd);
		let workingDir = entry.dir;
		if (needsRelocate) {
			const backup = await backupSessionDir(entry.dir, meta, "restore", logger, ctx);
			if (isSessionBackupLimitSkip(backup)) backupPolicySkips.push({ sessionId: meta.sessionId, bytes: backup.bytes, maxBytes: backup.maxBytes, message: backup.skipped });
			if (!isAllowedOperationBackup(backup)) {
				const failure = operationBackupFailure("恢复", meta.sessionId, backup);
				failures.push(failure);
				logger.warn(`restore ${meta.sessionId}: backup-failed; ${failure.message}`);
				note(`restore ${meta.sessionId}: backup-failed，恢复状态已保留`);
				continue;
			}
			if (isSessionLive(ctx, meta.sessionId)) {
				const closed = await closeSessionForPurge(ctx, meta.sessionId, logger);
				if (!closed.ok) {
					const message = `恢复前自动关闭失败：${closed.message}；恢复状态已保留，未移动文件`;
					failures.push({ sessionId: meta.sessionId, code: closed.code ?? "close-failed", message });
					logger.warn(`restore ${meta.sessionId}: ${message}`);
					continue;
				}
				logger.info(`restore ${meta.sessionId}: active session closed (${closed.method})`);
			}
			const plan = (from, root) => ({
				cwd: originalCwd,
				dir: originalDir !== undefined ? originalDir : join(root, projectKey(originalCwd), basename(from)),
				workspacePath: meta.workspacePath,
				operation: "restore",
				trashMeta: meta,
			});
			const result = await relocateSession(ctx, meta.sessionId, plan, logger);
			if (!result.ok) {
				failures.push({ sessionId: meta.sessionId, message: result.message });
				continue;
			}
			workingDir = result.dirs[0] ?? entry.dir;
		}
		const back = await attachBackToOriginalWorkspace(ctx, meta, logger);
		if (back.attached !== true) {
			// 无论是否刚搬过，都按持久恢复待办处理；物理已回原处时下次只补登记和退休侧车。
			await writeTrashSidecar(workingDir, { ...meta, restoreRequested: true });
			pending.push(meta.sessionId);
			pendingAttach.push(meta.sessionId);
			continue;
		}
		// 摘掉回收站工作区（已挂回原工作区，保留那一个）。
		await detachFromOtherWorkspaces(ctx, meta.sessionId, back.workspaceId, logger);
		forgetDeferredWorkspace(meta.sessionId);
		const retirement = await retireTrashSidecar(workingDir, meta.sessionId, logger);
		if (!retirement.ok) {
			// 文件已经回去，绝不能把它再当普通回收条目。有限次后台只补挂接与退休侧车；
			// 即使写标记也失败，/purge 的“会话头必须在回收站”防线仍会阻止误删。
			await writeTrashSidecar(workingDir, { ...meta, restoreRequested: true, restoreCleanupPending: true });
			pending.push(meta.sessionId);
			continue;
		}
		await reindexSession(ctx, workingDir, logger);
		const workspaceOrder = await placeSessionFirstInWorkspaceById(ctx, back.workspaceId, meta.sessionId, logger);
		if (workspaceOrder.ok !== true) {
			logger.warn(`restore ${meta.sessionId}: 工作区账本前插失败：${workspaceOrder.reason}`);
		}
		restored.push(meta.sessionId);
		logger.info(`restored ${meta.sessionId} -> ${originalCwd}`);
		pendingWork.delete(meta.sessionId);
	}
	for (const id of pending) pendingWork.add(id);
	const destination = originalWorkspaceDestination(ctx, first.meta);

	const details = {
		sessionId,
		children: restored.filter((id) => id !== sessionId),
		restored,
		pending,
		pendingLive,
		pendingAttach,
		failures,
		backupPolicySkips,
		needsRestart: pending.length > 0,
		...destination,
	};
	if (restored.length === 0 && pending.length === 0) {
		return {
			...details,
			ok: false,
			code: "restore-failed",
			message: failures[0]?.message ?? "恢复失败",
		};
	}
	if (failures.length > 0) {
		const reasons = failures.map((item) => `${item.sessionId}：${item.message}`).join("；");
		return {
			...details,
			ok: false,
			code: "restore-partial",
			message: `部分恢复：已恢复 ${restored.length} 个，等待完成 ${pending.length} 个，失败 ${failures.length} 个。${reasons}`,
		};
	}
	return { ok: true, ...details };
}

/**
 * 后台补搬 / 补恢复：只处理等宿主放开的那几条，没有待办就直接返回（不全盘扫描）。
 */
async function drainPendingWorkUnlocked(ctx, logger, { now = () => Date.now() } = {}) {
	if (pendingWork.size === 0) return 0;
	const nowMs = now();
	const eligible = [...pendingWork].some((id) => {
		const retry = pendingRestoreRetries.get(id);
		return retry?.paused !== true && nowMs >= (retry?.nextAt ?? 0);
	});
	if (!eligible) return 0;
	let entries;
	try {
		entries = await scanTrashed(ctx);
	} catch (error) {
		logger.warn(`pending scan failed: ${error.message}`);
		return 0;
	}
	const ws = await ensureTrashWorkspace(ctx, logger);
	let done = 0;
	for (const id of [...pendingWork]) {
		const entry = entries.find((item) => item.meta.sessionId === id);
		if (entry === undefined) {
			pendingWork.delete(id);
			pendingRestoreRetries.delete(id);
			continue;
		}
		if (entry.meta.restoreRequested === true) {
			const previousRetry = pendingRestoreRetries.get(id);
			if (previousRetry?.paused === true || now() < (previousRetry?.nextAt ?? 0)) continue;
			// 自动恢复与手动恢复共用同一套家庭锁，但自动路径绝不清空自己的重试计数。
			let result;
			try {
				result = await restoreSession(ctx, id, logger, { withChildren: false, automatic: true });
			} catch (error) {
				result = { ok: false, message: error.message };
			}
			if (!pendingWork.has(id)) {
				pendingRestoreRetries.delete(id);
				done += 1;
				continue;
			}
			const attempts = (previousRetry?.attempts ?? 0) + 1;
			const paused = attempts >= RESTORE_RETRY_DELAYS_MS.length;
			pendingRestoreRetries.set(id, {
				attempts,
				paused,
				nextAt: paused ? Number.POSITIVE_INFINITY : now() + RESTORE_RETRY_DELAYS_MS[attempts],
				lastError: result?.message ?? "恢复收尾仍未完成",
			});
			if (paused) {
				logger.warn(`restore ${id}: 自动重试 ${attempts} 次仍未完成，已暂停；请手动重试或重启后再试`);
				note(`恢复收尾已暂停自动重试：${id}；原会话文件保留，可手动重试`);
			}
			continue;
		}
		const previousRetry = pendingRestoreRetries.get(id);
		if (previousRetry?.paused === true || now() < (previousRetry?.nextAt ?? 0)) continue;
		const result = !ws.ok
			? { ok: false, code: "trash-unavailable", message: ws.reason ?? "回收站工作区尚未就绪" }
			: await serializeSessionWrites([id], async () => {
				// 排队时可能已被手动恢复或移动；锁内重新定位、读侧车和存活状态。
				const fresh = (await scanTrashed(ctx)).filter((item) => item.meta.sessionId === id);
				if (fresh.length === 0) return { ok: true, alreadyGone: true };
				if (fresh.length !== 1) return { ok: false, code: "session-ambiguous", message: "回收站中找到多个同 ID 会话，未补搬" };
				if (fresh[0].meta.restoreRequested === true) return { ok: false, code: "restore-pending", message: "会话正在等待恢复收尾" };
				if (isSessionLive(ctx, id)) return { ok: false, code: "live", message: "会话仍在宿主内存中" };
				return await relocateIntoTrash(ctx, fresh[0], ws, logger);
			});
		if (result.ok) {
			pendingWork.delete(id);
			pendingRestoreRetries.delete(id);
			done += 1;
			continue;
		}
		const attempts = (previousRetry?.attempts ?? 0) + 1;
		const paused = attempts >= RESTORE_RETRY_DELAYS_MS.length;
		pendingRestoreRetries.set(id, {
			attempts,
			paused,
			nextAt: paused ? Number.POSITIVE_INFINITY : now() + RESTORE_RETRY_DELAYS_MS[attempts],
			lastError: result?.message ?? "回收站补搬仍未完成",
		});
		if (paused) {
			logger.warn(`trash ${id}: 自动补搬 ${attempts} 次仍未完成，已暂停；请手动重试或重启后再试（${result?.message ?? "未知原因"}）`);
			note(`回收站补搬已暂停自动重试：${id}；原会话与侧车保留，可手动重试`);
		}
	}
	if (done > 0) logger.info(`completed ${done} pending trash/restore item(s)`);
	return done;
}

let pendingDrainPromise = null;
function drainPendingWork(ctx, logger, options = {}) {
	if (pendingDrainPromise !== null) return pendingDrainPromise;
	const current = drainPendingWorkUnlocked(ctx, logger, options);
	pendingDrainPromise = current;
	const clear = () => {
		if (pendingDrainPromise === current) pendingDrainPromise = null;
	};
	current.then(clear, clear);
	return current;
}

let pendingTicker = null;

function startPendingTicker(ctx, logger) {
	if (pendingTicker !== null) return;
	const timer = setInterval(() => {
		void drainPendingWork(ctx, logger).catch((error) => logger.warn(`pending trash work failed: ${error.message}`));
	}, 10_000);
	timer.unref?.();
	pendingTicker = timer;
	// 到期清扫只在启动时跑一次（用户明确要求，2026-12-03）：不开周期清扫。
	// startPendingTicker 只管「登记了但还没搬完」的补搬，不管到期。
	try {
		ctx.effect?.(() => () => {
			clearInterval(timer);
			pendingTicker = null;
		});
	} catch {
		/* 宿主没有 effect 也无所谓：定时器已 unref */
	}
}

/**
 * 把已经在回收站目录里、却还没挂到回收站工作区名下的会话补挂上。
 * 运行期搬过去时登记表可能因为缓存的会话头对不上而 attach 失败，重启后缓存从磁盘重建，这时一定挂得上。
 */
async function adoptOrphanedTrash(ctx, ws, logger) {
	const registry = ctx.get?.("workspaceRegistry");
	if (registry === undefined || registry === null || typeof registry.list !== "function") return 0;
	let entity;
	try {
		entity = registry.list().find((item) => item.id === ws.id);
	} catch {
		return 0;
	}
	if (entity === undefined) return 0;
	let adopted = 0;
	for (const entry of await scanTrashed(ctx)) {
		if (!(await isInsideTrashWorkspace(entry.dir, ws.path))) continue;
		const sessionId = entry.meta.sessionId;
		if (!workspaceHasSession(entity, sessionId)) {
			// 先挂上再摘别人：反了就会摘成孤儿。公开接口静默 no-op 时走已有的账本兜底。
			let attached = await attachToWorkspace(ctx, ws.id, sessionId, logger);
			if (!attached) {
				const force = await forceWorkspaceMembership(ctx, sessionId, ws.id, logger);
				attached = force.ok === true && workspaceHasSession(entity, sessionId);
				if (attached) note(`trash ${sessionId}: 公开挂接无效，已直接登记并确认回收站名单可见`);
			}
			if (!attached) {
				note(`trash ${sessionId}: 回收站补挂尚未确认，保留现场并等待下次启动重试`);
				continue;
			}
			adopted += 1;
		}
		await detachFromOtherWorkspaces(ctx, sessionId, ws.id, logger);
	}
	if (adopted > 0) logger.info(`re-adopted ${adopted} trashed session(s) into the recycle bin`);
	return adopted;
}

/**
 * 修正已经搬进回收站、但投影缓存里 cwd 还是旧值的条目——否则侧栏那几行会显示「未命名」。
 * 用会话头里的真实 cwd 去对齐（缓存校验比的就是它）。
 */
async function healProjectionCache(ctx, ws, logger) {
	let healed = 0;
	for (const entry of await scanTrashed(ctx)) {
		if (!(await isInsideTrashWorkspace(entry.dir, ws.path))) continue;
		const header = await readHeaderFromDir(entry.dir).catch(() => undefined);
		if (typeof header?.cwd !== "string") continue;
		if (await patchProjectionCacheCwd(entry.meta.sessionId, header.cwd, logger)) healed += 1;
	}
	if (healed > 0) {
		note(`bootstrap: 修正 ${healed} 条投影缓存的 cwd（标题恢复）`);
		logger.info(`healed ${healed} projection cache entr${healed === 1 ? "y" : "ies"}`);
	}
	return healed;
}

/**
 * 兑现「待移动」：文件已经在目标目录里的，把它挂到目标工作区、摘掉旧工作区、删标记。
 * 这一步能成，是因为登记表启动时读到的已经是目标路径。
 */
async function completePendingMoves(ctx, logger) {
	const registry = ctx.get?.("workspaceRegistry");
	if (registry === undefined || registry === null || typeof registry.list !== "function") return 0;
	let list;
	try {
		list = registry.list();
	} catch {
		return 0;
	}
	let done = 0;
	for (const entry of await scanMoveMarked(ctx)) {
		const sessionId = entry.meta.sessionId;
		const completed = await serializeSessionWrites([sessionId], async () => {
			const fresh = (await scanMoveMarked(ctx)).filter((item) => item.meta.sessionId === sessionId);
			if (fresh.length === 0) return true;
			if (fresh.length !== 1) return false;
			const current = fresh[0];
			const header = await readHeaderFromDir(current.dir).catch(() => undefined);
			if (typeof header?.cwd !== "string" || !isSamePath(header.cwd, current.meta.workspacePath)) return false;
			const target = list.find((item) => item.id === current.meta.workspaceId) ?? list.find((item) => isSamePath(item?.path, current.meta.workspacePath));
			if (target === undefined) {
				logger.warn(`pending move ${sessionId}: 目标工作区已不存在，保留标记`);
				return false;
			}
			await reindexSession(ctx, current.dir, logger);
			let attached = await attachToWorkspace(ctx, target.id, sessionId, logger);
			if (!attached) {
				const force = await forceWorkspaceMembership(ctx, sessionId, target.id, logger);
				attached = force.ok === true && workspaceHasSession(target, sessionId);
			}
			if (!attached) {
				logger.warn(`pending move ${sessionId}: 公开挂接及能力检测后的兜底均未确认目标名单，保留移动标记`);
				return false;
			}
			await detachFromOtherWorkspaces(ctx, sessionId, target.id, logger);
			const removed = await removeMoveMarker(current.dir);
			if (!removed) logger.warn(`pending move ${sessionId}: 移动标记删除失败，保留到下次启动幂等收尾`);
			return removed;
		});
		if (completed) done += 1;
	}
	if (done > 0) {
		note(`bootstrap: 兑现 ${done} 条待移动会话`);
		logger.info(`completed ${done} pending move(s)`);
	}
	return done;
}

/**
 * 兜底修复：「有回收站标记、却不在任何工作区」的会话——侧栏会把它塞进「未分组」。
 * 先挂回原工作区并确认唯一归属，再退休侧车；任一步失败都保留明确恢复意图，不能假装完成。
 */
async function repairOrphanedTrash(ctx, ws, logger, hooks = {}) {
	const registry = ctx.get?.("workspaceRegistry");
	if (registry === undefined || registry === null || typeof registry.list !== "function") return 0;
	const accounted = new Set();
	try {
		for (const workspace of registry.list()) {
			for (const id of workspace.sessionIds ?? []) accounted.add(id);
		}
	} catch {
		return 0;
	}
	const retire = hooks.retireTrashSidecar ?? retireTrashSidecar;
	let repaired = 0;
	for (const entry of await scanTrashed(ctx)) {
		const id = entry.meta.sessionId;
		if (accounted.has(id)) continue;
		if (await isInsideTrashWorkspace(entry.dir, ws.path)) continue;
		const back = await attachBackToOriginalWorkspace(ctx, entry.meta, logger);
		if (back.attached !== true) continue;
		await detachFromOtherWorkspaces(ctx, id, back.workspaceId, logger);
		let unique = false;
		try {
			const memberships = registry.list().filter((workspace) => workspaceHasSession(workspace, id));
			unique = memberships.length === 1 && memberships[0].id === back.workspaceId;
		} catch (error) {
			logger.warn(`orphan repair ${id}: 无法回读工作区归属（${error.message}）`);
		}
		if (!unique) {
			const marked = await writeTrashSidecar(entry.dir, { ...entry.meta, restoreRequested: true, restoreCleanupPending: true });
			pendingWork.add(id);
			logger.warn(`orphan repair ${id}: 唯一归属尚未确认，${marked ? "已保留恢复收尾标记" : "收尾标记写入失败"}，等待重试`);
			continue;
		}
		const retirement = await retire(entry.dir, id, logger);
		if (retirement.ok !== true) {
			const marked = await writeTrashSidecar(entry.dir, { ...entry.meta, restoreRequested: true, restoreCleanupPending: true });
			pendingWork.add(id);
			logger.warn(`orphan repair ${id}: 回收侧车退休失败（${retirement.message ?? "未知原因"}），${marked ? "已登记收尾" : "且收尾标记写入失败"}`);
			continue;
		}
		await patchProjectionCacheCwd(id, back.workspacePath, logger);
		await reindexSession(ctx, entry.dir, logger);
		pendingWork.delete(id);
		accounted.add(id);
		repaired += 1;
	}
	if (repaired > 0) {
		note(`bootstrap: 把 ${repaired} 条孤儿回收站会话挂回原工作区并完成收尾`);
		logger.info(`repaired ${repaired} orphaned trash session(s) back to their workspace`);
	}
	return repaired;
}

/**
 * 把「误建在回收站里的真实对话」搬回一个正常的工作区。
 *
 * DSH 挑新会话目标是「当前会话所属的工作区」，而回收站是真工作区：
 * 在回收站里看过对话之后点「新会话」，就会在回收站工作区里建出一个真正的会话
 * （没有 `.trash.json`，不是回收站条目，也不该留在这里）。
 * 客户端守卫能拦住新建，但升级前/守卫装不上时已经建出来的那些要在这里兜底。
 *
 * 目标工作区：登记表的默认工作区；取不到就取第一个不是回收站的。
 */
async function healStraysInTrash(ctx, ws, logger) {
	const registry = ctx.get?.("workspaceRegistry");
	if (registry === undefined || registry === null || typeof registry.list !== "function") return { skipped: "no-registry" };
	let list;
	try {
		list = registry.list();
	} catch (error) {
		return { skipped: `list-failed: ${error.message}` };
	}
	if (!Array.isArray(list)) return { skipped: "not-array" };
	let defaultId;
	try {
		defaultId = registry.defaultWorkspaceId ?? registry.global?.defaultWorkspaceId;
	} catch {
		defaultId = undefined;
	}
	let target;
	if (typeof defaultId === "string") target = list.find((item) => item.id === defaultId && !isSamePath(item?.path, ws.path));
	if (target === undefined) target = list.find((item) => !isSamePath(item?.path, ws.path));
	if (target === undefined || typeof target.path !== "string" || target.path === "") return { skipped: "no-target" };

	const strays = [];
	for (const candidate of candidateRoots(ctx)) {
		const projectDir = join(candidate.root, projectKey(ws.path));
		let entries;
		try {
			entries = await readdir(projectDir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (entry.isDirectory() !== true) continue;
			const dir = join(projectDir, entry.name);
			if ((await readTrashSidecar(dir)) !== undefined) continue; // 真回收站条目，不动
			// 已经有排队中的移动（用户点过「移到其他工作区」，当时会话开着）：交给 completePendingMoves，
			// 这里不要抢，否则会和用户指定的目标工作区打架。
			if ((await readMoveMarker(dir)) !== undefined) continue;
			const header = await readHeaderFromDir(dir).catch(() => undefined);
			if (header === undefined || !isSamePath(header.cwd, ws.path)) continue;
			if (isSessionLive(ctx, entry.name)) continue;
			strays.push(entry.name);
		}
	}
	const moved = [];
	for (const sessionId of strays) {
		const result = await moveSession(ctx, sessionId, target.id, logger).catch((error) => ({ ok: false, message: error.message }));
		if (result.ok === true) moved.push(sessionId);
		else logger.warn(`stray ${sessionId}: 搬回 ${target.path} 失败（${result.message}）`);
	}
	if (moved.length > 0) {
		note(`bootstrap: 把 ${moved.length} 条误建在回收站的会话搬回 ${target.path}`);
		logger.info(`moved ${moved.length} stray session(s) out of the recycle bin -> ${target.path}`);
	}
	return { moved, target: target.path, strays: strays.length };
}

let trashBootstrapRetryTimer = null;

function cancelTrashBootstrapRetry() {
	if (trashBootstrapRetryTimer === null) return;
	clearTimeout(trashBootstrapRetryTimer);
	trashBootstrapRetryTimer = null;
}

/** 初次快速重试耗尽后，低速等待宿主服务；一旦就绪就执行完整引导并停止重试。 */
function scheduleTrashBootstrapRetry(ctx, logger, delay) {
	if (trashBootstrapRetryTimer !== null) return;
	const timer = setTimeout(() => {
		if (trashBootstrapRetryTimer === timer) trashBootstrapRetryTimer = null;
		void bootstrapTrashWorkspace(ctx, logger, { delays: [0], retryDelay: delay })
			.catch((error) => logger.warn(`delayed trash bootstrap failed: ${error.message}`));
	}, delay);
	trashBootstrapRetryTimer = timer;
	timer.unref?.();
	try {
		ctx.effect?.(() => () => {
			if (trashBootstrapRetryTimer === timer) trashBootstrapRetryTimer = null;
			clearTimeout(timer);
		});
	} catch {
		/* 宿主没有 effect 也无所谓：定时器已 unref */
	}
}

/**
 * 启动引导：建出回收站工作区（并排到最后）→ 把旧回收站条目迁进去 → 补挂漏挂的 → 开始后台补搬。
 * 宿主登记表在装配早期可能还没就绪，所以先按 0 / 2 / 8 / 20 秒重试；
 * 若一直是 no-registry，再每 30 秒低速重试，避免一次冷启动永远卡在侧车模式。
 */
async function bootstrapTrashWorkspaceUnlocked(ctx, logger, options = {}) {
	const delays = Array.isArray(options.delays) ? options.delays : [0, 2000, 8000, 20000];
	const retryDelay = Number.isFinite(options.retryDelay) ? Math.max(0, options.retryDelay) : 30000;
	let lastReason = "unknown";
	for (const delay of delays) {
		if (delay > 0) await sleep(delay);
		const ws = await ensureTrashWorkspace(ctx, logger);
		note(ws.ok ? `bootstrap: 回收站工作区就绪 ${ws.path}` : `bootstrap: 建回收站工作区失败 (${ws.reason})`);
		if (!ws.ok) {
			lastReason = ws.reason;
			continue;
		}
		try {
			const purgeRecovery = await recoverPendingPurges(ctx, logger);
			if (purgeRecovery.failed > 0) logger.warn(`purge journal recovery: ${purgeRecovery.failed} record(s) retained; will retry at next bootstrap`);
			const todo = [];
			for (const entry of await scanTrashed(ctx)) {
				if (entry.meta.restoreRequested === true) todo.push(entry.meta.sessionId);
				else if (!(await isInsideTrashWorkspace(entry.dir, ws.path))) todo.push(entry.meta.sessionId);
			}
			for (const id of todo) pendingWork.add(id);
			await drainPendingWork(ctx, logger);
			const adopted = await adoptOrphanedTrash(ctx, ws, logger);
			const repaired = await repairOrphanedTrash(ctx, ws, logger);
			const healed = await healProjectionCache(ctx, ws, logger);
			const phantoms = await sweepPhantomProjectionCache(ctx, logger);
			// 建在回收站里的真实对话（没有 sidecar）搬回正常的工作区，别让它挂在「未分组」。
			const strays = await healStraysInTrash(ctx, ws, logger);
			const moved = await completePendingMoves(ctx, logger);
			note(
				`bootstrap: 待搬 ${todo.length}，补挂 ${adopted}，孤儿回原处 ${repaired}，缓存修正 ${healed}，` +
					`空壳清理 ${phantoms.removed ?? 0}，回收站里的误建 ${strays.moved?.length ?? 0}，兑现移动 ${moved}`,
			);
			await pinTrashWorkspaceLast(ctx, ws.id, logger);
			// 到期清扫只能在 earlyRelocateTrash 已完成、回收站与登记表均确认就绪之后执行。
			// 不在 apply() 中另起并发任务，否则引导尚未完成就可能删掉正在恢复的条目。
			await sweepWorkspaceTrash(ctx, logger);
			cancelTrashBootstrapRetry();
			startPendingTicker(ctx, logger);
			await writeDiagFile(ctx, logger, "bootstrap");
			logger.info(`recycle bin ready: ${ws.path}${ws.created ? " (created)" : ""}`);
			return;
		} catch (error) {
			lastReason = error.message;
			note(`bootstrap 失败: ${error.message}`);
			logger.warn(`trash bootstrap failed: ${error.message}`);
		}
	}
	if (lastReason === "no-registry") {
		note(`bootstrap: 工作区服务暂不可用，暂时退回侧车模式；${Math.round(retryDelay / 1000)} 秒后继续重试`);
		logger.warn("workspace registry unavailable — will keep retrying in the background");
		scheduleTrashBootstrapRetry(ctx, logger, retryDelay);
		return;
	}
	note("bootstrap: 回收站工作区不可用，退回侧车模式");
	logger.warn("trash workspace unavailable — 会话仍按侧车方式标记（留在原工作区并置灰）");
}

let trashBootstrapPromise = null;
function bootstrapTrashWorkspace(ctx, logger, options = {}) {
	// 非 async 外包装刻意直接返回同一个 Promise，定时器、手动引导和测试可安全重入。
	if (trashBootstrapPromise !== null) return trashBootstrapPromise;
	const current = bootstrapTrashWorkspaceUnlocked(ctx, logger, options);
	trashBootstrapPromise = current;
	const clear = () => {
		if (trashBootstrapPromise === current) trashBootstrapPromise = null;
	};
	current.then(clear, clear);
	return current;
}

/** 改写头失败时用 .bak 还原（rewriteHeaderCwd 写前会留一份）。 */
async function restoreHeaderBackup(dir, logger) {
	let names;
	try {
		names = (await readdir(dir)).filter((entryName) => SESSION_LOG_RE.test(entryName));
	} catch {
		return;
	}
	for (const name of names) {
		const file = join(dir, name);
		try {
			await copyFile(`${file}.bak`, file);
			logger.warn(`restored header backup for ${file}`);
		} catch {
			/* 没有备份就算了 */
		}
	}
}

/** cwd → 会话根下的项目目录名（与 DSH 持久化实现逐字符一致）。 */
function projectKey(cwd) {
	if (typeof cwd !== "string" || cwd.length === 0) throw new Error("cannot encode an empty project path");
	let readable = "";
	let separatorRun = false;
	for (let i = 0; i < cwd.length; i += 1) {
		const code = cwd.charCodeAt(i);
		const ch = String.fromCharCode(code);
		if (ch === "/" || ch === "\\" || ch === ":") {
			if (!separatorRun) readable += "-";
			separatorRun = true;
		} else if (ch !== "~" && /^[A-Za-z0-9._-]$/u.test(ch)) {
			readable += ch;
			separatorRun = false;
		} else {
			readable += `~${code.toString(16).toUpperCase().padStart(4, "0")}`;
			separatorRun = false;
		}
	}
	return `--${(readable.replace(/^-+/u, "") || "root").slice(0, 251)}--`;
}

/**
 * 把会话移到目标工作区：必须先改 cwd，再把目录挪到 projectKey(cwd) 下；
 * 只改其一就是注册表不变式违规（冷启动工作区全空）。
 */
async function moveSessionUnlocked(ctx, sessionId, workspaceId, logger) {
	const registry = ctx.get?.("workspaceRegistry");
	if (registry === undefined || registry === null || typeof registry.list !== "function") {
		return { ok: false, code: "no-registry", message: "当前宿主没有工作区登记表" };
	}
	let target;
	try {
		target = registry.list().find((item) => item.id === workspaceId);
	} catch (error) {
		return { ok: false, code: "list-failed", message: error.message };
	}
	if (target === undefined || typeof target.path !== "string" || target.path === "") {
		return { ok: false, code: "no-workspace", message: "找不到目标工作区" };
	}
	// 回收站不是移动目标：走「移到回收站」才会写侧车、算到期时间、7 天后清理。
	if (isSamePath(target.path, trashWorkspacePath())) {
		return { ok: false, code: "target-is-trash", message: "回收站不能作为移动目标，要删请点「移到回收站」" };
	}

	const located = await locateSession(ctx, sessionId);
	const ambiguous = sessionAmbiguity(located);
	if (ambiguous !== null) return ambiguous;
	if (located.dirs.length === 0) return { ok: false, code: "not-found", message: "磁盘上找不到这个对话的数据" };
	for (const dir of located.dirs) {
		if ((await readTrashSidecar(dir)) !== undefined) {
			return { ok: false, code: "in-trash", message: "这个对话在回收站里，先恢复再移动" };
		}
	}

	const before = await readHeaderFromDir(located.dirs[0]).catch(() => undefined);
	const originalCwd = typeof before?.cwd === "string" ? before.cwd : "";
	if (originalCwd === "") return { ok: false, code: "no-header", message: "读不到会话头" };
	if (isSamePath(originalCwd, target.path)) {
		// 头已经指向目标工作区，也必须确认目标名单真的可见；公开接口失败时走账本兜底。
		let attached = await attachToWorkspace(ctx, target.id, sessionId, logger);
		if (!attached || !workspaceHasSession(target, sessionId)) {
			const force = await forceWorkspaceMembership(ctx, sessionId, target.id, logger);
			attached = force.ok === true && workspaceHasSession(target, sessionId);
		}
		if (!attached) {
			return { ok: false, code: "attach-failed", attached: false, message: "会话文件已在目标工作区，但目标名单没有显示它；未摘除原登记，请稍后重试" };
		}
		await detachFromOtherWorkspaces(ctx, sessionId, target.id, logger);
		forgetDeferredWorkspace(sessionId);
		const markerCleared = await settleMoveMarkerAfterMembership(located.dirs[0], sessionId, logger);
		return { ok: true, sessionId, workspaceId, path: target.path, already: true, attached: true, markerCleared };
	}
	const slot = findWorkspaceSlot(ctx, sessionId);
	// 活动会话也只是延迟搬文件；所有候选目录先备份并校验，或按用户上限明确跳过。
	const backupPolicySkips = [];
	for (const dir of located.dirs) {
		const backup = await backupSessionDir(
			dir,
			{ sessionId, workspaceId: slot.workspaceId, workspacePath: slot.workspacePath, originalCwd },
			"move",
			logger,
			ctx,
		);
		if (isSessionBackupLimitSkip(backup)) backupPolicySkips.push({ sessionId, bytes: backup.bytes, maxBytes: backup.maxBytes, message: backup.skipped });
		if (!isAllowedOperationBackup(backup)) return operationBackupFailure("移动会话", sessionId, backup);
	}

	// 会话还开着时不能搬目录（宿主手里还攥着旧路径，搬完它会写丢）。
	// 但账本可以立刻改：当场挪到目标工作区，文件等它释放（或下次启动）后再搬。
	if (isSessionLive(ctx, sessionId)) {
		const marked = await writeMoveMarker(located.dirs[0], {
			version: 1,
			sessionId,
			workspaceId: target.id,
			workspacePath: target.path,
			requestedAt: Date.now(),
			reason: "live",
		});
		if (!marked) return { ok: false, code: "marker-failed", marked: false, message: "写移动登记失败，没有改动任何文件" };
		const force = await forceWorkspaceMembership(ctx, sessionId, target.id, logger);
		if (force.ok === true) {
			rememberDeferredWorkspace(sessionId, target.path);
			await detachFromOtherWorkspaces(ctx, sessionId, target.id, logger);
			const ledgerOrder = await placeSessionFirstInWorkspace(target, sessionId, logger);
			note(`move ${sessionId} -> ${target.path}: 会话开着，已先改账本（文件待搬）`);
			return {
				ok: true,
				sessionId,
				workspaceId,
				path: target.path,
				attached: true,
				forced: true,
				ledgerFirst: ledgerOrder.ok,
				marked: true,
				deferred: true,
				deferredReason: "live",
				filesPending: true,
				backupPolicySkips,
			};
		}
		note(`move ${sessionId} -> ${target.path}: 会话开着，已登记，下次启动兑现`);
		return { ok: true, sessionId, workspaceId, path: target.path, marked: true, deferred: true, deferredReason: "live", backupPolicySkips };
	}

	const plan = (from, root) => ({ operation: "move", workspaceId: target.id, cwd: target.path, dir: join(root, projectKey(target.path), basename(from)) });
	const result = await relocateSession(ctx, sessionId, plan, logger, located);
	if (!result.ok) return { ok: false, code: result.code, message: result.message };

	let attached = await attachToWorkspace(ctx, target.id, sessionId, logger);
	let forced = false;
	if (!attached) {
		// 公开接口被登记表缓存挡住：绕过校验直接写账本，让移动当场生效。
		const force = await forceWorkspaceMembership(ctx, sessionId, target.id, logger);
		attached = force.ok === true;
		forced = attached;
		if (attached) note(`move ${sessionId} -> ${target.path}: 直接写账本（refreshed=${force.refreshed}）`);
	}
	if (attached) {
		// 先完成唯一归属，再删除本次事务发布的移动意图；登记失败时绝不能删标记。
		await detachFromOtherWorkspaces(ctx, sessionId, target.id, logger);
		const ledgerOrder = await placeSessionFirstInWorkspace(target, sessionId, logger);
		const markerCleared = await settleMoveMarkerAfterMembership(result.dirs[0], sessionId, logger);
		forgetDeferredWorkspace(sessionId);
		logger.info(`moved ${sessionId} -> ${target.path}${forced ? " (forced)" : ""}`);
		note(`move ${sessionId} -> ${target.path} ok`);
		return { ok: true, sessionId, workspaceId, path: target.path, attached: true, forced, markerCleared, ledgerFirst: ledgerOrder.ok, needsRestart: false, backupPolicySkips };
	}

	// 全有或全无：既挂不上也改不了账本，就把文件搬回原处，绝不留下没人认领的会话。
	const revert = (from, root) => ({ cwd: originalCwd, dir: join(root, projectKey(originalCwd), basename(from)) });
	const back = await relocateSession(ctx, sessionId, revert, logger);
	if (!back.ok) {
		logger.warn(`move ${sessionId}: 挂不上也搬不回（${back.message}）`);
		note(`move ${sessionId} -> ${target.path} 失败且搬不回`);
		return { ok: false, code: "attach-failed", message: `宿主没认到新位置，且回滚失败：${back.message}` };
	}
	await attachBackToOriginalWorkspace(ctx, { sessionId, workspaceId: slot.workspaceId, workspacePath: slot.workspacePath, originalCwd }, logger);
	forgetDeferredWorkspace(sessionId);
	// 文件已放回原处；只有延迟登记也发布并回读成功，才能报告操作已接受。
	const markerDir = back.dirs[0] ?? located.dirs[0];
	const marked = await writeMoveMarker(markerDir, {
		version: 1, sessionId, workspaceId: target.id, workspacePath: target.path, requestedAt: Date.now(), reason: "attach-failed",
	});
	if (!marked) {
		note(`move ${sessionId} -> ${target.path}: 挂不上，文件已回滚，但移动登记失败`);
		return { ok: false, code: "marker-failed", marked: false, reverted: true, message: "移动未完成，文件已回滚，但延迟移动登记失败，不会自动兑现；请重新发起移动" };
	}
	note(`move ${sessionId} -> ${target.path}: 挂不上，已回滚并登记，下次启动兑现`);
	return { ok: true, sessionId, workspaceId, path: target.path, deferred: true, deferredReason: "attach-failed", marked: true, backupPolicySkips };
}

// 同一次父子写操作涉及的全部 ID 共用一条 Promise 队列；不同会话仍可并行。
// 所有 ID 先排序再一次性排队，避免父/子操作各拿一把锁而互相漏掉。
const sessionWriteTails = new Map();
let familyPlanningTail = Promise.resolve();

function serializeSessionWrites(sessionIds, operation) {
	const ids = [...new Set(sessionIds.filter((id) => typeof id === "string" && id !== ""))].sort();
	const previous = ids.map((id) => sessionWriteTails.get(id) ?? Promise.resolve());
	const current = Promise.all(previous.map((tail) => tail.catch(() => {}))).then(operation);
	for (const id of ids) sessionWriteTails.set(id, current);
	const clear = () => {
		for (const id of ids) {
			if (sessionWriteTails.get(id) === current) sessionWriteTails.delete(id);
		}
	};
	current.then(clear, clear);
	return current;
}

/** 发现阶段串行；目标集合发布到锁队列后立即放行其它发现，不必等整项写入结束。 */
function serializeSessionFamilyWrite(sessionId, discover, operation) {
	const previous = familyPlanningTail;
	let release;
	familyPlanningTail = new Promise((resolve) => { release = resolve; });
	return previous.catch(() => {}).then(async () => {
		let published = false;
		try {
			const plan = await discover();
			const targetIds = Array.isArray(plan?.targetIds) && plan.targetIds.length > 0 ? plan.targetIds : [sessionId];
			const current = serializeSessionWrites(targetIds, () => operation(plan));
			published = true;
			release();
			return await current;
		} finally {
			if (!published) release();
		}
	});
}

async function planTrashedFamilyOperation(ctx, sessionId, withChildren) {
	const all = await scanTrashed(ctx);
	const first = all.find((item) => item.meta.sessionId === sessionId);
	if (first === undefined) return { targetIds: [sessionId], planned: { all } };
	const selected = await trashedOperationTargets(ctx, all, first, withChildren);
	if (selected.error !== undefined) return { targetIds: [sessionId], result: selected.error };
	return {
		targetIds: selected.targets.map((target) => target.meta.sessionId),
		planned: { all, targets: selected.targets },
	};
}

function trashSession(ctx, sessionId, logger, options = {}) {
	return serializeSessionFamilyWrite(sessionId, async () => {
		let children = [];
		if (options.withChildren !== false) {
			try {
				children = await descendantIds(ctx, sessionId, logger);
			} catch (error) {
				return { targetIds: [sessionId], result: descendantsUnavailable(error) };
			}
		}
		return { targetIds: [sessionId, ...children], children };
	}, (plan) => plan.result ?? trashSessionUnlocked(ctx, sessionId, logger, { ...options, plannedChildren: plan.children }));
}

function restoreSession(ctx, sessionId, logger, options = {}) {
	return serializeSessionFamilyWrite(sessionId, async () => {
		const plan = await planTrashedFamilyOperation(ctx, sessionId, options.withChildren !== false);
		// 用户手动重试会清除暂停与退避；后台自动重试不能自己清零计数。
		if (options.automatic !== true) for (const id of plan.targetIds) pendingRestoreRetries.delete(id);
		return plan;
	}, (plan) => plan.result ?? restoreSessionUnlocked(ctx, sessionId, logger, { ...options, planned: plan.planned }));
}

function purgeSession(ctx, sessionId, logger, options = {}) {
	return serializeSessionFamilyWrite(sessionId, () => planTrashedFamilyOperation(ctx, sessionId, options.withChildren !== false),
		(plan) => plan.result ?? purgeSessionUnlocked(ctx, sessionId, logger, { ...options, planned: plan.planned }));
}

function moveSession(ctx, sessionId, workspaceId, logger) {
	return serializeSessionWrites([sessionId], () => moveSessionUnlocked(ctx, sessionId, workspaceId, logger));
}

/**
 * 同一个进程里只保留一个正在装配的宿主实例。
 *
 * 重复 Loader 条目会再次执行本模块；同一进程里第二次注册 `/api/destroyer/*`
 * 会撞上 `webserver: duplicate exact route`，整个插件 fiber 变成 failed。
 * 用进程级令牌判断“是否已有实例在运行”，比模块级 appliedOnce 更可靠：
 * HMR 会换掉模块实例，但旧实例的 fiber 可能还没释放；禁用后再启用也会复用
 * 同一个模块。fiber 卸载时释放令牌，下一次启用才能重新装配。
 */
const HOST_LIFETIME = Symbol.for("dsh-destroyer.host-lifetime");

/** 插件卸载时恢复本模块对宿主服务做的包装；进程级路由/生命周期令牌由独立 effect 释放。 */
function disposeHostPatchCleanups(logger) {
	hostDisposed = true;
	for (const cleanup of hostPatchCleanups.splice(0).reverse()) {
		try {
			cleanup();
		} catch (error) {
			logger?.warn?.(`恢复宿主服务包装失败：${error.message}`);
		}
	}
	try {
		agentPurgeLifecycle?.uninstall?.();
	} catch (error) {
		logger?.warn?.(`卸载 Agent 生命周期包装失败：${error.message}`);
	}
	try {
		workspacePurgeBookkeeping?.uninstall?.();
	} catch (error) {
		logger?.warn?.(`卸载工作区账本包装失败：${error.message}`);
	}
}

/**
 * 把路由注册绑定到当前插件 fiber；插件卸载/HMR 时必须真的把路由摘掉。
 * 每条路由显式要求 DSH WebServer 的认证路由准入：未认证请求由宿主按 auth 拒绝；
 * 不依赖旧版宿主忽略 auth 字段的默认行为。engines.dsh 下界同步收紧为 0.2.3。
 */
function registerHostRoute(ctx, route) {
	const authenticated = { ...route, auth: "required" };
	return ctx.effect(
		() => ctx.webServer.register(authenticated),
		`dsh-destroyer: ${route.kind} ${route.path}`,
	);
}

export function apply(ctx, config = {}) {
	const logger = ctx.logger(name);
	if (globalThis[HOST_LIFETIME] !== undefined) {
		logger.warn("dsh-destroyer 已有实例在运行，跳过这次重复挂载（否则会因重复路由导致整体加载失败）");
		return;
	}
	hostDisposed = false;
	const token = {};
	globalThis[HOST_LIFETIME] = token;
	ctx.effect(
		() => () => {
			disposeHostPatchCleanups(logger);
			if (globalThis[HOST_LIFETIME] === token) delete globalThis[HOST_LIFETIME];
		},
		"dsh-destroyer: host lifetime",
	);
	// 必须早于客户端恢复选择：捕获公开 AgentHandle，并阻止回收站自动补建空白会话。
	purgeLifecycle().install(ctx, logger);
	preparePurgeBookkeeping(ctx, logger);

	if (config?.backup !== undefined && config.backup !== null && typeof config.backup === "object") {
		backupConfig = { ...backupConfig, ...config.backup };
	}
	// 本机配置可能覆盖插件默认值；只校验合并后的最终值，避免先误报一次。
	void loadLocalConfig(logger).then(async () => {
		await loadSnapshotToggle(logger);
		// 老版本把备份放插件目录；配置里没指定 root 就搬出来。
		await migrateLegacyBackupHome(logger);
		// 备份目录里放一份恢复说明，出问题时照着做就行。
		await ensureRestoreGuide(logger);
		// 必须在本机 root 配置与迁移完成后再清理，绝不能拿默认目录抢先误删。
		await pruneBackups(logger);
	});

	// 纯文件抢跑与回收站引导在装配末尾进入同一条启动序列，避免两条任务同时搬同一目录。

	// 工作区删除守卫：registry 可能还没就绪，这里先试一次，ensureTrashWorkspace 里会再补装。
	installWorkspaceDeleteGuard(ctx, logger);
	installDeferredMembershipIndexGuard(ctx, logger);
	// 持久会话列表也尽早装守卫：删除进行中发生的查询，返回前同样会按最新墓碑过滤。
	installPurgeQueryGuard(ctx, logger);

	registerHostRoute(ctx, {
		kind: "exact",
		path: `${API_BASE}/health`,
		handler: async (_req, res) => {
			const roots = [];
			for (const candidate of candidateRoots(ctx)) {
				roots.push({ ...candidate, exists: await isDirectory(candidate.root) });
			}
			sendJson(res, 200, { ok: true, plugin: name, roots, lifecycle: purgeLifecycle().diagnostics() });
		},
	});

	// 只读返回当前回收站登记，供客户端隐藏内置「删除工作区」菜单。
	// 这里绝不调用 ensureTrashWorkspace：查询身份不能顺手创建工作区。
	registerHostRoute(ctx, {
		kind: "exact",
		path: `${API_BASE}/trash-workspace`,
		handler: (req, res) => {
			if (req.method !== "GET") {
				sendJson(res, 405, { ok: false, code: "method", message: "请用 GET" });
				return;
			}
			try {
				const registry = ctx.get?.("workspaceRegistry");
				const list = typeof registry?.list === "function" ? registry.list() : [];
				const current = trashWorkspacePath();
				const legacy = legacyDefaultTrashPath();
				const workspace = list.find((item) => isSamePath(item?.path, current) || isSamePath(item?.path, legacy));
				if (workspace === undefined || typeof workspace.id !== "string") {
					sendJson(res, 404, { ok: false, code: "not-found", message: "当前还没有回收站工作区登记" });
					return;
				}
				sendJson(res, 200, { ok: true, id: workspace.id, path: workspace.path });
			} catch (error) {
				sendJson(res, 500, { ok: false, code: "registry", message: error.message });
			}
		},
	});

	registerHostRoute(ctx, {
		kind: "exact",
		path: `${API_BASE}/state`,
		handler: (req, res) => {
			const id = new URL(req.url ?? "/", "http://localhost").searchParams.get("id");
			if (typeof id !== "string" || !SESSION_ID_RE.test(id)) {
				sendJson(res, 400, { ok: false, code: "bad-request", message: "id 缺失或格式非法" });
				return;
			}
			const session = ctx.sessions.get(id);
			const agent = ctx.get?.("agents")?.get?.(id);
			sendJson(res, 200, {
				ok: true,
				sessionId: id,
				live: session !== undefined,
				running: agent?.status === "running",
			});
		},
	});

	// 只读诊断：出问题时直接看登记表与磁盘的真实对应关系，不用猜。
	registerHostRoute(ctx, {
		kind: "exact",
		path: `${API_BASE}/diag`,
		handler: async (_req, res) => {
			await writeDiagFile(ctx, logger, "diag-endpoint");
			sendJson(res, 200, await collectDiag(ctx));
		},
	});

	// 每日全量快照：看状态 + 手动立刻跑一次
	registerHostRoute(ctx, {
		kind: "exact",
		path: `${API_BASE}/snapshots`,
		handler: async (_req, res) => {
			const config = snapshotConfig();
			const root = snapshotRoot();
			let items = [];
			try {
				const daily = join(root, "daily");
				const names = (await readdir(daily, { withFileTypes: true }))
					.filter((entry) => entry.isDirectory())
					.map((entry) => entry.name)
					.sort();
				for (const name of names) {
					const path = join(daily, name);
					let manifest;
					try {
						manifest = JSON.parse(await readFile(join(path, "manifest.json"), "utf8"));
					} catch {
						manifest = undefined;
					}
					items.push({
						name,
						path,
						bytes: await dirSizeOf(path),
						verified: manifest?.verified === true,
						hardlinks: manifest?.hardlinks,
						changes: manifest?.changes ?? null,
						incomplete: await stat(join(path, ".incomplete")).then(() => true).catch(() => false),
					});
				}
			} catch {
				items = [];
			}
			sendJson(res, 200, { ok: true, config, root, marker: await readSnapshotMarker(), items });
		},
	});

	registerHostRoute(ctx, {
		kind: "exact",
		path: `${API_BASE}/snapshot`,
		handler: async (req, res) => {
			if (!isSameOrigin(req)) {
				sendJson(res, 403, { ok: false, code: "cross-origin", message: "已拒绝跨站请求" });
				return;
			}
			// 这个接口不需要 body，所以不走 readBody；方法守卫要单独加，否则一个 <img> 就能触发全量快照。
			if (req.method !== "POST") {
				sendJson(res, 405, { ok: false, code: "method-not-allowed", message: "这个接口只接受 POST" });
				return;
			}
			let result;
			try {
				result = await runDailySnapshot(ctx, logger, { force: true });
			} catch (error) {
				sendJson(res, 500, { ok: false, code: "internal", message: String(error?.message ?? error) });
				return;
			}
			sendJson(res, result.ok === true ? 200 : 409, result);
		},
	});

	// 每日全量快照开关：用户自己决定开不开
	registerHostRoute(ctx, {
		kind: "exact",
		path: `${API_BASE}/snapshot/toggle`,
		handler: async (req, res) => {
			if (!isSameOrigin(req)) {
				sendJson(res, 403, { ok: false, code: "cross-origin", message: "已拒绝跨站请求" });
				return;
			}
			const body = await readBody(req, res);
			if (body === undefined) return;
			if (typeof body.enabled !== "boolean") {
				sendJson(res, 400, { ok: false, code: "bad-request", message: "enabled 必须是 true/false" });
				return;
			}
			const saved = await saveSnapshotToggle(body.enabled);
			sendJson(res, saved ? 200 : 500, { ok: saved, enabled: snapshotConfig().enabled });
		},
	});

	// 备份健康报告
	registerHostRoute(ctx, {
		kind: "exact",
		path: `${API_BASE}/backup-health`,
		handler: async (_req, res) => {
			try {
				sendJson(res, 200, { ok: true, ...(await backupHealth(logger)) });
			} catch (error) {
				sendJson(res, 500, { ok: false, message: String(error?.message ?? error) });
			}
		},
	});

	// 备份：列表 + 手动备份单个对话
	registerHostRoute(ctx, {
		kind: "exact",
		path: `${API_BASE}/backups`,
		handler: async (_req, res) => {
			const data = await listBackups().catch(() => ({ root: backupRoot(), items: [] }));
			const total = (data.items ?? []).reduce((sum, item) => sum + (item.bytes ?? 0), 0);
			// 成功不打扰；失败由侧栏轮询取走并提示。
			sendJson(res, 200, {
				ok: true,
				config: backupConfig,
				root: data.root,
				total,
				items: data.items,
				failures: backupFailures.slice(-10),
				notice: backupFailureNotice(),
				warnings: backupWarnings(),
			});
		},
	});

	registerHostRoute(ctx, {
		kind: "exact",
		path: `${API_BASE}/backup`,
		handler: async (req, res) => {
			if (!isSameOrigin(req)) {
				sendJson(res, 403, { ok: false, code: "cross-origin", message: "已拒绝跨站请求" });
				return;
			}
			const body = await readBody(req, res);
			if (body === undefined) return;
			const sessionId = body.sessionId;
			if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) {
				sendJson(res, 400, { ok: false, code: "bad-request", message: "sessionId 缺失或格式非法" });
				return;
			}
			await serializeSessionWrites([sessionId], async () => {
				// 等待其它写操作完成后再定位；不能用排队前的旧目录做备份。
				const located = await locateSession(ctx, sessionId);
				const ambiguous = sessionAmbiguity(located);
				if (ambiguous !== null) {
					sendJson(res, 409, ambiguous);
					return;
				}
				if (located.dirs.length === 0) {
					sendJson(res, 404, { ok: false, code: "not-found", message: "磁盘上找不到这个对话的数据" });
					return;
				}
				const results = [];
				for (const dir of located.dirs) {
					const meta = (await readTrashSidecar(dir)) ?? { sessionId };
					results.push(await backupSessionDir(dir, meta, "manual", logger, ctx));
				}
				// 每一项要么完整校验通过，要么是用户上限导致的明确跳过；任何真实失败仍返回 500。
				const ok = results.length > 0 && results.every((item) => isAllowedOperationBackup(item));
				const skipped = results.filter((item) => isSessionBackupLimitSkip(item)).length;
				sendJson(res, ok ? 200 : 500, { ok, skipped, results });
			});
		},
	});

	registerHostRoute(ctx, {
		kind: "exact",
		path: `${API_BASE}/delete`,
		handler: async (req, res) => {
			if (!isSameOrigin(req)) {
				sendJson(res, 403, { ok: false, code: "cross-origin", message: "已拒绝跨站请求" });
				return;
			}
			const body = await readBody(req, res);
			if (body === undefined) return;
			const sessionId = body.sessionId;
			if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) {
				sendJson(res, 400, { ok: false, code: "bad-request", message: "sessionId 缺失或格式非法" });
				return;
			}
			if (body.confirm !== true) {
				sendJson(res, 400, { ok: false, code: "confirm-required", message: "永久删除需要显式带上 confirm: true" });
				return;
			}
			// 兼容旧脚本的参数校验，但不再提供绕过“先回收并备份”的硬删除通道。
			sendJson(res, 410, {
				ok: false,
				code: "delete-retired",
				message: "旧永久删除入口已停用；请先移入回收站，再从回收站永久删除。",
			});
		},
	});

	registerHostRoute(ctx, {
		kind: "exact",
		path: `${API_BASE}/trash`,
		handler: async (req, res) => {
			if (req.method === "GET") {
				let entries;
				try {
					entries = await scanTrashed(ctx);
				} catch (error) {
					sendJson(res, 500, { ok: false, code: "list-failed", message: error.message });
					return;
				}
				const items = entries.map(({ dir, meta }) => ({
					sessionId: meta.sessionId,
					title: typeof meta.title === "string" ? meta.title : "",
					parentId: meta.parentId,
					childIds: meta.childIds ?? [],
					deletedAt: meta.deletedAt,
					expireAt: meta.expireAt,
					daysLeft: trashDaysLeft(meta),
					originalCwd: meta.originalCwd,
					dir,
				}));
				// 把回收站工作区的身份一起给客户端：它要在「新会话默认目标」那里认出来并换掉。
				let workspace;
				try {
					const registry = ctx.get?.("workspaceRegistry");
					const path = trashWorkspacePath();
					const found = registry?.list?.().find((item) => isSamePath(item?.path, path));
					workspace = found === undefined ? { id: undefined, path } : { id: found.id, path, title: found.title };
				} catch {
					workspace = { id: undefined, path: trashWorkspacePath() };
				}
				sendJson(res, 200, { ok: true, items, root: trashWorkspacePath(), workspace });
				void writeDiagFile(ctx, logger, "trash-list");
				return;
			}
			if (!isSameOrigin(req)) {
				sendJson(res, 403, { ok: false, code: "cross-origin", message: "已拒绝跨站请求" });
				return;
			}
			const parsed = await readBody(req, res);
			if (parsed === undefined) return;
			const sessionId = parsed.sessionId;
			if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) {
				sendJson(res, 400, { ok: false, code: "bad-request", message: "sessionId 缺失或格式非法" });
				return;
			}
			// 刻意不检查会话是否还活在宿主内存里。
			// 侧车方案下「移入回收站」只写一个 .trash.json：不改 header.cwd、不挪目录、
			// 不碰工作区登记表，存活的会话一点不受影响。检查它只会造成
			// 「点开过就删不掉，要等宿主自己把会话释放」这种体验。
			let result;
			try {
				result = await trashSession(ctx, sessionId, logger, {
					title: typeof parsed.title === "string" ? parsed.title : "",
					withChildren: parsed.withChildren !== false,
				});
			} catch (error) {
				logger.error?.(`trash ${sessionId} failed: ${error.message}`);
				sendJson(res, 500, { ok: false, code: "internal", message: String(error?.message ?? error) });
				return;
			}
			sendJson(res, result.ok ? 200 : result.code === "not-found" ? 404 : 500, result);
		},
	});

	registerHostRoute(ctx, {
		kind: "exact",
		path: `${API_BASE}/move`,
		handler: async (req, res) => {
			if (!isSameOrigin(req)) {
				sendJson(res, 403, { ok: false, code: "cross-origin", message: "已拒绝跨站请求" });
				return;
			}
			const body = await readBody(req, res);
			if (body === undefined) return;
			const sessionId = body.sessionId;
			const workspaceId = body.workspaceId;
			if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) {
				sendJson(res, 400, { ok: false, code: "bad-request", message: "sessionId 缺失或格式非法" });
				return;
			}
			if (typeof workspaceId !== "string" || workspaceId === "") {
				sendJson(res, 400, { ok: false, code: "bad-request", message: "workspaceId 缺失" });
				return;
			}
			const agent = ctx.get?.("agents")?.get?.(sessionId);
			if (agent?.status === "running") {
				sendJson(res, 409, { ok: false, code: "session-running", message: "这个对话正在生成回复，先等它停下来" });
				return;
			}
			let result;
			try {
				result = await moveSession(ctx, sessionId, workspaceId, logger);
			} catch (error) {
				logger.error?.(`move ${sessionId} failed: ${error.message}`);
				sendJson(res, 500, { ok: false, code: "internal", message: String(error?.message ?? error) });
				return;
			}
			sendJson(res, result.ok ? 200 : 409, result);
		},
	});

	registerHostRoute(ctx, {
		kind: "exact",
		path: `${API_BASE}/workspaces`,
		handler: (_req, res) => {
			const registry = ctx.get?.("workspaceRegistry");
			if (registry === undefined || registry === null || typeof registry.list !== "function") {
				sendJson(res, 500, { ok: false, code: "no-registry", message: "当前宿主没有工作区登记表" });
				return;
			}
			let items;
			try {
				const trash = trashWorkspacePath();
				items = registry
					.list()
					// 回收站不能当「移到其他工作区」的目标：要删就点「移到回收站」，那条路才会写侧车、算到期时间。
					.filter((workspace) => !isSamePath(workspace?.path, trash))
					.map((workspace) => ({
						id: workspace.id,
						title: typeof workspace.title === "string" && workspace.title !== "" ? workspace.title : workspace.path,
						path: workspace.path,
					}));
			} catch (error) {
				sendJson(res, 500, { ok: false, code: "list-failed", message: error.message });
				return;
			}
			sendJson(res, 200, { ok: true, items });
		},
	});

	
	registerHostRoute(ctx, {
		kind: "exact",
		path: `${API_BASE}/restore`,
		handler: async (req, res) => {
			if (!isSameOrigin(req)) {
				sendJson(res, 403, { ok: false, code: "cross-origin", message: "已拒绝跨站请求" });
				return;
			}
			const body = await readBody(req, res);
			if (body === undefined) return;
			const sessionId = body.sessionId;
			if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) {
				sendJson(res, 400, { ok: false, code: "bad-request", message: "sessionId 缺失或格式非法" });
				return;
			}
			let result;
			try {
				result = await restoreSession(ctx, sessionId, logger, { withChildren: body.withChildren !== false });
			} catch (error) {
				logger.error?.(`restore ${sessionId} failed: ${error.message}`);
				sendJson(res, 500, { ok: false, code: "internal", message: String(error?.message ?? error) });
				return;
			}
			const status = result.ok ? 200 : result.code === "not-in-trash" ? 404 : result.code === "restore-partial" ? 409 : 500;
			sendJson(res, status, result);
		},
	});

	registerHostRoute(ctx, {
		kind: "exact",
		path: `${API_BASE}/purge`,
		handler: async (req, res) => {
			if (!isSameOrigin(req)) {
				sendJson(res, 403, { ok: false, code: "cross-origin", message: "已拒绝跨站请求" });
				return;
			}
			const body = await readBody(req, res);
			if (body === undefined) return;
			const sessionId = body.sessionId;
			if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) {
				sendJson(res, 400, { ok: false, code: "bad-request", message: "sessionId 缺失或格式非法" });
				return;
			}
			if (body.confirm !== true) {
				sendJson(res, 400, { ok: false, code: "confirm-required", message: "永久删除需要显式带上 confirm: true" });
				return;
			}
			// 先记录真实目标，再统一走“正式关闭 → 删目录 → 清账并回读”流程。
			note(`purge request ${sessionId}: live=${isSessionLive(ctx, sessionId)}; agent=${ctx.get?.("agents")?.get?.(sessionId)?.status ?? "none"}`);
			let result;
			try {
				result = await purgeSession(ctx, sessionId, logger, { withChildren: body.withChildren !== false });
			} catch (error) {
				logger.error?.(`purge ${sessionId} failed: ${error.message}`);
				note(`purge ${sessionId}: internal ${error.message}`);
				sendJson(res, 500, { ok: false, code: "internal", message: String(error?.message ?? error) });
				return;
			}
			// 完整成功广播请求目标；部分失败只广播 purged 中明确完整提交的 ID。
			notifyPurgedSessions(ctx, result, logger);
			const status = result.ok ? 200
				: ["not-found", "not-in-trash"].includes(result.code) ? 404
					: ["close-unavailable", "close-failed", "cleanup-failed", "bookkeeping-unavailable", "locked"].includes(result.code) ? 409 : 500;
			sendJson(res, status, result);
		},
	});

	registerHostRoute(ctx, {
		kind: "exact",
		path: `${API_BASE}/ignore`,
		handler: async (req, res) => {
			if (!isSameOrigin(req)) {
				sendJson(res, 403, { ok: false, code: "cross-origin", message: "已拒绝跨站请求" });
				return;
			}
			const body = await readBody(req, res);
			if (body === undefined) return;
			const sessionId = body?.sessionId;
			const messageId = body?.messageId;
			if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) {
				sendJson(res, 400, { ok: false, code: "bad-request", message: "sessionId 缺失或格式非法" });
				return;
			}
			if (typeof messageId !== "string" || !MESSAGE_ID_RE.test(messageId)) {
				sendJson(res, 400, { ok: false, code: "bad-request", message: "messageId 缺失或格式非法" });
				return;
			}

			await serializeSessionWrites([sessionId], async () => {
				// 锁定后再读 Session/Agent；等待移动期间获得的旧句柄不能使用。
				const session = ctx.sessions.get(sessionId);
				if (session === undefined) {
					sendJson(res, 409, {
						ok: false,
						code: "not-live",
					message: "这个对话不在宿主内存里，先在界面里打开它再试",
				});
				return;
			}
			const agent = ctx.get?.("agents")?.get?.(sessionId);
			if (agent?.status === "running") {
				sendJson(res, 409, {
					ok: false,
					code: "session-running",
					message: "这个对话正在生成回复，等它停下来再忽略",
				});
				return;
			}
			if (typeof session.snapshotEvents !== "function" || typeof session.append !== "function") {
				sendJson(res, 500, { ok: false, code: "unsupported", message: "当前 DSH 没暴露需要的会话接口" });
				return;
			}

			const range = resolveTurnRange(session.snapshotEvents(), messageId);
			if (range.code !== "ok") {
				const messages = {
					"no-message": "日志里找不到这条回答（可能已被压缩或删除）",
					"turn-open": "这一轮还没结束，先等它跑完",
					"not-on-surface": "这一轮已经不在当前上下文里了（可能已被压缩）",
					"system-node": "区间里包含系统提示词节点，拒绝替换",
				};
				sendJson(res, 409, {
					ok: false,
					code: range.code,
					message: messages[range.code] ?? "无法定位这一轮的范围",
				});
				return;
			}

			const seqs = range.nodes.map((node) => node.seq);
			const backup = await writeTurnBackup(sessionId, range.turn, range.nodes, logger);
			const ignoredMessageId = createIgnoreMessageId();
			try {
				const event = session.append(
					"user/message",
					{
						id: ignoredMessageId,
						role: "user",
						content: [{ type: "text", text: IGNORE_NOTE }],
						source: ignoredTurnSource(messageId, ignoredMessageId),
					},
					{
						surfaceOp: { op: "replace", startSeq: seqs[0], endSeq: seqs[seqs.length - 1] },
						sourceEventSeqs: seqs,
					},
				);
				logger.info(`ignored turn ${range.turn} of ${sessionId} (${seqs.length} nodes, seq=${event.seq}, id=${ignoredMessageId})`);
				sendJson(res, 200, {
					ok: true,
					sessionId,
					turn: range.turn,
					seq: event.seq,
					ignoredMessageId,
					replaced: seqs,
					...(backup === undefined ? {} : { backup }),
				});
			} catch (error) {
				if (backup !== undefined) await rm(backup, { force: true }).catch(() => {});
				logger.warn(`ignore turn failed: ${error.message}`);
				sendJson(res, 500, { ok: false, code: "append-failed", message: error.message });
			}
			});
		},
	});

	// 查询当前仍处于忽略状态的原始助手 messageId；打开过的会话读内存，其它会话只读磁盘。
	registerHostRoute(ctx, {
		kind: "exact",
		path: `${API_BASE}/ignored`,
		handler: async (req, res) => {
			if (!isSameOrigin(req)) {
				sendJson(res, 403, { ok: false, code: "cross-origin", message: "已拒绝跨站请求" });
				return;
			}
			if (req.method !== "GET") {
				sendJson(res, 405, { ok: false, code: "method-not-allowed", message: "这个接口只接受 GET" });
				return;
			}
			const sessionId = new URL(req.url ?? "", "http://localhost").searchParams.get("id");
			if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) {
				sendJson(res, 400, { ok: false, code: "bad-request", message: "sessionId 缺失或格式非法" });
				return;
			}
			try {
				const session = ctx.sessions.get(sessionId);
				if (session !== undefined) {
					if (typeof session.snapshotEvents !== "function") throw new Error("当前 DSH 没暴露会话事件读取接口");
					sendJson(res, 200, { ok: true, sessionId, messageIds: activeIgnoredTurnIds(session.snapshotEvents()), live: true });
					return;
				}
				const location = await locateSession(ctx, sessionId);
				if (location.dirs.length === 0) {
					sendJson(res, 404, { ok: false, code: "not-found", message: "磁盘上找不到这个会话" });
					return;
				}
				if (location.dirs.length !== 1) {
					sendJson(res, 409, { ok: false, code: "session-ambiguous", message: "找到多个同 id 会话目录，未读取" });
					return;
				}
				const messageIds = await listIgnoredTurnsInDirectory(location.dirs[0]);
				sendJson(res, 200, { ok: true, sessionId, messageIds, live: false });
			} catch (error) {
				sendJson(res, 500, { ok: false, code: "read-failed", message: String(error?.message ?? error) });
			}
		},
	});

	// 撤销忽略必须先由宿主正式释放 Agent/Session，再离线改日志；一次请求完成，不由前端假装移除。
	registerHostRoute(ctx, {
		kind: "exact",
		path: `${API_BASE}/restore-ignore`,
		handler: async (req, res) => {
			if (!isSameOrigin(req)) {
				sendJson(res, 403, { ok: false, code: "cross-origin", message: "已拒绝跨站请求" });
				return;
			}
			const body = await readBody(req, res);
			if (body === undefined) return;
			const sessionId = body.sessionId;
			const messageId = body.messageId;
			if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId) || typeof messageId !== "string" || !MESSAGE_ID_RE.test(messageId)) {
				sendJson(res, 400, { ok: false, code: "bad-request", message: "sessionId 或 messageId 缺失/格式非法" });
				return;
			}
			await serializeSessionWrites([sessionId], async () => {
				const session = ctx.sessions.get(sessionId);
				const agent = ctx.get?.("agents")?.get?.(sessionId);
				if (agent?.status === "running") {
					sendJson(res, 409, { ok: false, code: "session-running", message: "这个对话正在生成回复，请先停止，再恢复这一轮" });
				return;
			}
			// 先确认唯一的磁盘目标，避免会话已经关闭后才发现无法定位日志。
			const location = await locateSession(ctx, sessionId);
			if (location.dirs.length === 0) {
				sendJson(res, 404, { ok: false, code: "not-found", message: "磁盘上找不到这个会话，未修改文件" });
				return;
			}
			if (location.dirs.length !== 1) {
				sendJson(res, 409, { ok: false, code: "session-ambiguous", message: "找到多个同 id 会话目录，为避免改错已停止" });
				return;
			}
			let closeMethod = "already-closed";
			if (session !== undefined || agent !== undefined) {
				const closed = await closeSessionForPurge(ctx, sessionId, logger);
				if (!closed.ok) {
					sendJson(res, 409, {
						ok: false,
						code: closed.code ?? "close-failed",
						sessionId,
						messageId,
						message: `恢复前自动关闭失败：${closed.message}；未修改会话日志`,
					});
					return;
				}
				closeMethod = closed.method;
			}
			const result = await restoreIgnoredTurnInDirectory(location.dirs[0], messageId, logger);
			if (!result.ok) {
				const status = result.code === "ignore-not-found" ? 404 : result.code === "ignore-ambiguous" ? 409 : 500;
				let reopenedOnFailure;
				if (closeMethod !== "already-closed") {
					reopenedOnFailure = await reopenRestoredSession(ctx, sessionId, messageId, { allowIgnored: true });
					if (!reopenedOnFailure.ok) logger.warn(`restore-ignore ${sessionId}: 恢复失败后自动重开失败：${reopenedOnFailure.message}`);
				}
				const reopenSuffix = closeMethod === "already-closed"
					? ""
					: reopenedOnFailure?.ok
						? "；已重新打开原会话"
						: "；自动重开失败，请重新点击会话";
				sendJson(res, status, {
					...result,
					message: `${result.message ?? "恢复失败"}${reopenSuffix}`,
					sessionId,
					messageId,
					closeMethod,
					reopened: reopenedOnFailure?.ok === true,
				});
				return;
			}
			const reopened = await reopenRestoredSession(ctx, sessionId, messageId);
			if (!reopened.ok) logger.warn(`restore-ignore ${sessionId}: 日志已恢复，但自动重开失败：${reopened.message}`);
			sendJson(res, 200, {
				...result,
				ok: true,
				sessionRestored: true,
				sessionId,
				messageId,
				closeMethod,
				reopened: reopened.ok,
				...(reopened.ok
					? { reopenMethod: reopened.method }
					: { code: reopened.code, message: `原轮次已经恢复，但自动重开失败：${reopened.message}。请重新点击这个对话，不需要手动关闭。` }),
			});
			});
		},
	});

	// 用户指定的忽略/恢复图标，只读插件内静态资源，不写任何本机绝对路径。
	for (const iconName of ["ignore-icon", "restore-icon"]) {
		registerHostRoute(ctx, {
			kind: "exact",
			path: `${API_BASE}/${iconName}`,
			handler: async (req, res) => {
				if (!isSameOrigin(req)) {
					sendJson(res, 403, { ok: false, code: "cross-origin", message: "已拒绝跨站请求" });
					return;
				}
				if (req.method !== "GET") {
					sendJson(res, 405, { ok: false, code: "method-not-allowed", message: "这个接口只接受 GET" });
					return;
				}
				try {
					const body = await readFile(fileURLToPath(new URL(`./${iconName}.png`, import.meta.url)));
					res.writeHead(200, { "Content-Type": "image/png", "Content-Length": String(body.length), "Cache-Control": "public, max-age=3600" });
					res.end(body);
				} catch (error) {
					sendJson(res, 500, { ok: false, code: "asset-missing", message: String(error?.message ?? error) });
				}
			},
		});
	}

	// 「修复失效图片」：把引用了已删附件的图片块换成文字占位，
	// 让这个对话重新能发消息（不改动其它内容，原始事件仍在日志里）。
	registerHostRoute(ctx, {
		kind: "exact",
		path: `${API_BASE}/fix-images`,
		handler: async (req, res) => {
			if (!isSameOrigin(req)) {
				sendJson(res, 403, { ok: false, code: "cross-origin", message: "已拒绝跨站请求" });
				return;
			}
			if (req.method !== "POST") {
				sendJson(res, 405, { ok: false, code: "method", message: "请用 POST" });
				return;
			}
			let body;
			try {
				body = await readJsonBody(req);
			} catch (error) {
				sendJson(res, 400, { ok: false, code: "bad-request", message: error.message });
				return;
			}
			const sessionId = body?.sessionId;
			if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) {
				sendJson(res, 400, { ok: false, code: "bad-request", message: "sessionId 缺失或格式非法" });
				return;
			}
			if (body?.confirm !== true) {
				sendJson(res, 400, {
					ok: false,
					code: "confirm-required",
					message: "这是改写历史的操作，需要显式带上 confirm: true",
				});
				return;
			}

			await serializeSessionWrites([sessionId], async () => {
				const session = ctx.sessions.get(sessionId);
				const agent = ctx.get?.("agents")?.get?.(sessionId);
				if (agent?.status === "running") {
					sendJson(res, 409, {
						ok: false,
						code: "session-running",
						message: "这个对话正在生成回复，等它停下来再修",
				});
				return;
			}
			if (session === undefined) {
				// 图片缺失本身就可能让会话打不开；此时不能要求用户先打开，直接修磁盘日志。
				const result = await offlineFixImages(ctx, sessionId, logger);
				const status = result.ok === true ? 200 : result.code === "not-found" ? 404 : result.code === "session-ambiguous" ? 409 : 500;
				sendJson(res, status, result);
				return;
			}
			if (typeof session.snapshotEvents !== "function" || typeof session.append !== "function") {
				sendJson(res, 500, { ok: false, code: "unsupported", message: "当前 DSH 没暴露需要的会话接口" });
				return;
			}

			const nodes = foldSurfaceNodes(session.snapshotEvents());
			const before = countBrokenImages(nodes);
			if (before === 0) {
				sendJson(res, 200, { ok: true, sessionId, broken: 0, repaired: [], remaining: 0 });
				return;
			}

			// 在线修复是改写历史；先在当前日志旁留一份可人工恢复的副本。
			const liveBackup = await backupLiveSessionLog(ctx, sessionId, logger);
			if (liveBackup.ok !== true) {
				sendJson(res, 500, {
					ok: false,
					code: "backup-failed",
					broken: before,
					repaired: [],
					remaining: before,
					message: `修复前日志备份失败，未改动会话：${liveBackup.message}`,
				});
				return;
			}
			const repaired = [];
			try {
				for (const node of nodes) {
					if (node?.type !== "user/message") continue;
					const message = node.data?.message ?? node.data;
					const result = stripBrokenImages(message?.content);
					if (result.changed === 0) continue;
					const event = session.append(
						"user/message",
						repairedUserMessageData(node, result.content),
						{
							surfaceOp: { op: "replace", startSeq: node.seq, endSeq: node.seq },
							sourceEventSeqs: [node.seq],
						},
					);
					repaired.push({ seq: node.seq, newSeq: event.seq, replaced: result.changed, lost: result.lost });
				}
			} catch (error) {
				logger.warn(`fix images failed: ${error.message}`);
				sendJson(res, 500, {
					ok: false,
					code: "append-failed",
					broken: before,
					repaired,
					partial: repaired.length > 0,
					message: repaired.length > 0
						? `已部分修复 ${repaired.length} 条消息，后续追加失败：${error.message}；可恢复备份 ${liveBackup.backup}`
						: `写入修复事件失败：${error.message}；可恢复备份 ${liveBackup.backup}`,
					backup: liveBackup.backup,
				});
				return;
			}

			const remaining = countBrokenImages(foldSurfaceNodes(session.snapshotEvents()));
			logger.info(`fixed ${before - remaining} broken image block(s) in ${sessionId} (${repaired.length} message(s))`);
			sendJson(res, 200, { ok: true, sessionId, broken: before, repaired, remaining, backup: liveBackup.backup });
			});
		},
	});

	logger.info(`ready — routes GET ${API_BASE}/health, POST ${API_BASE}/trash, POST ${API_BASE}/restore, POST ${API_BASE}/purge, POST ${API_BASE}/move, POST ${API_BASE}/ignore`);

	sessionFolderRuntime = applyFolder(ctx, config, logger, {
		isTrashWorkspace: (path) => isSamePath(path, trashWorkspacePath()) || isSamePath(path, legacyDefaultTrashPath()),
	});
	scheduleDailySnapshot(ctx, logger);
	void (async () => {
		// 固定顺序：删除事务墓碑/收尾 → 失效预留 → 跨盘现场 → 总事务 → 退休标记 → 回收抢跑 → 对账 → 引导。
		try {
			await recoverPendingPurges(ctx, logger);
		} catch (error) {
			logger.warn(`purge journal startup recovery failed: ${error.message}`);
		}
		try {
			await cleanupSessionFolderReservations(knownWorkspaces(ctx), logger);
		} catch (error) {
			logger.warn(`session-folder reservation startup cleanup failed: ${error.message}`);
		}
		// 先收尾上次跨盘中断，再扫描回收侧车；不能让孩子扫描把暂存副本当成第二份会话。
		try {
			await recoverInterruptedMoves(ctx, logger);
		} catch (error) {
			logger.warn(`cross-device startup recovery failed: ${error.message}`);
		}
		try {
			const recovered = await recoverSessionMoveTransactions(ctx, logger);
			if (recovered.failed > 0) logger.warn(`session-folder transaction startup recovery: ${recovered.failed} record(s) retained for next startup`);
		} catch (error) {
			logger.warn(`session-folder transaction startup recovery failed: ${error.message}`);
		}
		try {
			await cleanupRetiredRestoreMarkers(ctx, logger);
		} catch (error) {
			logger.warn(`retired marker startup cleanup failed: ${error.message}`);
		}
		// 必须先完成纯文件抢跑，再开始会改账本的引导；二者不得并发处理同一回收条目。
		try {
			await earlyRelocateTrash(ctx, logger);
		} catch (error) {
			logger.warn(`early relocate failed: ${error.message}`);
		}
		try {
			await reconcileTrashMembershipAtStartup(ctx, logger);
		} catch (error) {
			logger.warn(`trash membership startup reconciliation failed: ${error.message}`);
		}
		await bootstrapTrashWorkspace(ctx, logger);
	})().catch((error) => logger.warn(`trash bootstrap failed: ${error.message}`));
}
