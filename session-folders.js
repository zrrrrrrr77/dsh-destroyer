import { randomUUID } from "node:crypto";
import { hostname, uptime } from "node:os";
import { copyFile, mkdir, open, readFile, readdir, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse, relative, resolve } from "node:path";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";

export const SESSION_FOLDER_MARKER = ".dsh-session.json";

function normalized(path) {
	return resolve(path).replace(/[\\/]+$/, "").toLowerCase();
}

function samePath(left, right) {
	return typeof left === "string" && typeof right === "string" && left !== "" && right !== "" && normalized(left) === normalized(right);
}

async function renameTransientWithRetry(source, destination) {
	for (let attempt = 0; attempt < 5; attempt += 1) {
		try {
			return await rename(source, destination);
		} catch (error) {
			if ((error?.code !== "EPERM" && error?.code !== "EBUSY") || attempt === 4) throw error;
			await new Promise((resolve) => setTimeout(resolve, 50 * (2 ** attempt)));
		}
	}
}

async function markerAt(dir, sessionId) {
	try {
		const marker = JSON.parse(await readFile(join(dir, SESSION_FOLDER_MARKER), "utf8"));
		// 带 sessionId 的查询也只有真正匹配才返回对象；false 会被调用方的 !== undefined 误判为命中。
		return typeof sessionId === "string"
			? marker?.sessionId === sessionId ? marker : undefined
			: typeof marker?.sessionId === "string" && marker.sessionId !== "" ? marker : undefined;
	} catch {
		return undefined;
	}
}

async function candidates(root) {
	const result = [];
	let firstLevel;
	try {
		firstLevel = await readdir(root, { withFileTypes: true });
	} catch (error) {
		// 工作区登记表可能先于目录创建；不存在的根不可能含已存在的会话文件夹。
		if (error?.code === "ENOENT") return [];
		throw new Error(`无法扫描会话文件夹：${root}（${error.message}）`, { cause: error });
	}
	for (const first of firstLevel) {
		if (!first.isDirectory() || first.name.startsWith(".")) continue;
		const firstDir = join(root, first.name);
		result.push(firstDir);
		let secondLevel;
		try {
			secondLevel = await readdir(firstDir, { withFileTypes: true });
		} catch (error) {
			throw new Error(`无法扫描会话文件夹：${firstDir}（${error.message}）`, { cause: error });
		}
		for (const second of secondLevel) {
			if (second.isDirectory() && !second.name.startsWith(".")) result.push(join(firstDir, second.name));
		}
	}
	return result;
}

/** 只认精确 sessionId 的归属标记；重复或扫描不明都阻断写操作。 */
export async function findOwnedSessionFolder(rawCwd, sessionId, workspaces = []) {
	const cwd = typeof rawCwd === "string" ? rawCwd.trim() : "";
	if (cwd === "" || !isAbsolute(cwd) || /^[a-z]:[\\/]*$/iu.test(cwd) || samePath(parse(cwd).root, cwd)) {
		return { reason: "invalid-workspace" };
	}
	const roots = workspaces.map((workspace) => workspace?.path).filter((path) => typeof path === "string" && path !== "" && isAbsolute(path));
	if (!roots.some((path) => samePath(path, cwd))) {
		if ((await markerAt(cwd, sessionId)) === undefined) return { reason: "not-workspace-root" };
		// cwd 可以已经是独立文件夹自身；必须推出所属工作区及非空相对路径，恢复脚本才有完整映射。
		const owners = roots.filter((root) => {
			const rel = relative(resolve(root), resolve(cwd));
			return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
		}).sort((left, right) => resolve(right).length - resolve(left).length);
		const workspacePath = owners[0];
		if (workspacePath === undefined) return { reason: "folder-workspace-unknown" };
		return { folder: cwd, workspacePath, relativePath: relative(resolve(workspacePath), resolve(cwd)) };
	}
	let dirs;
	try {
		dirs = await candidates(cwd);
	} catch (error) {
		return { reason: "scan-failed", message: error.message };
	}
	const matches = [];
	for (const dir of dirs) if ((await markerAt(dir, sessionId)) !== undefined) matches.push(dir);
	if (matches.length > 1) return { reason: "ambiguous-folders", folders: matches };
	if (matches.length === 0) return { reason: "not-session-folder" };
	const rel = relative(resolve(cwd), resolve(matches[0]));
	if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return { reason: "outside-workspace" };
	return { folder: matches[0], workspacePath: cwd, relativePath: rel };
}

