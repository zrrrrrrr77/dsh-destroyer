/** “忽略这一轮”的持久化格式、状态查询与可恢复撤销。 */
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { copyFile, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from "node:zlib";

export const IGNORE_NOTE = "〔已忽略〕用户忽略了这一轮对话，相关提问、回答与工具调用都不再提供。";
export const IGNORE_ID_PREFIX = "dsh-destroyer-ignored-";
export const IGNORED_TURN_RECORD_TYPE = "plugin:dsh-destroyer/ignored-turn";
const LOG_RE = /^session(?:\.v([1-9][0-9]*))?\.jsonl(\.zstd)?$/u;
const ZSTD_MAGIC = 0xfd2fb528;
const RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY"]);

async function renameWithTransientRetry(source, destination, { attempts = 5, baseDelayMs = 50 } = {}) {
	const maxAttempts = Number.isSafeInteger(attempts) && attempts > 0 ? attempts : 5;
	for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
		try {
			return await rename(source, destination);
		} catch (error) {
			if (!RENAME_RETRY_CODES.has(error?.code) || attempt === maxAttempts - 1) throw error;
			await new Promise((resolve) => setTimeout(resolve, Math.min(1000, baseDelayMs * (2 ** attempt))));
		}
	}
}

export function createIgnoreMessageId() {
	return `${IGNORE_ID_PREFIX}${randomUUID()}`;
}

/** kind 必须保持 user，否则宿主会把占位显示成“执行上下文”而不是普通用户消息。 */
export function ignoredTurnSource(originalMessageId, ignoredMessageId) {
	return {
		kind: "user",
		dshDestroyerIgnoredFrom: originalMessageId,
		dshDestroyerIgnoreId: ignoredMessageId,
	};
}

export function isIgnoredTurnEvent(event, originalMessageId) {
	if (event?.type !== "user/message" || event?.surfaceOp === "append" || event?.surfaceOp === undefined) return false;
	const data = event.data;
	const source = data?.source;
	if (typeof data?.id !== "string" || !data.id.startsWith(IGNORE_ID_PREFIX)) return false;
	if (typeof source?.dshDestroyerIgnoredFrom !== "string" || source.dshDestroyerIgnoreId !== data.id) return false;
	return originalMessageId === undefined || source.dshDestroyerIgnoredFrom === originalMessageId;
}

export function isRestoredIgnoredTurnRecord(event, originalMessageId) {
	if (event?.type !== IGNORED_TURN_RECORD_TYPE || event?.ignorable !== true) return false;
	if (event.surfaceOp !== undefined || event.sourceEventSeqs !== undefined) return false;
	const original = event.data?.originalMessage;
	if (typeof event.data?.messageId !== "string" || event.data.messageId !== original?.id) return false;
	if (typeof original?.source?.dshDestroyerIgnoredFrom !== "string") return false;
	return originalMessageId === undefined || original.source.dshDestroyerIgnoredFrom === originalMessageId;
}

/** 当前表层仍由该忽略占位遮蔽时才算“已忽略”；恢复后的插件记录不会进入表层。 */
export function activeIgnoredTurnIds(events) {
	const surface = foldSurfaceStrict(events);
	const ids = new Set();
	for (const event of surface) {
		if (isIgnoredTurnEvent(event)) ids.add(event.data.source.dshDestroyerIgnoredFrom);
	}
	return [...ids];
}

function activeIgnoredTurnEvents(events, originalMessageId) {
	const surface = foldSurfaceStrict(events);
	return surface.filter((event) => isIgnoredTurnEvent(event, originalMessageId));
}

