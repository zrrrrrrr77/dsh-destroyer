import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const tails = new Map();
const context = new AsyncLocalStorage();
const INSTANCE_ID = randomUUID();
const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
const exists = async (path) => stat(path).then(() => true).catch(() => false);

/** Windows 上 stale lock 的 rename 可能迟报 EPERM/EBUSY；只重试瞬态错误，并识别“已落盘但报错”。 */
async function renameLockWithTransientRetry(from, to, hooks = {}) {
	const renameImpl = hooks.rename ?? rename;
	const attempts = Number.isInteger(hooks.attempts) ? Math.max(1, hooks.attempts) : 5;
	const retryDelay = Number.isFinite(hooks.retryDelay) ? Math.max(0, hooks.retryDelay) : 50;
	for (let attempt = 0; attempt < attempts; attempt += 1) {
		try {
			await renameImpl(from, to);
			return { landed: true, lateError: false, attempts: attempt + 1 };
		} catch (error) {
			const sourceExists = await exists(from);
			const targetExists = await exists(to);
			// 一旦能从落盘状态证明 rename 已完成，绝不能由调用方删除 quarantine。
			if (!sourceExists && targetExists) return { landed: true, lateError: true, error, attempts: attempt + 1 };
			if (!["EPERM", "EBUSY"].includes(error?.code) || attempt + 1 >= attempts) throw error;
			await sleep(Math.min(500, retryDelay * 2 ** attempt));
		}
	}
	throw new Error("锁目录 rename 重试控制异常");
}

export const __test = { renameLockWithTransientRetry };

function processAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error?.code !== "ESRCH";
	}
}

async function readOwner(lock) {
	try {
		const owner = JSON.parse(await readFile(join(lock, "owner.json"), "utf8"));
		return owner?.version === 1 && typeof owner.token === "string" ? owner : undefined;
	} catch {
		return undefined;
	}
}

async function acquire(root, options) {
	const lock = join(root, ".dsd-backup.lock");
	const token = `${process.pid}-${INSTANCE_ID}-${randomUUID()}`;
	const timeout = Number.isFinite(options.timeout) ? Math.max(0, options.timeout) : 120_000;
	const retry = Number.isFinite(options.retry) ? Math.max(10, options.retry) : 200;
	const staleAfter = Number.isFinite(options.staleAfter) ? Math.max(1000, options.staleAfter) : 60_000;
	const started = Date.now();
	for (;;) {
		await mkdir(root, { recursive: true });
		let created = false;
		try {
			await mkdir(lock);
			created = true;
		} catch (error) {
			if (error?.code !== "EEXIST") throw error;
		}
		if (created) {
			try {
				const owner = { version: 1, token, pid: process.pid, instanceId: INSTANCE_ID, acquiredAt: new Date().toISOString() };
				await writeFile(join(lock, "owner.json"), `${JSON.stringify(owner, null, 2)}\n`, "utf8");
				await writeFile(join(lock, "heartbeat"), `${Date.now()}\n`, "utf8");
				return { lock, owner };
			} catch (error) {
				// owner.json 已带当前活 PID 时不能放任半初始化锁存在，否则本进程之后的所有备份都会被自己挡住。
				await rm(lock, { recursive: true, force: true }).catch(() => {});
				throw error;
			}
		}
		const owner = await readOwner(lock);
		const info = await stat(lock).catch(() => undefined);
		if (info === undefined) continue;
		let heartbeat = info.mtimeMs;
		try {
			heartbeat = Math.max(heartbeat, Number(await readFile(join(lock, "heartbeat"), "utf8")) || 0);
		} catch {
			/* 正在初始化的锁由目录 mtime 兜底 */
		}
		const alive = owner !== undefined && processAlive(owner.pid);
		if (!alive && Date.now() - heartbeat >= staleAfter) {
			const quarantine = join(root, `.dsd-backup.lock.reclaim-${process.pid}-${randomUUID()}`);
			try {
				await renameLockWithTransientRetry(lock, quarantine);
			} catch (error) {
				// 这里只处理“尚未接管”的失败；已落到 quarantine 的现场绝不在 catch 里盲删。
				if (error?.code === "ENOENT") continue;
				throw error;
			}
			const reclaimed = await readOwner(quarantine);
			// 只清理刚刚接管的同一把死锁；若锁已被换掉，必须有界重试回滚并保留现场。
			if ((owner === undefined && reclaimed === undefined) || (owner !== undefined && reclaimed?.token === owner.token)) {
				await rm(quarantine, { recursive: true, force: true });
			} else {
				try {
					await renameLockWithTransientRetry(quarantine, lock);
				} catch (rollbackError) {
					throw new Error(`死锁接管后回滚失败，隔离现场已保留在 ${quarantine}：${rollbackError.message}`, { cause: rollbackError });
				}
			}
			continue;
		}
		if (Date.now() - started >= timeout) {
			const failure = new Error(`另一个 DSH 实例正在使用这个备份目录：${root}`);
			failure.code = "backup-busy";
			throw failure;
		}
		await sleep(retry);
	}
}

/** 跨进程互斥 + 本进程队列；AsyncLocalStorage 允许同一操作里的维护函数安全重入。 */
export function withBackupRootLock(root, operation, options = {}) {
	const key = resolve(root);
	const inherited = context.getStore();
	if (inherited?.has(key)) return Promise.resolve().then(operation);
	const previous = tails.get(key) ?? Promise.resolve();
	const current = previous.catch(() => {}).then(async () => {
		const held = await acquire(key, options);
		const heartbeat = setInterval(() => {
			void writeFile(join(held.lock, "heartbeat"), `${Date.now()}\n`, "utf8").catch(() => {});
		}, 15_000);
		heartbeat.unref?.();
		try {
			const locks = new Set(inherited ?? []);
			locks.add(key);
			return await context.run(locks, operation);
		} finally {
			clearInterval(heartbeat);
			const currentOwner = await readOwner(held.lock);
			if (currentOwner?.token === held.owner.token) await rm(held.lock, { recursive: true, force: true });
		}
	});
	tails.set(key, current);
	const clear = () => {
		if (tails.get(key) === current) tails.delete(key);
	};
	current.then(clear, clear);
	return current;
}

/** 测试只读锁状态，不暴露任何删除权限。 */
export async function backupLockState(root) {
	const lock = join(resolve(root), ".dsd-backup.lock");
	return { exists: (await stat(lock).then(() => true).catch(() => false)), owner: await readOwner(lock), entries: await readdir(lock).catch(() => []) };
}
