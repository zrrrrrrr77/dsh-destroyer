# dsh-destroyer

[中文](README.md) | English

A real **delete** for [DeepSeek Harness](https://github.com/deepseek-ai) (DSH) — with an undo window.

Deleted sessions go into a **recycle bin that is a real workspace**: they are actually moved inside it, so
"disappeared from the original folder / shows up in the bin" is the result of moving files, and it survives a restart.
Seven days later (or when you hit *permanently delete*), the session's own files and backups are removed;
historical full snapshots are deliberately left untouched.

> **Language note:** The plugin interface follows DSH's language setting and includes English and Simplified Chinese copy; other DSH languages fall back to English. The original screenshots remain in Chinese. The detailed feature guide ([USER-GUIDE.md](USER-GUIDE.md)) and full changelog are Chinese; this README is the English overview.

**Why this one**: most session-delete plugins keep a floating panel or a manifest and leave the log files where they are.
This one moves the session into a workspace folder you can see, restore from, and purge — the sidebar is the source of truth.

> **Windows 10/11 only** (the DSH desktop client); `package.json` allows only `win32`.

| What | How |
| --- | --- |
| 🗑️ Move to the recycle bin | Session row `⋯` → **Move to the recycle bin**. One click, no confirm dialog, no success popup — only a failure explains itself |
| ♻️ Real recycle-bin workspace | A `Recycle bin` folder at the bottom of the sidebar; restoring verifies that the session is visible in its original workspace before clearing its trash marker, places it first in the ordinary session section like a move, then opens it directly. If DSH has not refreshed its index, the marker is retained for a safe restart retry |
| ⏳ 7-day auto purge | At startup, expired entries are deleted: logs, attachments, screenshots, ignored-turn backups, and the session's folder inside the workspace |
| 💥 Delete permanently | Double confirm; the session's **individual backups are deleted, while full snapshots are untouched**. After close, directory deletion and ledger verification all commit, the host broadcasts `api-session/removed` so the row disappears immediately instead of lingering under Ungrouped until restart |
| 📝 Ignore / restore this turn | The supplied crossed-out eye means **Ignore**; the open eye means **Restore**. Restoring automatically closes the session, reverses the placeholder offline with a byte-for-byte backup, officially reopens the Agent, and refreshes the client binding — no manual close |
| 📁 Per-session folders | Creates a titled folder at turn start, removes it when the turn produced nothing (the former dsh-session-folder, merged) |
| 🚚 Move to another workspace… | Rewrites the session header cwd and moves the directory. The session is placed below existing pins and first in the ordinary section, without pinning it or fabricating timestamps; other ordinary sessions retain their relative order |
| 💾 Backups | The latest 2 reliable automatic copies are kept per session; a manually requested session copy is kept 15 days; daily full snapshots are on by default (latest 3 reliable snapshots retained, optional opt-out) |

## Preview

![Destroyer hero](01.png)

![Backup features](02.png)

![Recycle bin and image repair](03.png)

### v1.6.54 explicit DSH route admission on every HTTP route

- `registerHostRoute()` now sets `auth: "required"` explicitly on every `/api/destroyer/*` route, so DSH WebServer's host admission rejects unauthenticated requests instead of relying on the host default.
- The lower `engines.dsh` bound moves from `0.2.2-rc.2` to `>=0.2.3`, with `<0.4.0-0` unchanged. DSH 0.2.2 ignores the `auth` field, so compatibility with it is no longer claimed.
- `tests/test-route-lifecycle.mjs` now asserts that every registered route declares `auth: "required"`; all 17 runnable `tests/test-*.mjs` scripts pass.
- Fully quit and restart DSH to load the change. After publishing 1.6.54, the plugin-catalog disclosure about missing DSH route admission can be removed.

### v1.6.53 fix Ungrouped recurrence after startup reconciliation, darker-gray hero mask

- **Startup deferred-membership fix**: when startup reconciliation attached an active trashed Session whose file/header was still in its old directory, it forced the recycle-bin membership but did not remember the destination as a deferred workspace path. The next Host session-header rebuild restored the old `sessionPaths` entry and the following Workspace refresh pruned the membership again into Ungrouped. The reconciler now records that deferred membership before its first reindex, matching the active-trash path at runtime.
- **Hero mask**: the four session-title covers in `01.png` now use a solid dark-gray `#3F4045` block — not pure black, and visibly lighter than the row background — so it is clear that a session title was present but is redacted. The dimensions stay 1416×1052; other pixels are unchanged.
- **Tests**: extended `tests/test-workspace-membership.mjs` with a startup-reconciliation case (active trashed Session still in its old directory + Host header reindex). All 17 runnable `tests/test-*.mjs` scripts pass, with syntax checks for runtime modules. Host changes require fully quitting and restarting DSH.

### v1.6.52 content-verified hardlinks for all backups, uniform hero mask color

- **Full-snapshot hardlinks expanded**: session logs, per-session folders, plugins, profile, and registry now share storage across snapshots just like attachments. Each file is compared by size and SHA-256 against the same relative path in the previous reliable snapshot; only an exact content match is hardlinked from that previous snapshot, otherwise the current source is copied. Live sources are never hardlinked; writing a log or changing a source leaves older snapshots unchanged. Filesystems without hardlink support fall back to copying.
- **Operation-backup reuse**: automatic trash/move/restore backups and manual backups now also hardlink identical payload files (same relative path and SHA-256) from the previous reliable backup of the same session; management files such as `manifest.json` and `.incomplete` are excluded. Read-only destination copies are replaced safely on Windows too.
- **Hero mask**: all four session-title cover rectangles in `01.png` now use solid `#1B1B1C`, the background color of the recycle-bin screenshot. The dimensions stay 1416×1052; other screenshot content and the illustration are unchanged.
- **Tests**: added `tests/test-backup-hardlink.mjs`, covering reuse with different mtimes, no false link for same-size/same-mtime different content, live-source mutation isolation, registry top-level JSON, operation backups, and read-only target replacement. All 17 runnable `tests/test-*.mjs` scripts pass, with syntax checks for runtime modules. Host changes require fully quitting and restarting DSH.

### v1.6.51 fix sessions falling into Ungrouped after trash/move, and restore placement

- **Ungrouped fix**: trash, move, restore, and permanent-delete bookkeeping now detach/refresh only the Workspace accounts that actually list the affected Session instead of calling detach/refresh on every Workspace. While an active Session has its ledger membership updated before its files can be moved, the plugin now retains that deferred workspace path across a Host session-header rebuild, so the next Workspace refresh cannot prune it into Ungrouped.
- **Restore placement**: a successfully restored Session is now placed first in the destination Workspace's ordinary section using the same path as a normal move (existing pins stay above it): the Host workspace ledger is fronted, and the client fronts the Workspace and flat-view orders and reads them back. A placement failure explains why without rolling back the restore. Deferred restores retried to completion also front the ledger.
- **Tests**: added `tests/test-workspace-membership.mjs` and `tests/test-restore-order.mjs`; v1.6.51 shipped 16 runnable `tests/test-*.mjs` scripts, all passing, along with syntax checks for the runtime modules. These Host changes require fully quitting and restarting DSH before acceptance.

### v1.6.50 trim excess white margin from hero image 01

- **Hero crop**: `01.png` is cropped from 1714×1766 to 1416×1052. The actual content bounds are (145,385–1513,1389), with 24px of white padding kept on every side. Screenshots and illustration are not scaled, repainted, or otherwise changed; `02.png`, `03.png`, and icons are untouched.
- **Tests**: runtime code is unchanged; v1.6.50 shipped 14 runnable `tests/test-*.mjs` scripts, all passing, and 10 runtime modules passed syntax checks. This release changes only the hero image and matching documentation.

### v1.6.49 delete guard aligned with live Session list, modal overflow protection

- **Delete-guard gap closed**: on top of the v1.6.48 filtering of stale raw memberships, archived, subagent, and side sessions, the guard now calls `sessionController.list()` to read the same summary list used by the client. Blank sessions (no turn yet) and sessions missing from the Session list no longer block deletion. If the service is unavailable or the read fails, it falls back to the v1.6.48 check and keeps blocking.
- **Modal overflow protection**: the move dialog's `Modal` content now has a `max-height:calc(100vh - 200px)` and vertical scroll, so the list and footer buttons stay reachable in short windows. Seven per page, paging, and the selected-destination display are unchanged.
- **Tests**: `tests/test-workspace-delete-guard.mjs` now covers blank and missing-summary sessions; v1.6.49 shipped 14 runnable `tests/test-*.mjs` scripts, all passing, with syntax checks for 10 runtime modules.

### v1.6.48 workspace-delete false-positive fix, seven workspaces per page

- **Delete-guard false positive fixed**: the workspace delete guard now reads the public `workspaceRegistry.list()` / `get()` view instead of the internal raw table. Its `sessionIds` are already filtered through the canonical-cwd index; stale raw memberships for moved or no-longer-existing sessions no longer keep an empty workspace undeletable. The guard also ignores archived, subagent, and side sessions that the default workspace list does not show; only ordinary unarchived sessions still block deletion.
- **Seven workspaces per page**: the move-session dialog now shows seven workspaces per page (previously four) and has a taller list. Previous/Next and the page indicator appear only when there are more than seven. Destination selection, keeping the selection across pages, and restarting at page 1 are unchanged.
- **Tests**: added `tests/test-workspace-delete-guard.mjs` and updated `tests/test-move-pagination.mjs`; v1.6.48 shipped 14 runnable `tests/test-*.mjs` scripts, all passing, with syntax checks for 10 runtime modules.

### v1.6.47 paginated workspace picker for moving sessions

- **Paged workspace list**: the "Move to another workspace" dialog now shows four workspaces per page and adds Previous/Next buttons plus a page indicator when there are more than four. Seven or eight workspaces can be reached by paging instead of squeezing one long list into the dialog.
- **Destination stays visible**: when paging is needed, the currently selected destination is shown above the list; changing pages does not change it. Long titles/paths can still scroll inside the page. Each new opening starts at page 1, and the current workspace is still excluded.
- **Tests**: added `tests/test-move-pagination.mjs`; v1.6.47 shipped 13 runnable `tests/test-*.mjs` scripts, all passing, with syntax checks for 10 runtime modules.

### v1.6.46 bilingual interface and release cleanup

- **Localized interface**: client-owned text now resolves through DSH's Client locale service. The language switches live with Settings → General → Language; English and Simplified Chinese dictionaries are registered, and other DSH languages fall back to English. The client injects `locale`.
- **Plugin metadata**: added `locale/en.json` and `locale/zh.json` with localized titles, descriptions, and detail documents; exported `./icon`; and made the package description English. The Plugin Manager's labels and detail page follow the language setting (English uses README.en, Chinese uses README.md).
- **Tests**: added `tests/test-locale.mjs`; v1.6.46 shipped 12 runnable `tests/test-*.mjs` scripts, all passing, with syntax checks for 10 runtime modules. The new test checks dictionary parity, placeholders, React text/property/ARIA/title translation, preservation of user workspace names, locale metadata paths, and complete source-to-dictionary coverage.
- **Repository cleanup**: removed stale `docs/README.technical*.md` files that were not part of the npm package and dev-only asar/browser-storage helpers. Source and tests needed for the repository remain.

### v1.6.45 DSH 0.3.0-rc.2 integrity, attachment, and unload-lifecycle fixes

- **0.3.0-rc.2**: checked host/client service names, menu slots, and the `openWorkspace` paths. The client explicitly injects `remoteAccess`; redirecting a New Session away from the recycle bin and hiding its delete-workspace menu no longer depend on an unreliable `ctx.get()` fallback. Client guard writes target the real `cordis.original` service instance, so Cordis method proxies cannot trigger duplicate wrapping.
- **New Session redirect**: rc2's ordinary New Session path passes no callback. Any `openWorkspace` targeting the recycle bin now goes to the first ordinary workspace.
- **Move ordering**: switching from “Last updated” to manual order first snapshots the current complete order, so existing pins are not reordered by pin time; the move dialog no longer offers the current workspace as the default target.
- **Current-generation logs**: header reads and rewrites use the highest log generation the host actually reads, support `compression: none` plain JSONL, scan real zstd frame boundaries, and verify the whole file after rewriting. Older generations stay untouched.
- **Parent/child sessions**: both rc2's `parentSession` and the legacy `parentSessionId` are recognized, restoring default descendant handling and `.trash.json` child records.
- **File attachments**: per-session backups, size limits, and permanent-delete cleanup now cover `attachments/v1/file-objects` and `attachments/v1/files/<...>/<sha>/<name>` display aliases, in addition to image objects. Backups still verify each copied file by SHA-256.
- **Maintenance**: when daily snapshot creation is disabled, startup maintenance still prunes extras to `keepCopies`; a failed backup-lock initialization cleans up its partial lock; duplicate trash-workspace cleanup keeps the duplicate if a session cannot be attached to the kept workspace.
- **Unload/HMR**: host wrappers for workspace delete, persisted session listing, purge bookkeeping, and Agent create/resume are restored on plugin dispose; persisted session filtering is installed on the real service instance.
- **Input/version**: `/ignore` is POST-only like other write routes; `engines.dsh` now starts at `>=0.2.2-rc.2` because DSH WebServer requires route authentication from that release.
- **Tests**: v1.6.45 shipped 11 runnable `tests/test-*.mjs` scripts; all passed, along with syntax checks for every runtime module. Real UI acceptance on DSH 0.3.0-rc.2 (move ordering, restore, permanent delete) still required a full restart to load 1.6.45.

> **Test-count note:** Historical entries below report counts from the internal development regression workspace; not all of those scripts are shipped. The repository's current runnable tests are `tests/test-*.mjs` (Node >=22.15), listed in the Chinese README's Tests section.

### v1.6.44 declare the client services used by move ordering

- After v1.6.43 was loaded and DSH restarted, permanent deletion and Host loading worked, but moving a session reported “still could not read the DSH session-list service after retries.” The move itself succeeds; post-move ordering is what fails.
- The client plugin declared only `slots`, while the ordering path also directly needs `sessions` (session-list snapshot), `workspaces` (Workspace account snapshot), and `uiWorkspace` (to call the Host `setOrderBy()` / `pinSessionOrder()` actions). In DSH 0.3.0's third-party client-plugin context, the `ctx.get()` fallback did not provide those services.
- The client plugin now explicitly injects `slots`, `sessions`, `workspaces`, and `uiWorkspace`. The ordering algorithm, manual-sort semantics, and the rule that existing pins stay above while the moved session leads the ordinary section are unchanged.
- This release changes only the client-module injection declaration. A full DSH restart is required to load the new client bundle; after restarting, move an ordinary session that is not already in the target Workspace to verify it.

### v1.6.43 fix stale code after plugin reload

- Real runtime state showed that even with v1.6.41/v1.6.42 on disk, DSH's `include:destroyer` host entry can remain **failed** with `webserver: duplicate exact route "/api/destroyer/health"`. The menu and APIs were still available, meaning the running instance had not become the installed version; that UI test cannot be treated as acceptance of the new ordering code.
- Root cause: `/api/destroyer/*` routes kept only the value returned by `webServer.register()` and did not register route removal with the plugin lifetime. After HMR replacement, disable, or reload, the old routes stayed in the Host; a new instance then collided with those routes, failed to load, and left the old instance running.
- Every route now registers through `ctx.effect(() => ctx.webServer.register(...))`, so unloading/reloading removes the old routes. The duplicate-host protection is now a process-wide lifetime token: concurrent duplicate entries skip, while a disabled plugin can be enabled again and register cleanly.
- This fix still requires **fully quitting and restarting DSH**; refreshing the page is not enough. After restart, confirm dsh-destroyer is enabled, then move an ordinary session that is not already in the target Workspace. Sessions that are already at the bottom are not retroactively moved.

### v1.6.42 three daily full snapshots by default

- The daily full-snapshot default changes from **2** to **3** copies (about three days when DSH starts once per day).
- Per-operation automatic backups remain **2 copies per session**; manual backups remain 15 days with no count cap.
- A new snapshot still has to be verified before any old snapshot is pruned. `backup.snapshot.enabled` and an explicit `backup.snapshot.keepCopies` still take priority.
- This changes only installations that do not set `backup.snapshot.keepCopies` explicitly.

### v1.6.41 native Host ordinary-order actions

- A read-only comparison of the real DSH ledger and Local Storage showed moved sessions first in the backend ledger but appended to the sidebar's manual order. Backend insertion is therefore no longer treated as proof of UI placement.
- In DSH 0.3.0, `uiWorkspace.view` is actions-only. The client now calls its `setOrderBy()` and `pinSessionOrder()` directly instead of requiring `getSnapshot()` or raw `SlotCore.entries()` access from a third-party plugin context.
- Despite its name, `pinSessionOrder()` only changes view arrays here. The plugin does not call either `pinSession()` API, add a durable pin, or fabricate `updatedAt`; existing pins stay above the ordinary section and other ordinary sessions retain their relative order.
- The complete-order fallback remains for older hosts. A new actions-only test with no slot-read capability reproduces the “ordinary view unavailable” dialog on v1.6.40 and passes on this version. All **67/67 test scripts** pass; real-DSH UI acceptance is still required after installation.

### v1.6.40 real Host service lookup and working retries

- Fixes v1.6.39's real-DSH “sidebar state unavailable” result. Besides direct injection, the client now reuses the same session and Workspace services exposed as `UiWorkspaceService.sessions/workspaces`; a complete view can come from `uiWorkspace` or the shared slot.
- The old function resolved services only once and returned immediately when one was missing, so its retry loop never retried that failure. Every attempt now resolves the view, sessions, and Workspaces again, allowing recovery during the post-move refresh.
- View, session-list, and Workspace-list failures now have distinct messages instead of one generic sidebar-state error.
- New Host-shaped regressions cover nested-only services with an actions-only view and delayed service recovery. The same new test reproduces the original dialog on the v1.6.39 client and passes on this version.
- All **67/67 test scripts** pass, with syntax checks for **10 runtime modules**. Installation and browser acceptance in real DSH remain necessary.
- Move semantics are unchanged: existing pins and other ordinary sessions retain their relative order, the moved session becomes first in the ordinary section, and no pin or timestamp is fabricated. Real DSH UI acceptance remains necessary after installation.

### v1.6.39 first ordinary session after a move

- Reverts v1.6.38's automatic durable pinning as requested: a moved session appears **below existing pinned sessions and first in the ordinary section**. No `pinSession()` API is called and the moved session is not added to the pin set.
- The Host fronts the destination ledger with `insertSessionBefore()`. The client uses the same `setSessionOrder()` API as host drag ordering to front both the destination and flat ordinary views, then reads both back for confirmation.
- Existing pins, the relative order of other ordinary sessions, and `updatedAt` remain unchanged. A same-workspace no-op does not alter ordering. Ordinary placement uses the host's manual ordering and fronts only the moved session.
- A deferred live move that has not attached performs no empty ordering wait. Successful ordinary placement stays silent; an unconfirmed result is reported without rolling back a completed file move.
- All **67/67 test scripts** pass, with syntax checks for **10 runtime modules**. Coverage includes existing pins, first ordinary placement, zero pin calls, and unchanged relative order and timestamps. Installation and browser acceptance in real DSH remain necessary.

### v1.6.38 verified durable pinning after moves

- After a user-requested move is attached, the Host calls `workspaceRegistry.pinSession()` and rereads `pinnedSessionIds`. Internal reconciliation does not pin by default, and a same-workspace no-op leaves ordering unchanged.
- The client no longer treats a resolved `uiWorkspace.pinSession()` / `workspaces.pinSession()` Promise as proof of success. A silent no-op UI call now falls through to the Controller, followed by bounded readback of the actual pin set.
- A pin failure never rolls back an already completed session/folder move. Ordinary front-insertion is only a fallback and explicitly reports that the session was not truly pinned; it no longer silently masquerades as a successful pin.
- A deferred live move that has not attached yet performs no empty polling or premature ordering. An attached deferred move still requests durable pinning.
- All **67/67 test scripts** pass, with syntax checks for **10 runtime modules**. Coverage includes Host persistence, silent pin no-ops, non-pinning internal moves, UI-to-Controller fallback, and accurate ordinary-order fallback messaging. Installation and browser acceptance in real DSH remain necessary.

### v1.6.37 merge of 1.6.34 and 1.6.36

- Keeps the 1.6.34 base: permanent-delete folder finalization, manual-backup hardlinks, bounded concurrent lookup, and atomic-replacement retries.
- Merges the 1.6.36 move-pin fix: after a move, `uiWorkspace.pinSession()` writes both the Host pin set and the local pinned order without requiring the plugin to read the sidebar viewStore. Older hosts fall back to `workspaces.pinSession()` and then ordinary ordering.
- Merges the 1.6.33 purge-journal work: atomic publishing, safe orphan-raw cleanup, `.staging` skipping, and per-record error isolation.

### v1.6.34 purge-folder finalization and manual-backup hardlinks

- Permanent deletion now removes an owned folder that moved with its session into the **current or legacy recycle-bin Workspace**, including a legacy bin inside `DSH_HOME`. The Workspace must be registered, the target must remain its child, and `.dsh-session.json` must match the exact session ID; all other DSH data directories remain protected.
- Multi-path folder cleanup retains every concrete result. A folder that never existed or is already absent no longer produces a false “not deleted” warning; real failures include the cwd and reason. A partial failure remains visible even if another copy was removed successfully.
- Manual backups are fully copied and verified first. Files whose relative paths and SHA-256 hashes match the previous reliable individual backup of the same session are then replaced with hardlinks. Live session/attachment sources are never linked directly. A temporary link is read back before replacement, and failures retain the complete copied file. Removing an old backup does not affect the new one; details are recorded in `manifest.hardlinks`.
- Atomic replacement on Windows now retries EPERM/EBUSY while the unique temporary source still exists, even if an older destination exists. Late errors after a committed rename, bounded failures, and strict non-overwriting directory transactions retain their safety behavior.
- All **66/66 test files** pass, with syntax checks for **10 runtime modules**. Coverage includes changed-content rejection, independence after pruning, link-failure fallback, atomic replacement retries, recycle-bin folder removal, and false-warning regression. Real DSH installation and browser acceptance remain necessary.

### v1.6.33 dual move-to-front placement and faster moves

- Ordering now follows the real **DSH 0.3.0-rc.1** host API: after attachment, `insertSessionBefore()` fronts the session in the destination ledger while the client fronts the destination and flat ordinary views. This does not add the session to the pinned list or fabricate `updatedAt`; older hosts without the ledger method retain the client-view fallback. An ordering failure does not roll back an already successful file move.
- A move reuses the location result obtained under the same session write lock instead of scanning the session root again. Project lookup, directory statistics, and SHA-256 file reads use bounded concurrency of six while preserving per-file path, count, byte, and hash verification.
- Workspace and session-list refreshes now run in parallel after success or failure. The bounded late-membership delay sequence totals about 900 ms instead of 3.3 seconds. A live move that is only registered for later and not attached yet no longer performs empty polling or changes ordering prematurely.
- All **64/64 test files** pass. A new same-lock fast-path test confirms zero repeated session-root reads when a location hint is reused. These tests do not replace acceptance in a real DSH installation and browser UI.

### v1.6.32 persistent purge transactions, content hashes, and startup convergence

- Permanent deletion now writes the complete target, original log bytes, and finalization state to `~/.dsh/destroyer/purge-pending/` before removing the directory. A restart resumes Workspace membership, owned-folder, individual-backup, and attachment cleanup; the transaction is removed only after every step is confirmed. A recreated same-ID session is protected instead of being deleted.
- Every real move now has an overall transaction, including sessions without an owned folder. Recovery handles Workspace-subdirectory cwd values and either direction of physical/header disagreement. Restore persists `restoreRequested` before work begins, expiry sweeping skips it, and a sidecar `originalDir` must match both an allowed session root and the original cwd.
- Operation backups, owned folders, and full snapshots compare relative paths, file counts, bytes, and per-file **SHA-256**. Copied attachments are read back against their content-addressed names; equal-size corruption can no longer produce `verified:true`.
- A verified staging snapshot now replaces an incomplete daily with the same key. Failed promotion retains the reliable candidate, and rejected directories are removed only after a reliable final exists.
- `trash.root` is checked before directory creation or registry adoption for absolute paths, drive roots, ordinary-Workspace conflicts, nesting, and Windows junction/real-path aliases. Legacy default bins and historical `回收站` registrations remain compatible.
- Operation/manual backups always measure the session, referenced attachments, and enabled owned folder before a free-space preflight. If the estimate exceeds half of available space, no staging is created and old copies are not pruned. The explicit per-session size-limit skip remains unchanged.
- Stale backup-lock takeover retries transient `EPERM`/`EBUSY`, recognizes a rename that landed before a delayed error, and preserves quarantine if rollback fails.
- Legacy `snapshot.keep/keepDays` values produce explicit warnings without restoring legacy deletion semantics; health reports the effective `keepCopies`. Expired trash is still swept **only once at startup**.

### v1.6.31 marketplace packaging and move retries

- Backup roots now refresh both `restore.mjs` and its `session-folders.js` dependency, so the offline restore script no longer starts with `ERR_MODULE_NOT_FOUND` when copied alone.
- The manifest restores `dsh.bundle.patch`, so `dsh plugin add` / a clean profile can install it as a bundle.
- Declares `engines.dsh >=0.2.2-rc.1 <0.4.0-0`, `engines.node >=22.15.0`, `os: win32`; compatibility text now matches DSH 0.3.0-rc.1 / Windows / DSH's bundled Node 24.
- Cross-device commit, same-device rename, startup recovery, and atomic JSON writes retry transient `EPERM`/`EBUSY`; a rename that already landed but reports late is treated as success when the source is gone and the target exists.

### v1.6.30 broken-image repair reliability

- Offline repair edits only the current session log instead of every historical log version.
- Plain JSONL logs are supported; zstd logs use real frame boundaries and append a frame/line only.
- The file is re-read before commit; concurrent host/process changes cancel the repair instead of being overwritten.
- A missing final newline is repaired before appending; live repair makes a log backup first.
- Online/offline repairs preserve the original user message id, turn, metadata and other fields, replacing only content.
- Attachment checks now require a non-empty regular file; attachmentId accepts more fields and letter case.
- The client blocks concurrent repair clicks for one session.

### v1.6.29 ignored-turn reliability fixes

- `confirmIgnore()` now carries a request ID, so an old ignore result cannot replace a newer dialog.
- If restoring an ignored turn has to close a live session and the log restore then fails, the plugin attempts to reopen the original session and reports the result.
- Ignored-turn log rewrites retry transient Windows `EPERM`/`EBUSY` errors with a bounded increasing delay.
- Daily full snapshots now include `ignored-turns/`, so the Markdown original-turn backups are no longer outside the backup set.
- Ignored-turn Markdown names include a random suffix; an append failure removes the just-written backup; `loadIgnored()` caches for 30 seconds.
- Turn-range resolution no longer walks past the previous `turn/end`.

### v1.6.28 legacy-transaction confirmation and async-dialog request isolation

- A legacy interrupted transaction without `backupDigest` now stops instead of silently binding the current backup body on the first resume. After confirming the backup is trustworthy, rerun with `--adopt-legacy-transaction`.
- Restore, permanent purge, trash, per-session backup, image repair, and other asynchronous operations now check request ownership so an old result cannot replace a newer dialog.
- `restore.mjs` in backup roots is now refreshed by content on every startup instead of keeping an old copy when `RESTORE.md` is unchanged.

### v1.6.27 Windows restore retries, lock takeover, body fingerprint, and full-snapshot space preflight

- Folder publication and transaction-journal renames retry a bounded, increasing interval on transient Windows `EPERM`/`EBUSY`; other errors fail immediately.
- Resuming a reservation lock refreshes pid/hostname/createdAt. Startup cleanup re-checks the full owner record, so it cannot delete a lock that was just taken over.
- Restore transactions bind a backup-body inventory digest (relative path, size, SHA-256 for every file) and reject a resume if any backup body changed.
- Before a daily full snapshot, the plugin checks free space on the target volume. If the estimated backup size exceeds half of the free space, it cancels without pruning old snapshots or creating staging.
- Client operations carry a request ID; an asynchronous completion only updates the dialog it still owns.

### v1.6.26 move-to-front and notification fixes

- A real move now preserves the complete current order of every Workspace, Ungrouped, and the flat list in one write, then fronts only the moved session. A same-workspace no-op leaves ordering unchanged.
- Late Workspace membership is awaited for about four seconds at most, followed by one order write. Ordinary success and pinned sessions stay silent; an unconfirmed ordering write reports its concrete reason instead of the misleading three-attempt message. Move failures and configured backup-limit notices are unchanged.

### v1.6.25 crash-resumable restore and reconciliation hardening

- Offline restore now keeps a persistent transaction, same-host per-session lock, and ownership markers. Session files and attachments are staged, verified, and atomically published without overwriting. After a SIGKILL or machine interruption, fully exit DSH and repeat the same restore command to verify published data and resume; conflicting content is still rejected, and only staging owned by the current transaction is reclaimed.
- Resumed folder restores verify ownership metadata separately from payload bytes, so legitimate `.dsh-session.json` path updates cannot trigger a false size mismatch. Dry runs create no directory, transaction, or reservation and no longer reclaim stale locks.
- Startup reconciliation converges the in-memory registry before merging the latest disk ledger, then rereads both. Recycle entries not yet physically relocated enter the pending queue; ordinary relocation and restore finalization each stop after five automatic attempts and report why. A sidecar is retired only when restore intent, physical location, and `header.cwd` all agree.
- Pinned sessions now report that DSH still controls their pinned placement instead of producing a false three-attempt move-to-front failure. Backup-limit validation runs only after local configuration is merged; folder cwd comparisons normalize case, separators, and trailing slashes.
- Symlinks/junctions remain intentionally unsupported to avoid traversal and cycles. The ordering fix is covered by fake-registry fault injection; final integration acceptance still requires a real DSH host.
- All **55/55 test files** and syntax checks for **9 runtime modules** pass. Real SIGKILL coverage resumes after session creation, folder staging, attachment staging, ledger writing, and cwd updates. These tests are not a substitute for verification in a real DSH installation.

### v1.6.24 rc1 audit fixes and restore consistency

- Startup reconciliation now converges both the on-disk ledger and an already-loaded in-memory registry. Public reindexing and attachment come first; private fallbacks require capability checks. Failed restore, move, or synchronization retains its record and reports a concrete reason.
- A trash sidecar is retired only for an explicit restore request whose physical directory has returned to its original Workspace. Orphan repair confirms unique membership. Overall transactions cover folder-only interruptions and refresh projection/folder runtime state afterward.
- Folder manifests are recomputed from the verified destination copy, closing the source-statistics/copy race. `maxSessionBytes` accepts shorthand such as `4G` and warns on invalid values; the UI mentions a skipped operation backup only when that policy actually skipped it.
- Offline restore streams SHA-256 for attachments: identical content is reused and conflicting content is rejected, never overwritten. Folders publish from unique verified staging; partial attachment writes roll back. A missing target Workspace preserves existing membership and only clears archiving.
- Only provably stale reservation locks are reclaimed. User-selected cwd survives folder settlement, the recycle bin does not auto-create folders, and cwd-change safety copies are bounded to the newest two per real log. Reliable daily snapshots clear old failure state after commit; later cleanup failures remain warnings.
- All **54/54 test files** and syntax checks for **9 runtime modules** pass. These source/fault-injection checks are not a substitute for verification in a real DSH installation.

### v1.6.23 DSH 0.3.0-rc.1 compatibility, move transactions, and atomic restore

- Compatible with **DSH 0.3.0-rc.1**: reindexing prefers `indexHeaders([header])`, avoiding the new internal `indexHeader(header, cwdResolution)` signature while retaining the legacy fallback. Workspace ledger v2 and plugin mounting remain compatible. The new authenticated HTTP API is not weakened for diagnostics.
- Session logs and their owned folder now share an overall move transaction. Startup cleans stale reservations, recovers individual cross-device transfers, then converges the overall transaction before trash relocation and ledger reconciliation. Partial moves can complete; an exact destination reservation conflict retains the record rather than silently choosing another name.
- Ordinary moves record their target Workspace and consume `.move.json` only after membership commits. Startup reconciliation removes duplicate original/trash membership using valid sidecars and actual cwd before the host's cold-start validation can disable the entire Workspace service.
- Existing host ordering is preserved. Only an already-manual view is front-inserted; recency ordering is never globally switched to manual. Front insertion is bounded to three attempts and unsupported/failed placement is reported accurately.
- `restore.mjs` treats session files, owned folder, attachments, and ledger as one operation. Folder file counts and bytes are verified again; equal existing attachments are reused while different content is never overwritten. Restore clears `archivedSessionIds` and rolls back its own writes on failure. Dry runs remain read-only.
- Daily snapshots retry only transient source-statistics changes, with **3 total attempts** after **2 seconds and 10 seconds**. I/O, permission, missing-source, and rehearsal failures return immediately; persistent source churn is reported distinctly from disk failure.

### v1.6.22 optional per-session individual-backup limit

- `backup.maxSessionBytes` defaults to `null` (unlimited). Set an integer byte count or a string such as `"4GB"` / `"512MiB"`; units use powers of 1024.
- The limit covers the actual session logs, existing referenced attachments, and the owned folder when folder backup is enabled. Exact-boundary copies are allowed. Sizing runs before copying and is checked again afterward in case a live session grows.
- An oversized session skips only that operation/manual backup: moves, trash, and restore continue; no failure is recorded, no partial copy or index entry remains, and older reliable copies are not pruned. Real I/O and verification failures still block the operation.
- Manual backup explicitly reports full or partial policy skips rather than claiming success. Daily full snapshots are not subject to this per-session limit.

### v1.6.21 unlimited folder backup, offline-restore parity, and cross-instance reservations

- Enabled owned-folder backups have no per-item or aggregate size cap. Legacy `maxBytes` is read but ignored; real read, copy, verification, and disk errors still fail safely, while an explicit opt-out remains recorded.
- When `header.cwd` is the owned folder itself, backup now records its complete Workspace root and relative path for offline restoration. An unknown owning Workspace blocks cleanly instead of producing an unrestorable mapping.
- Online moves and offline restore share atomic destination reservations. Collisions select `name 2`, `name 3`, and so on without overwriting existing content; concurrent instances cannot reserve the same path, and locks are released after success or failure.
- `restore.mjs` restores the folder, ownership marker, and real cwd consistently with online moves. Dry runs create neither directories nor locks. A deliberately omitted folder is disclosed, and a manifest/folder mismatch cannot silently skip restoration.

### v1.6.20 session-folder integrity and recoverability (historical; size limits and offline collision handling superseded by v1.6.21)

- Folder cwd redirection touches only real `session*.jsonl[.zst/.zstd]` logs; `.jsonl.bak` safety copies remain byte-for-byte unchanged. `restore.mjs` now rejects a missing `workspacePath` cleanly instead of throwing TypeError.
- Early `.move.json` fulfillment falls back to the on-disk Workspace ledger when the in-memory registry is unavailable, moving the logs, owned folder, and real cwd together. Same-location no-ops change neither ordering nor folder names.
- Cross-device folder receipts carry the exact `sessionId` and source/destination Workspaces. Startup recovery covers source+target, source+retired, retired-only, target-only, and sole-stage states; restored staging copies regain their original ownership, while target markers never retain a stage path.
- A colliding destination file or directory no longer fails a move/trash operation and is never overwritten: the plugin selects `name 2`, `name 3`, and so on. Permission and other inspection errors still block safely.
- Owned-folder backup is enabled by default with a **512 MiB per-folder limit**. Set `backup.sessionFolders.enabled=false` to opt out or adjust `maxBytes`. An oversized folder blocks an operation/manual backup before mutation; a daily snapshot skips it by policy and records its mapping, byte count, and reason in `manifest.sessionFoldersSkipped`. Strict sizing never treats read failures as zero bytes.
- A successful move no longer restores recency ordering and loses its front position. It retains manual ordering and first place in the unpinned area, without pinning the session or fabricating `updatedAt`.
- All **48/48 test files** and syntax checks for **9 runtime modules** pass.

### v1.6.19 folder-aware moves/backups and cross-instance exclusion (historical; collision and ordering policies superseded by v1.6.20)

- Restore retires an old `.move.json` before the trash sidecar, with startup cleanup for retired records, so a restored session cannot be moved again or later expired by stale metadata.
- A session folder with an exact `.dsh-session.json` owner moves with ordinary moves, trash, and restore to the same relative path in the destination Workspace. Its real cwd is updated; conflicts and ambiguous ownership block the operation rather than overwriting user files.
- Individual backups contain `session-folder/`; full snapshots store owned folders as `session-folder-*` sources with manifest mappings. `restore.mjs` restores the folder, marker, and real cwd, and refuses destinations anywhere inside the backup root.
- Interrupted cross-device recovery deletes only proven same-transaction duplicates. Uncertain hidden copies move to `~/.dsh/destroyer/recovery/` with a readable explanation instead of remaining invisible forever.
- A cross-process lock with heartbeats protects each backup root. A live holder is never superseded and its staging directories are not reclaimed; only a stale dead lock can be recovered. Early/background relocation, pending moves, manual backup, ignore/restore, and image repair share the per-session write queue and reread state after acquiring it.
- Move-to-front restores the previous ordering mode afterward; recency ordering remains controlled by the host's real timestamps. Plaintext logs stay plaintext when a cwd event is appended, while compressed logs retain framed compression.
- All **47/47 test files** and syntax checks for **9 runtime modules** pass.

### v1.6.18 ordering, startup recovery, and permanent-delete boundaries

- Move-to-front now uses the host's `setSessionOrder()` instead of the pinning API. Moving to the current Workspace is a no-op that preserves manual ordering and never fabricates session timestamps.
- Cross-device moves use `.dsd-transfer-*` recovery records, covering delayed errors after commit and interrupted states where both the source and a header-updated staging copy exist. An uncertain destination preserves the source copy and receipt for startup recovery.
- Parent/child writes lock the complete sorted ID set. `/trash` reuses its current plan rather than scanning twice. Automatic restore finalization stops after five attempts; a manual retry or restart resets the budget.
- Startup performs transfer recovery, early relocation, bin bootstrap and registry processing, then expiry sweeping. A `.move.json` is honored only after destination registration, path, and directory checks; an invalid destination cancels the marker and preserves the original session.
- A recycled but still-open session whose files have not moved can be permanently deleted after its identity is confirmed through the bin location index, membership, session header, and sidecar. Restore-requested, already-restored, or ambiguous leftover sidecars cannot authorize deletion. Retired restored sidecars cannot later trigger expiry deletion of the restored session.
- Ignore/restore retains the original PNG masks while using the host's tertiary/secondary label colors and hover background variables for normal and hover states.
- All **44/44 test files** and syntax checks for **7 runtime modules** pass.

### v1.6.17 integrity, serialization, and restore hardening

- Corrupt zstd logs, unreadable attachment references, and missing/unreadable full-snapshot sources no longer qualify as reliable backups. Only content-addressed attachments use hard-link deduplication; sessions, registries, and plugin files are always copied, so equal size/mtime cannot preserve stale content.
- Writes stop on duplicate session IDs across roots, duplicate trash entries, or unreadable parent/child relationships. Purge merges recorded and current descendants, including late children still in the bin, with deterministic parent-first ordering. Session-owned folders are resolved by exact marker ID under the original Workspace without ever deleting a drive or Workspace root.
- Move success now requires confirmed membership or a verified deferred marker. Writes for one session are serialized; startup relocation and bin bootstrap share one sequence, and concurrent bootstrap calls share one Promise.
- `restore.mjs` rejects unverified copies. A copy carrying `.trash.json` returns to the sidecar's original directory, excludes trash/move markers, and leaves membership in only the intended Workspace. Configuration writes are atomic and never turn read failures into an empty configuration or change the in-memory toggle after a failed publish.
- The legacy `/api/destroyer/delete` route retains validation but returns **410 `delete-retired`** after confirmation; its client call chain has been removed. Manual backup succeeds only when every copy is fully verified. Unreliable automatic copies retain only the newest diagnostic copy per session rather than accumulating forever.

### v1.6.16 two reliable copies and verified snapshot commits

- Automatic operation backups are grouped by the exact `sessionId` in each manifest and retain the newest **2 reliable copies per session across dates**. Legacy `backup.keepDays` and `backup.perSessionPerDay` no longer delete automatic copies. Manual session backups still expire after **15 days** and do not consume the automatic two-copy allowance.
- Daily full snapshots retain the newest **2 reliable snapshots**. A and B remain while C is built in a separate staging directory; only after C passes source/file-count/byte checks and its restore rehearsal is C committed and A pruned. Legacy `snapshot.keepDays` and `snapshot.keep` no longer drive deletion.
- Snapshot source verification now compares both file counts and bytes. Top-level-JSON sources use matching top-level-only byte totals, and a failed restore rehearsal makes the snapshot fail instead of merely logging a warning.
- Forced same-day reruns and startup/manual triggers are serialized. An existing reliable snapshot is not removed before a verified replacement is ready; interrupted staging/retiring directories are recovered conservatively on the next run.
- Cleanup counts only directories actually removed, permanent deletion matches exact session IDs rather than filename prefixes, and the backup-failure dialog now correctly says that trash/move/restore are blocked when their required operation backup fails.

### v1.6.15 verified operation backups, cross-device fallback, and deletion boundaries

- Trash, ordinary move, deferred move of a live session, and restore now require a completed, verified backup before any mutation. An offline or read-only backup drive, insufficient space, or attachment-copy failure returns `backup-failed` without writing markers or changing session files or Workspace membership. Parent/child trash operations back up every affected directory before entering the write phase.
- Session and recycle-bin relocation now handle `EXDEV`: copy to a unique staging directory on the destination volume, verify file counts and bytes, retire the source with a same-volume rename, then commit. A failed commit restores the source; a post-commit cleanup failure retains and reports the safe old copy. Same-volume moves still use atomic `rename`.
- Recycle-bin identity is based on configured and known actual paths, never the title alone. An ordinary Workspace named `回收站` is not adopted, merged, protected, or migrated as the plugin bin. An ambiguous historical custom location must be selected explicitly with `trash.root`.
- Both `/api/destroyer/delete` and `/api/destroyer/purge` require the JSON boolean `confirm: true` on the server. Missing, false, and string `"true"` values receive HTTP 400 `confirm-required`; the existing double-confirm UI is unchanged.
- Startup sweeping now defers an expired but still-live session by seven days, preserves its original deletion time and Workspace metadata, and records the deferral. Sweeping remains startup-only. Permanent deletion still does not create a new backup, by explicit existing design.

### v1.6.14 move-to-top, original-session restore, and folder reliability

- A successful move now fronts the session in both its destination Workspace and the flat view through the host's shared Workspace view store. Because the host defaults to recency ordering, this deliberately switches to **manual ordering** as confirmed by the user. Other sessions retain their current order; chat logs and timestamps are not rewritten, and global pin state is untouched.
- A successful recycle-bin restore now calls `uiWorkspace.openSession(sessionId)` to open the restored session in its original Workspace. It no longer uses `openWorkspace()`, whose real implementation reuses or creates a blank session. Partial restores and restart-pending results never open another session.
- If the host Workspace service arrives after the plugin, exhausting the initial 0 / 2 / 8 / 20-second retries no longer leaves the recycle bin permanently in sidecar mode. The plugin rereads the service every 30 seconds and completes bootstrap automatically once it appears, then stops retrying. This handles late service arrival only; it does not claim to repair a host service that remains unavailable.
- Folder renames now use synchronous filesystem operations, with another active-turn and current-cwd check after the asynchronous free-name lookup. A new turn can no longer receive a path that is about to disappear, and a manual directory change is respected.
- If empty-folder removal deletes the metadata but `rmdir` then fails, `.dsh-session.json` is restored immediately. The session retains its ownership marker and can reattach or retry safely.
- If the initial ownership metadata cannot be written, the plugin does not change cwd and rolls back the newly created empty folder instead of adopting an unidentifiable directory.
- `folder.subdir` must resolve inside the workspace. Escapes such as `../outside` are rejected before any directory creation or sweep, while valid names such as `..foo` remain allowed.
- A successful ignore now explains only how to restore the turn. It no longer exposes the Markdown backup path or adds backup-warning text; the on-disk source backup is unchanged.
- Ignore and restore still use the two original user-supplied PNGs byte-for-byte. The client now uses their transparent outlines as masks, coloring them with `currentColor` and host theme variables so normal and hover states match neighboring action buttons.
- Five temporary-session folder fault scenarios were added. Move coverage simulates a trailing ledger member among existing sessions; restore coverage reproduces the host's blank-session navigation. All 36 test files and seven production-script syntax checks pass.

### v1.6.13 canonical Cordis service installation

- The host's Cordis 4.1 creates a new service proxy on every `ctx.agents` / `ctx.get("agents")` read and a new method proxy on every method read. Comparing the assigned wrapper with a freshly read method therefore reported a working installation as failed.
- The lifecycle guard now resolves the real service through the public `cordis.original` symbol before deduplication and installation. Both access paths wrap the same underlying service exactly once, and the repeated installation check in `close()` is idempotent.
- New host-shaped proxy regressions verify truthful diagnostics, official handle capture and disposal, and stable functions across repeated installation. Plain-object and dual-service-view coverage remains passing.

### v1.6.12 lifecycle guards for both Agent service views

- Fixes a lifecycle gap where wrapping only `ctx.get("agents")` could miss sessions created through `ctx.agents.create() / resume()`, leaving no official handle for automatic close. Both service-access paths are now guarded, without wrapping the same object twice.
- An incomplete service view no longer hides another complete view. Before and after closing, every acquired view is checked for a surviving Agent; if any view still holds the session, deletion or relocation does not proceed.
- New fixtures cover two complete views and an incomplete get view alongside a complete property view. Existing diagnostics, active-session restore, permanent-delete, and ignored-turn restore regressions remain passing.

### v1.6.11 automatic close before recycle-bin restore

- Restoring a session that is still open now cancels generation and releases it through the host's official `AgentHandle`, then immediately moves it back to its original directory and workspace. It no longer merely marks the session and asks the user to restart.
- If no safe close handle is available or closing fails, the restore reports the reason and preserves the recycle-bin files and workspace membership. It neither moves the directory nor claims that a restart is pending.
- The daily full-backup report now dismisses itself after **60 seconds** unless closed manually. Manual dismissal still cancels the old timer.
- New fault-injection coverage verifies official close, immediate restore, and preservation of the original files when closing fails.

### v1.6.10 backup-card timing and per-session folder recovery

- The daily full-backup report now stays visible for **2 minutes** unless dismissed manually. Closing it manually cancels its old timer so that timer cannot dismiss a newer card.
- If a folder rename succeeds but the session's working-directory update fails, the rename is rolled back and retried on a later turn instead of leaving the session pointed at a missing path.
- Empty-folder cleanup now switches back to the workspace root before deleting the folder. A failed switch preserves the valid folder and cwd for a later retry.
- Title renames are deferred while a new turn is active, and concurrent rename drains share one Promise so cleanup cannot overtake an in-flight rename. Existing behavior—turn-start creation, titled names, numeric suffixes, and empty-folder removal—remains unchanged.

### v1.6.9 verified recycle-bin attachment

- The host's public `attachSession()` can resolve without adding the session to the workspace's visible list. The plugin now reads back `sessionIds` instead of treating a resolved Promise as proof.
- Startup adoption falls back to the established ledger path after a silent no-op, refreshes the entity, and counts success only when the session is actually visible. Otherwise it preserves the current state for a later retry instead of detaching other workspace membership.
- A new fixture covers the silent-no-op fallback and entity/ledger consistency; move, dedupe, restore, and backup behavior are included in the full regression run.

### v1.6.8 purge boundaries and time-based snapshot retention

- Permanent and expired recycle-bin deletion remove the session's manual and automatic **individual backups**, but never delete or rewrite full snapshots. A historical full snapshot may therefore still contain that session.
- Complete full snapshots are retained by creation time for **3 days**, not evicted by count or total size. The legacy `snapshot.keep` setting no longer drives deletion; use `backup.snapshot.keepDays` (default **3**).
- Startup backup maintenance checks expiration even when creating new daily snapshots is disabled. Complete snapshots with an unconfirmable timestamp are conservatively retained; unusable `.incomplete` directories are still removed.

### v1.6.7 automatic restore reopening and exact icon states

- The two user-supplied PNGs are bundled byte-for-byte. A normal turn shows the crossed-out eye; an ignored turn shows the open-eye restore button. The old hand-drawn SVG is no longer used.
- Restore still requires one session reload, but the plugin performs the full sequence automatically: close through the captured handle, restore the log, call `SessionController.resolveAgent()`, verify the reopened in-memory events, and refresh the client binding. No manual close is needed.
- A reopen failure is reported distinctly from a failed restore with `sessionRestored: true, reopened: false`. A repeated restore is read-only and retries the official reopen without rewriting the log again.

### v1.6.6 backup retention and daily reports

- Manually requested session backups are retained for **15 days**; automatic copies made before trash, restore, or move operations remain at **3 days**. Each manifest records its own retention period, and legacy manual manifests fall back to 15 days.
- Daily full snapshots are now **enabled by default** and can be disabled persistently with `backup.snapshot.enabled: false` in `~/.dsh/destroyer.local.json`.
- After today's snapshot completes and passes verification, the UI reports its logical size and the retained snapshots' combined logical size, at most once per day. With hard-link deduplication, actual additional disk usage is normally smaller and is not represented as an exact physical measurement.
- The health card now obtains React through the module loader, fixing a runtime error hidden while daily snapshots were disabled by default.

### v1.6.5 reliability fixes

- Restoring an ignored turn now uses the host-captured `AgentHandle.dispose()` and verifies that both the Agent and Session were released before rewriting the log. A close failure leaves the log unchanged; the client no longer treats a removed sidebar snapshot as a real close.
- A partially successful parent/child purge broadcasts only the explicitly committed IDs. A partial restore returns `restore-partial` with success, pending, and failure details instead of reporting overall success.
- Lifecycle diagnostics are tracked per Agents service view, so a later incomplete view cannot hide a valid captured handle.
- Manual backup UI says **Backed up** only when every copy passed verification; copied-but-unverified and partially failed results show their actual counts and reason.

## Safety

- **No network access.** No telemetry, no uploads, no screen capture — local file I/O only. Images or files you attach inside a DSH conversation still follow DSH's own context rules and reach the model; that is host behavior, not an upload by this plugin.
- **What it leaves on disk**: the recycle-bin workspace (by default `<common parent of registered workspaces>/回收站`, falling back to `~/.dsh/trash/sessions`, configurable), `~/.dsh/backups/destroyer` (backups, relocatable), `~/.dsh/ignored-turns` (full text of ignored turns), `~/.dsh/destroyer/diag.json` (self-diagnosis; it contains session IDs and workspace paths, so redact it before sharing), `~/.dsh/destroyer/recovery` (isolated uncertain-move files), restore/purge transaction directories, and `~/.dsh/destroyer.local.json` (per-machine settings). `*.bak*` logs can remain beside session logs.
- **Local data is plaintext**: session backups, full snapshots, and ignored-turn notes are not encrypted. Full snapshots also include profile configuration and linked local plugin sources (excluding `node_modules` and similar caches). Protect the backup drive/directory accordingly; do not paste backups, snapshots, or `diag.json` into public issues.
- Permanent delete removes the session's own directory, its owned session folder **and everything inside it** (subject to guards: absolute path, not a drive root, not under `~/.dsh`, not a workspace root, depth ≤ 2, and a matching `.dsh-session.json`), ignored-turn backups, per-session backups, attachment objects no other session references (images and file attachments), workspace records, the projection-cache record, and descendants still in the recycle bin by default. It does **not** remove historical full snapshots.

## Install

```bash
dsh plugin --profile <profile> add dsh-destroyer
```

The package ships `dsh.bundle.patch` (`cordis.patch.yml`), so `dsh plugin add` registers it as a bundle layer —
no manual profile patch. Restart DSH afterwards. Replace `<profile>` with your profile name (for example `desktop`).
Confirm the `destroyer` row with `dsh --profile <profile> --dump-config`.

Local checkout (development):

```bash
cd ~/.dsh/profiles/<profile>
pnpm add link:<repo root>
```

The release package declares `dsh.bundle.patch`, so a local link must also add `dsh-destroyer` to
`dsh.profile.bundles` in that profile's `package.json` and restart. For temporary plain-plugin-row debugging,
use a development manifest without `dsh.bundle`; do not remove the field from the release manifest.

Uninstall: `dsh plugin --profile <profile> remove dsh-destroyer`, restart DSH.

## Compatibility

- Compatibility target: **DSH 0.3.0-rc.4, Windows 10/11, DSH's bundled Node 24**. The installed runtime reports 0.3.0-rc.4;
  v1.6.54's route-admission fix is validated by the route lifecycle test and an unauthenticated request returning 401. Earlier UI acceptance records, including those for 0.3.0-rc.2, belong to those versions; this release did not repeat a full UI acceptance across older versions.
- Manifest: `engines.dsh >=0.2.3 <0.4.0-0`, `engines.node >=22.15.0`, `os: win32`. The lower bound is
  `0.2.3`: every route explicitly declares `auth: "required"`, and earlier DSH releases ignore that declaration.
- Standalone `restore.mjs` needs Node >=22.15 for the zstd frame API. DSH Desktop already ships Node 24.
  The restore script depends on `session-folders.js` in the same directory; the plugin writes both files
  into each backup root.
- Uses these DSH services: `webServer`, `sessions`, `workspaceRegistry`, `loader`, `workingDirectory`,
  `sessionQuery` / `sessionPersistence` / `sessionController` / `agents` via `ctx.get`, plus the client
  `slots` / `sessions` / `workspaces` / `uiWorkspace` / `remoteAccess` / `locale` services and `window.__ModuleLoader__`.
- A few "take effect immediately" operations rely on DSH internals (`registry.table` / `entities` / `sessionPaths`,
  the `storages/session_projcache` file format, and the client runtime view interfaces `uiWorkspace.view` and
  `slots.entries`). Every step is feature-detected: when the shape does not match, the
  plugin falls back to the safe path (record it, apply on next start) instead of writing a broken ledger.
  If the sidebar misbehaves after a DSH upgrade, check `~/.dsh/destroyer/diag.json` first.

## Docs

- Full feature/operation guide (Chinese): [USER-GUIDE.md](USER-GUIDE.md)
- Deep technical notes and changelog (Chinese): [README.md](README.md)

## Tests

The repository currently ships 17 runnable scripts under `tests/test-*.mjs`; they use temporary directories and do not touch real sessions. Run them with Node >=22.15. Historical changelog counts above describe the internal development regression workspace, not a claim that every one of those scripts is present in this repository.

## License

MIT