/** 恢复不是删除事件：原位换成宿主会保留但跳过的合法插件记录，后续 seq 完全不动。 */
export function ignoredTurnToRestoredRecord(event) {
	if (!isIgnoredTurnEvent(event)) throw new Error("目标不是本插件创建的忽略占位，拒绝修改");
	return {
		type: IGNORED_TURN_RECORD_TYPE,
		seq: event.seq,
		time: event.time,
		ignorable: true,
		data: {
			version: 1,
			messageId: event.data.id,
			originalMessage: event.data,
			surfaceOp: event.surfaceOp,
			...(event.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: event.sourceEventSeqs }),
		},
	};
}

/** 修复 v1.5 写入的缺 id 占位；只用于已明确核对的单个事件。 */
export function repairLegacyIgnoredTurnEvent(event, originalMessageId, ignoredMessageId) {
	if (event?.type !== "user/message" || event?.surfaceOp?.op !== "replace") throw new Error("目标不是忽略替换事件");
	if (event.data?.role !== "user" || !Array.isArray(event.data?.content)) throw new Error("目标用户消息结构不完整");
	if (event.data.content.length !== 1 || event.data.content[0]?.type !== "text" || event.data.content[0]?.text !== IGNORE_NOTE) {
		throw new Error("目标内容不是本插件的忽略占位");
	}
	if (event.data.id !== undefined && event.data.id !== ignoredMessageId) throw new Error("目标已有不同的消息 id");
	return {
		...event,
		data: {
			...event.data,
			id: ignoredMessageId,
			source: ignoredTurnSource(originalMessageId, ignoredMessageId),
		},
	};
}

/** 严格折叠表层；恢复前必须证明所有替换端点都能定位，不能静默跳过异常。 */
export function foldSurfaceStrict(events) {
	const nodes = [];
	for (const event of events) {
		const op = event?.surfaceOp;
		if (op === "append") {
			nodes.push(event);
			continue;
		}
		if (op === undefined || op === null) continue;
		if (typeof op !== "object" || op.op !== "replace" || !Number.isSafeInteger(op.startSeq) || !Number.isSafeInteger(op.endSeq)) {
			throw new Error(`事件 seq ${String(event?.seq)} 的 surfaceOp 非法`);
		}
		const start = nodes.findIndex((node) => node.seq === op.startSeq);
		const end = nodes.findIndex((node) => node.seq === op.endSeq);
		if (start < 0 || end < start) throw new Error(`事件 seq ${event.seq} 的替换区间不在当前表层`);
		nodes.splice(start, end - start + 1, event);
	}
	return nodes;
}

/** 与宿主 scanZstdFrames 一致地扫描真实帧边界，不能在压缩 payload 里猜 magic。 */
export function scanZstdFrameRanges(buffer) {
	const frames = [];
	let offset = 0;
	while (offset < buffer.length) {
		const start = offset;
		if (buffer.length - offset < 4) throw new Error("zstd 日志尾部不完整");
		if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) throw new Error(`zstd 帧头错误（byte ${offset}）`);
		offset += 4;
		if (offset === buffer.length) throw new Error("zstd 帧描述头不完整");
		const descriptor = buffer.readUInt8(offset++);
		if ((descriptor & 0x18) !== 0) throw new Error("zstd 帧含保留位");
		const contentSizeFlag = descriptor >>> 6;
		const singleSegment = (descriptor & 0x20) !== 0;
		const checksum = (descriptor & 0x04) !== 0;
		const dictionaryFlag = descriptor & 0x03;
		const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
		const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
		const headerBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
		if (buffer.length - offset < headerBytes) throw new Error("zstd 帧头被截断");
		offset += headerBytes;
		for (;;) {
			if (buffer.length - offset < 3) throw new Error("zstd 块头被截断");
			const blockHeader = buffer.readUIntLE(offset, 3);
			offset += 3;
			const lastBlock = (blockHeader & 1) !== 0;
			const blockType = (blockHeader >>> 1) & 0x03;
			const blockSize = blockHeader >>> 3;
			if (blockType === 0x03) throw new Error("zstd 块类型非法");
			const payloadBytes = blockType === 0x01 ? 1 : blockSize;
			if (buffer.length - offset < payloadBytes) throw new Error("zstd 块内容被截断");
			offset += payloadBytes;
			if (lastBlock) break;
		}
		if (checksum) {
			if (buffer.length - offset < 4) throw new Error("zstd 校验和被截断");
			offset += 4;
		}
		frames.push({ start, end: offset });
	}
	if (frames.length === 0) throw new Error("空 zstd 日志");
	return frames;
}

