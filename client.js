/**
 * dsh-destroyer —— 客户端半边
 *
 * 在侧栏会话菜单提供「移到回收站」；回收站内提供「恢复 / 永久删除」。
 * 普通回收直接完成且成功不打扰，永久删除走 `/api/destroyer/purge`；
 * 已停用的 `/api/destroyer/delete` 不再有任何客户端调用链。
 *
 * 手写 IIFE：不经过构建，由 dsh-client-modules 当普通脚本加载；执行时只向
 * window.__ModuleLoader__ 注册工厂，模块体在首次 require 时才真正跑。
 */
(function () {
	var injectedReact = null;
	var injectedRequire = null;
	var clientCtx = null;

	// #region 本地化（英文 / 简体中文）
	/**
	 * 客户端 UI 文案注册到 DSH 的 locale 服务。静态文案的键直接使用简体中文原文，
	 * 动态文案使用带占位符的语义键；中文字典会自动以原文补齐。
	 */
	var UI_LOCALE_NAMESPACE = "dsh-destroyer";
	var UI_STATIC_EN = {
		"备份状态": "Backup status",
		"关闭": "Close",
		"取消": "Cancel",
		"从回收站恢复": "Restore from the recycle bin",
		"永久删除": "Delete permanently",
		"移到回收站": "Move to the recycle bin",
		"移到其他工作区…": "Move to another workspace…",
		"备份这个对话": "Back up this session",
		"修复失效图片": "Repair broken images",
		"正在忽略…": "Ignoring…",
		"正在移入回收站…": "Moving to the recycle bin…",
		"正在移动…": "Moving…",
		"正在处理…": "Working…",
		"忽略这一轮": "Ignore this turn",
		"移到该工作区": "Move to this workspace",
		"没能移入回收站": "Couldn't move to the recycle bin",
		"回收站": "Recycle bin",
		"移动会话": "Move session",
		"恢复这一轮": "Restore this turn",
		"已忽略": "Ignored",
		"忽略这一轮？": "Ignore this turn?",
		"移到回收站？": "Move to the recycle bin?",
		"永久删除？": "Delete permanently?",
		"移到其他工作区？": "Move to another workspace?",
		"会话工具": "Session tools",
		"正在恢复…": "Restoring…",
		"恢复这一轮（重新带入后续上下文）": "Restore this turn (bring it back into later context)",
		"忽略这一轮（不再带入后续上下文）": "Ignore this turn (leave it out of later context)",
		"备份": "Backup",
		"这一轮已从后续模型上下文里移除，原始聊天记录仍然保留。该轮回复下方的图标已变成「恢复这一轮」，点击即可还原。": "This turn has been removed from the model's later context; the original chat history is still intact. The icon below this reply has changed to “Restore this turn”; click it to restore the turn.",
		"这一轮的提问、回答与工具调用将从后续模型上下文里移除，原始聊天记录仍保留在界面和日志中。操作前会自动备份成一份 Markdown；之后可点击原位置的「恢复这一轮」图标还原。恢复时会暂时关闭会话并刷新页面。": "This turn's question, answer, and tool calls will be removed from the model's later context; the original chat history remains in the interface and logs. Before the operation, a Markdown backup is created automatically. You can restore it later by clicking the “Restore this turn” icon in its original position. Restoring temporarily closes the session and refreshes the page.",
		"选择目标工作区。会话会改成属于它：会话头里的工作目录被一起改写（原文件留一份 .bak），随后它出现在目标工作区里。": "Choose the destination workspace. The session will be reassigned to it: the working directory in the session header is rewritten (a .bak copy of the original file is kept), and the session then appears in the destination workspace.",
		"当前操作不可用，请关闭后重试。": "This action is currently unavailable. Close this dialog and try again.",
		"没读到工作区列表（宿主版本不匹配？）": "Could not read the workspace list (host version mismatch?).",
		"没有其他工作区可以移动；先在侧栏创建一个工作区。": "There is no other workspace to move this session to. Create a workspace in the sidebar first.",
		"先选一个工作区": "Select a workspace first",
		"磁盘上找不到这个对话的数据（可能已经被删过一次）。侧栏那行残留已移除。": "The data for this session could not be found on disk (it may already have been deleted). The stale sidebar row was removed.",
		"宿主还没认到它的新位置，重启 DSH 后会自动完成": "The host does not recognize the new location yet; the move will finish automatically after a DSH restart.",
		"没有发现失效的图片引用，这个对话不需要修复。": "No broken image references were found; this session does not need repair.",
		"宿主仍在运行旧版插件，无法离线修复。请完全退出并重启 DSH 后再试。": "The host is still running an older plugin version, so offline repair is unavailable. Fully quit and restart DSH, then try again.",
		"这个对话正在生成回复，等它停下来之后再修。": "This session is still generating a reply. Wait for it to finish before repairing images.",
		"未知原因": "Unknown reason",
		"未知": "Unknown",
		"读取回收站失败": "Failed to read the recycle bin",
		"备份目录": "backup folder",
		"原工作区": "original workspace",
		"会话": "session",
		"独立文件夹未能删除": "the separate session folder could not be removed",
		"忽略失败": "Failed to ignore the turn",
		"永久删除失败": "Permanent deletion failed"
	};
	/** 带占位符的动态文案：同一组语义键同时登记英文与简体中文模板。 */
	var UI_DYNAMIC_EN = {
		"common.unknownReason": "Unknown reason",
		"common.unknown": "Unknown",
		"common.sessionFallback": "session",
		"common.originalWorkspace": "original workspace",
		"common.backupFolder": "backup folder",
		"common.listSeparator": "; ",
		"common.itemSeparator": ", ",
		"common.colon": ": ",
		"common.sentenceSeparator": " ",
		"client.endpointMissing": "The host does not expose this endpoint. The plugin is an old version; host code changes require a full DSH restart.",
		"client.nonJsonResponse": "The host returned a non-JSON response (HTTP {status}).",
		"client.hostRequestFailed": "Host request failed: {error}.",
		"move.note.unconfirmed": "The session moved, but I could not confirm that it appears first in the regular session area: {reason}",
		"move.note.reason.membership-timeout": "After a short wait, the target workspace still does not show this session. Refresh the sidebar to check where it was moved.",
		"move.note.reason.view-unavailable": "After retrying, DSH's regular-area ordering view is still unavailable. Fully restart DSH and check.",
		"move.note.reason.sessions-unavailable": "After retrying, DSH's session list service is still unavailable. Fully restart DSH and check.",
		"move.note.reason.workspaces-unavailable": "After retrying, DSH's workspace list service is still unavailable. Fully restart DSH and check.",
		"move.note.reason.order-api-unavailable": "This DSH version does not provide a manual ordering API.",
		"move.note.reason.order-write-failed": "The DSH regular-area ordering API call failed. See the console for details.",
		"move.note.reason.order-not-confirmed": "DSH did not confirm the new order for the target workspace and flat view.",
		"move.note.reason.target-only": "The target workspace is first in the regular area, but the flat view's order was not confirmed.",
		"move.note.reason.unknown": "Unknown ordering error.",
		"move.success": "Session moved.",
		"move.page.selected": "Destination: {title}",
		"move.page.previous": "Previous",
		"move.page.next": "Next",
		"move.page.status": "Page {page} of {pages}",
		"move.failed": "Move failed: {message}{reverted}",
		"move.failed.reverted": " (the session was put back exactly as it was; nothing was changed)",
		"ignore.failed": "Failed to ignore the turn",
		"ignore.restore.failed": "Restore failed: {message}. The original log and backups are preserved.",
		"ignore.restore.notReopened": "The original turn was restored, but the conversation did not reopen automatically. Click the conversation again; you do not need to close it manually.",
		"trash.success": "Moved to the recycle bin.",
		"trash.days.one": "Permanent deletion in {days} day",
		"trash.days.many": "Permanent deletion in {days} days",
		"trash.notFound": "The data for this session could not be found on disk (it may already have been deleted). The stale sidebar row was removed.",
		"trash.stuck": "The host does not recognize the new location yet; the move will finish automatically after a DSH restart.",
		"trash.load.failedDetail": "Failed to read the recycle bin: {error}",
		"trash.dialog.description": "“{title}” will move into the Recycle bin folder at the bottom of the sidebar (descendant sessions still in the recycle bin will move with it): it disappears from the original workspace, and after 7 days it and its folder in the original workspace are permanently deleted. You can restore it at any time in the meantime. If it is currently open, a gray placeholder remains and it moves into the recycle bin within seconds after you close it.",
		"restore.failed": "Restore failed: {message}",
		"restore.partial.summary": "Partial restore: {restored} restored, {pending} waiting to complete, {failed} failed.",
		"restore.partial.reasons": "Failure reasons: {reasons}.",
		"restore.partial.pending": "Waiting items still require a DSH restart; their recycle-bin records will remain.",
		"restore.partial.failed": "Failed items remain in the recycle bin; you can retry later.",
		"restore.needsRestart": "The session's files were moved back to the original folder, but the original workspace has not confirmed that it is visible; the recycle-bin record is still preserved. Destination: “{destination}”. Restart DSH once to complete the restore; no data will be lost.",
		"restore.success": "Restored to “{destination}”.",
		"restore.opened": "Opened the restored session for you.",
		"restore.manualOpen": "Open the restored session from this workspace in the sidebar.",
		"restore.note.unconfirmed": "The session was restored, but I could not confirm that it appears first in the destination workspace's regular session area: {reason}",
		"purge.failed": "Permanent deletion failed",
		"purge.folder.reasonFallback": "the separate session folder could not be removed",
		"purge.folder.note": "The session was permanently deleted, but its separate session folder could not be removed: {reasons}. Session data was deleted successfully; the remaining folder will not be treated as cleaned up.",
		"purge.dialog.description": "“{title}” will be permanently deleted: the chat history, separate backups, attachments referenced only by it, screenshots, and its entire folder in the original workspace; descendant sessions still in the recycle bin will be handled as well. Copies in historical full snapshots are unaffected.",
		"backup.skippedLimit": "Backup skipped because the per-session size limit was exceeded: {reason}. No new copy was created; existing reliable backups are unaffected.",
		"backup.complete": "Backed up to: {dir}. This manual backup is kept for {days} day(s) and is cleaned up during a later backup after that; the files can be copied back directly to restore.",
		"backup.partialSkip": "Some copies were skipped because the per-session size limit was exceeded: {reason}. The other {count} copy(ies) were backed up and verified; existing reliable backups are unaffected.",
		"backup.incomplete": "Backup copies were created but did not all pass verification: {expected} expected, {actual} created, {verified} verified.",
		"backup.incomplete.reason": "Reason: {reason}.",
		"backup.incomplete.warning": "Incomplete or unverified copies cannot be treated as reliable backups. Check free disk space, backup folder permissions, and file locks, then retry.",
		"backup.failed": "Backup failed: {message}",
		"backup.policySkip": "Under your per-session size limit, {count} session(s) exceeded the limit{limit}, so no per-operation backup was made. The operation continued; daily full snapshots are unaffected.",
		"backup.policySkip.limit": " (limit {bytes})",
		"backup.mode.hardlink": "Content-verified hardlink deduplication: each snapshot stays complete; a file shares storage only when its SHA-256 matches the corresponding file in an earlier snapshot",
		"backup.mode.fullCopy": "Full copy (this drive does not support hard links; each snapshot is a complete copy)",
		"backup.mode.unknown": "Unknown",
		"backup.health.sizeExplanation.hardlink": "Logical size is calculated from complete directory trees; content-identical files may be hardlinked across snapshots, so actual disk usage is lower.",
		"backup.health.sizeExplanation.copy": "This shows logical data size, not a measurement of physical disk usage.",
		"backup.health.titleLine": "Today's full backup completed and passed verification:",
		"backup.health.latest": "· This full backup's logical size: {bytes}",
		"backup.health.snapshots": "· Full snapshots: {count}; total logical size: {bytes}{incomplete}",
		"backup.health.incomplete": " ({count} incomplete snapshot(s) excluded)",
		"backup.health.storage": "· Storage: {mode}",
		"backup.health.sizeLine": "· {text}",
		"backup.health.ops": "· Per-operation backups: {count}; total logical size: {bytes}",
		"backup.health.failures": "· Consecutive failures: {count}",
		"backup.health.lastFailure": ", last reason: {reason}",
		"backup.failure.title": "Backups have failed {count} times in a row (affecting: {scopes}).",
		"backup.failure.lastReason": "Last reason: {reason}.",
		"backup.failure.previous": "Earlier reasons: {reasons}.",
		"backup.failure.detail": "When an automatic per-operation backup fails, recycle, restore, and move operations are blocked and the original session is not modified; check that the backup folder is writable, the disk is online, and there is enough free space, then retry. A failed full snapshot does not modify sessions or evict existing reliable snapshots.",
		"backup.scope.registry": "registry snapshot",
		"backup.scope.snapshot": "daily full snapshot",
		"backup.scope.move": "move",
		"backup.scope.restore": "restore",
		"backup.scope.trash": "move to recycle bin",
		"backup.scope.purge": "permanent deletion",
		"backup.scope.manual": "manual backup",
		"backup.scope.unknown": "backup",
		"fixImages.noBroken": "No broken image references were found; this session does not need repair.",
		"fixImages.noReplaceable": "Found {broken} broken image reference(s), but no user images could be safely replaced; assistant messages and unsupported positions were left unchanged.",
		"fixImages.replaced": "Found {broken} broken image reference(s); {replaced} in {messages} user message(s) were replaced with text placeholders.",
		"fixImages.remaining": "The remaining {remaining} reference(s) are in assistant messages or unsupported positions and were left unchanged.",
		"fixImages.allDone": "All user images were handled; you can reopen the conversation and continue.",
		"fixImages.unchanged": "Other content and valid images were unchanged.",
		"fixImages.notLive": "The host is still running an older plugin version, so offline repair is unavailable. Fully quit and restart DSH, then try again.",
		"fixImages.running": "This session is still generating a reply. Wait for it to finish, then repair the images.",
		"fixImages.failed": "Repair failed: {message}"
	};
	var UI_DYNAMIC_ZH = {
		"common.unknownReason": "未知原因",
		"common.unknown": "未知",
		"common.sessionFallback": "会话",
		"common.originalWorkspace": "原工作区",
		"common.backupFolder": "备份目录",
		"common.listSeparator": "；",
		"common.itemSeparator": "、",
		"common.colon": "：",
		"common.sentenceSeparator": "",
		"client.endpointMissing": "宿主上没有这个接口：插件还是旧版本（宿主代码改动需要完全重启 DSH）",
		"client.nonJsonResponse": "宿主返回了非 JSON 响应（HTTP {status}）",
		"client.hostRequestFailed": "请求宿主失败：{error}",
		"move.note.unconfirmed": "会话已移动，但未能确认排在普通会话区最上方：{reason}",
		"move.note.reason.membership-timeout": "短暂等待后，目标工作区仍未显示该会话，请刷新侧栏核对归属。",
		"move.note.reason.view-unavailable": "重试后仍未读取到 DSH 的普通区排序视图，请完整重启 DSH 后核对。",
		"move.note.reason.sessions-unavailable": "重试后仍未读取到 DSH 的会话列表服务，请完整重启 DSH 后核对。",
		"move.note.reason.workspaces-unavailable": "重试后仍未读取到 DSH 的工作区列表服务，请完整重启 DSH 后核对。",
		"move.note.reason.order-api-unavailable": "当前 DSH 未提供手动排序接口。",
		"move.note.reason.order-write-failed": "DSH 普通区排序接口调用失败，详情见控制台。",
		"move.note.reason.order-not-confirmed": "DSH 未确认目标工作区和平铺视图的新顺序。",
		"move.note.reason.target-only": "目标工作区已排到普通区第一位，但平铺视图的顺序未确认。",
		"move.note.reason.unknown": "未知排序错误。",
		"move.success": "会话已移动。",
		"move.page.selected": "目标工作区：{title}",
		"move.page.previous": "上一页",
		"move.page.next": "下一页",
		"move.page.status": "第 {page} / {pages} 页",
		"move.failed": "移动失败：{message}{reverted}",
		"move.failed.reverted": "（会话已经原样放回，没有任何改动）",
		"ignore.failed": "忽略失败",
		"ignore.restore.failed": "恢复失败：{message}。原始日志和备份均保留。",
		"ignore.restore.notReopened": "原轮次已经恢复，但自动重开未完成。请重新点击这个对话，不需要手动关闭。",
		"trash.success": "已移入回收站。",
		"trash.days.one": "{days}天后永久删除",
		"trash.days.many": "{days}天后永久删除",
		"trash.notFound": "磁盘上找不到这个对话的数据（可能已经被删过一次）。侧栏那行残留已移除。",
		"trash.stuck": "宿主还没认到它的新位置，重启 DSH 后会自动完成",
		"trash.load.failedDetail": "读取回收站失败：{error}",
		"trash.dialog.description": "「{title}」会移进侧栏最下面的「回收站」文件夹（仍在回收站里的子孙会话会一起移入）：从原工作区消失，7 天后连同它在原工作区的文件夹一起永久删除。期间随时可以恢复。如果它正开着，会先留一条灰色记录，关掉后几秒内自动搬进回收站。",
		"restore.failed": "恢复失败：{message}",
		"restore.partial.summary": "部分恢复：已恢复 {restored} 个，等待完成 {pending} 个，失败 {failed} 个。",
		"restore.partial.reasons": "失败原因：{reasons}。",
		"restore.partial.pending": "等待项仍需重启 DSH 完成；回收站记录会保留。",
		"restore.partial.failed": "失败项仍保留在回收站，可稍后重试。",
		"restore.needsRestart": "文件已经搬回原目录，但原工作区还没有确认显示它；回收站记录仍然保留。目的地是「{destination}」。请重启一次 DSH 完成恢复；数据不会丢。",
		"restore.success": "已恢复到「{destination}」。",
		"restore.opened": "已为你打开恢复的会话。",
		"restore.manualOpen": "请在左侧这个工作区里打开恢复的会话。",
		"restore.note.unconfirmed": "会话已恢复，但未能确认排在目标工作区普通会话区最上方：{reason}",
		"purge.failed": "永久删除失败",
		"purge.folder.reasonFallback": "独立文件夹未能删除",
		"purge.folder.note": "会话已永久删除，但独立文件夹未删除：{reasons}。会话数据删除已成功，未删文件夹不会被误当成已清理。",
		"purge.dialog.description": "「{title}」会被永久删除：聊天记录、单独备份、只被它引用的附件、截图，以及它在原工作区里的整个文件夹；仍在回收站里的子孙会话也会一起处理。历史全量快照里的副本不受影响。",
		"backup.skippedLimit": "已按单会话上限跳过备份：{reason}。未生成新副本，已有可靠备份不受影响。",
		"backup.complete": "已备份到：{dir}。这份手动备份保留 {days} 天，到期后会在后续备份时清理；文件可以直接复制回去还原。",
		"backup.partialSkip": "部分副本已按单会话上限跳过：{reason}。其余 {count} 份已备份并通过校验，已有可靠备份不受影响。",
		"backup.incomplete": "备份副本已生成，但未完整通过校验：应生成 {expected} 份，实际生成 {actual} 份，其中校验通过 {verified} 份。",
		"backup.incomplete.reason": "原因：{reason}。",
		"backup.incomplete.warning": "未完成或未通过校验的副本不能当作可靠备份，请检查磁盘空间、备份目录权限和文件占用后重试。",
		"backup.failed": "备份失败：{message}",
		"backup.policySkip": "按你的备份上限设置，本次有 {count} 个会话超限{limit}，未生成按操作备份；操作已继续，每日全量备份不受影响。",
		"backup.policySkip.limit": "（上限 {bytes}）",
		"backup.mode.hardlink": "内容校验后硬链接去重：每份仍是完整快照；只有 SHA-256 与上一份快照同路径副本完全一致的文件才共享存储",
		"backup.mode.fullCopy": "全量复制（这块盘不支持硬链接，每份都是完整副本）",
		"backup.mode.unknown": "未知",
		"backup.health.sizeExplanation.hardlink": "逻辑数据量按完整目录树计算；内容相同的文件可能跨快照硬链接，实际占盘会更小。",
		"backup.health.sizeExplanation.copy": "这里展示逻辑数据量，不是对磁盘物理占用量的测量。",
		"backup.health.titleLine": "今天的全量备份已完成并通过校验：",
		"backup.health.latest": "· 本次全量备份逻辑数据量 {bytes}",
		"backup.health.snapshots": "· 当前 {count} 份全量快照，合计逻辑数据量 {bytes}{incomplete}",
		"backup.health.incomplete": "（另有 {count} 份残缺，已排除）",
		"backup.health.storage": "· 存储方式：{mode}",
		"backup.health.sizeLine": "· {text}",
		"backup.health.ops": "· 按操作备份 {count} 份，合计逻辑数据量 {bytes}",
		"backup.health.failures": "· 连续失败 {count} 次",
		"backup.health.lastFailure": "，最后一次：{reason}",
		"backup.failure.title": "备份已经连续失败 {count} 次（涉及：{scopes}）。",
		"backup.failure.lastReason": "最后一次原因：{reason}。",
		"backup.failure.previous": "之前还出现过：{reasons}。",
		"backup.failure.detail": "自动按操作备份失败时，回收、恢复和移动会被阻断，不会继续改动原会话；请检查备份目录是否可写、磁盘是否在线且有空间后重试。全量快照失败不会改动会话，也不会淘汰已有可靠快照。",
		"backup.scope.registry": "注册表快照",
		"backup.scope.snapshot": "每日全量快照",
		"backup.scope.move": "移动",
		"backup.scope.restore": "恢复",
		"backup.scope.trash": "移入回收站",
		"backup.scope.purge": "永久删除",
		"backup.scope.manual": "手动备份",
		"backup.scope.unknown": "备份",
		"fixImages.noBroken": "没有发现失效的图片引用，这个对话不需要修复。",
		"fixImages.noReplaceable": "发现 {broken} 处失效图片引用，但没有可安全替换的用户图片；助手消息或暂不支持的位置均未改动。",
		"fixImages.replaced": "发现 {broken} 处失效图片引用，已在 {messages} 条用户消息里把 {replaced} 处替换成文字占位。",
		"fixImages.remaining": "其余 {remaining} 处位于助手消息或暂不支持的位置，未改动。",
		"fixImages.allDone": "用户图片已全部处理，可以重新打开对话继续。",
		"fixImages.unchanged": "其它内容和正常图片都没有改动。",
		"fixImages.notLive": "宿主仍在运行旧版插件，无法离线修复。请完全退出并重启 DSH 后再试。",
		"fixImages.running": "这个对话正在生成回复，等它停下来之后再修。",
		"fixImages.failed": "修复失败：{message}"
	};

	var UI_EN = Object.assign({}, UI_STATIC_EN, UI_DYNAMIC_EN);
	var UI_ZH = {};
	Object.keys(UI_STATIC_EN).forEach(function (key) {
		UI_ZH[key] = key;
	});
	Object.keys(UI_DYNAMIC_EN).forEach(function (key) {
		UI_ZH[key] = Object.prototype.hasOwnProperty.call(UI_DYNAMIC_ZH, key)
			? UI_DYNAMIC_ZH[key]
			: UI_DYNAMIC_EN[key];
	});
	var uiTranslate = null;

	function configureUiLocale(locale) {
		uiTranslate = locale !== null && locale !== undefined && typeof locale.bind === "function"
			? locale.bind(UI_LOCALE_NAMESPACE)
			: null;
	}

	function uiFillTemplate(template, params) {
		if (params === undefined || params === null) return template;
		return template.replace(/\{(\w+)\}/g, function (match, name) {
			return Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match;
		});
	}

	function uiT(key, params) {
		if (uiTranslate !== null) {
			var translated = uiTranslate(key, params);
			if (translated !== key) return translated;
		}
		var template = Object.prototype.hasOwnProperty.call(UI_ZH, key)
			? UI_ZH[key]
			: Object.prototype.hasOwnProperty.call(UI_EN, key)
				? UI_EN[key]
				: key;
		return uiFillTemplate(template, params);
	}

	/** 拼接多句结果说明：中文直接用标点相连，英文在句号后补一个空格。 */
	function uiJoinSentences(parts) {
		return parts.filter(function (part) {
			return typeof part === "string" && part !== "";
		}).join(uiT("common.sentenceSeparator"));
	}

	function localizeUiChild(value) {
		if (typeof value === "string") return uiT(value);
		if (Array.isArray(value)) return value.map(localizeUiChild);
		return value;
	}

	/**
	 * 统一本地化 React 子节点和几个文本属性。用户数据（工作区标题/路径）使用
	 * data-dsd-raw 元素跳过翻译，避免把用户起的名字当成界面文案。
	 */
	function createLocalizedH(React) {
		return function h(type, props) {
			var children = Array.prototype.slice.call(arguments, 2);
			var raw = props !== null && props !== undefined && typeof props === "object" &&
				(props["data-dsd-raw"] === true || props["data-dsd-raw"] === "true");
			var nextProps = props;
			if (!raw) {
				if (props !== null && props !== undefined && typeof props === "object") {
					nextProps = Object.assign({}, props);
					["title", "description", "closeLabel", "aria-label", "placeholder", "label"].forEach(function (name) {
						var value = nextProps[name];
						if (typeof value === "string" && value !== "") {
							var translated = uiT(value);
							if (translated !== value) nextProps[name] = translated;
						}
					});
					if (children.length === 0 && nextProps.children !== undefined) {
						if (typeof nextProps.children === "string") {
							nextProps.children = uiT(nextProps.children);
						} else if (Array.isArray(nextProps.children)) {
							nextProps.children = localizeUiChild(nextProps.children);
						}
					}
				}
				for (var index = 0; index < children.length; index++) {
					children[index] = localizeUiChild(children[index]);
				}
			}
			return React.createElement.apply(React, [type, nextProps].concat(children));
		};
	}
	// #endregion

	/** 「移到其他工作区」对话框每页显示的工作区数量。 */
	var MOVE_PAGE_SIZE = 7;

	/**
	 * 计算工作区选择框的一页范围。页码越界时夹到有效范围，总数为 0 时也保留一页，
	 * 这样调用方不用在渲染时再处理空列表和旧状态。
	 */
	function movePageWindow(total, page) {
		var count = Number(total);
		if (!Number.isFinite(count) || count < 0) count = 0;
		count = Math.floor(count);
		var pages = Math.max(1, Math.ceil(count / MOVE_PAGE_SIZE));
		var requested = Number(page);
		var current = Number.isFinite(requested) ? Math.floor(requested) : 0;
		current = Math.min(Math.max(0, current), pages - 1);
		var start = current * MOVE_PAGE_SIZE;
		return {
			page: current,
			pages: pages,
			start: start,
			end: Math.min(count, start + MOVE_PAGE_SIZE),
		};
	}

	// #region 会话请求状态
	/** 当前打开着的删除请求；null 表示没有弹窗。 */
	var request = null;
	var listeners = new Set();
	var requestSequence = 0;

	function nextRequestId() {
		requestSequence += 1;
		return requestSequence;
	}

	function isCurrentRequest(requestId) {
		return request !== null && request.requestId === requestId;
	}

	function captureOperationRequestId() {
		return request !== null && typeof request.requestId === "number" ? request.requestId : undefined;
	}

	/** 没有弹窗来源的操作只能在仍无弹窗时展示结果；有来源的必须是同一个请求。 */
	function canApplyOperationResult(ownerId) {
		if (request === null) return true;
		return typeof ownerId === "number" && request.requestId === ownerId;
	}

	function snapshot() {
		return request;
	}

	function setRequest(next, reservedId) {
		if (next !== null) {
			var requestId = reservedId !== undefined
				? reservedId
				: typeof next.requestId === "number"
					? next.requestId
					: nextRequestId();
			next = Object.assign({}, next, { requestId: requestId });
		}
		request = next;
		listeners.forEach(function (fn) {
			fn();
		});
	}

	function patchRequest(patch) {
		if (request === null) return;
		setRequest(Object.assign({}, request, patch));
	}

	function subscribe(listener) {
		listeners.add(listener);
		return function () {
			listeners.delete(listener);
		};
	}
	// #endregion

	// #region 忽略状态（原助手消息的操作键在忽略/恢复之间切换）
	var ignoredBySession = new Map();
	var ignoredLoadedAt = new Map();
	var ignoredLoading = new Set();
	var restoringIgnored = new Set();
	var ignoredListeners = new Set();

	function ignoredKey(sessionId, messageId) {
		return sessionId + "\n" + messageId;
	}

	function subscribeIgnored(listener) {
		ignoredListeners.add(listener);
		return function () { ignoredListeners.delete(listener); };
	}

	function notifyIgnored() {
		ignoredListeners.forEach(function (listener) { listener(); });
	}

	function isIgnored(sessionId, messageId) {
		var ids = ignoredBySession.get(sessionId);
		return ids !== undefined && ids.has(messageId);
	}

	function isRestoringIgnored(sessionId, messageId) {
		return restoringIgnored.has(ignoredKey(sessionId, messageId));
	}

	function setIgnored(sessionId, messageId, value) {
		var ids = ignoredBySession.get(sessionId);
		if (ids === undefined) {
			ids = new Set();
			ignoredBySession.set(sessionId, ids);
		}
		var changed = value ? !ids.has(messageId) : ids.has(messageId);
		if (value) ids.add(messageId);
		else ids.delete(messageId);
		if (changed) notifyIgnored();
	}

	function setRestoringIgnored(sessionId, messageId, value) {
		var key = ignoredKey(sessionId, messageId);
		if (value) restoringIgnored.add(key);
		else restoringIgnored.delete(key);
		notifyIgnored();
	}

	async function loadIgnored(sessionId, options = {}) {
		var force = options.force === true;
		var loadedAt = ignoredLoadedAt.get(sessionId) ?? 0;
		if (typeof sessionId !== "string" || sessionId === "" || ignoredLoading.has(sessionId)) return;
		if (!force && ignoredBySession.has(sessionId) && Date.now() - loadedAt < 30_000) return;
		ignoredLoading.add(sessionId);
		try {
			var response = await fetch("/api/destroyer/ignored?id=" + encodeURIComponent(sessionId), { cache: "no-store" });
			var data = await response.json();
			if (data !== null && data.ok === true && Array.isArray(data.messageIds)) {
				ignoredBySession.set(sessionId, new Set(data.messageIds.filter(function (id) { return typeof id === "string"; })));
				ignoredLoadedAt.set(sessionId, Date.now());
				notifyIgnored();
			} else if (data !== null && typeof data === "object") console.warn("[dsh-destroyer] 读取忽略状态失败:", data.message || data.code);
		} catch (error) {
			console.warn("[dsh-destroyer] 读取忽略状态失败:", error);
		} finally {
			ignoredLoading.delete(sessionId);
		}
	}
	// #endregion

	// #region 备份健康卡片（自己画的浮动卡片，不是 Modal：点别处不会消失）
	var healthText = null;
	var healthListeners = new Set();
	var healthAutoCloseTimer = null;

	function healthSnapshot() {
		return healthText;
	}

	function setHealth(next) {
		// 手动关闭或展示新卡片时，旧计时器不能再关错卡片。
		if (healthAutoCloseTimer !== null) {
			clearTimeout(healthAutoCloseTimer);
			healthAutoCloseTimer = null;
		}
		healthText = next;
		healthListeners.forEach(function (fn) {
			fn();
		});
	}

	function subscribeHealth(listener) {
		healthListeners.add(listener);
		return function () {
			healthListeners.delete(listener);
		};
	}

	/** 卡片：右上角 × 才关；没有遮罩，点页面其它地方不受影响。 */
	function BackupHealthCard() {
		var React = getReact();
		var h = createLocalizedH(React);
		var text = React.useSyncExternalStore(subscribeHealth, healthSnapshot);
		if (text === null || typeof text !== "string") return null;
		return h(
			"div",
			{ className: "dsd-health-card", role: "status", "aria-live": "polite" },
			h(
				"div",
				{ className: "dsd-health-head" },
				h("span", { className: "dsd-health-title" }, "备份状态"),
				h(
					"button",
					{
						type: "button",
						className: "dsd-health-close",
						title: "关闭",
						"aria-label": "关闭",
						onClick: function () {
							setHealth(null);
						},
					},
					"×",
				),
			),
			h("div", { className: "dsd-health-body" }, text),
		);
	}
	// #endregion

	// #region 回收站状态
	var trash = { items: [], loading: false, loaded: false, error: null, open: false };
	/** apply() 里装上的「重算天数样式」回调（setTrash 在模块作用域，拿不到 apply 内的函数）。 */
	var trashDaysHook = null;
	var trashListeners = new Set();

	function trashSnapshot() {
		return trash;
	}

	function setTrash(patch) {
		trash = Object.assign({}, trash, patch);
		if (trashDaysHook !== null) {
			try {
				trashDaysHook();
			} catch (error) {
				console.warn("[dsh-destroyer] 更新回收站天数样式失败:", error);
			}
		}
		trashListeners.forEach(function (fn) {
			fn();
		});
	}

	function subscribeTrash(listener) {
		trashListeners.add(listener);
		return function () {
			trashListeners.delete(listener);
		};
	}
	// #endregion

	// #region 宿主模块
	function getReact() {
		if (injectedReact === null) throw new Error("[dsh-destroyer] React 尚未注入");
		return injectedReact;
	}

	function getPrimitives() {
		if (injectedRequire === null) throw new Error("[dsh-destroyer] require 尚未注入");
		return injectedRequire("@deepseek-ai/dsh-client-ui-primitives");
	}

	/** 客户端会话服务（拿到它才能让列表即时刷新 / 关闭内存里的会话）。 */
	function clientSessions() {
		if (clientCtx === null) return undefined;
		try {
			if (clientCtx.sessions !== undefined) return clientCtx.sessions;
			if (typeof clientCtx.get === "function") {
				var direct = clientCtx.get("sessions");
				if (direct !== undefined) return direct;
			}
		} catch (error) {
			console.warn("[dsh-destroyer] 直接读取 sessions 服务失败:", error);
		}
		// DSH 0.3.0 的 UiWorkspaceService 公开持有同一个 ClientSessions 实例。
		try {
			var ui = clientUiWorkspace();
			if (ui !== null && ui !== undefined && ui.sessions !== undefined) return ui.sessions;
		} catch (error) {
			console.warn("[dsh-destroyer] 从 uiWorkspace 读取 sessions 服务失败:", error);
		}
		return undefined;
	}

	/** 工作区列表快照（不同 DSH 版本把 items 放在不同位置，这里逐个试）。 */
	function workspaceItemsFrom(service) {
		try {
			var store = service !== null && service !== undefined && service.list !== undefined ? service.list : service;
			var snapshot = store !== null && store !== undefined && typeof store.getSnapshot === "function" ? store.getSnapshot() : store;
			if (Array.isArray(snapshot)) return snapshot;
			if (snapshot !== null && snapshot !== undefined && Array.isArray(snapshot.items)) return snapshot.items;
		} catch (error) {
			/* 读不到就当没有 */
		}
		return null;
	}

	function currentWorkspaceItems() {
		var sources = [];
		try {
			sources.push(clientWorkspaces());
		} catch (error) {
			/* ignore */
		}
		try {
			sources.push(clientUiWorkspace());
		} catch (error) {
			/* ignore */
		}
		for (var index = 0; index < sources.length; index += 1) {
			var items = workspaceItemsFrom(sources[index]);
			if (Array.isArray(items) && items.length > 0) return items;
		}
		return null;
	}

	/** 找出当前会话所在工作区；服务不可用或会话尚未归属时返回 undefined。 */
	function owningWorkspaceIdForSession(sessionId) {
		if (typeof sessionId !== "string" || sessionId === "") return undefined;
		var items = workspaceItemsFrom(clientWorkspaces());
		if (!Array.isArray(items)) return undefined;
		for (var index = 0; index < items.length; index += 1) {
			var item = items[index];
			if (item === null || typeof item !== "object") continue;
			var sessionIds = item.sessionIds;
			if (Array.isArray(sessionIds) && sessionIds.indexOf(sessionId) >= 0) {
				return item.workspaceId !== undefined ? item.workspaceId : item.id;
			}
		}
		return undefined;
	}

	/** 旧默认/回退回收站路径；新回收站可建在工作区共同父目录下，优先用 /trash-workspace 返回的 id 识别。 */
	function isTrashWorkspacePath(path) {
		if (typeof path !== "string" || path === "") return false;
		var normalized = path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
		return normalized === "/trash/sessions" || normalized.endsWith("/trash/sessions");
	}

	function isTrashWorkspaceId(workspaceId, items) {
		if (typeof workspaceId !== "string" || workspaceId === "") return false;
		if (trashWorkspace !== null && trashWorkspace.id === workspaceId) return true;
		var list = Array.isArray(items) ? items : currentWorkspaceItems();
		if (!Array.isArray(list)) return false;
		for (var index = 0; index < list.length; index += 1) {
			var item = list[index];
			if (item === null || typeof item !== "object") continue;
			var id = item.workspaceId !== undefined ? item.workspaceId : item.id;
			if (id === workspaceId) return isTrashWorkspacePath(item.path);
		}
		return false;
	}

	/** 新会话该落到哪个工作区：取列表里第一个不是回收站的。 */
	function pickNonTrashWorkspaceId() {
		var items = currentWorkspaceItems();
		if (!Array.isArray(items)) return undefined;
		for (var index = 0; index < items.length; index += 1) {
			var item = items[index];
			if (item === null || typeof item !== "object") continue;
			var id = item.workspaceId !== undefined ? item.workspaceId : item.id;
			if (isTrashWorkspacePath(item.path) || isTrashWorkspaceId(id, items)) continue;
			if (typeof id === "string" && id !== "") return id;
		}
		return undefined;
	}

	/**
	 * 回收站是**真工作区**，而 DSH 的新会话规则是「落到当前会话所属的工作区」：
	 * 在回收站里看过对话之后点「新会话」，默认目标就成了回收站，那里根本不该建会话。
	 *
	 * 这里包一层 `uiWorkspace.openWorkspace`：它总会连接/复用空白会话，
	 * 因此目标工作区是回收站时一律改用一个正常的工作区（DSH 0.3.0-rc.2 的普通
	 * “新会话”路径不再携带第二个回调参数，不能只靠回调识别）。
	 *
	 * 任何一步对不上（服务名变了、方法不存在、对象被冻结）就直接放过——保持 DSH 原行为，
	 * 绝不因为守卫把侧栏搞坏。
	 */
	var workspaceGuardInstalled = false;
	var trashWorkspace = null;

	function installWorkspaceGuard() {
		if (workspaceGuardInstalled === true) return true;
		var nav = clientUiWorkspace();
		if (nav === undefined || nav === null || typeof nav.openWorkspace !== "function") return false;
		var navTarget = cordisTarget(nav);
		if (navTarget.__dshDestroyerGuarded === true) {
			workspaceGuardInstalled = true;
			return true;
		}
		var original = navTarget.openWorkspace;
		var wrapped = function (workspaceId, onSessionId, options) {
			var target = workspaceId;
			try {
				if (isTrashWorkspaceId(workspaceId)) {
					var fallback = pickNonTrashWorkspaceId();
					if (typeof fallback === "string" && fallback !== "" && fallback !== workspaceId) {
						target = fallback;
						console.info("[dsh-destroyer] 回收站里不建新会话，已改用另一个工作区");
					}
				}
			} catch (error) {
				console.warn("[dsh-destroyer] 新会话工作区守卫出错，按原样继续:", error);
			}
			return original.call(navTarget, target, onSessionId, options);
		};
		try {
			navTarget.openWorkspace = wrapped;
			if (navTarget.openWorkspace !== wrapped) return false;
			navTarget.__dshDestroyerGuarded = true;
			workspaceGuardInstalled = true;
			return true;
		} catch (error) {
			console.warn("[dsh-destroyer] 无法接管 uiWorkspace.openWorkspace:", error);
			return false;
		}
	}

	/**
	 * DSH 没开放工作区行菜单插槽，内置删除项由 remoteAccess 的 workspace/delete
	 * 快照决定是否显示。只包装这一个能力查询：回收站返回 false，其余调用原样委托。
	 * 不写 DOM、不复制内置菜单；宿主的 registry.delete 守卫仍是最后防线。
	 */
	var trashMenuGuardInstalled = false;

	function installTrashMenuGuard() {
		if (trashMenuGuardInstalled === true) return true;
		var remote = clientRemoteAccess();
		if (remote === undefined || remote === null || typeof remote.source !== "function") return false;
		var remoteTarget = cordisTarget(remote);
		if (remoteTarget.__dshDestroyerTrashMenuGuard === true) {
			trashMenuGuardInstalled = true;
			return true;
		}
		var original = remoteTarget.source;
		var wrapped = function (domain, workspaceId, action) {
			try {
				if (domain === "workspace" && action === "workspace/delete" && isTrashWorkspaceId(workspaceId)) {
					return {
						getSnapshot: function () { return false; },
						subscribe: function () { return function () {}; },
					};
				}
			} catch (error) {
				console.warn("[dsh-destroyer] 回收站菜单守卫出错，按原样继续:", error);
			}
			return original.apply(remoteTarget, arguments);
		};
		try {
			remoteTarget.source = wrapped;
			if (remoteTarget.source !== wrapped) return false;
			remoteTarget.__dshDestroyerTrashMenuGuard = true;
			trashMenuGuardInstalled = true;
			return true;
		} catch (error) {
			console.warn("[dsh-destroyer] 无法接管 remoteAccess.source；宿主防删除守卫仍然有效:", error);
			return false;
		}
	}

	/** 自定义回收站路径不能靠旧默认路径识别，向宿主只读查询真实 id。 */
	async function loadTrashWorkspaceIdentity() {
		try {
			var response = await fetch("/api/destroyer/trash-workspace", { cache: "no-store" });
			var data = await response.json();
			if (data && data.ok === true && typeof data.id === "string") {
				trashWorkspace = { id: data.id, path: data.path };
				return true;
			}
		} catch (error) {
			console.warn("[dsh-destroyer] 读取回收站工作区身份失败:", error);
		}
		return false;
	}

	/** 客户端工作区服务（回收站是真工作区，建出来之后要让侧栏认到它）。 */
	function clientWorkspaces() {
		if (clientCtx === null) return undefined;
		try {
			if (clientCtx.workspaces !== undefined) return clientCtx.workspaces;
			if (typeof clientCtx.get === "function") {
				var keys = ["workspaces", "workspaceRegistry", "workspace"];
				for (var index = 0; index < keys.length; index += 1) {
					var value = clientCtx.get(keys[index]);
					if (value !== undefined) return value;
				}
			}
		} catch (error) {
			console.warn("[dsh-destroyer] 直接读取 workspaces 服务失败:", error);
		}
		// 与宿主 UiWorkspaceService.workspaces 是同一实例，避免受插件上下文直接注入差异影响。
		try {
			var ui = clientUiWorkspace();
			if (ui !== null && ui !== undefined && ui.workspaces !== undefined) return ui.workspaces;
		} catch (error) {
			console.warn("[dsh-destroyer] 从 uiWorkspace 读取 workspaces 服务失败:", error);
		}
		return undefined;
	}

	/** 客户端 UI 工作区服务：pinSession 同时写宿主置顶集合和本地排序。 */
	function clientUiWorkspace() {
		if (clientCtx === null) return undefined;
		try {
			if (clientCtx.uiWorkspace !== undefined) return clientCtx.uiWorkspace;
			if (typeof clientCtx.get === "function") return clientCtx.get("uiWorkspace");
		} catch (error) {
			console.warn("[dsh-destroyer] 读取 uiWorkspace 服务失败:", error);
		}
		return undefined;
	}

	/** 资源访问能力快照（用于隐藏回收站工作区的内置删除项）。 */
	function clientRemoteAccess() {
		if (clientCtx === null) return undefined;
		try {
			if (clientCtx.remoteAccess !== undefined) return clientCtx.remoteAccess;
			if (typeof clientCtx.get === "function") return clientCtx.get("remoteAccess");
		} catch (error) {
			console.warn("[dsh-destroyer] 读取 remoteAccess 服务失败:", error);
		}
		return undefined;
	}

	/** Cordis 读取服务方法会返回新的代理函数；改写和相等校验必须针对 cordis.original 的真实实例。 */
	function cordisTarget(service) {
		if (service === null || service === undefined) return service;
		try {
			var raw = service[Symbol.for("cordis.original")];
			return raw !== null && raw !== undefined ? raw : service;
		} catch (error) {
			return service;
		}
	}

	/** 本页面里已经永久删除的 id：重启前一直生效，不允许旧响应把它们加回来。 */
	var purgedSessionIds = new Set();
	var purgeGuardedLists = new WeakSet();

	/** 把已经永久删除的会话从侧栏列表里摘掉。 */
	function forgetSessions(ids) {
		var sessions = clientSessions();
		if (sessions === undefined || typeof sessions.handleSessionRemoved !== "function") return 0;
		var removed = 0;
		for (var index = 0; index < ids.length; index += 1) {
			try {
				sessions.handleSessionRemoved(ids[index]);
				removed += 1;
			} catch (error) {
				console.warn("[dsh-destroyer] 移除侧栏会话行失败:", error);
			}
		}
		return removed;
	}

	/** ClientSessions.list 的完整快照：ids、byId、投影三处必须一起过滤。 */
	function filterPurgedSessionListState(state) {
		if (state === null || typeof state !== "object" || purgedSessionIds.size === 0) return state;
		var changed = false;
		var ids = state.ids;
		if (Array.isArray(ids)) {
			var keptIds = ids.filter(function (id) { return !purgedSessionIds.has(id); });
			if (keptIds.length !== ids.length) {
				ids = keptIds;
				changed = true;
			}
		}
		function filterRecord(record) {
			if (record === null || typeof record !== "object") return record;
			var next = record;
			for (var id of purgedSessionIds) {
				if (Object.prototype.hasOwnProperty.call(record, id)) {
					if (next === record) next = Object.assign({}, record);
					delete next[id];
					changed = true;
				}
			}
			return next;
		}
		var byId = filterRecord(state.byId);
		var projectionsBySession = filterRecord(state.projectionsBySession);
		return changed ? Object.assign({}, state, { ids: ids, byId: byId, projectionsBySession: projectionsBySession }) : state;
	}

	/**
	 * 在客户端唯一的列表发布口装墓碑过滤。
	 * ClientSessions.projectList() 每次都经过 list.set()；因此不只当前这一次删除，
	 * 以后任意晚到刷新、重连或新增事件也不能把已删 id 再发布到「未分组」。
	 */
	function installPurgeListGuard() {
		var sessions = clientSessions();
		var list = sessions !== undefined && sessions !== null ? sessions.list : undefined;
		if (list === undefined || list === null || (typeof list !== "object" && typeof list !== "function")) return false;
		if (typeof list.getSnapshot !== "function" || typeof list.set !== "function") return false;
		if (purgeGuardedLists.has(list)) return true;
		var originalSet = list.set;
		var wrapped = function (next) {
			if (typeof next === "function") {
				return originalSet.call(this, function (current) {
					return filterPurgedSessionListState(next(current));
				});
			}
			return originalSet.call(this, filterPurgedSessionListState(next));
		};
		try {
			list.set = wrapped;
			if (list.set !== wrapped) return false;
			purgeGuardedLists.add(list);
			// 装守卫之前可能已有一帧旧快照进来了，立即重放一次当前值把它过滤掉。
			list.set(list.getSnapshot());
			return true;
		} catch (error) {
			console.warn("[dsh-destroyer] 无法装配已删会话列表过滤:", error);
			return false;
		}
	}

	/** 仅在服务端确认目录与登记均已删除后调用：这里是前端移除，不承担关闭职责。 */
	function forgetSessionsSoon(ids) {
		var valid = ids.filter(function (id) { return typeof id === "string" && id !== ""; });
		for (var id of valid) purgedSessionIds.add(id);
		installPurgeListGuard();
		forgetSessions(valid);
	}

	/** 刷新侧栏工作区树；拿不到接口就退化成刷新会话列表。 */
	async function refreshWorkspaceList() {
		var store = clientWorkspaces();
		try {
			if (store !== undefined && typeof store.refresh === "function") {
				await store.refresh();
				return true;
			}
		} catch (error) {
			console.warn("[dsh-destroyer] 刷新工作区失败:", error);
		}
		await refreshSessionList();
		return false;
	}

	/**
	 * 宿主在 sidebar.workspaces 注册项上公开了共享 viewStore；create() 永远返回浏览器正在使用的实例。
	 * 只读这个实例，不另建排序状态，也不修改宿主模块。
	 */
	function workspaceViewInstance() {
		// 某些宿主会直接暴露完整 view / viewStore；优先复用，不另建状态。
		try {
			var ui = clientUiWorkspace();
			var direct = ui === null || ui === undefined ? [] : [ui.viewInstance, ui.viewStore, ui.view];
			for (var directIndex = 0; directIndex < direct.length; directIndex += 1) {
				var candidate = direct[directIndex];
				if (candidate === null || candidate === undefined) continue;
				var directInstance = typeof candidate.create === "function" ? candidate.create() : candidate;
				if (directInstance !== null && directInstance !== undefined && typeof directInstance.getSnapshot === "function" && directInstance.actions !== undefined) return directInstance;
			}
		} catch (error) {
			console.warn("[dsh-destroyer] 直接读取工作区视图失败:", error);
		}
		// DSH 0.3.0 在 sidebar.workspaces 注册项上公开共享 viewStore。
		try {
			if (clientCtx === null || clientCtx.slots === undefined || typeof clientCtx.slots.entries !== "function") return undefined;
			var entries = clientCtx.slots.entries("sidebar.workspaces");
			if (!Array.isArray(entries)) return undefined;
			for (var index = 0; index < entries.length; index += 1) {
				var entry = entries[index];
				if (entry === null || typeof entry !== "object") continue;
				var registration = entry.store !== undefined ? entry : (entry.entry || entry.registration || entry.value);
				var handle = registration !== null && registration !== undefined ? registration.store : undefined;
				if (handle === null || handle === undefined || typeof handle.create !== "function") continue;
				var instance = handle.create();
				if (instance !== null && instance !== undefined && typeof instance.getSnapshot === "function" && instance.actions !== undefined) return instance;
			}
		} catch (error) {
			console.warn("[dsh-destroyer] 读取工作区视图存储失败:", error);
		}
		return undefined;
	}

	function orderByRecencyForClient(ids, summaries) {
		return ids.filter(function (id) { return summaries[id] !== undefined; }).map(function (id) {
			return { id: id, rank: Number(summaries[id].updatedAt) || 0 };
		}).sort(function (a, b) {
			if (a.rank !== b.rank) return b.rank - a.rank;
			return a.id < b.id ? -1 : 1;
		}).map(function (item) { return item.id; });
	}

	function frontSession(ids, sessionId) {
		return [sessionId].concat(ids.filter(function (id) { return id !== sessionId; }));
	}

	/** 与宿主 activeSessionOrders 一致：保存各账户的完整当前顺序，而非只保存目标账户。 */
	function currentAccountOrder(members, saved, summaries, pinned, archived, manual, currentBlank) {
		var ordered = [];
		var included = new Set();
		function append(id) {
			if (included.has(id)) return;
			included.add(id);
			ordered.push(id);
		}
		if (manual) {
			var allowed = new Set(members);
			(saved || []).forEach(function (id) { if (allowed.has(id)) append(id); });
			var archivedSet = new Set(archived);
			pinned.forEach(function (id) {
				if (allowed.has(id) && summaries[id] !== undefined && !archivedSet.has(id)) append(id);
			});
			var missing = orderByRecencyForClient(members.filter(function (id) { return !included.has(id); }), summaries);
			missing.forEach(function (id) { if (!archivedSet.has(id)) append(id); });
			missing.forEach(function (id) { if (archivedSet.has(id)) append(id); });
		} else {
			orderByRecencyForClient(members, summaries).forEach(append);
		}
		return currentBlank !== undefined && members.indexOf(currentBlank) >= 0 ? frontSession(ordered, currentBlank) : ordered;
	}

	/**
	 * 和宿主侧栏切到手动排序时传入的 activeSessionOrders 一样：把当前视图实际采用的
	 * 顺序（这里只会在“最近更新”模式切手动时用到）完整保存下来。否则 setOrderBy()
	 * 拿到空对象后会让 reconcileManualOrder 按置顶时间重排已有置顶。
	 */
	function activeOrdersForSwitch(source, currentBlank) {
		var orders = {};
		Object.keys(source.members).forEach(function (key) {
			orders[key] = currentAccountOrder(
				source.members[key],
				undefined,
				source.summaries,
				source.rowState.pinnedSessionIds,
				source.rowState.archivedSessionIds,
				false,
				currentBlank,
			);
		});
		return orders;
	}

	/** 只读取用户已有的置顶状态；移动本身绝不调用 pinSession / unpinSession。 */
	function movedSessionIsPinned(sessionId) {
		var services = [clientWorkspaces(), clientUiWorkspace()];
		for (var index = 0; index < services.length; index += 1) {
			try {
				var service = services[index];
				if (service === null || service === undefined) continue;
				var state = service.list !== null && service.list !== undefined && typeof service.list.getSnapshot === "function"
					? service.list.getSnapshot()
					: service;
				var pinned = state !== null && state !== undefined && Array.isArray(state.pinnedSessionIds) ? state.pinnedSessionIds : [];
				if (pinned.indexOf(sessionId) >= 0) return true;
			} catch (error) {
				console.warn("[dsh-destroyer] 读取已有置顶状态失败:", error);
			}
		}
		return false;
	}

	/** 与宿主 sessionMemberIds 一致：排除子代理和侧会话，只保留当前空白草稿。 */
	function currentRowSessionForOrder(list, summaries) {
		var ids = Array.isArray(list.ids) ? list.ids : [];
		var current = ids.map(function (id) { return summaries[id]; }).find(function (summary) {
			return summary !== undefined && Number(summary.retainedBy && summary.retainedBy.mainView) > 0;
		});
		var seen = new Set();
		while (current !== undefined && (current.origin === "subagent" || current.origin === "side") && typeof current.parentId === "string" && !seen.has(current.id)) {
			seen.add(current.id);
			current = summaries[current.parentId];
		}
		return current !== undefined ? current.id : undefined;
	}

	/** 直接复刻宿主 pinOrderSource 的公开快照输入，不再自行猜测各账户的显示顺序。 */
	function sessionOrderSourceForClient(items, list, pinned, archived) {
		var summaries = list !== null && list !== undefined && list.byId !== null && list.byId !== undefined ? list.byId : {};
		var ids = list !== null && list !== undefined && Array.isArray(list.ids) ? list.ids : [];
		var accounted = new Set();
		var members = {};
		items.forEach(function (item) {
			if (item === null || item === undefined || typeof item.workspaceId !== "string" || !Array.isArray(item.sessionIds)) return;
			item.sessionIds.forEach(function (id) { accounted.add(id); });
			members[item.workspaceId] = item.sessionIds.slice();
		});
		members[""] = ids.filter(function (id) { return summaries[id] !== undefined && !accounted.has(id); });
		var current = currentRowSessionForOrder(list || {}, summaries);
		members.__flat_session_order__ = ids.filter(function (id) {
			var summary = summaries[id];
			return summary !== undefined && summary.origin !== "subagent" && summary.origin !== "side" && (summary.blank !== true || id === current);
		});
		return { members: members, summaries: summaries, rowState: { pinnedSessionIds: pinned, archivedSessionIds: archived } };
	}

	/** 只前插普通会话区：调用宿主排序动作，不调用置顶接口，也不改 updatedAt。 */
	async function placeMovedSessionFirst(sessionId, workspaceId) {
		var retryDelays = [50, 100, 150, 250, 350];
		var failure = "view-unavailable";

		// 用户原本就置顶的会话保持原样，不因移动而取消置顶或改写普通区。
		if (movedSessionIsPinned(sessionId)) return "existing-pin";

		for (var attempt = 0; attempt <= retryDelays.length; attempt += 1) {
			failure = "membership-timeout";
			try {
				// DSH 0.3.0 的 uiWorkspace.view 是 actions-only；不能要求它同时提供 getSnapshot。
				var ui = clientUiWorkspace();
				var view = workspaceViewInstance();
				var sessions = ui !== null && ui !== undefined && ui.sessions !== undefined ? ui.sessions : clientSessions();
				var workspaceService = ui !== null && ui !== undefined && ui.workspaces !== undefined ? ui.workspaces : clientWorkspaces();
				var actions;
				if (ui !== null && ui !== undefined && ui.view !== null && ui.view !== undefined) {
					actions = ui.view.actions !== null && ui.view.actions !== undefined ? ui.view.actions : ui.view;
				}
				if (actions === undefined && view !== undefined && view !== null) actions = view.actions;
				var nativeOrdering = actions !== null && actions !== undefined && typeof actions.setOrderBy === "function" && typeof actions.pinSessionOrder === "function";
				if (actions === undefined || actions === null) {
					failure = "view-unavailable";
				} else if (!nativeOrdering && typeof actions.setSessionOrder !== "function") {
					failure = "order-api-unavailable";
				} else if (sessions === undefined || sessions === null || sessions.list === undefined || typeof sessions.list.getSnapshot !== "function") {
					failure = "sessions-unavailable";
				} else if (workspaceService === undefined || workspaceService === null || workspaceService.list === undefined || typeof workspaceService.list.getSnapshot !== "function") {
					failure = "workspaces-unavailable";
				} else {
					var list = sessions.list.getSnapshot();
					var workspaceState = workspaceService.list.getSnapshot();
					var items = workspaceState !== null && workspaceState !== undefined && Array.isArray(workspaceState.items) ? workspaceState.items : [];
					var target = items.find(function (item) { return item !== null && item !== undefined && item.workspaceId === workspaceId; });
					if (target !== undefined && Array.isArray(target.sessionIds) && target.sessionIds.indexOf(sessionId) >= 0) {
						var pinned = Array.isArray(workspaceState.pinnedSessionIds) ? workspaceState.pinnedSessionIds : [];
						if (pinned.indexOf(sessionId) >= 0) return "existing-pin";
						var archived = Array.isArray(workspaceState.archivedSessionIds) ? workspaceState.archivedSessionIds : [];
						var flatKey = "__flat_session_order__";
						if (nativeOrdering) {
							// 只调用 view.pinSessionOrder，不调用 workspaces.pinSession：它只改顺序，不增加置顶。
							// 宿主会保留各账户现有手动顺序，并把目标插到目标工作区与平铺视图的第一位。
							var source = sessionOrderSourceForClient(items, list, pinned, archived);
							var currentRow = currentRowSessionForOrder(list, list.byId);
							var currentBlank = currentRow !== undefined && list.byId[currentRow] !== undefined && list.byId[currentRow].blank === true
								? currentRow
								: undefined;
							var sameView = view !== undefined && view !== null && view.actions === actions && typeof view.getSnapshot === "function";
							var before = sameView ? view.getSnapshot() : undefined;
							if (before === undefined || before === null || before.orderBy !== "manual") {
								actions.setOrderBy("manual", activeOrdersForSwitch(source, currentBlank));
							}
							actions.pinSessionOrder(sessionId, [workspaceId, flatKey], source);
							// 官方 actions-only 服务不能回读时，以同步动作无异常完成为准；能确认是同一实例时才校验。
							if (!sameView) return true;
							var nativeAfter = view.getSnapshot();
							var nativeOrders = nativeAfter !== null && nativeAfter !== undefined ? nativeAfter.sessionOrderByAccount : undefined;
							var nativeTargetFirst = nativeOrders !== null && nativeOrders !== undefined && Array.isArray(nativeOrders[workspaceId]) && nativeOrders[workspaceId][0] === sessionId;
							var nativeFlatFirst = nativeOrders !== null && nativeOrders !== undefined && Array.isArray(nativeOrders[flatKey]) && nativeOrders[flatKey][0] === sessionId;
							if (nativeAfter.orderBy === "manual" && nativeTargetFirst && nativeFlatFirst) return true;
							return nativeTargetFirst ? "target-only" : "order-not-confirmed";
						}

						// 旧宿主没有 pinSessionOrder 时保留 v1.6.40 的完整顺序回退，不影响旧版本兼容性。
						if (view === undefined || view === null || typeof view.getSnapshot !== "function") {
							failure = "view-unavailable";
						} else {
							var state = view.getSnapshot();
							var summaries = list !== null && list !== undefined && list.byId !== null && list.byId !== undefined ? list.byId : {};
							var ids = list !== null && list !== undefined && Array.isArray(list.ids) ? list.ids : [];
							var saved = state !== null && state !== undefined && state.sessionOrderByAccount !== null && state.sessionOrderByAccount !== undefined ? state.sessionOrderByAccount : {};
							var manual = state !== null && state !== undefined && state.orderBy === "manual";
							var currentBlank = ids.find(function (id) {
								var summary = summaries[id];
								return summary !== undefined && summary.blank === true && Number(summary.retainedBy && summary.retainedBy.mainView) > 0;
							});
							var initialOrders = {};
							var accounted = new Set();
							items.forEach(function (item) {
								if (item === null || item === undefined || typeof item.workspaceId !== "string" || !Array.isArray(item.sessionIds)) return;
								item.sessionIds.forEach(function (id) { accounted.add(id); });
								initialOrders[item.workspaceId] = currentAccountOrder(item.sessionIds, saved[item.workspaceId], summaries, pinned, archived, manual, currentBlank);
							});
							var ungrouped = ids.filter(function (id) { return summaries[id] !== undefined && !accounted.has(id); });
							var flatMembers = ids.filter(function (id) {
								var summary = summaries[id];
								return summary !== undefined && summary.origin !== "subagent" && (summary.blank !== true || id === currentBlank);
							});
							initialOrders[""] = currentAccountOrder(ungrouped, saved[""], summaries, pinned, archived, manual, currentBlank);
							initialOrders[flatKey] = currentAccountOrder(flatMembers, saved[flatKey], summaries, pinned, archived, manual, currentBlank);
							initialOrders[workspaceId] = frontSession(initialOrders[workspaceId] || [], sessionId);
							initialOrders[flatKey] = frontSession(initialOrders[flatKey], sessionId);
							view.actions.setSessionOrder(workspaceId, initialOrders[workspaceId], initialOrders);
							var after = view.getSnapshot();
							var orders = after !== null && after !== undefined ? after.sessionOrderByAccount : undefined;
							var targetFirst = orders !== null && orders !== undefined && Array.isArray(orders[workspaceId]) && orders[workspaceId][0] === sessionId;
							var flatFirst = orders !== null && orders !== undefined && Array.isArray(orders[flatKey]) && orders[flatKey][0] === sessionId;
							if (after.orderBy === "manual" && targetFirst && flatFirst) return true;
							return targetFirst ? "target-only" : "order-not-confirmed";
						}
					}
				}
			} catch (error) {
				console.warn("[dsh-destroyer] 移动后的普通区前插失败:", error);
				return "order-write-failed";
			}
			if (attempt < retryDelays.length) await sleep(retryDelays[attempt]);
		}
		return failure;
	}

	function placementFailureKey(placement) {
		var known = {
			"membership-timeout": true,
			"view-unavailable": true,
			"sessions-unavailable": true,
			"workspaces-unavailable": true,
			"order-api-unavailable": true,
			"order-write-failed": true,
			"order-not-confirmed": true,
			"target-only": true,
		};
		return Object.prototype.hasOwnProperty.call(known, placement) ? placement : "unknown";
	}

	function placementFailureNote(messageKey, placement) {
		var key = placementFailureKey(placement);
		return uiT(messageKey, { reason: uiT("move.note.reason." + key) });
	}

	function movePlacementNote(placement) {
		return placementFailureNote("move.note.unconfirmed", placement);
	}

	function restorePlacementNote(placement) {
		return placementFailureNote("restore.note.unconfirmed", placement);
	}
	// #endregion

	function sleep(ms) {
		return new Promise(function (resolve) {
			setTimeout(resolve, ms);
		});
	}

	/** 调宿主忽略某一轮（把它从后续上下文里替换掉）。 */
	async function callIgnore(sessionId, messageId) {
		try {
			var response = await fetch("/api/destroyer/ignore", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ sessionId: sessionId, messageId: messageId }),
				cache: "no-store",
			});
			var payload = null;
			try {
				payload = await response.json();
			} catch (parseError) {
				payload = null;
			}
			if (payload === null || typeof payload !== "object") {
				return {
					ok: false,
					code: "bad-response",
					message:
						response.status === 404
							? uiT("client.endpointMissing")
							: uiT("client.nonJsonResponse", { status: response.status }),
				};
			}
			return payload;
		} catch (error) {
			return {
				ok: false,
				code: "network",
				message: uiT("client.hostRequestFailed", { error: String(error && error.message ? error.message : error) }),
			};
		}
	}

	/** 调宿主的 JSON 接口。 */
	async function postJson(path, payload) {
		try {
			var response = await fetch(path, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(payload === undefined ? {} : payload),
				cache: "no-store",
			});
			var data = null;
			try {
				data = await response.json();
			} catch (parseError) {
				data = null;
			}
			if (data === null || typeof data !== "object") {
				return {
					ok: false,
					code: "bad-response",
					message: uiT("client.nonJsonResponse", { status: response.status }),
				};
			}
			return data;
		} catch (error) {
			return {
				ok: false,
				code: "network",
				message: uiT("client.hostRequestFailed", { error: String(error && error.message ? error.message : error) }),
			};
		}
	}

	/** 拉一次回收站列表。 */
	async function loadTrash() {
		if (trash.loading) return;
		setTrash({ loading: true });
		try {
			var response = await fetch("/api/destroyer/trash", { cache: "no-store" });
			var data = await response.json();
			if (data && data.ok === true) {
				if (data.workspace !== null && typeof data.workspace === "object") {
					trashWorkspace = { id: data.workspace.id, path: data.workspace.path };
				}
				setTrash({
					items: Array.isArray(data.items) ? data.items : [],
					loading: false,
					loaded: true,
					error: null,
				});
			} else {
				setTrash({ loading: false, loaded: true, error: (data && data.message) || uiT("读取回收站失败") });
			}
		} catch (error) {
			setTrash({ loading: false, loaded: true, error: uiT("trash.load.failedDetail", { error: String(error && error.message ? error.message : error) }) });
		} finally {
			// 每次操作收尾都会重新拉一次回收站，顺带查一下备份有没有失败（成功不打扰）。
			pingBackupFailures();
		}
	}

	async function refreshSessionList() {
		var sessions = clientSessions();
		try {
			if (sessions !== undefined && typeof sessions.refresh === "function") await sessions.refresh();
		} catch (error) {
			console.warn("[dsh-destroyer] 刷新会话列表失败:", error);
		}
	}

	async function confirmIgnore() {
		var state = snapshot();
		if (state === null || state.busy) return;
		var requestId = typeof state.requestId === "number" ? state.requestId : nextRequestId();
		if (state.requestId !== requestId) {
			state = Object.assign({}, state, { requestId: requestId });
			setRequest(state, requestId);
		}
		patchRequest({ busy: true, error: null });
		var result = await callIgnore(state.sessionId, state.messageId);
		if (result.ok) {
			setIgnored(state.sessionId, state.messageId, true);
			if (isCurrentRequest(requestId)) {
				patchRequest({
					busy: false,
					done: true,
					error: null,
				});
			}
			var sessions = clientSessions();
			try {
				if (sessions !== undefined && typeof sessions.refresh === "function") await sessions.refresh();
			} catch (error) {
				console.warn("[dsh-destroyer] 忽略后刷新列表失败:", error);
			}
			return;
		}
		if (isCurrentRequest(requestId)) patchRequest({ busy: false, error: result.message || uiT("ignore.failed") });
	}

	/** 宿主自动关闭、恢复原轮次并正式重开；用户不再需要手动关闭会话。 */
	async function restoreIgnoredTurn(sessionId, messageId) {
		if (isRestoringIgnored(sessionId, messageId)) return;
		var ownerId = captureOperationRequestId();
		setRestoringIgnored(sessionId, messageId, true);
		try {
			// handleSessionRemoved 只改前端快照，关闭、改写和重开全部由宿主一次请求完成。
			var result = await postJson("/api/destroyer/restore-ignore", { sessionId: sessionId, messageId: messageId });
			if (result.ok === true) setIgnored(sessionId, messageId, false);
			if (!canApplyOperationResult(ownerId)) return;
			if (result.ok !== true) {
				setRequest({
					kind: "restore-ignore",
					sessionId: sessionId,
					messageId: messageId,
					title: "",
					done: true,
					needClose: false,
					error: null,
					note: uiT("ignore.restore.failed", { message: result.message || uiT("common.unknownReason") }),
				});
				return;
			}
			if (result.reopened !== true) {
				setRequest({
					kind: "restore-ignore",
					sessionId: sessionId,
					messageId: messageId,
					title: "",
					done: true,
					needClose: false,
					error: null,
					note: result.message || uiT("ignore.restore.notReopened"),
				});
				return;
			}
			// 宿主已用 SessionController.resolveAgent 恢复原 Agent；刷新客户端绑定以显示原轮次。
			window.location.reload();
		} finally {
			setRestoringIgnored(sessionId, messageId, false);
		}
	}

	function backupScopeLabel(scope) {
		var known = {
			registry: true,
			snapshot: true,
			move: true,
			restore: true,
			trash: true,
			purge: true,
			manual: true,
		};
		return typeof scope === "string" && Object.prototype.hasOwnProperty.call(known, scope)
			? uiT("backup.scope." + scope)
			: String(scope);
	}

	/**
	 * 备份失败提示：成功不打扰；**连续失败到阈值**才合并成一条弹出来。
	 * 偶发一次（文件被占用之类）不打扰，连续失败才说明备份盘真有问题。
	 */
	async function checkBackupFailures() {
		var data = null;
		try {
			var response = await fetch("/api/destroyer/backups", { cache: "no-store" });
			data = await response.json();
		} catch (error) {
			return;
		}
		var notice = data !== null && data.ok === true && data.notice !== null && typeof data.notice === "object" ? data.notice : null;
		if (notice === null || typeof notice.firstAt !== "number") return;
		var seen = 0;
		try {
			seen = Number(window.localStorage.getItem("dsd.backupFailureSeen")) || 0;
		} catch (error) {
			seen = 0;
		}
		// 按「这一次失败的时间」去重：每次失败都提示。
		if (notice.lastAt <= seen) return;
		try {
			window.localStorage.setItem("dsd.backupFailureSeen", String(notice.lastAt));
		} catch (error) {
			/* 存不了就每次都提示，总比静默强 */
		}
		var scopes = Array.isArray(notice.scopes) && notice.scopes.length > 0
			? notice.scopes.map(backupScopeLabel).join(uiT("common.itemSeparator"))
			: uiT("backup.scope.unknown");
		var reasons = Array.isArray(notice.reasons) ? notice.reasons.filter(Boolean).slice(0, 3) : [];
		// 后台备份提醒不能抢掉用户已经打开的对话框。
		if (request !== null) return;
		var lastReason = reasons.length > 0 ? reasons[reasons.length - 1] : uiT("common.unknown");
		var earlier = reasons.length > 1 ? reasons.slice(0, -1).join(uiT("common.listSeparator")) : "";
		var note = uiJoinSentences([
			uiT("backup.failure.title", { count: notice.count || 0, scopes: scopes }),
			uiT("backup.failure.lastReason", { reason: lastReason }),
			earlier === "" ? "" : uiT("backup.failure.previous", { reasons: earlier }),
			uiT("backup.failure.detail"),
		]);
		setRequest({
			kind: "backup",
			sessionId: "",
			title: "",
			done: true,
			needClose: false,
			error: null,
			note: note,
		});
	}

	/** 把字节数说成人话。 */
	function formatBytes(bytes) {
		var value = Number(bytes);
		if (!Number.isFinite(value) || value <= 0) return "0 B";
		if (value < 1024) return value + " B";
		if (value < 1048576) return (value / 1024).toFixed(0) + " KB";
		if (value < 1073741824) return (value / 1048576).toFixed(1) + " MB";
		return (value / 1073741824).toFixed(2) + " GB";
	}

	/**
	 * 当天全量快照完成并通过校验后，每天提醒一次；不手动关闭时，60 秒后自动消失。
	 * 启动时快照可能还没跑完：这时绝不能提前写入“已提示”，后续轮询会继续检查。
	 */
	async function maybeShowBackupHealth() {
		var now = new Date();
		var pad = function (value) { return String(value).padStart(2, "0"); };
		var dayKey = String(now.getFullYear()) + pad(now.getMonth() + 1) + pad(now.getDate());
		var shown = "";
		try {
			shown = window.localStorage.getItem("dsd.backupHealthShown") || "";
		} catch (error) {
			shown = "";
		}
		if (shown === dayKey) return;
		var data = null;
		try {
			var response = await fetch("/api/destroyer/backup-health", { cache: "no-store" });
			data = await response.json();
		} catch (error) {
			return;
		}
		if (data === null || data.ok !== true) return;
		var snaps = data.snapshots || {};
		if (snaps.enabled !== true) return;
		var latest = snaps.latest;
		var latestBytes = Number(latest && latest.bytes);
		// 旧快照、半成品或未通过校验的快照都不能冒充“今天已备份”。失败由失败提示负责。
		if (!latest || latest.name !== dayKey || latest.incomplete === true || latest.verified !== true || !Number.isFinite(latestBytes) || latestBytes < 0) return;
		try {
			window.localStorage.setItem("dsd.backupHealthShown", dayKey);
		} catch (error) {
			/* 记不住就下次再提示 */
		}
		var ops = data.ops || {};
		var mode =
			data.dedupe === "hardlink"
				? uiT("backup.mode.hardlink")
				: data.dedupe === "full-copy"
					? uiT("backup.mode.fullCopy")
					: uiT("backup.mode.unknown");
		var opsBytes = Number(ops.totalBytes) || 0;
		var snapBytes = Number(snaps.totalBytes) || 0;
		var sizeExplanation = data.dedupe === "hardlink"
			? uiT("backup.health.sizeExplanation.hardlink")
			: uiT("backup.health.sizeExplanation.copy");
		var incomplete = snaps.incomplete
			? uiT("backup.health.incomplete", { count: snaps.incomplete })
			: "";
		var note = [
			uiT("backup.health.titleLine"),
			uiT("backup.health.latest", { bytes: formatBytes(latestBytes) }),
			uiT("backup.health.snapshots", { count: snaps.count || 0, bytes: formatBytes(snapBytes), incomplete: incomplete }),
			uiT("backup.health.storage", { mode: mode }),
			uiT("backup.health.sizeLine", { text: sizeExplanation }),
			uiT("backup.health.ops", { count: ops.count || 0, bytes: formatBytes(opsBytes) }),
			uiT("backup.health.failures", { count: data.consecutiveFailures || 0 }) +
				(data.lastFailure ? uiT("backup.health.lastFailure", { reason: data.lastFailure.reason }) : ""),
		].join("\n");
		setHealth(note);
		// 不手动关闭时停留 60 秒；右上角 × 会通过 setHealth 取消这个计时器。
		healthAutoCloseTimer = setTimeout(function () {
			healthAutoCloseTimer = null;
			setHealth(null);
		}, 60000);
		if (healthAutoCloseTimer && typeof healthAutoCloseTimer.unref === "function") healthAutoCloseTimer.unref();
	}

	/** 稍后再查一次备份失败（让操作自己的结果弹窗先露脸）。 */
	function pingBackupFailures(delay) {
		setTimeout(function () {
			void checkBackupFailures();
		}, typeof delay === "number" ? delay : 1500);
	}

	/** 只有用户设置的单会话上限实际跳过了备份，才解释一次；普通成功仍不弹窗。 */
	function backupPolicySkipNote(result) {
		var items = Array.isArray(result?.backupPolicySkips) ? result.backupPolicySkips : [];
		if (items.length === 0) return "";
		var limit = items.length === 1 && Number.isFinite(items[0].maxBytes)
			? uiT("backup.policySkip.limit", { bytes: formatBytes(items[0].maxBytes) })
			: "";
		return uiT("backup.policySkip", { count: items.length, limit: limit });
	}

	/**
	 * 还原成功后直接打开刚恢复的会话。
	 * 不能调用 openWorkspace：真实宿主会 connectBlank，复用或新建空白会话，看起来就像回到了默认工作区。
	 */
	async function openRestoredSession(sessionId) {
		if (typeof sessionId !== "string" || sessionId === "") return false;
		try {
			var nav = clientUiWorkspace();
			if (nav === undefined || nav === null || typeof nav.openSession !== "function") return false;
			await nav.openSession(sessionId);
			return true;
		} catch (error) {
			console.warn("[dsh-destroyer] 打开还原会话失败:", error);
			return false;
		}
	}

	/** 从回收站恢复；成功后直接打开原工作区里的原会话，不再让用户自己猜它去了哪里。 */
	async function restoreFromTrash(sessionId, title) {
		var ownerId = captureOperationRequestId();
		var result = await postJson("/api/destroyer/restore", { sessionId: sessionId });
		await refreshWorkspaceList();
		await refreshSessionList();
		await loadTrash();
		if (!canApplyOperationResult(ownerId)) return;
		if (result.ok !== true) {
			var failureNote = uiT("restore.failed", { message: result.message || uiT("common.unknownReason") });
			if (result.code === "restore-partial") {
				var restoredCount = Array.isArray(result.restored) ? result.restored.length : 0;
				var pendingCount = Array.isArray(result.pending) ? result.pending.length : 0;
				var failedItems = Array.isArray(result.failures) ? result.failures : [];
				var reasons = failedItems.map(function (item) {
					return (item.sessionId ? item.sessionId + uiT("common.colon") : "") + (item.message || uiT("common.unknownReason"));
				}).join(uiT("common.listSeparator"));
				failureNote = uiJoinSentences([
					uiT("restore.partial.summary", { restored: restoredCount, pending: pendingCount, failed: failedItems.length }),
					reasons ? uiT("restore.partial.reasons", { reasons: reasons }) : "",
					pendingCount > 0
						? uiT("restore.partial.pending")
						: failedItems.length > 0
							? uiT("restore.partial.failed")
							: "",
				]);
			}
			setRequest({
				kind: "restore",
				sessionId: sessionId,
				title: typeof title === "string" ? title : "",
				done: true,
				needClose: false,
				error: null,
				note: failureNote,
			});
			return;
		}
		var destination = result.workspaceTitle || result.workspacePath || uiT("common.originalWorkspace");
		var placementNote = "";
		if (result.needsRestart !== true && typeof result.workspaceId === "string" && result.workspaceId !== "") {
			var placement = await placeMovedSessionFirst(result.sessionId, result.workspaceId);
			if (placement !== true && placement !== "existing-pin") placementNote = restorePlacementNote(placement);
		}
		var opened = false;
		if (result.needsRestart !== true) opened = await openRestoredSession(result.sessionId);
		var note;
		if (result.needsRestart === true) {
			note = uiT("restore.needsRestart", { destination: destination });
		} else {
			note = uiJoinSentences([
				uiT("restore.success", { destination: destination }),
				opened ? uiT("restore.opened") : uiT("restore.manualOpen"),
				placementNote,
			]);
		}
		setRequest({
			kind: "restore",
			sessionId: sessionId,
			title: typeof title === "string" ? title : "",
			done: true,
			needClose: false,
			error: null,
			note: uiJoinSentences([note, backupPolicySkipNote(result)]),
		});
	}

	async function confirmPurge() {
		var state = snapshot();
		if (state === null || state.busy) return;
		var requestId = state.requestId;
		patchRequest({ busy: true, error: null });
		var sessionId = state.sessionId;
		// 自动关闭由宿主侧的 AgentHandle.dispose 完成；这里只发一次请求，绝不把前端移除当关闭。
		var result = await postJson("/api/destroyer/purge", { sessionId: sessionId, confirm: true });
		if (result.ok !== true) {
			// 多目标删除可能只有一部分完整提交；只移除服务端明确确认的这些 ID。
			if (Array.isArray(result.purged) && result.purged.length > 0) forgetSessionsSoon(result.purged);
			if (isCurrentRequest(requestId)) patchRequest({ busy: false, error: result.message || uiT("purge.failed") });
			return;
		}
		// 请求目标和实际提交的子会话都要移除；即便旧宿主只返回子会话，也不能漏掉原目标。
		var purgedIds = Array.from(new Set([sessionId].concat(Array.isArray(result.purged) ? result.purged : [])));
		// 先登记墓碑并装持续过滤，再关弹窗；晚到的整表刷新也不能把它写回「未分组」。
		forgetSessionsSoon(purgedIds);
		var folderNotes = Array.isArray(result.folderNotes) ? result.folderNotes : [];
		if (!isCurrentRequest(requestId)) {
			await loadTrash();
			await refreshWorkspaceList();
			return;
		}
		if (folderNotes.length === 0) setRequest(null);
		else {
			var folderReasons = folderNotes.map(function (item) {
				return (item.sessionId || uiT("common.sessionFallback")) +
					uiT("common.colon") +
					(item.reason || uiT("purge.folder.reasonFallback"));
			}).join(uiT("common.listSeparator"));
			setRequest({
				kind: "purge",
				done: true,
				busy: false,
				error: null,
				note: uiT("purge.folder.note", { reasons: folderReasons }),
			});
		}
		await loadTrash();
		await refreshWorkspaceList();
		// 不整表刷新会话列表：过滤守卫会处理宿主自己发起的晚到刷新。
	}

	/** 正在搬的会话：防止连点两次菜单并发写同一个会话。 */
	var trashingIds = new Set();
	/** 正在修复的会话：菜单没有 busy 态，至少阻止同一会话并发修复。 */
	var fixingImages = new Set();

	/** 移入回收站：**没有确认框，也不报成功**。
	 *
	 * 点了就搬，侧栏自己会更新（从原文件夹消失、出现在回收站里），不需要任何弹窗。
	 * 只有真的没搬成才弹一条原因——那才是用户需要知道的。
	 * 开着的会话也是一样：宿主侧会先改账本（或关掉再搬），这里一律当成功处理。
	 */
	async function trashNow(sessionId, title) {
		if (typeof sessionId !== "string" || sessionId === "") return;
		if (trashingIds.has(sessionId)) return;
		var ownerId = captureOperationRequestId();
		trashingIds.add(sessionId);
		try {
			// 移入回收站不需要关闭会话；失败时展示原因，不用前端移除伪装成关闭。
			var result = await postJson("/api/destroyer/trash", { sessionId: sessionId, title: title });

			// 先刷新：成功时这就是全部反馈。
			await Promise.all([refreshWorkspaceList(), refreshSessionList()]);
			await loadTrash();

			if (result.ok !== true) {
				// 磁盘上压根找不到这个会话的数据 → 侧栏那一行是残影，顺手摘掉，别让它挂在「未分组」里。
				if (result.code === "not-found") {
					forgetSessionsSoon([sessionId]);
					failTrash(uiT("trash.notFound"), ownerId);
					return;
				}
				failTrash(result.message || uiT("common.unknownReason"), ownerId);
			} else {
				var liveIds = Array.isArray(result.liveTrashed) ? result.liveTrashed : [];
				var stuck = (Array.isArray(result.pending) ? result.pending : []).filter(function (id) {
					return liveIds.indexOf(id) < 0;
				});
				// 开着的会话已经当场改过账本（侧栏里已经在回收站了）——算成功，不打扰。
				// 只有「登记了却没搬成、原处还是灰的」才算失败。
				if (stuck.length > 0) failTrash(result.moveError || uiT("trash.stuck"), ownerId);
				else {
					var policyNote = backupPolicySkipNote(result);
					if (policyNote !== "" && canApplyOperationResult(ownerId)) {
						setRequest({
							kind: "trash",
							done: true,
							busy: false,
							error: null,
							note: uiJoinSentences([uiT("trash.success"), policyNote]),
						});
					}
				}
			}
		} finally {
			trashingIds.delete(sessionId);
		}
	}

	/** 只有移入失败才弹：一条原因，别的什么都不说。 */
	function failTrash(reason, ownerId = captureOperationRequestId()) {
		if (!canApplyOperationResult(ownerId)) return;
		setRequest({
			kind: "failed",
			title: "",
			done: true,
			needClose: false,
			error: null,
			note: String(reason),
		});
	}

	/** 保留旧入口（有确认框的路径）：万一还从别处打开 kind=trash 的对话框。 */
	function confirmTrash() {
		var state = snapshot();
		if (state === null || state.busy) return;
		void trashNow(state.sessionId, state.title);
	}

	/** 打开「移到其他工作区」：先向宿主要工作区列表。 */
	async function openMove(sessionId, title) {
		var openingId = nextRequestId();
		var data = null;
		try {
			var response = await fetch("/api/destroyer/workspaces", { cache: "no-store" });
			data = await response.json();
		} catch (error) {
			data = null;
		}
		var items = data !== null && data.ok === true && Array.isArray(data.items) ? data.items : [];
		var currentWorkspaceId = owningWorkspaceIdForSession(sessionId);
		var targets = currentWorkspaceId === undefined
			? items
			: items.filter(function (item) { return item && item.id !== currentWorkspaceId; });
		// 等待工作区列表期间若已经打开了更新的对话框，不能反过来覆盖它。
		if (request !== null && typeof request.requestId === "number" && request.requestId > openingId) return;
		setRequest({
			kind: "move",
			sessionId: sessionId,
			title: title,
			workspaces: targets,
			selected: targets.length > 0 ? targets[0].id : null,
			page: 0,
			busy: false,
			error:
				items.length === 0
					? "没读到工作区列表（宿主版本不匹配？）"
					: targets.length === 0
						? "没有其他工作区可以移动；先在侧栏创建一个工作区。"
						: null,
		}, openingId);
	}

	async function confirmMove() {
		var state = snapshot();
		if (state === null || state.busy) return;
		var requestId = typeof state.requestId === "number" ? state.requestId : nextRequestId();
		if (state.requestId !== requestId) {
			state = Object.assign({}, state, { requestId: requestId });
			setRequest(state, requestId);
		}
		if (typeof state.selected !== "string" || state.selected === "") {
			patchRequest({ error: "先选一个工作区" });
			return;
		}
		patchRequest({ busy: true, error: null });
		var result = await postJson("/api/destroyer/move", {
			sessionId: state.sessionId,
			workspaceId: state.selected,
		});
		if (!isCurrentRequest(requestId)) return;
		if (result.ok === true && result.attached !== false && result.marked !== false) {
			// 普通成功、already、filesPending、deferred 都是成功；明确的假成功标志仍按失败处理。
			// 先关掉本次对话框（保持旧行为），后续提示只有在用户没有打开新对话框时才补发。
			setRequest(null);
			await Promise.all([refreshWorkspaceList(), refreshSessionList()]);
			// 当前工作区 no-op 与尚未挂接的纯延迟登记都不碰排序；已挂接的移动只前插普通会话区。
			var placementNote = "";
			var membershipPending = result.deferred === true && result.attached !== true;
			if (result.already !== true && !membershipPending) {
				var placement = await placeMovedSessionFirst(state.sessionId, state.selected);
				// 普通区前插成功或保留用户已有置顶都保持安静；只有未确认才提示。
				if (placement !== true && placement !== "existing-pin") placementNote = movePlacementNote(placement);
			}
			if (request !== null) return;
			var successNote = uiJoinSentences([placementNote, backupPolicySkipNote(result)]);
			if (successNote !== "") {
				setRequest({
					kind: "move",
					sessionId: state.sessionId,
					title: state.title,
					done: true,
					busy: false,
					error: null,
					note: placementNote === "" ? uiJoinSentences([uiT("move.success"), successNote]) : successNote,
				});
			}
			return;
		}
		await refreshWorkspaceList();
		await refreshSessionList();
		if (!isCurrentRequest(requestId)) return;
		// 失败也要说清楚：是原样没动，还是已经回滚。别让人以为搬成功了。
		patchRequest({
			busy: false,
			done: true,
			note: uiT("move.failed", {
				message: result.message || uiT("common.unknownReason"),
				reverted: result.reverted === true ? uiT("move.failed.reverted") : "",
			}),
		});
	}

	function closeDialog() {
		var state = snapshot();
		if (state !== null && state.busy) return;
		setRequest(null);
	}

	function apply(ctx) {
		clientCtx = ctx;
		configureUiLocale(ctx.locale);
		ctx.effect(function () {
			return ctx.locale.register(UI_LOCALE_NAMESPACE, { zh: UI_ZH, en: UI_EN });
		}, "dsh-destroyer: locale dictionaries");
		var React = getReact();
		var P = getPrimitives();
		var h = createLocalizedH(React);

		// #region 菜单项
		/** 拿不到菜单开合 hook 时的兜底（保持每次渲染调用同样的 hook）。 */
		function useNoopMenuState() {
			return [false, function () {}];
		}

		/** 侧栏「⋯」菜单里的一行：普通会话给「删除对话」，回收站里的会话给「恢复 / 永久删除」。 */
		function DeleteSessionMenuItem(props) {
			var useMenuOpenState =
				typeof props.useMenuOpenState === "function" ? props.useMenuOpenState : useNoopMenuState;
			var menuState = useMenuOpenState();
			var setMenuOpen = typeof menuState[1] === "function" ? menuState[1] : function () {};
			var trashState = React.useSyncExternalStore(subscribeTrash, trashSnapshot);
			var title = props.displayTitle === undefined || props.displayTitle === "" ? props.sessionId : props.displayTitle;
			var trashed = trashState.items.some(function (item) {
				return item.sessionId === props.sessionId;
			});
			if (trashed) {
				return h(
					React.Fragment,
					null,
					h(
						P.MenuItemButton,
						{
							icon: h(
								"svg",
								{
									width: 14,
									height: 14,
									viewBox: "0 0 24 24",
									fill: "none",
									stroke: "currentColor",
									strokeWidth: 1.5,
									strokeLinecap: "round",
									strokeLinejoin: "round",
									"aria-hidden": "true",
								},
								h("path", { d: "M4 12a8 8 0 1 0 2.4-5.7" }),
								h("path", { d: "M4.2 4.4v4.4h4.4" }),
							),
							onSelect: function () {
								setMenuOpen(false);
								void restoreFromTrash(props.sessionId, title);
							},
						},
						"从回收站恢复",
					),
					h(
						P.MenuItemButton,
						{
							danger: true,
							icon: h(P.IconTrashOutlineRegular, { size: 14 }),
							onSelect: function () {
								setMenuOpen(false);
								setRequest({
									kind: "purge",
									sessionId: props.sessionId,
									title: title,
									busy: false,
									needClose: false,
									error: null,
								});
							},
						},
						"永久删除",
					),
				);
			}
			return h(
				P.MenuItemButton,
				{
					danger: true,
					separatorBefore: true,
					icon: h(P.IconTrashOutlineRegular, { size: 14 }),
					onSelect: function () {
						setMenuOpen(false);
						// 直接移入：不弹确认框，也不报成功；失败才弹一条原因。
						void trashNow(props.sessionId, title);
					},
				},
				"移到回收站",
			);
		}
		/** 「⋯」菜单里的「备份这个对话」：把会话目录复制进备份区，随时可手工还原。 */
		function BackupSessionMenuItem(props) {
			var useMenuOpenState =
				typeof props.useMenuOpenState === "function" ? props.useMenuOpenState : useNoopMenuState;
			var menuState = useMenuOpenState();
			var setMenuOpen = typeof menuState[1] === "function" ? menuState[1] : function () {};
			var title = props.displayTitle === undefined || props.displayTitle === "" ? props.sessionId : props.displayTitle;
			return h(
				P.MenuItemButton,
				{
					icon: h(
						"svg",
						{
							width: 14,
							height: 14,
							viewBox: "0 0 24 24",
							fill: "none",
							stroke: "currentColor",
							strokeWidth: 1.5,
							strokeLinecap: "round",
							strokeLinejoin: "round",
							"aria-hidden": "true",
						},
						h("path", { d: "M12 3v11" }),
						h("path", { d: "M8.2 10.4 12 14.2l3.8-3.8" }),
						h("path", { d: "M4 16.5v2.2A1.3 1.3 0 0 0 5.3 20h13.4a1.3 1.3 0 0 0 1.3-1.3v-2.2" }),
					),
					onSelect: function () {
						setMenuOpen(false);
						void (async function () {
							var ownerId = captureOperationRequestId();
							var result = await postJson("/api/destroyer/backup", { sessionId: props.sessionId });
							var results = result && Array.isArray(result.results) ? result.results : [];
							var first = results[0];
							var limitSkips = results.filter(function (item) { return item && item.code === "session-size-limit" && item.policySkip === true; });
							var copies = results.filter(function (item) { return item && item.ok === true && item.code !== "session-size-limit"; });
							var verifiedCount = copies.filter(function (item) { return item.verified === true; }).length;
							var complete = result.ok === true && results.length > 0 && copies.length === results.length && verifiedCount === results.length;
							var failed = results.find(function (item) { return item && item.ok !== true; });
							var reason = result.message || (failed && failed.skipped) || (limitSkips[0] && limitSkips[0].skipped) || "";
							var note;
							if (result.ok === true && results.length > 0 && limitSkips.length === results.length) {
								note = uiT("backup.skippedLimit", { reason: reason || uiT("common.unknownReason") });
							} else if (complete) {
								var keepDays = first && Number(first.keepDays) > 0 ? Number(first.keepDays) : 15;
								note = uiT("backup.complete", {
									dir: first && first.dir ? first.dir : uiT("common.backupFolder"),
									days: keepDays,
								});
							} else if (result.ok === true && limitSkips.length > 0 && copies.length > 0 && verifiedCount === copies.length) {
								note = uiT("backup.partialSkip", {
									reason: reason || uiT("common.unknownReason"),
									count: verifiedCount,
								});
							} else if (copies.length > 0) {
								note = uiJoinSentences([
									uiT("backup.incomplete", {
										expected: results.length,
										actual: copies.length,
										verified: verifiedCount,
									}),
									reason ? uiT("backup.incomplete.reason", { reason: reason }) : "",
									uiT("backup.incomplete.warning"),
								]);
							} else {
								note = uiT("backup.failed", { message: reason || uiT("common.unknownReason") });
							}
							if (!canApplyOperationResult(ownerId)) return;
							setRequest({
								kind: "backup",
								sessionId: props.sessionId,
								title: title,
								done: true,
								needClose: false,
								error: null,
								note: note,
							});
						})();
					},
				},
				"备份这个对话",
			);
		}

		/** 「⋯」菜单里的「修复失效图片」：图片附件对象被删（手动清理/迁移）导致对话
		 *  打不开或发不出消息时，把失效引用换成文字占位；未加载的会话直接离线修日志。 */
		function FixImagesMenuItem(props) {
			var useMenuOpenState =
				typeof props.useMenuOpenState === "function" ? props.useMenuOpenState : useNoopMenuState;
			var menuState = useMenuOpenState();
			var setMenuOpen = typeof menuState[1] === "function" ? menuState[1] : function () {};
			var title = props.displayTitle === undefined || props.displayTitle === "" ? props.sessionId : props.displayTitle;
			return h(
				P.MenuItemButton,
				{
					icon: h(
						"svg",
						{
							width: 14,
							height: 14,
							viewBox: "0 0 24 24",
							fill: "none",
							stroke: "currentColor",
							strokeWidth: 1.5,
							strokeLinecap: "round",
							strokeLinejoin: "round",
							"aria-hidden": "true",
						},
						h("path", { d: "M4 5h16v13H4z" }),
						h("path", { d: "m4 15 4-4 5 5 3-3 4 4" }),
						h("path", { d: "M15.5 8.5h.01" }),
					),
					onSelect: function () {
						setMenuOpen(false);
						if (fixingImages.has(props.sessionId)) return;
						fixingImages.add(props.sessionId);
						void (async function () {
							var ownerId = captureOperationRequestId();
							var result = await postJson("/api/destroyer/fix-images", { sessionId: props.sessionId, confirm: true });
							var note;
							if (result.ok === true) {
								var broken = Number(result.broken) || 0;
								var messages = Array.isArray(result.repaired) ? result.repaired.length : 0;
								var replaced = Array.isArray(result.repaired)
									? result.repaired.reduce(function (sum, item) { return sum + (Number(item.replaced) || 0); }, 0)
									: 0;
								var remaining = Number(result.remaining) || 0;
								note =
									broken === 0
										? uiT("fixImages.noBroken")
										: replaced === 0
											? uiT("fixImages.noReplaceable", { broken: broken })
											: uiJoinSentences([
												uiT("fixImages.replaced", { broken: broken, messages: messages, replaced: replaced }),
												remaining > 0
													? uiT("fixImages.remaining", { remaining: remaining })
													: uiT("fixImages.allDone"),
												uiT("fixImages.unchanged"),
											]);
							} else if (result.code === "not-live") {
								note = uiT("fixImages.notLive");
							} else if (result.code === "session-running") {
								note = uiT("fixImages.running");
							} else {
								note = uiT("fixImages.failed", { message: result.message || uiT("common.unknownReason") });
							}
							if (!canApplyOperationResult(ownerId)) return;
							setRequest({ kind: "fix-images", sessionId: props.sessionId, title: title, done: true, needClose: false, error: null, note: note });
						})().finally(function () { fixingImages.delete(props.sessionId); });
					},
				},
				"修复失效图片",
			);
		}

		/** 「⋯」菜单里的「移到其他工作区」。 */
		function MoveSessionMenuItem(props) {
			var useMenuOpenState =
				typeof props.useMenuOpenState === "function" ? props.useMenuOpenState : useNoopMenuState;
			var menuState = useMenuOpenState();
			var setMenuOpen = typeof menuState[1] === "function" ? menuState[1] : function () {};
			var title = props.displayTitle === undefined || props.displayTitle === "" ? props.sessionId : props.displayTitle;
			return h(
				P.MenuItemButton,
				{
					icon: h(
						"svg",
						{
							width: 14,
							height: 14,
							viewBox: "0 0 24 24",
							fill: "none",
							stroke: "currentColor",
							strokeWidth: 1.5,
							strokeLinecap: "round",
							strokeLinejoin: "round",
							"aria-hidden": "true",
						},
						h("path", { d: "M3.6 7.4a1.4 1.4 0 0 1 1.4-1.4h3.6l1.8 2.2h7.6a1.4 1.4 0 0 1 1.4 1.4v8.2a1.4 1.4 0 0 1-1.4 1.4H5a1.4 1.4 0 0 1-1.4-1.4z" }),
						h("path", { d: "M12 11.4v4.4" }),
						h("path", { d: "M10 13.8l2 2 2-2" }),
					),
					onSelect: function () {
						setMenuOpen(false);
						openMove(props.sessionId, title);
					},
				},
				"移到其他工作区…",
			);
		}
		// #endregion
		var errorStyle = {
			marginTop: "10px",
			padding: "8px 10px",
			borderRadius: "6px",
			fontSize: "12px",
			lineHeight: "18px",
			color: "#ff8b8b",
			background: "rgba(220,60,60,.12)",
			border: "1px solid rgba(220,60,60,.35)",
		};

		function DeleteSessionDialog() {
			var state = React.useSyncExternalStore(subscribe, snapshot);
			if (state === null) return null;
			var busy = state.busy === true;
			var done = state.done === true;
			// 完成态只展示结论：别再摆出工作区选择列表或「移到该工作区」按钮。
			var ignore = state.kind === "ignore";
			var trashMode = state.kind === "trash" && !done;
			var moveMode = state.kind === "move" && !done;
			var purgeMode = state.kind === "purge" && !done;
			var moveWorkspaces = Array.isArray(state.workspaces) ? state.workspaces : [];
			var movePage = movePageWindow(moveWorkspaces.length, state.page);
			var movePageWorkspaces = moveWorkspaces.slice(movePage.start, movePage.end);
			var selectedMoveWorkspace = moveWorkspaces.find(function (workspace) {
				return workspace.id === state.selected;
			});
			var footer = done
				? h(P.Button, { variant: "primary", onClick: closeDialog }, "关闭")
				: h(
						React.Fragment,
						null,
						h(P.Button, { variant: "outline", disabled: busy, onClick: closeDialog }, "取消"),
						h(
							P.Button,
							{
								variant: "primary",
								disabled: busy,
								style: busy || ignore || trashMode || moveMode || purgeMode ? undefined : { background: "#c0392b", borderColor: "#c0392b" },
								onClick: ignore
									? confirmIgnore
									: trashMode
										? confirmTrash
										: purgeMode
											? confirmPurge
											: moveMode
												? confirmMove
												: closeDialog,
							},
							busy
								? ignore
									? "正在忽略…"
									: trashMode
										? "正在移入回收站…"
										: moveMode
											? "正在移动…"
											: "正在处理…"
								: ignore
									? "忽略这一轮"
									: trashMode
										? "移到回收站"
										: purgeMode
											? "永久删除"
											: moveMode
												? "移到该工作区"
												: "关闭",
						),
					);
			var description = done
				? typeof state.note === "string"
					? state.note
					: "这一轮已从后续模型上下文里移除，原始聊天记录仍然保留。该轮回复下方的图标已变成「恢复这一轮」，点击即可还原。"
				: ignore
					? "这一轮的提问、回答与工具调用将从后续模型上下文里移除，原始聊天记录仍保留在界面和日志中。操作前会自动备份成一份 Markdown；之后可点击原位置的「恢复这一轮」图标还原。恢复时会暂时关闭会话并刷新页面。"
						: trashMode
							? uiT("trash.dialog.description", { title: state.title })
							: purgeMode
								? uiT("purge.dialog.description", { title: state.title })
								: moveMode
								? "选择目标工作区。会话会改成属于它：会话头里的工作目录被一起改写（原文件留一份 .bak），随后它出现在目标工作区里。"
								: "当前操作不可用，请关闭后重试。";
			return h(
				P.Modal,
				{
					open: true,
					onClose: closeDialog,
					closeLabel: done ? "关闭" : "取消",
					title: done
						? state.kind === "failed"
							? "没能移入回收站"
							: state.kind === "restore" || state.kind === "trash"
							? "回收站"
							: state.kind === "move"
								? "移动会话"
								: state.kind === "backup"
									? "备份"
									: state.kind === "fix-images"
										? "修复失效图片"
										: state.kind === "purge"
											? "永久删除"
											: state.kind === "restore-ignore"
												? "恢复这一轮"
												: "已忽略"
						: ignore
							? "忽略这一轮？"
							: trashMode
								? "移到回收站？"
								: purgeMode
									? "永久删除？"
									: moveMode
										? "移到其他工作区？"
										: "会话工具",
					description: description,
					footer: footer,
					contentClassName: moveMode ? "dsd-move-modal-content" : undefined,
				},
				moveMode
					? h(
							React.Fragment,
							null,
							movePage.pages > 1 && selectedMoveWorkspace
								? h(
										"div",
										{ className: "dsd-move-selected" },
										uiT("move.page.selected", {
											title: selectedMoveWorkspace.title || selectedMoveWorkspace.path || "",
										}),
									)
								: null,
							h(
								"div",
								{ className: "dsd-move-list", key: "move-page-" + movePage.page },
								movePageWorkspaces.map(function (workspace) {
									var selected = state.selected === workspace.id;
									return h(
										"button",
										{
											key: workspace.id,
											type: "button",
											className: "dsd-move-item",
											"data-selected": selected ? "true" : "false",
											"aria-pressed": selected ? "true" : "false",
											onClick: function () {
												patchRequest({ selected: workspace.id, error: null });
											},
										},
										h("span", { className: "dsd-move-name", "data-dsd-raw": "true" }, workspace.title || workspace.path),
										h("span", { className: "dsd-move-path", "data-dsd-raw": "true" }, workspace.path || ""),
									);
								}),
							),
							movePage.pages > 1
								? h(
										"div",
										{ className: "dsd-move-pager" },
										h(
											"button",
											{
												type: "button",
												className: "dsd-move-page-button",
												disabled: busy || movePage.page <= 0,
												onClick: function () {
													patchRequest({ page: movePage.page - 1 });
												},
											},
											uiT("move.page.previous"),
										),
										h(
											"span",
											{ className: "dsd-move-page-status", "aria-live": "polite" },
											uiT("move.page.status", { page: movePage.page + 1, pages: movePage.pages }),
										),
										h(
											"button",
											{
												type: "button",
												className: "dsd-move-page-button",
												disabled: busy || movePage.page >= movePage.pages - 1,
												onClick: function () {
													patchRequest({ page: movePage.page + 1 });
												},
											},
											uiT("move.page.next"),
										),
									)
								: null,
						)
					: null,
				state.error === null ? null : h("div", { style: errorStyle, role: "alert" }, state.error),
			);
		}
		// #endregion

		// #region 忽略按钮
		var STYLE_ID = "dsh-destroyer-ignore-style";
		var STYLE_TEXT = [
			// 与宿主 MessageIconActions.module.css 的 .action 使用同一组颜色令牌：
			// 静止 tertiary，hover secondary；不是更接近白色的 primary。
			".dsd-ignore{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;margin:0;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-tertiary,#6b6b6b);cursor:pointer;transition:background .12s ease,color .12s ease}",
			".dsd-ignore:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14));color:var(--dsw-alias-label-secondary,#9a9a9a)}",
			".dsd-ignore:focus-visible{outline:2px solid var(--dsw-alias-border-focus,#4c8dff);outline-offset:2px}",
			".dsd-ignore:disabled{opacity:.55;cursor:wait}",
			".dsd-ignore-icon{display:block;width:18px;height:18px;flex:none;background:currentColor;pointer-events:none;-webkit-mask-position:center;mask-position:center;-webkit-mask-repeat:no-repeat;mask-repeat:no-repeat;-webkit-mask-size:contain;mask-size:contain}",
			'.dsd-ignore-icon[data-icon="ignore"]{-webkit-mask-image:url("/api/destroyer/ignore-icon");mask-image:url("/api/destroyer/ignore-icon")}',
			'.dsd-ignore-icon[data-icon="restore"]{-webkit-mask-image:url("/api/destroyer/restore-icon");mask-image:url("/api/destroyer/restore-icon")}',
			".dsd-health-card{position:fixed;top:16px;right:16px;z-index:2147483000;width:min(360px,calc(100vw - 32px));padding:12px 14px;border-radius:10px;border:1px solid var(--dsw-alias-border-secondary,rgba(127,127,127,.35));background:var(--dsw-alias-bg-elevated,#1f1f1f);color:var(--dsw-alias-label-primary,#e6e6e6);box-shadow:0 10px 30px rgba(0,0,0,.45);font-size:12.5px;line-height:1.65}",
			".dsd-health-head{display:flex;align-items:center;gap:8px;margin-bottom:6px}",
			".dsd-health-title{flex:1;min-width:0;font-size:12px;font-weight:600;letter-spacing:.3px;color:var(--dsw-alias-label-secondary,#b9b9b9)}",
			".dsd-health-close{flex:none;width:22px;height:22px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary,#b9b9b9);font-size:15px;line-height:20px;cursor:pointer}",
			".dsd-health-close:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16));color:var(--dsw-alias-label-primary,#f0f0f0)}",
			".dsd-health-body{white-space:pre-wrap;word-break:break-word}",
			// 操作行的 DOM 顺序固定是 复制 → 插件按钮 → 分支 → 用量/时间；
			// 用 flex order 把本按钮排到分支右边、用量左边（槽位可能套一层 wrapper，
			// 所以直接子元素与后代两种选择器都写，wrapper 作为 flex item 也一起挪）。
			'[data-clock="end"] > .dsd-ignore{order:1}',
			'[data-clock="end"] .dsd-ignore{order:1}',
			'[data-clock="end"] > *:has(.dsd-ignore){order:1}',
			'[data-clock="end"] > span:last-child{order:2}',
			// 移到其他工作区：工作区选择列表
			".dsd-move-selected{margin-top:12px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary,#9a9a9a);word-break:break-all}",
			".dsd-move-list{display:flex;flex-direction:column;gap:4px;max-height:420px;overflow-y:auto;margin-top:6px}",
			".dsd-move-item{display:flex;flex-direction:column;gap:1px;padding:6px 8px;border:1px solid transparent;border-radius:6px;background:transparent;color:var(--dsw-alias-label-primary,#e6e6e6);text-align:left;cursor:pointer}",
			".dsd-move-item:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12))}",
			".dsd-move-item[data-selected=true]{border-color:var(--dsw-alias-border-l2,rgba(255,255,255,.22));background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.18))}",
			".dsd-move-name{font-size:13px;line-height:20px}",
			".dsd-move-path{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,#7a7a7a);word-break:break-all}",
			".dsd-move-pager{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:8px;flex-wrap:wrap}",
			// 7 行列表会把弹窗顶高；内容区在矮窗口里自行滚动，避免底部按钮被裁掉。
			".dsd-move-modal-content{max-height:calc(100vh - 200px);overflow-y:auto;overscroll-behavior:contain}",
			".dsd-move-page-button{display:inline-flex;align-items:center;justify-content:center;height:26px;padding:0 10px;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.18));border-radius:5px;background:transparent;color:var(--dsw-alias-label-secondary,#b9b9b9);font-size:11px;line-height:20px;cursor:pointer}",
			".dsd-move-page-button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12));color:var(--dsw-alias-label-primary,#e6e6e6)}",
			".dsd-move-page-button:disabled{opacity:.45;cursor:default}",
			".dsd-move-page-status{flex:1;text-align:center;font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary,#9a9a9a);white-space:nowrap}",
			// 回收站：侧栏底部一行 + 展开的会话列表
			".dsd-trash{display:flex;flex-direction:column;gap:2px;width:100%}",
			".dsd-trash-head{display:flex;align-items:center;gap:8px;width:100%;height:28px;padding:0 8px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary,#9a9a9a);font-size:13px;line-height:20px;cursor:pointer;text-align:left}",
			".dsd-trash-head:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12));color:var(--dsw-alias-label-primary,#e6e6e6)}",
			".dsd-trash-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
			".dsd-trash-count{flex:none;font-size:11px;line-height:16px;padding:0 5px;border-radius:8px;background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16));color:var(--dsw-alias-label-secondary,#9a9a9a)}",
			".dsd-trash-list{display:flex;flex-direction:column;gap:1px;max-height:38vh;overflow-y:auto;padding:2px 0 4px}",
			".dsd-trash-row{display:flex;align-items:center;gap:6px;height:26px;padding-right:6px;border-radius:6px}",
			".dsd-trash-row:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.1))}",
			".dsd-trash-branch{flex:none;color:var(--dsw-alias-label-tertiary,#6b6b6b);font-size:11px}",
			".dsd-trash-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary,#e6e6e6)}",
			".dsd-trash-days{flex:none;font-size:11px;line-height:16px;font-variant-numeric:tabular-nums;color:var(--dsw-alias-state-error-primary,#e5484d)}",
			".dsd-trash-ops{flex:none;display:none;align-items:center;gap:2px}.dsd-trash-row:hover .dsd-trash-ops{display:flex}",
			".dsd-trash-op{height:20px;padding:0 6px;border:0;border-radius:4px;background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16));color:var(--dsw-alias-label-secondary,#b0b0b0);font-size:11px;line-height:20px;cursor:pointer}",
			".dsd-trash-op:hover{color:var(--dsw-alias-label-primary,#f0f0f0)}",
			".dsd-trash-op-danger{color:var(--dsw-alias-state-error-primary,#e5484d)}",
			".dsd-trash-empty{padding:2px 10px 4px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,#7a7a7a)}",
			".dsd-trash-error{padding:2px 10px 4px;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary,#e5484d)}",
			".dsd-trash-slot{display:inline-flex;align-items:center;flex:none;margin:0 0 0 auto}.dsd-trash-slot+div{margin-left:0 !important}",
			".dsd-trash-btn{position:relative;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;margin:0;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary,#9a9a9a);cursor:pointer}",
			".dsd-trash-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14));color:var(--dsw-alias-label-primary,#e6e6e6)}",
			".dsd-trash-btn[aria-expanded=true]{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16));color:var(--dsw-alias-label-primary,#e6e6e6)}",
			".dsd-trash-panel{position:fixed;z-index:80;display:flex;flex-direction:column;width:310px;max-height:60vh;padding:6px 0;border-radius:10px;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.12));background:var(--dsw-alias-bg-l1,#1c1c1e);box-shadow:var(--dsw-elevation-panel,0 8px 24px rgba(0,0,0,.45));color:var(--dsw-alias-label-primary,#e6e6e6)}",
			".dsd-trash-panel-head{display:flex;align-items:baseline;justify-content:space-between;padding:4px 10px 6px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#9a9a9a)}",
			".dsd-trash-panel-hint{font-size:11px;color:var(--dsw-alias-label-tertiary,#7a7a7a)}",
		].join("");

		/** 回收站会话行右侧的「N天」：只生成 CSS 规则，不碰 React 管理的 DOM。 */
		var TRASH_DAYS_CSS = "";

		function applyStyle() {
			if (typeof document === "undefined") return;
			var tag = document.getElementById(STYLE_ID);
			if (tag === null) {
				tag = document.createElement("style");
				tag.id = STYLE_ID;
				document.head.appendChild(tag);
			}
			var next = STYLE_TEXT + TRASH_DAYS_CSS;
			if (tag.textContent !== next) tag.textContent = next;
		}

		function renderTrashDays() {
			var rules = "";
			(trash.items || []).forEach(function (item) {
				if (item === null || typeof item !== "object" || typeof item.sessionId !== "string") return;
				var days = Number.isFinite(item.daysLeft) ? Math.max(0, Math.round(item.daysLeft)) : 0;
				var daysLabel = days === 1
					? uiT("trash.days.one", { days: days })
					: uiT("trash.days.many", { days: days });
				rules +=
					'[data-row-key="session:' +
					item.sessionId +
					'"]{opacity:.62}[data-row-key="session:' +
					item.sessionId +
					'"]::after{content:' +
					JSON.stringify(daysLabel) +
					';margin-left:6px;flex:none;font-size:10px;line-height:16px;color:var(--dsw-alias-label-caption,#8a8a8a);white-space:nowrap}';
			});
			TRASH_DAYS_CSS = rules;
			applyStyle();
		}

		trashDaysHook = renderTrashDays;
		ctx.effect(function () {
			return ctx.locale.subscribe(function () {
				try {
					renderTrashDays();
				} catch (error) {
					console.warn("[dsh-destroyer] 更新回收站天数样式失败:", error);
				}
			});
		}, "dsh-destroyer: trash-days locale");

		function ensureStyle() {
			applyStyle();
			renderTrashDays();
		}

		/** 助手消息操作行里的「忽略/恢复这一轮」，始终使用宿主原有插槽。 */
		function IgnoreTurnButton(props) {
			var sessionId = props.sessionId;
			var messageId = props.messageId;
			React.useEffect(function () { void loadIgnored(sessionId); }, [sessionId]);
			var ignored = React.useSyncExternalStore(subscribeIgnored, function () { return isIgnored(sessionId, messageId); });
			var restoring = React.useSyncExternalStore(subscribeIgnored, function () { return isRestoringIgnored(sessionId, messageId); });
			if (typeof sessionId !== "string" || sessionId === "") return null;
			if (typeof messageId !== "string" || messageId === "") return null;
			return h(
				"button",
				{
					type: "button",
					className: ignored ? "dsd-ignore dsd-restore-ignore" : "dsd-ignore",
					title: restoring ? "正在恢复…" : ignored ? "恢复这一轮（重新带入后续上下文）" : "忽略这一轮（不再带入后续上下文）",
					"aria-label": ignored ? "恢复这一轮" : "忽略这一轮",
					"data-dsh-ignore-turn": ignored ? "restore" : "ignore",
					disabled: restoring,
					onClick: ignored
						? function () { void restoreIgnoredTurn(sessionId, messageId); }
						: function () {
							setRequest({
								kind: "ignore",
								sessionId: sessionId,
								messageId: messageId,
								title: "",
								busy: false,
								needClose: false,
								error: null,
							});
						},
				},
				h("span", {
					className: "dsd-ignore-icon",
					"data-icon": ignored ? "restore" : "ignore",
					"aria-hidden": "true",
				}),
			);
		}
		// #endregion

		ensureStyle();
		void loadTrashWorkspaceIdentity();
		void loadTrash();
		// 工作区行菜单没有扩展插槽；只屏蔽回收站的内置删除能力，其它工作区不受影响。
		if (installTrashMenuGuard() !== true) {
			[600, 2000, 6000].forEach(function (delay) {
				var timer = setTimeout(function () {
					installTrashMenuGuard();
				}, delay);
				if (timer !== null && timer !== undefined && typeof timer.unref === "function") timer.unref();
			});
		}
		// 回收站是真工作区，DSH 的新会话又会跟着当前会话的工作区走 → 在回收站里看过对话后
		// 点「新会话」默认就落在回收站。这里接管新会话导航，目标换成正常的工作区。
		// 服务可能晚到，装不上就多试几次；始终装不上就保持 DSH 原行为。
		if (installWorkspaceGuard() !== true) {
			[600, 2000, 6000].forEach(function (delay) {
				var timer = setTimeout(function () {
					installWorkspaceGuard();
				}, delay);
				if (timer !== null && timer !== undefined && typeof timer.unref === "function") timer.unref();
			});
		}
		// 每日快照在启动 8 秒后才触发；12 秒初查，没跑完则每分钟再查，完成后当天只报一次。
		var healthTimer = setTimeout(function () {
			void maybeShowBackupHealth();
		}, 12000);
		var healthRepeatCheck = setInterval(function () {
			void maybeShowBackupHealth();
		}, 60000);
		if (healthTimer && typeof healthTimer.unref === "function") healthTimer.unref();
		if (healthRepeatCheck && typeof healthRepeatCheck.unref === "function") healthRepeatCheck.unref();
		// 每日快照的失败也要主动检查。定时器 unref 可避免 Node 测试进程被拖住。
		var lateCheck = setTimeout(function () {
			void checkBackupFailures();
		}, 30000);
		var repeatCheck = setInterval(function () {
			void checkBackupFailures();
		}, 600000);
		if (lateCheck && typeof lateCheck.unref === "function") lateCheck.unref();
		if (repeatCheck && typeof repeatCheck.unref === "function") repeatCheck.unref();

		ctx.slots.inject("sidebar.workspaces.session.menu.item", function* () {
			yield ctx.slots.register(
				{ name: "sidebar.workspaces.session.menu.item", id: "session-backup", order: 460 },
				BackupSessionMenuItem,
			);
			yield ctx.slots.register(
				{ name: "sidebar.workspaces.session.menu.item", id: "session-fix-images", order: 470 },
				FixImagesMenuItem,
			);
			yield ctx.slots.register(
				{ name: "sidebar.workspaces.session.menu.item", id: "session-move", order: 480 },
				MoveSessionMenuItem,
			);
			yield ctx.slots.register(
				{ name: "sidebar.workspaces.session.menu.item", id: "destroyer", order: 500 },
				DeleteSessionMenuItem,
			);
		});

		ctx.slots.inject("conversation.chat.assistant-actions", function* () {
			yield ctx.slots.register(
				{ name: "conversation.chat.assistant-actions", id: "destroyer-ignore", order: 500 },
				IgnoreTurnButton,
			);
		});

		ctx.slots.inject("shell.overlay", function* () {
			yield ctx.slots.register({ name: "shell.overlay", id: "destroyer-confirm" }, DeleteSessionDialog);
			yield ctx.slots.register({ name: "shell.overlay", id: "destroyer-health" }, BackupHealthCard);
		});
	}

	window.__ModuleLoader__.load({
		id: "dsh-destroyer",
		factory: function (require) {
			injectedReact = require("react");
			injectedRequire = require;
			// 这些服务在移动后排序时会直接读取。第三方客户端插件上下文里，
			// 未声明的服务不能可靠地靠 ctx.get() 回退，必须显式注入。
			var plugin = {
				apply: apply,
				inject: ["slots", "sessions", "workspaces", "uiWorkspace", "remoteAccess", "locale"],
			};
			if (typeof window !== "undefined" && window.__DSH_DESTROYER_TEST__ === true) {
				plugin.test = {
					locale: { namespace: UI_LOCALE_NAMESPACE, en: UI_EN, zh: UI_ZH },
					configure: configureUiLocale,
					createH: createLocalizedH,
					movePageWindow: movePageWindow,
					translate: uiT,
					restoreFromTrash: restoreFromTrash,
					setClientContext: function (ctx) { clientCtx = ctx; },
				};
			}
			return plugin;
		},
	});
})();
