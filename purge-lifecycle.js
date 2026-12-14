/**
 * 永久删除的 Agent 生命周期边界。
 *
 * 只保存 AgentRegistry.create()/resume() 公开返回的 AgentHandle，并调用其公开
 * dispose()。不读取宿主私有 Registry Map，不伪造 agent/disposed，也不把取消
 * 当前 turn 或前端 handleRemoved 当作关闭会话。
 */
export class AgentPurgeLifecycle {
	#handles = new Map();
	#pending = new Set();
	#purgedIds;
	#isTrashPath;
	#onNote;
	#agentStates = new WeakMap();
	#installations = new Set();
	#listenedContexts = new WeakSet();
	#lastError = null;

	constructor({ purgedIds, isTrashPath, onNote = () => {} }) {
		this.#purgedIds = purgedIds;
		this.#isTrashPath = isTrashPath;
		this.#onNote = onNote;
	}

	begin(sessionIds) {
		for (const id of sessionIds) this.#pending.add(id);
	}

	end(sessionIds) {
		for (const id of sessionIds) this.#pending.delete(id);
	}

	diagnostics() {
		const states = [...this.#installations];
		return {
			// 任一服务对象完整装配即保留有效关闭能力；晚到的残缺视图不能覆盖它。
			installed: states.some((state) => state.createWrapped && state.resumeWrapped),
			createWrapped: states.some((state) => state.createWrapped),
			resumeWrapped: states.some((state) => state.resumeWrapped),
			capturedHandles: this.#handles.size,
			pendingDeletes: this.#pending.size,
			lastError: this.#lastError,
		};
	}

	#blockedError(sessionId) {
		const error = new Error(`会话 ${sessionId} 正在删除或已经永久删除，不能重新创建或恢复`);
		error.code = "session-purged";
		return error;
	}

	#assertAllowed(sessionId) {
		if (typeof sessionId === "string" && (this.#pending.has(sessionId) || this.#purgedIds.has(sessionId))) {
			throw this.#blockedError(sessionId);
		}
	}