function parseRecords(text) {
	if (!text.endsWith("\n")) throw new Error("JSONL 最后一条记录没有换行，拒绝改写疑似撕裂的日志");
	const records = [];
	for (const line of text.split("\n")) {
		if (line === "") continue;
		const value = JSON.parse(line.endsWith("\r") ? line.slice(0, -1) : line);
		if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("JSONL 含非对象记录");
		records.push(value);
	}
	return records;
}

function decodeLog(buffer, compressed) {
	if (!compressed) {
		const text = buffer.toString("utf8");
		if (!Buffer.from(text, "utf8").equals(buffer)) throw new Error("日志不是有效 UTF-8");
		const records = parseRecords(text);
		return { records, frames: [], compressed };
	}
	const ranges = scanZstdFrameRanges(buffer);
	const frames = ranges.map((range) => {
		const bytes = buffer.subarray(range.start, range.end);
		const decoded = zstdDecompressSync(bytes);
		const text = decoded.toString("utf8");
		if (!Buffer.from(text, "utf8").equals(decoded)) throw new Error("日志帧不是有效 UTF-8");
		// 宿主要求完整帧在记录边界结束；跨帧半行不能安全做“只重压一帧”。
		if (!text.endsWith("\n")) throw new Error("完整 zstd 帧里有半条 JSONL 记录");
		return { ...range, text };
	});
	const records = parseRecords(frames.map((frame) => frame.text).join(""));
	return { records, frames, compressed };
}

function eventSequence(records) {
	if (records.length < 2 || records[0]?.type !== "session") throw new Error("会话日志缺少独立 session 头");
	const events = records.slice(1);
	for (let index = 0; index < events.length; index += 1) {
		if (events[index]?.seq !== index || typeof events[index]?.type !== "string") {
			throw new Error(`会话事件 seq 不连续：位置 ${index}，实际 ${String(events[index]?.seq)}`);
		}
	}
	return events;
}

function sameSeqs(left, right) {
	return left.length === right.length && left.every((event, index) => event.seq === right[index].seq);
}

/** 证明撤销后恢复的正是被遮蔽区间，且其它表层节点与后续轮次顺序不变。 */
function validateRestoredSurface(beforeEvents, afterEvents, targetSeq) {
	const before = foldSurfaceStrict(beforeEvents);
	const targetIndex = before.findIndex((event) => event.seq === targetSeq);
	if (targetIndex < 0) throw new Error("忽略占位已经不在当前表层，拒绝恢复");
	const target = beforeEvents[targetSeq];
	const prior = foldSurfaceStrict(beforeEvents.slice(0, targetSeq));
	const start = prior.findIndex((event) => event.seq === target.surfaceOp.startSeq);
	const end = prior.findIndex((event) => event.seq === target.surfaceOp.endSeq);
	if (start < 0 || end < start) throw new Error("无法还原忽略前的表层区间");
	const expected = [...before];
	expected.splice(targetIndex, 1, ...prior.slice(start, end + 1));
	const actual = foldSurfaceStrict(afterEvents);
	if (!sameSeqs(expected, actual)) throw new Error("恢复后的表层顺序与忽略前不一致");
	return { restoredSeqs: prior.slice(start, end + 1).map((event) => event.seq) };
}

