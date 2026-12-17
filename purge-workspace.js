/**
 * 永久删除后的工作区账本清理与回读。
 *
 * 公开 detach/unarchive/unpin 仍然先走；随后按当前宿主的 table/entity/index
 * 结构清理并直接回读原始持久表。写入口的墓碑过滤阻止晚到登记把已删 ID 写回。
 */
function cordisTarget(service) {
	if (service === null || service === undefined) return service;
	try {
		return service[Symbol.for("cordis.original")] ?? service;
	} catch {
		return service;
	}
}

export class WorkspacePurgeBookkeeping {
	#purgedIds;
	#onNote;
	#states = new WeakMap();
	#cleanups = [];

	constructor({ purgedIds, onNote = () => {} }) {
		this.#purgedIds = purgedIds;
		this.#onNote = onNote;
	}

	#stripRecord(record) {
		if (record === null || typeof record !== "object" || !Array.isArray(record.sessionIds)) return record;
		const sessionIds = record.sessionIds.filter((id) => !this.#purgedIds.has(id));
		return sessionIds.length === record.sessionIds.length
			? record
			: { ...record, sessionIds, updatedAt: new Date().toISOString() };
	}

	#stripGlobal(state) {
		if (state === null || typeof state !== "object") return state;
		let next = state;
		for (const key of ["archivedSessionIds", "pinnedSessionIds"]) {
			if (!Array.isArray(next[key])) continue;
			const filtered = next[key].filter((id) => !this.#purgedIds.has(id));
			if (filtered.length !== next[key].length) next = { ...next, [key]: filtered };
		}
		return next;
	}