/** 全量快照只收带归属标记的目录，不镜像工作区里的其它用户文件。 */
export async function listOwnedSessionFolders(workspace) {
	const root = workspace?.path;
	if (typeof root !== "string" || !isAbsolute(root)) return { items: [], errors: [] };
	const errors = [];
	let dirs;
	try {
		dirs = await candidates(root);
	} catch (error) {
		return { items: [], errors: [{ path: root, message: error.message, code: error.code }] };
	}
	const items = [];
	for (const dir of dirs) {
		const marker = await markerAt(dir);
		if (marker === undefined) continue;
		const rel = relative(resolve(root), resolve(dir));
		if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) continue;
		items.push({ path: dir, relativePath: rel, workspacePath: root, workspaceId: workspace.id, sessionId: marker.sessionId });
	}
	return { items, errors };
}

export function sessionFolderDestination(folder, targetWorkspace) {
	if (typeof folder?.relativePath !== "string" || folder.relativePath === "" || typeof targetWorkspace !== "string" || !isAbsolute(targetWorkspace)) {
		throw new Error("会话文件夹缺少合法的工作区相对路径");
	}
	const destination = resolve(targetWorkspace, folder.relativePath);
	const rel = relative(resolve(targetWorkspace), destination);
	if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) throw new Error("会话文件夹目标越出工作区");
	return destination;
}

function destinationCandidate(initial, index) {
	return index === 1 ? initial : join(dirname(initial), `${basename(initial)} ${index}`);
}

const RESERVATION_SUFFIX = ".dsd-destination-reservation";
const LEGACY_RESERVATION_STALE_MS = 24 * 60 * 60 * 1000;

function reservationPath(candidate) {
	return join(dirname(candidate), `.${basename(candidate)}${RESERVATION_SUFFIX}`);
}

function processIsAlive(pid) {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try { process.kill(pid, 0); return true; } catch (error) { return error?.code === "EPERM"; }
}

function reservationRecordIdentity(record) {
	if (record?.version !== 1 || typeof record.token !== "string") return undefined;
	return JSON.stringify({
		token: record.token,
		pid: record.pid,
		hostname: record.hostname,
		createdAt: record.createdAt,
	});
}

/** 只清理能证明失效的锁；其它实例的活锁必须保留。无进程信息的旧锁满 24 小时才退休。 */
async function staleReservation(lock, now = Date.now()) {
	const info = await stat(lock);
	let record;
	try { record = JSON.parse(await readFile(lock, "utf8")); } catch { /* 旧版本只写 token */ }
	if (record?.version !== 1 || typeof record.token !== "string") {
		return now - info.mtimeMs >= LEGACY_RESERVATION_STALE_MS ? { stale: true, reason: "legacy-expired", mtimeMs: info.mtimeMs } : { stale: false };
	}
	if (record.hostname !== hostname()) return { stale: false };
	const createdAt = Date.parse(record.createdAt);
	const bootAt = now - uptime() * 1000;
	const identity = reservationRecordIdentity(record);
	if (Number.isFinite(createdAt) && createdAt < bootAt - 5000) return { stale: true, reason: "previous-boot", token: record.token, identity };
	if (!processIsAlive(record.pid)) return { stale: true, reason: "process-exited", token: record.token, identity };
	return { stale: false };
}