/** 只重压目标事件所在帧；其它帧的字节逐段原样拼回。 */
export function rewriteSingleLogEvent(buffer, { compressed = true, seq, transform, validate } = {}) {
	const decoded = decodeLog(buffer, compressed);
	const beforeEvents = eventSequence(decoded.records);
	if (!Number.isSafeInteger(seq) || seq < 0 || seq >= beforeEvents.length) throw new Error("目标 seq 不存在");
	const beforeEvent = beforeEvents[seq];
	const afterEvent = transform(beforeEvent);
	if (afterEvent === null || typeof afterEvent !== "object" || Array.isArray(afterEvent)) throw new Error("修复器没有返回事件对象");
	if (afterEvent.seq !== beforeEvent.seq || afterEvent.time !== beforeEvent.time) throw new Error("不允许修改目标事件的 seq 或 time");
	const afterEvents = [...beforeEvents];
	afterEvents[seq] = afterEvent;
	const validation = validate?.(beforeEvents, afterEvents, seq);

	let bytes;
	if (!compressed) {
		const lines = buffer.toString("utf8").split(/(?<=\n)/u);
		let eventIndex = -1;
		let changed = false;
		const output = lines.map((line) => {
			if (line === "") return line;
			const record = JSON.parse(line.trimEnd());
			if (record.type === "session" && eventIndex === -1) return line;
			eventIndex += 1;
			if (eventIndex !== seq) return line;
			changed = true;
			const newline = line.endsWith("\r\n") ? "\r\n" : "\n";
			return `${JSON.stringify(afterEvent)}${newline}`;
		});
		if (!changed) throw new Error("没有找到目标 JSONL 行");
		bytes = Buffer.from(output.join(""), "utf8");
	} else {
		let target = null;
		for (let frameIndex = 0; frameIndex < decoded.frames.length; frameIndex += 1) {
			const frame = decoded.frames[frameIndex];
			let offset = 0;
			while (offset < frame.text.length) {
				const newline = frame.text.indexOf("\n", offset);
				if (newline < 0) throw new Error("完整帧含有未终止记录");
				const end = newline + 1;
				const raw = frame.text.slice(offset, end);
				const record = JSON.parse(raw.trimEnd());
				if (record.seq === seq) {
					if (target !== null) throw new Error("目标 seq 出现多次");
					target = { frameIndex, start: offset, end };
				}
				offset = end;
			}
		}
		if (target === null) throw new Error("没有找到目标压缩帧记录");
		const parts = [];
		for (let index = 0; index < decoded.frames.length; index += 1) {
			const frame = decoded.frames[index];
			if (index !== target.frameIndex) {
				parts.push(buffer.subarray(frame.start, frame.end));
				continue;
			}
			const text = `${frame.text.slice(0, target.start)}${JSON.stringify(afterEvent)}\n${frame.text.slice(target.end)}`;
			parts.push(zstdCompressSync(Buffer.from(text, "utf8"), { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } }));
		}
		bytes = Buffer.concat(parts);
	}

	const reread = eventSequence(decodeLog(bytes, compressed).records);
	if (!isDeepStrictEqual(reread, afterEvents)) throw new Error("改写后的回读结果与计划不一致");
	return { bytes, beforeEvent, afterEvent, beforeEvents, afterEvents, validation };
}

async function pathExists(path) {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}

async function uniqueBackupPath(file, label) {
	const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
	for (let index = 1; ; index += 1) {
		const suffix = index === 1 ? "" : `-${index}`;
		const candidate = `${file}.bak-${label}-${stamp}${suffix}`;
		if (!(await pathExists(candidate))) return candidate;
	}
}