	#capture(handle) {
		const sessionId = handle?.agent?.id;
		if (typeof sessionId !== "string" || sessionId === "" || typeof handle?.dispose !== "function") return handle;
		if (this.#pending.has(sessionId) || this.#purgedIds.has(sessionId)) {
			return Promise.resolve(handle.dispose()).then(
				() => { throw this.#blockedError(sessionId); },
				(error) => { throw new AggregateError([error, this.#blockedError(sessionId)], `删除中的会话 ${sessionId} 关闭失败`); },
			);
		}
		this.#handles.set(sessionId, handle);
		return handle;
	}

	/**
	 * Cordis 的属性访问与 get() 每次都会创建新的服务代理，读取方法也会再创建
	 * 方法代理。通过公开的 cordis.original 符号取回同一真实服务后再去重、装配，
	 * 既避免重复包装，也让写入后的全等校验针对真实函数而不是新代理。
	 */
	#serviceViews(ctx) {
		const views = [];
		const errors = [];
		const originalSymbol = Symbol.for("cordis.original");
		const add = (candidate) => {
			if (candidate === undefined || candidate === null) return;
			const target = candidate[originalSymbol] ?? candidate;
			if (!views.includes(target)) views.push(target);
		};
		try { add(ctx.agents); } catch (error) { errors.push(error); }
		try { add(ctx.get?.("agents")); } catch (error) { errors.push(error); }
		if (views.length === 0 && errors.length > 0) throw errors[0];
		return views;
	}

	install(ctx, logger) {
		let views;
		try {
			views = this.#serviceViews(ctx);
		} catch (error) {
			this.#lastError = error.message;
			return false;
		}
		if (views.length === 0) {
			this.#lastError = "agents service unavailable";
			return false;
		}

		if (!this.#listenedContexts.has(ctx) && typeof ctx.on === "function") {
			this.#listenedContexts.add(ctx);
			ctx.on("agent/disposed", ({ agent }) => {
				if (this.#handles.get(agent?.id)?.agent === agent) this.#handles.delete(agent.id);
			});
			ctx.on("session/disposed", (session) => {
				if (this.#handles.get(session?.id)?.agent?.session === session) this.#handles.delete(session.id);
			});
		}

		let installed = false;
		for (const agents of views) {
			let state = this.#agentStates.get(agents);
			if (state === undefined) {
				state = {
					target: agents,
					createWrapped: false,
					resumeWrapped: false,
					originals: {},
					wrappers: {},
				};
				this.#agentStates.set(agents, state);
				this.#installations.add(state);

				const wrap = (method, idOf) => {
					const original = agents[method];
					if (typeof original !== "function") return false;
					const lifecycle = this;
					const wrapped = async function (options, ...args) {
						const requestedId = idOf(options);
						lifecycle.#assertAllowed(requestedId);
						if (method === "create" && lifecycle.#isTrashPath(options?.meta?.cwd)) {
							const error = new Error("回收站不创建新会话");
							error.code = "trash-workspace-readonly";
							lifecycle.#onNote(`阻止回收站自动补建空白会话: ${requestedId ?? "新 ID"}`);
							throw error;
						}
						const handle = await original.call(this, options, ...args);
						return await lifecycle.#capture(handle);
					};
					try {
						agents[method] = wrapped;
						if (agents[method] !== wrapped) return false;
						state.originals[method] = original;
						state.wrappers[method] = wrapped;
						return true;
					} catch (error) {
						this.#lastError = error.message;
						logger?.warn?.(`无法装配 Agent ${method} 生命周期守卫: ${error.message}`);
						return false;
					}
				};

				state.createWrapped = wrap("create", (options) => options?.sessionId);
				state.resumeWrapped = wrap("resume", (options) => options?.resumeSessionId);
			}
			if (state.createWrapped && state.resumeWrapped) installed = true;
		}
		this.#lastError = installed ? null : "Agent create/resume guard incomplete";
		return installed;
	}

	/** 插件卸载时恢复 AgentRegistry 的真实 create/resume；只在当前仍是我们包装的函数时还原。 */
	uninstall() {
		for (const state of this.#installations) {
			for (const method of ["create", "resume"]) {
				const wrapper = state.wrappers[method];
				const original = state.originals[method];
				if (wrapper === undefined || original === undefined) continue;
				try {
					if (state.target?.[method] === wrapper) state.target[method] = original;
				} catch {
					/* 服务已销毁时无需恢复 */
				}
			}
		}
		this.#installations.clear();
		this.#agentStates = new WeakMap();
		this.#handles.clear();
		this.#pending.clear();
	}

	async close(ctx, sessionId, logger) {
		this.install(ctx, logger);
		let views;
		try {
			views = this.#serviceViews(ctx);
		} catch (error) {
			return { ok: false, code: "close-unavailable", message: `读取 Agent 服务失败：${error.message}` };
		}
		const findAgent = () => {
			for (const agents of views) {
				const found = agents?.get?.(sessionId);
				if (found !== undefined) return found;
			}
			return undefined;
		};
		const agent = findAgent();
		const session = ctx.sessions?.get?.(sessionId);
		if (agent === undefined && session === undefined) {
			this.#handles.delete(sessionId);
			return { ok: true, method: "already-closed" };
		}
		const handle = this.#handles.get(sessionId);
		if (handle === undefined || typeof handle.dispose !== "function" || (agent !== undefined && handle.agent !== agent)) {
			const message = "这个会话是在生命周期守卫装配前打开的，宿主没有提供可安全关闭的句柄；未删除任何文件。请重启 DSH 后再试";
			this.#onNote(`purge ${sessionId}: ${message}`);
			return { ok: false, code: "close-unavailable", message };
		}
		try {
			if (agent?.status === "running" && typeof agent.cancel === "function") agent.cancel({ kind: "user" });
			await handle.dispose();
		} catch (error) {
			if (findAgent() !== undefined || ctx.sessions?.get?.(sessionId) !== undefined) {
				const message = `自动关闭会话失败：${error.message}；未删除任何文件`;
				logger?.warn?.(`purge ${sessionId}: ${message}`);
				this.#onNote(`purge ${sessionId}: dispose failed: ${error.message}`);
				return { ok: false, code: "close-failed", message };
			}
			logger?.warn?.(`purge ${sessionId}: dispose returned an error after teardown: ${error.message}`);
		}
		if (findAgent() !== undefined || ctx.sessions?.get?.(sessionId) !== undefined) {
			const message = "关闭调用已返回，但宿主仍持有这个会话；未删除任何文件";
			this.#onNote(`purge ${sessionId}: ${message}`);
			return { ok: false, code: "close-failed", message };
		}
		this.#handles.delete(sessionId);
		this.#onNote(`purge ${sessionId}: AgentHandle.dispose 完成，SessionStore 与 AgentRegistry 均已释放`);
		return { ok: true, method: "AgentHandle.dispose" };
	}
}