/** 启动清理只扫描已知工作区内的插件专用锁，不接管其它主机或仍存活进程的预留。 */
export async function cleanupSessionFolderReservations(workspaces, logger = { warn() {} }) {
	const roots = [...new Set((workspaces ?? []).map((workspace) => workspace?.path).filter((path) => typeof path === "string" && isAbsolute(path)).map((path) => resolve(path)))];
	const result = { removed: [], kept: [], errors: [] };
	const seen = new Set();
	const scan = async (dir, depth) => {
		const key = normalized(dir);
		if (seen.has(key)) return;
		seen.add(key);
		let entries;
		try { entries = await readdir(dir, { withFileTypes: true }); }
		catch (error) { if (error?.code !== "ENOENT") result.errors.push({ path: dir, message: error.message }); return; }
		for (const entry of entries) {
			const path = join(dir, entry.name);
			if (entry.isFile() && entry.name.endsWith(RESERVATION_SUFFIX)) {
				try {
					const state = await staleReservation(path);
					if (!state.stale) { result.kept.push(path); continue; }
					if (await reclaimStaleReservation(path, state)) result.removed.push({ path, reason: state.reason });
					else result.kept.push(path);
				} catch (error) { result.errors.push({ path, message: error.message }); }
			} else if (depth > 0 && entry.isDirectory() && !entry.name.startsWith(".")) await scan(path, depth - 1);
		}
	};
	for (const root of roots) await scan(root, 3);
	for (const error of result.errors) logger.warn(`独立文件夹预留锁清理延后：${error.path}（${error.message}）`);
	return result;
}

/** 遇到预留冲突时按需回收已证明失效的锁；返回 false 表示活锁或无法证明可删。 */
async function reclaimStaleReservation(lock, knownState) {
	let state = knownState;
	if (state === undefined) {
		try { state = await staleReservation(lock); }
		catch (error) { if (error?.code === "ENOENT") return true; throw error; }
	}
	if (!state.stale) return false;
	// 防止判定后锁被另一进程替换或接管：新版本核对完整属主记录，旧版核对 token/mtime。
	if (state.identity !== undefined) {
		let current;
		try { current = JSON.parse(await readFile(lock, "utf8")); }
		catch (error) { if (error?.code === "ENOENT") return true; throw error; }
		if (reservationRecordIdentity(current) !== state.identity) return false;
	} else if (state.token !== undefined) {
		let current;
		try { current = JSON.parse(await readFile(lock, "utf8")); }
		catch (error) { if (error?.code === "ENOENT") return true; throw error; }
		if (current?.token !== state.token) return false;
	} else if (state.mtimeMs !== undefined) {
		let current;
		try { current = await stat(lock); }
		catch (error) { if (error?.code === "ENOENT") return true; throw error; }
		if (current.mtimeMs !== state.mtimeMs) return false;
	}
	try { await unlink(lock); return true; }
	catch (error) { if (error?.code === "ENOENT") return true; throw error; }
}

/** 只读预演把预留锁视为占位；reclaim:false 时绝不删除，真实写入仍必须持有跨进程预留。 */
export async function availableSessionFolderDestination(folder, targetWorkspace, { reclaim = true, preview = false } = {}) {
	const initial = sessionFolderDestination(folder, targetWorkspace);
	for (let index = 1; index <= 10_000; index += 1) {
		const candidate = destinationCandidate(initial, index);
		try {
			await stat(candidate);
			continue;
		} catch (error) {
			if (error?.code !== "ENOENT") throw new Error(`无法检查独立会话文件夹目标：${candidate}（${error.message}）`, { cause: error });
		}
		try {
			await stat(reservationPath(candidate));
			const lock = reservationPath(candidate);
			if (reclaim && await reclaimStaleReservation(lock)) return candidate;
			if (!reclaim && preview) {
				// 预演只证明“实际执行会回收这枚失效锁”，不删除任何东西。
				let state;
				try { state = await staleReservation(lock); }
				catch (error) { if (error?.code === "ENOENT") return candidate; throw error; }
				if (state.stale) return candidate;
			}
		} catch (error) {
			if (error?.code === "ENOENT") return candidate;
			throw new Error(`无法检查独立会话文件夹预留锁：${candidate}（${error.message}）`, { cause: error });
		}
	}
	throw new Error(`独立会话文件夹同名目标过多，未覆盖：${initial}`);
}