/** 备份 → 临时文件回读 → 检查源未变 → 原子替换 → 再回读；失败时保留备份。 */
export async function rewriteSingleLogEventFile(file, options) {
	const original = await readFile(file);
	const compressed = file.endsWith(".zstd");
	const plan = rewriteSingleLogEvent(original, { ...options, compressed });
	const backup = await uniqueBackupPath(file, options.backupLabel ?? "event-edit");
	const tmp = `${file}.${process.pid}-${randomUUID()}.tmp`;
	let published = false;
	try {
		await copyFile(file, backup, fsConstants.COPYFILE_EXCL);
		await writeFile(tmp, plan.bytes, { flag: "wx" });
		const staged = eventSequence(decodeLog(await readFile(tmp), compressed).records);
		if (!isDeepStrictEqual(staged, plan.afterEvents)) throw new Error("临时文件回读校验失败");
		if (!(await readFile(file)).equals(original)) throw new Error("写入前会话日志发生变化，已取消修改");
		await renameWithTransientRetry(tmp, file);
		published = true;
		const finalEvents = eventSequence(decodeLog(await readFile(file), compressed).records);
		if (!isDeepStrictEqual(finalEvents, plan.afterEvents)) throw new Error("最终文件回读校验失败");
		return { ...plan, file, backup, bytes: undefined };
	} catch (error) {
		await unlink(tmp).catch(() => {});
		if (published) {
			const rollback = `${file}.${process.pid}-${randomUUID()}.rollback`;
			try {
				await writeFile(rollback, original, { flag: "wx" });
				await renameWithTransientRetry(rollback, file);
			} catch (rollbackError) {
				throw new AggregateError([error, rollbackError], `修改后校验失败，且回滚失败；原始备份在 ${backup}`);
			}
		}
		throw error;
	}
}

async function currentLogFile(dir) {
	const names = (await readdir(dir)).filter((name) => LOG_RE.test(name));
	if (names.length === 0) throw new Error("会话目录里没有受支持的日志");
	const rows = names.map((name) => {
		const match = LOG_RE.exec(name);
		return { name, version: match[1] === undefined ? 0 : Number(match[1]) };
	});
	const current = Math.max(...rows.map((row) => row.version));
	const selected = rows.filter((row) => row.version === current);
	if (selected.length !== 1) throw new Error("同一代会话日志有多份，拒绝猜测要修改哪一份");
	return join(dir, selected[0].name);
}

async function readCurrentEvents(dir) {
	const file = await currentLogFile(dir);
	const buffer = await readFile(file);
	return { file, events: eventSequence(decodeLog(buffer, file.endsWith(".zstd")).records) };
}

export async function listIgnoredTurnsInDirectory(dir) {
	const { events } = await readCurrentEvents(dir);
	return activeIgnoredTurnIds(events);
}

/** 离线撤销一个忽略占位；重复恢复只回读确认，绝不再写文件。 */
export async function restoreIgnoredTurnInDirectory(dir, originalMessageId, logger = console) {
	const { file, events } = await readCurrentEvents(dir);
	const active = activeIgnoredTurnEvents(events, originalMessageId);
	if (active.length > 1) return { ok: false, code: "ignore-ambiguous", message: "找到多个相同的忽略占位，为避免改错已停止" };
	if (active.length === 0) {
		const restored = events.some((event) => isRestoredIgnoredTurnRecord(event, originalMessageId));
		if (restored) return { ok: true, alreadyRestored: true, sessionRestored: true };
		return { ok: false, code: "ignore-not-found", message: "找不到仍可恢复的忽略占位（可能已恢复或被后续压缩覆盖）" };
	}
	const target = active[0];
	try {
		const result = await rewriteSingleLogEventFile(file, {
			seq: target.seq,
			backupLabel: "ignore-restore",
			transform: ignoredTurnToRestoredRecord,
			validate: validateRestoredSurface,
		});
		logger?.info?.(`restored ignored turn ${originalMessageId} at seq ${target.seq}; backup=${result.backup}`);
		return {
			ok: true,
			alreadyRestored: false,
			seq: target.seq,
			ignoredMessageId: target.data.id,
			restoredSeqs: result.validation?.restoredSeqs ?? [],
			backup: result.backup,
		};
	} catch (error) {
		logger?.warn?.(`restore ignored turn failed: ${error.message}`);
		return { ok: false, code: "restore-write-failed", message: `恢复失败，原日志已保留：${error.message}` };
	}
}