	#state(registry) {
		let state = this.#states.get(registry);
		if (state === undefined) {
			state = { update: false, put: false, global: false };
			this.#states.set(registry, state);
		}
		return state;
	}

	prepare(ctx, logger) {
		// ctx.get() 每次返回新的 Cordis 服务代理；状态必须挂在同一个真实服务上，
		// 否则每次持久删除/重试都会重复包裹 table.update / table.put / global.set。
		const registry = cordisTarget(ctx.get?.("workspaceRegistry"));
		if (registry === undefined || registry === null) return { ok: false, reason: "no-registry" };
		const table = registry.table;
		if (table === undefined || table === null || typeof table.get !== "function" || typeof table.update !== "function") {
			return { ok: false, reason: "no-table" };
		}
		const state = this.#state(registry);
		if (!state.update) {
			try {
				const original = table.update;
				const bookkeeping = this;
				const wrapped = function (id, mutate, ...args) {
					return original.call(this, id, (current) => bookkeeping.#stripRecord(mutate(current)), ...args);
				};
				table.update = wrapped;
				state.update = table.update === wrapped;
				if (state.update) {
					this.#cleanups.push(() => {
						if (table.update === wrapped) table.update = original;
					});
				}
			} catch (error) {
				logger?.warn?.(`workspace table.update purge guard failed: ${error.message}`);
			}
		}
		if (!state.put && typeof table.put === "function") {
			try {
				const original = table.put;
				const bookkeeping = this;
				const wrapped = function (id, record, ...args) {
					return original.call(this, id, bookkeeping.#stripRecord(record), ...args);
				};
				table.put = wrapped;
				state.put = table.put === wrapped;
				if (state.put) {
					this.#cleanups.push(() => {
						if (table.put === wrapped) table.put = original;
					});
				}
			} catch (error) {
				logger?.warn?.(`workspace table.put purge guard failed: ${error.message}`);
			}
		}
		const global = registry.global;
		if (!state.global && global !== undefined && global !== null && typeof global.set === "function") {
			try {
				const original = global.set;
				const bookkeeping = this;
				const wrapped = function (next, ...args) {
					return original.call(this, bookkeeping.#stripGlobal(next), ...args);
				};
				global.set = wrapped;
				state.global = global.set === wrapped;
				if (state.global) {
					this.#cleanups.push(() => {
						if (global.set === wrapped) global.set = original;
					});
				}
			} catch (error) {
				logger?.warn?.(`workspace global purge guard failed: ${error.message}`);
			}
		}
		const missing = [];
		if (!state.update) missing.push("table.update");
		if (typeof table.put === "function" && !state.put) missing.push("table.put");
		if (global !== undefined && global !== null && typeof global.set === "function" && !state.global) missing.push("global.set");
		return {
			ok: missing.length === 0,
			reason: missing.length === 0 ? undefined : `guard-unavailable:${missing.join(",")}`,
			guards: { ...state },
		};
	}

	/** 插件卸载时恢复 workspace table/global 的真实写入函数；重复启用时重新安装。 */
	uninstall() {
		for (const cleanup of this.#cleanups.splice(0).reverse()) {
			try {
				cleanup();
			} catch {
				/* 服务已销毁时无需恢复 */
			}
		}
		this.#states = new WeakMap();
	}

	#rawEntries(registry) {
		const table = registry.table;
		if (typeof table.entries === "function") return [...table.entries()];
		return (registry.list?.() ?? []).map((workspace) => [workspace.id, table.get(workspace.id)]);
	}

	async detach(ctx, sessionId, logger) {
		const prepared = this.prepare(ctx, logger);
		const registry = ctx.get?.("workspaceRegistry");
		const result = {
			ok: false,
			sessionId,
			guards: prepared.guards ?? {},
			steps: [],
			failures: prepared.ok ? [] : [prepared.reason],
			rawRemaining: [],
			globalRemaining: [],
			indexRemaining: [],
		};
		if (registry === undefined || registry === null || registry.table === undefined) return result;
		this.#onNote(`purge ${sessionId}: 开始清理工作区登记`);

		for (const method of ["unarchiveSession", "unpinSession"]) {
			if (typeof registry[method] !== "function") continue;
			try {
				await registry[method](sessionId);
				result.steps.push({ step: method, ok: true });
			} catch (error) {
				result.failures.push(`${method}:${error.message}`);
				result.steps.push({ step: method, ok: false, error: error.message });
			}
		}

		let workspaces = [];
		try {
			workspaces = registry.list?.() ?? [];
		} catch (error) {
			result.failures.push(`list:${error.message}`);
		}
		let rawEntries = [];
		try {
			rawEntries = this.#rawEntries(registry);
		} catch (error) {
			result.failures.push(`raw-read:${error.message}`);
		}
		// 只刷新确实记着这个会话的工作区；无关工作区的 setTitle 会让宿主按
		// 当前 sessionPaths 重剪成员，可能把那里活跃的延迟搬移会话误剪进「未分组」。
		const affectedIds = new Set();
		for (const workspace of workspaces) {
			if (Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sessionId)) affectedIds.add(workspace.id);
		}
		for (const [workspaceId, record] of rawEntries) {
			if (record?.sessionIds?.includes(sessionId) === true) affectedIds.add(workspaceId);
		}
		for (const workspace of workspaces) {
			if (!affectedIds.has(workspace.id)) continue;
			const step = { step: "detachSession", workspaceId: workspace.id };
			try {
				if (typeof workspace.detachSession === "function") await workspace.detachSession(sessionId);
				step.ok = true;
			} catch (error) {
				step.ok = false;
				step.error = error.message;
				result.failures.push(`detach ${workspace.id}:${error.message}`);
			}
			try {
				step.rawRemaining = registry.table.get(workspace.id)?.sessionIds?.includes(sessionId) === true;
			} catch (error) {
				step.readError = error.message;
				result.failures.push(`read ${workspace.id}:${error.message}`);
			}
			result.steps.push(step);
		}

		// 公开 detach 可能拿到过期实体快照，也可能静默 no-op；以原始表为准再清一次。
		try {
			for (const [workspaceId, record] of this.#rawEntries(registry)) {
				if (record?.sessionIds?.includes(sessionId) !== true) continue;
				await registry.table.update(workspaceId, (current) => current);
			}
		} catch (error) {
			result.failures.push(`raw-table:${error.message}`);
		}

		for (const workspace of workspaces) {
			if (!affectedIds.has(workspace.id)) continue;
			if (typeof workspace.setTitle !== "function") continue;
			try {
				await workspace.setTitle(workspace.title);
			} catch (error) {
				logger?.warn?.(`refresh workspace ${workspace.id} after purge failed: ${error.message}`);
			}
		}
		for (const key of ["headers", "sessionPaths", "invalidSessionPaths"]) {
			const index = registry[key];
			if (index instanceof Map) index.delete(sessionId);
		}
		if (registry.missingSessionPaths instanceof Set) registry.missingSessionPaths.delete(sessionId);

		try {
			result.rawRemaining = this.#rawEntries(registry)
				.filter(([, record]) => record?.sessionIds?.includes(sessionId) === true)
				.map(([workspaceId]) => workspaceId);
		} catch (error) {
			result.failures.push(`verify-table:${error.message}`);
			result.rawRemaining = ["verification-failed"];
		}
		for (const key of ["headers", "sessionPaths", "invalidSessionPaths"]) {
			if (registry[key] instanceof Map && registry[key].has(sessionId)) result.indexRemaining.push(key);
		}
		if (registry.missingSessionPaths instanceof Set && registry.missingSessionPaths.has(sessionId)) {
			result.indexRemaining.push("missingSessionPaths");
		}
		try {
			const global = registry.global?.get?.();
			for (const [key, values] of [
				["archivedSessionIds", global?.archivedSessionIds ?? registry.archivedSessionIds],
				["pinnedSessionIds", global?.pinnedSessionIds ?? registry.pinnedSessionIds],
			]) {
				if (Array.isArray(values) && values.includes(sessionId)) result.globalRemaining.push(key);
			}
		} catch (error) {
			result.failures.push(`verify-global:${error.message}`);
		}
		result.ok = prepared.ok && result.failures.length === 0
			&& result.rawRemaining.length === 0 && result.globalRemaining.length === 0 && result.indexRemaining.length === 0;
		this.#onNote(`purge ${sessionId}: 登记清理${result.ok ? "并回读确认完成" : "未完成"}；raw=${JSON.stringify(result.rawRemaining)}；index=${JSON.stringify(result.indexRemaining)}；global=${JSON.stringify(result.globalRemaining)}`);
		return result;
	}
}