/** 按目标路径和令牌收尾预留；崩溃后的续跑进程也只能释放同一枚锁。 */
export async function releaseSessionFolderReservation(target, token) {
	if (typeof token !== "string" || token === "") return false;
	const lock = reservationPath(target);
	let current;
	try { current = JSON.parse(await readFile(lock, "utf8")); }
	catch (error) { if (error?.code === "ENOENT") return false; throw error; }
	if (current?.token !== token) return false;
	try { await unlink(lock); return true; }
	catch (error) { if (error?.code === "ENOENT") return false; throw error; }
}

/** 用同目录的独占 wx 锁原子预留候选名；令牌只用于识别锁属主，进程信息用于崩溃后的安全回收。 */
export async function reserveSessionFolderDestination(folder, targetWorkspace) {
	const initial = sessionFolderDestination(folder, targetWorkspace);
	await mkdir(dirname(initial), { recursive: true });
	const reclaimAttempts = new Set();
	for (let index = 1; index <= 10_000; index += 1) {
		const candidate = destinationCandidate(initial, index);
		const lock = reservationPath(candidate);
		const token = randomUUID();
		const record = { version: 1, token, pid: process.pid, hostname: hostname(), createdAt: new Date().toISOString() };
		let handle;
		try {
			handle = await open(lock, "wx");
		} catch (error) {
			if (error?.code === "EEXIST") {
				// 每个锁路径最多回收并重试一次；活锁直接换下一个名字，不会无限循环。
				if (!reclaimAttempts.has(lock) && await reclaimStaleReservation(lock)) {
					reclaimAttempts.add(lock);
					index -= 1;
				}
				continue;
			}
			throw new Error(`无法预留独立会话文件夹目标：${candidate}（${error.message}）`, { cause: error });
		}
		let released = false;
		const release = async () => {
			if (released) return;
			released = true;
			await handle.close();
			try {
				let current;
				try { current = JSON.parse(await readFile(lock, "utf8")); } catch { /* 被替换过的锁不动 */ }
				if (current?.token === token) await unlink(lock);
			} catch (error) {
				if (error?.code !== "ENOENT") throw error;
			}
		};
		try {
			await handle.writeFile(JSON.stringify(record), "utf8");
			try {
				await stat(candidate);
				await release();
				continue;
			} catch (error) {
				if (error?.code !== "ENOENT") throw error;
			}
			return { path: candidate, release, token };
		} catch (error) {
			await release().catch(() => {});
			throw error;
		}
	}
	throw new Error(`独立会话文件夹同名目标过多，未覆盖：${initial}`);
}

const RESERVATION_RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY"]);
async function replaceReservationRecord(lock, record) {
	const temporary = `${lock}.${process.pid}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, JSON.stringify(record), "utf8");
		for (let attempt = 0; attempt < 5; attempt += 1) {
			try {
				await rename(temporary, lock);
				return;
			} catch (error) {
				if (!RESERVATION_RENAME_RETRY_CODES.has(error?.code) || attempt === 4) throw error;
				await new Promise((resolve) => setTimeout(resolve, 50 * (2 ** attempt)));
			}
		}
	} finally {
		await rm(temporary, { force: true }).catch(() => {});
	}
}

/**
 * 崩溃续跑时重新确认精确目标：锁仍属于当前事务就复用；锁丢失则重新持有；
 * 锁被别人持有则拒绝，绝不无锁写入。只用于同一事务的 folderTarget。
 */
export async function claimSessionFolderReservation(target, expectedToken) {
	if (typeof target !== "string" || target === "") throw new Error("独立会话文件夹预留目标为空");
	await mkdir(dirname(target), { recursive: true });
	const lock = reservationPath(target);
	let current;
	let lockExists = true;
	try {
		current = JSON.parse(await readFile(lock, "utf8"));
	} catch (error) {
		if (error?.code === "ENOENT") lockExists = false;
		else throw new Error(`无法读取独立会话文件夹预留锁：${lock}（${error.message}）`, { cause: error });
	}
	if (lockExists) {
		if (typeof expectedToken !== "string" || expectedToken === "" || current?.token !== expectedToken) {
			throw new Error(`独立会话文件夹目标已被其它恢复事务预留：${target}`);
		}
		// 复用旧锁时必须更新属主：旧 pid 早已退出，启动清理会把它当死锁删掉。
		const updated = {
			...current,
			version: 1,
			token: expectedToken,
			pid: process.pid,
			hostname: hostname(),
			createdAt: new Date().toISOString(),
		};
		await replaceReservationRecord(lock, updated);
		const readback = JSON.parse(await readFile(lock, "utf8"));
		if (readback?.token !== expectedToken || readback?.pid !== process.pid) {
			throw new Error(`独立会话文件夹预留锁属主更新回读失败：${target}`);
		}
		return {
			path: target,
			token: expectedToken,
			release: async () => { await releaseSessionFolderReservation(target, expectedToken); },
		};
	}
	// 续跑时优先沿用事务已有 token；如果锁被清理掉，用同一 token 重建，
	// 避免“新锁已建立、事务 journal 还没更新”之间再次崩溃导致下次拒绝接管。
	const token = typeof expectedToken === "string" && expectedToken !== "" ? expectedToken : randomUUID();
	const record = { version: 1, token, pid: process.pid, hostname: hostname(), createdAt: new Date().toISOString() };
	let handle;
	try {
		handle = await open(lock, "wx");
	} catch (error) {
		if (error?.code === "EEXIST") throw new Error(`独立会话文件夹目标被其它恢复事务抢先预留：${target}`);
		throw new Error(`无法持续预留独立会话文件夹目标：${target}（${error.message}）`, { cause: error });
	}
	let released = false;
	const release = async () => {
		if (released) return;
		released = true;
		await handle.close();
		try {
			let latest;
			try { latest = JSON.parse(await readFile(lock, "utf8")); } catch { /* 被替换过的锁不动 */ }
			if (latest?.token === token) await unlink(lock);
		} catch (error) {
			if (error?.code !== "ENOENT") throw error;
		}
	};
	try {
		await handle.writeFile(JSON.stringify(record), "utf8");
	} catch (error) {
		await release().catch(() => {});
		throw error;
	}
	return { path: target, token, release };
}

/** dir 是暂存目录时，folder 字段仍写最终逻辑位置，避免提交后留下失效的 stage 路径。 */
export async function updateOwnedSessionFolderMarker(dir, sessionId, workspacePath, logicalFolder = dir) {
	const file = join(dir, SESSION_FOLDER_MARKER);
	const marker = JSON.parse(await readFile(file, "utf8"));
	if (marker?.sessionId !== sessionId) throw new Error("会话文件夹归属标记与 sessionId 不一致");
	const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
	try {
		await writeFile(tmp, `${JSON.stringify({ ...marker, workspace: workspacePath, folder: logicalFolder }, null, 2)}\n`, "utf8");
		await renameTransientWithRetry(tmp, file);
	} catch (error) {
		await rm(tmp, { force: true }).catch(() => {});
		throw error;
	}
}

export async function directoryExists(path) {
	try {
		return (await stat(path)).isDirectory();
	} catch (error) {
		if (error?.code === "ENOENT") return false;
		throw error;
	}
}

export async function ensureFolderParent(path) {
	await mkdir(resolve(path, ".."), { recursive: true });
}

// 只读真实日志；.bak、.tmp、.bak-folder-move-* 等安全副本绝不能被追加或改写。
const LOG_RE = /^session(?:\.v[1-9][0-9]*)?\.jsonl(?:\.(?:zst|zstd))?$/u;
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

function decodeFolderLog(buffer) {
	const compressed = buffer.length >= 4 && buffer.subarray(0, 4).equals(ZSTD_MAGIC);
	let text;
	if (!compressed) text = buffer.toString("utf8");
	else {
		const starts = [];
		for (let index = 0; index + 4 <= buffer.length; index += 1) {
			if (buffer.subarray(index, index + 4).equals(ZSTD_MAGIC)) starts.push(index);
		}
		if (starts[0] !== 0) throw new Error("会话日志压缩帧无效");
		text = starts.map((start, index) => zstdDecompressSync(buffer.subarray(start, starts[index + 1] ?? buffer.length)).toString("utf8")).join("\n");
	}
	const events = [];
	for (const line of text.split(/\r?\n/u)) {
		if (line.trim() === "") continue;
		const event = JSON.parse(line);
		if (event !== null && typeof event === "object" && !Array.isArray(event)) events.push(event);
	}
	return { events, maxSeq: events.reduce((max, event) => Number.isSafeInteger(event.seq) ? Math.max(max, event.seq) : max, -1) };
}

/** 文件夹真实移动后，给仍在使用它的会话追加新 cwd；其它用户目录不改。 */
export async function redirectSessionFolderCwd(sessionDir, previousFolder, nextFolder) {
	if (samePath(previousFolder, nextFolder)) return { redirected: 0, backups: [] };
	const plans = [];
	for (const name of (await readdir(sessionDir)).filter((name) => LOG_RE.test(name)).sort()) {
		const file = join(sessionDir, name);
		const original = await readFile(file);
		const decoded = decodeFolderLog(original);
		const changes = decoded.events.filter((event) => event.type === "working-directory/change" && typeof event.data?.cwd === "string");
		if (changes.length === 0) continue;
		const current = changes[changes.length - 1].data.cwd;
		const rel = relative(resolve(previousFolder), resolve(current));
		if (rel.startsWith("..") || isAbsolute(rel)) continue;
		const cwd = rel === "" ? nextFolder : resolve(nextFolder, rel);
		plans.push({ file, original, event: { type: "working-directory/change", seq: decoded.maxSeq + 1, time: Date.now(), data: { cwd } } });
	}
	const prepared = [];
	try {
		for (const plan of plans) {
			const backup = `${plan.file}.bak-folder-move-${Date.now()}-${randomUUID()}`;
			await copyFile(plan.file, backup);
			const tmp = `${plan.file}.${process.pid}.${randomUUID()}.tmp`;
			const appended = Buffer.from(`${JSON.stringify(plan.event)}\n`, "utf8");
			const compressed = plan.original.length >= 4 && plan.original.subarray(0, 4).equals(ZSTD_MAGIC);
			// 原文件是明文就继续写明文；混合编码会让宿主把压缩字节当 JSON。
			await writeFile(tmp, Buffer.concat([plan.original, compressed ? zstdCompressSync(appended) : appended]));
			prepared.push({ ...plan, backup, tmp });
		}
		for (const plan of prepared) {
			await renameTransientWithRetry(plan.tmp, plan.file);
			const check = decodeFolderLog(await readFile(plan.file));
			const latest = check.events.filter((event) => event.type === "working-directory/change").at(-1);
			if (latest?.seq !== plan.event.seq || latest?.data?.cwd !== plan.event.data.cwd) throw new Error(`会话工作目录回读失败：${plan.file}`);
		}
	} catch (error) {
		for (const plan of prepared) {
			await copyFile(plan.backup, plan.file).catch(() => {});
			await rm(plan.tmp, { force: true }).catch(() => {});
		}
		throw error;
	}
	// 安全副本有界保留：每份真实日志保留最新两份移动前副本，既不取消恢复保障，也不无限积累。
	const cleanupErrors = [];
	for (const plan of prepared) {
		const prefix = `${basename(plan.file)}.bak-folder-move-`;
		const names = (await readdir(sessionDir)).filter((name) => name.startsWith(prefix) && /^\d+-[0-9a-f-]+$/u.test(name.slice(prefix.length))).sort().reverse();
		for (const stale of names.slice(2)) {
			try { await unlink(join(sessionDir, stale)); }
			catch (error) { cleanupErrors.push({ path: join(sessionDir, stale), message: error.message }); }
		}
	}
	return { redirected: prepared.length, backups: prepared.map((plan) => plan.backup), cleanupErrors };
}
