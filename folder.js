/**
 * dsh-session-folder
 *
 * 给每个会话在它所属的工作区里建一个独立文件夹，并把该会话的默认工作目录切过去：
 * 此后模型看到的 working directory、以及所有相对路径的工具调用（读文件写文件、
 * pwsh 默认目录、终端）都落在这个文件夹里。
 *
 * 目录名策略：
 *  - 不预先建目录：只有真正开始干活（回合开始）才建，纯问答会话不留空文件夹；
 *  - 回合开始（turn/start）建目录并把 cwd 切过去，模型首次请求看到的就是它；
 *  - 回合结束（turn/end）检查：目录里除 `.dsh-session.json` 外还有东西就保留，
 *    仍然空着就删掉并把 cwd 退回工作区根，下一轮再按需重建；
 *  - 会话标题可用时目录以标题命名（DSH 的 session/title 事件），超过 maxLength
 *    个字则截断后半部分；改名只在回合之外做，失败重试，最多 5 次；
 *  - 目录里已经记着某个会话的 id 时（以前的会话、或人工整理过的目录），
 *    下一轮直接挂回那个目录，不再新建同名目录；
 *  - 插件加载后清掉遗留的空会话目录。
 *
 * 关键约束（DSH 宿主语义，v0.3.1 修）：
 *  - `session/event` 观察者是在 `Session.commit()` 的发布窗口里同步调用的，这期间
 *    `session.append()` 会被宿主判为重入并抛错（"cannot reenter while another append
 *    is being published"）。所以所有 append 都不放在观察者的同步帧里：要么
 *    `queueMicrotask` 推到观察者返回之后，要么在 async 流程 await 之后执行。
 *
 * 设计要点：
 *  - 不改 SessionHeader.cwd（它是不可变的写权限边界），只 append 一条
 *    working-directory/change 事件。目录变化写进会话日志，重启/恢复后由
 *    session projection 直接还原；写权限边界仍是原工作区。
 *  - 只处理顶级会话：子代理（origin=subagent / parentSession）与 fork 放行。
 *  - 任何异常只记一条 warn，绝不影响会话创建与工具执行。
 */

import { mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'

const DEFAULT_FORMAT = 'YYYY-MM-DD_HH-mm-ss'
const MAX_SUFFIX = 60
/** 目录名默认保留的最大字符数（按 Unicode 码点计），超出的后半部分丢弃。 */
const DEFAULT_MAX_LENGTH = 30
/** 整个绝对路径的安全上限：再长就可能撞到 Windows 的 260 字符限制。 */
const MAX_PATH_LENGTH = 200
/** 改名失败的重试次数上限。 */
const MAX_RENAME_FAILURES = 5
/** 目录里唯一的插件元数据文件名。 */
const META_FILE = '.dsh-session.json'

/** Windows 文件名非法字符（\ / : * ? " < > | 与 C0 控制符）。 */
const ILLEGAL_FILENAME = /[<>:"/\\|?*\u0000-\u001F\u007F]/g
/** 方向性与不可见控制符，标题里可能有。 */
const DIRECTIONAL_CONTROL = /[\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/g
/** Windows 保留设备名。 */
const RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i

function pad(value) {
  return String(value).padStart(2, '0')
}

/**
 * 按格式串渲染本地时间戳，支持 YYYY MM DD HH mm ss。
 * @param {Date} date - 时间
 * @param {string} format - 格式串
 * @returns {string} 目录名
 */
export function formatStamp(date, format = DEFAULT_FORMAT) {
  return String(format)
    .replace(/YYYY/g, String(date.getFullYear()))
    .replace(/MM/g, pad(date.getMonth() + 1))
    .replace(/DD/g, pad(date.getDate()))
    .replace(/HH/g, pad(date.getHours()))
    .replace(/mm/g, pad(date.getMinutes()))
    .replace(/ss/g, pad(date.getSeconds()))
}

/**
 * 把会话标题变成合法的目录名：清掉控制符与非法字符、压成一行、去掉首尾点和空格、
 * 避开 Windows 保留名，最后按字符数截断（截断后不留尾部点和空格）。
 * @param {string} title - 会话标题
 * @param {number} [maxLength] - 最大字符数（Unicode 码点）
 * @returns {string} 目录名；标题里没有可用字符时返回空串
 */
export function folderNameFromTitle(title, maxLength = DEFAULT_MAX_LENGTH) {
  const limit = Number.isInteger(maxLength) && maxLength > 0 ? maxLength : DEFAULT_MAX_LENGTH
  const source = typeof title === 'string' ? title : ''
  const text = source
    .normalize('NFC')
    .replace(DIRECTIONAL_CONTROL, '')
    .replace(/\s+/gu, ' ')
    .trim()
    .replace(ILLEGAL_FILENAME, '-')
    .replace(/^[.\s]+/u, '')
    .replace(/[.\s]+$/u, '')
  if (text === '') return ''
  const named = RESERVED_NAME.test(text) ? `_${text}` : text
  const slug = Array.from(named).slice(0, limit).join('').replace(/[.\s]+$/u, '')
  // 标题全是分隔符/标点（例如 "///"）：没有可用名字，退回时间戳。
  if (/^[-\s._]+$/u.test(slug)) return ''
  return slug
}

/**
 * 判断路径是否存在。
 * @param {string} path - 绝对路径
 * @returns {Promise<boolean>} 是否存在
 */
async function pathExists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/** Windows cwd 比较统一处理正反斜杠、尾分隔符、大小写和多余的路径段。 */
function samePath(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  const normalize = (value) => resolve(value).replace(/[\\/]+$/, '').toLowerCase()
  return normalize(left) === normalize(right)
}

/**
 * 读一个目录里的插件元数据。
 * @param {string} dir - 目录
 * @returns {{ sessionId?: string, title?: string } | undefined} 没有或坏掉时 undefined
 */
function readMeta(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, META_FILE), 'utf8'))
  } catch {
    return undefined
  }
}

/**
 * 在 baseDir 下找一个已经被某个会话占用的目录（靠元数据里的 sessionId）。
 * @param {string} baseDir - 根目录
 * @param {string} sessionId - 会话 id
 * @returns {string | undefined} 目录
 */
function findFolderOfSession(baseDir, sessionId) {
  let names
  try { names = readdirSync(baseDir) } catch { return undefined }
  for (const name of names) {
    const dir = join(baseDir, name)
    const meta = readMeta(dir)
    if (meta?.sessionId === sessionId) return dir
  }
  return undefined
}

/**
 * 同步挑一个空闲目录名并建出来（必须在 turn/start 的观察者里立刻可用，不能用异步 mkdir）。
 * @param {string} baseDir - 根目录
 * @param {string} stem - 首选目录名
 * @returns {string | undefined} 新建出来的目录
 */
function allocateSync(baseDir, stem) {
  for (let index = 1; index <= MAX_SUFFIX; index += 1) {
    const dir = join(baseDir, index === 1 ? stem : `${stem}-${index}`)
    try {
      mkdirSync(dir)
      return dir
    } catch (error) {
      if (error?.code === 'EEXIST') continue
      throw error
    }
  }
  return undefined
}

/**
 * 目录是不是「插件建的、还没有任何产出」（只有元数据）。
 * 必须带 `.dsh-session.json` 才算，避免误判用户自己的空文件夹。
 * @param {string} dir - 绝对路径
 * @returns {Promise<boolean>} 是否只有元数据
 */
async function isEmptyOwned(dir) {
  try {
    const names = await readdir(dir)
    return names.length === 1 && names[0] === META_FILE
  } catch {
    return false
  }
}

/**
 * 删掉插件建的、还没有任何产出的目录（先删元数据再删空目录，写竞争时宁可留着）。
 * 必须带 `.dsh-session.json` 才算「我们的空目录」，避免误删用户自己的空文件夹。
 * @param {string} dir - 绝对路径
 * @returns {Promise<boolean>} 是否真的删掉了
 */
async function removeOwnedEmpty(dir) {
  const metaPath = join(dir, META_FILE)
  let metadata
  try {
    const names = readdirSync(dir)
    if (names.length !== 1 || names[0] !== META_FILE) return false
    metadata = readFileSync(metaPath)
  } catch {
    return false
  }
  try {
    unlinkSync(metaPath)
  } catch {
    return false
  }
  try {
    rmdirSync(dir)
    return true
  } catch {
    // 归属信息不能先于目录丢失：删目录失败时恢复元数据，下轮才能挂回或重试。
    try { writeFileSync(metaPath, metadata) } catch { /* 双重故障时保守保留目录 */ }
    return false
  }
}

/**
 * 在 baseDir 下给 slug 挑一个没被占用的目录名（同名会话退到 -2、-3…）。
 * @param {string} baseDir - 根目录
 * @param {string} slug - 标题目录名
 * @returns {Promise<string | undefined>} 可用的目标目录；全被占用时 undefined
 */
async function allocateTarget(baseDir, slug) {
  for (let index = 1; index <= MAX_SUFFIX; index += 1) {
    const name = index === 1 ? slug : `${slug}-${index}`
    const dir = join(baseDir, name)
    if (!(await pathExists(dir))) return dir
  }
  return undefined
}

/**
 * cordis 插件入口。
 * @param {object} ctx - 宿主上下文
 * @param {object} [config] - 插件配置
 * @param {boolean} [config.enabled] - 总开关，默认 true
 * @param {string} [config.nameFormat] - 无标题时的目录名格式，默认 YYYY-MM-DD_HH-mm-ss
 * @param {string} [config.subdir] - 可选的一级子目录，例如 chats，默认空（直接建在工作区根下）
 * @param {boolean} [config.useTitle] - 标题可用时把目录改名成标题，默认 true
 * @param {number} [config.maxLength] - 标题目录名保留的最大字符数，默认 30
 * @param {boolean} [config.deleteEmpty] - 回合结束目录仍为空时删掉它并退回工作区根，默认 true
 * @param {boolean} [config.sweepEmpty] - 插件加载时清掉以前遗留的空会话目录，默认 true
 * @param {boolean} [config.adoptExisting] - 插件加载前创建的老会话也纳入管理，默认 false
 *   （开启后老会话下一轮会被切到新目录，可能与它一直在用的项目目录重名，谨慎）
 * @param {object} [options] - 宿主侧运行期选项
 * @param {(path: string) => boolean} [options.isTrashWorkspace] - 回收站路径判定；其中绝不自动建目录
 * @returns {{relocate: (sessionId: string, workspacePath: string, folderPath?: string) => boolean} | undefined}
 */
export function applyFolder(ctx, config = {}, logger = undefined, options = {}) {
  const outerConfig = config ?? {}
  config = {
    ...outerConfig,
    ...((outerConfig.folder !== undefined && outerConfig.folder !== null && typeof outerConfig.folder === 'object') ? outerConfig.folder : {}),
  }
  if (config.enabled === false || config.folderEnabled === false) return undefined
  const isTrashWorkspace = typeof options.isTrashWorkspace === 'function' ? options.isTrashWorkspace : () => false

  const format = typeof config.nameFormat === 'string' && config.nameFormat !== ''
    ? config.nameFormat
    : DEFAULT_FORMAT
  const subdir = typeof config.subdir === 'string'
    ? config.subdir.replace(/^[\\/]+|[\\/]+$/g, '')
    : ''
  const useTitle = config.useTitle !== false
  const maxLength = Number.isInteger(config.maxLength) && config.maxLength > 0
    ? config.maxLength
    : DEFAULT_MAX_LENGTH
  const deleteEmpty = config.deleteEmpty !== false
  const sweepEmpty = config.sweepEmpty !== false
  const adoptExisting = config.adoptExisting === true

  /** 插件加载时刻：不采纳历史会话时用它过滤。 */
  const since = Date.now()
  /** 会话 id -> 本插件为它维护的目录状态。 */
  const entries = new Map()

  const log = logger ?? ctx.logger
  const info = (message) => {
    try { log?.info?.(message) } catch { /* 日志失败不影响主流程 */ }
  }
  const warn = (message) => {
    try { log?.warn?.(message) } catch { /* 日志失败不影响主流程 */ }
  }

  /** 会话当前标题（服务缺失或抛错时返回 undefined）。 */
  const currentTitle = (session) => {
    try {
      const titles = ctx.get?.('sessionTitle')
      const snapshot = titles?.get?.(session)
      return typeof snapshot?.title === 'string' ? snapshot.title : undefined
    } catch {
      return undefined
    }
  }

  /** 会话投影里的当前目录。 */
  const projectedDir = (session) => {
    try {
      return ctx.workingDirectory.get(session)
    } catch {
      return undefined
    }
  }

  /** 宿主是否还挂着这个会话（用来避免清扫掉活跃会话的目录）。 */
  const isLive = (sessionId) => {
    try {
      const sessions = ctx.get?.('sessions')
      return sessions?.get?.(sessionId) !== undefined
    } catch {
      return false
    }
  }

  /** 写目录里的会话元数据；返回是否完整写入。 */
  const writeMeta = (entry, title) => {
    try {
      writeFileSync(join(entry.dir, META_FILE), `${JSON.stringify({
        sessionId: entry.session.id,
        workspace: entry.root,
        createdAt: entry.createdAt,
        folder: entry.dir,
        ...(title === undefined ? {} : { title }),
      }, null, 2)}\n`, 'utf8')
      return true
    } catch {
      return false
    }
  }

  /**
   * 在观察者返回之后再 append 目录切换：宿主禁止在发布窗口里重入 append。
   * @param {object} entry - 会话状态
   * @param {string} dir - 目标目录
   * @param {boolean} created - 目录是不是这次新建的（失败时清理）
   * @returns {void}
   */
  const scheduleChange = (entry, dir, created) => {
    queueMicrotask(() => {
      try {
        entry.session.append('working-directory/change', { cwd: dir })
      } catch (error) {
        warn(`session-folder: append working-directory/change failed (${String(error)})`)
        if (entry.dir === dir) entry.dir = undefined
        if (created) void removeOwnedEmpty(dir)
      }
    })
  }

  /**
   * 按需就位：能挂回已有目录就挂回，否则新建；随后切 cwd（append 推到观察者之后）。
   * 只在会话当前目录仍是工作区根、且还没有自己的目录时才做。
   * @param {object} entry - 会话状态
   * @returns {string | undefined} 目录
   */
  const ensureFolder = (entry) => {
    // 收尾正在切换 cwd / 删除空目录时，新回合先等它完成，避免拿到即将失效的路径。
    if (entry.settling) return undefined
    if (isTrashWorkspace(entry.root)) {
      entry.givenUp = true
      return undefined
    }
    if (entry.dir !== undefined) return entry.dir
    if (entry.givenUp) return undefined
    const current = projectedDir(entry.session)
    // 用户自己 cd 走了，或者目录已在别处：不插手。
    if (current !== entry.root) return undefined

    // 已经有一个属于这个会话的目录（以前的会话 / 人工整理过的目录）：挂回去。
    const existing = findFolderOfSession(entry.base, entry.session.id)
    if (existing !== undefined) {
      entry.dir = existing
      entry.createdAt = undefined
      entry.appliedTitle = readMeta(existing)?.title
      info(`session-folder: session ${entry.session.id} reattached to ${existing}`)
      scheduleChange(entry, existing, false)
      return existing
    }

    let limit = maxLength
    const room = MAX_PATH_LENGTH - entry.base.length - 3
    if (room > 0) limit = Math.min(limit, room)
    const known = entry.lastTitle
    const slug = useTitle && known !== undefined ? folderNameFromTitle(known, Math.max(1, limit)) : ''
    const stem = slug === '' ? formatStamp(new Date(), format) : slug

    let dir
    try {
      dir = allocateSync(entry.base, stem)
    } catch (error) {
      warn(`session-folder: cannot create folder under ${entry.base} (${String(error)})`)
      return undefined
    }
    if (dir === undefined) {
      warn(`session-folder: no free folder name under ${entry.base}`)
      return undefined
    }
    entry.dir = dir
    entry.createdAt = Date.now()
    entry.appliedTitle = slug === '' ? undefined : known
    if (!writeMeta(entry, entry.appliedTitle)) {
      // 没有归属元数据的目录无法安全挂回或清扫，不能把会话切进去。
      entry.dir = undefined
      entry.createdAt = undefined
      entry.appliedTitle = undefined
      try { rmdirSync(dir) } catch { /* 留下目录也比丢失有效 cwd 安全 */ }
      warn(`session-folder: cannot write ownership metadata in ${dir}; folder change skipped`)
      return undefined
    }
    scheduleChange(entry, dir, true)
    info(`session-folder: session ${entry.session.id} -> ${dir}`)
    return dir
  }

  /**
   * 把会话目录改成标题名。成功或无需改动返回 true；失败返回 false；回合进行中返回 null。
   * 目录已改名但 cwd 写入失败时回滚目录，绝不能让会话继续指向不存在的旧路径。
   * @param {object} entry - 会话状态
   * @param {string} title - 会话标题
   * @returns {Promise<boolean | null>} 是否已经达到目标名；null 表示等回合结束再试
   */
  const renameToTitle = async (entry, title) => {
    if (entry.givenUp || entry.dir === undefined) return false
    if (entry.inTurn) return null
    if (!(await pathExists(entry.dir))) {
      entry.dir = undefined
      return false
    }
    const current = projectedDir(entry.session)
    if (typeof current === 'string' && !samePath(current, entry.dir)) {
      entry.givenUp = true
      info(`session-folder: session ${entry.session.id} no longer uses ${entry.dir}, skip rename`)
      return false
    }

    const room = MAX_PATH_LENGTH - entry.base.length - 3
    const slug = folderNameFromTitle(title, Math.max(1, Math.min(maxLength, room)))
    if (slug === '') return true
    if (slug.toLowerCase() === entry.dir.split(/[\\/]/).pop().toLowerCase()) return true

    const target = await allocateTarget(entry.base, slug)
    if (target === undefined) {
      warn(`session-folder: no free name for "${slug}" under ${entry.base}`)
      return false
    }
    // allocateTarget 会让出事件循环；新回合或用户手动切换目录都可能已经发生。
    if (entry.inTurn) return null
    const latestDir = projectedDir(entry.session)
    if (typeof latestDir === 'string' && latestDir.toLowerCase() !== entry.dir.toLowerCase()) {
      entry.givenUp = true
      info(`session-folder: session ${entry.session.id} changed directory during lookup, skip rename`)
      return false
    }
    const previous = entry.dir
    const previousTitle = entry.appliedTitle
    try {
      // 宿主不会等待异步观察者；同步改名避免 await 期间新回合拿到失效路径。
      renameSync(previous, target)
    } catch (error) {
      warn(`session-folder: rename ${previous} -> ${target} failed (${String(error)})`)
      return false
    }
    entry.dir = target
    writeMeta(entry, title)
    try {
      entry.session.append('working-directory/change', { cwd: target })
    } catch (error) {
      warn(`session-folder: append working-directory/change failed (${String(error)}); rolling back folder rename`)
      try {
        renameSync(target, previous)
        entry.dir = previous
        entry.appliedTitle = previousTitle
        writeMeta(entry, previousTitle)
        info(`session-folder: rolled back folder rename ${target} -> ${previous}`)
      } catch (rollbackError) {
        // 双重故障下优先再试 cwd 切换，让投影追上仍存在的目录，并留下明确日志。
        entry.dir = target
        warn(`session-folder: rollback ${target} -> ${previous} failed (${String(rollbackError)}); retrying cwd change`)
        scheduleChange(entry, target, false)
      }
      return false
    }
    info(`session-folder: session ${entry.session.id} folder ${previous} -> ${target}`)
    return true
  }

  /** 串行推进标题改名；并发调用共享同一个 Promise，收尾会真正等到改名结束。 */
  const drain = (entry) => {
    if (entry.draining) return entry.drainPromise ?? Promise.resolve()
    if (entry.givenUp || entry.dir === undefined) return Promise.resolve()
    entry.draining = true
    const promise = Promise.resolve().then(async () => {
      try {
        while (entry.pendingTitle !== undefined && entry.failures < MAX_RENAME_FAILURES) {
          if (!useTitle || entry.inTurn) break
          const title = entry.pendingTitle
          const result = await renameToTitle(entry, title)
          // 回合竞争不是故障，不计失败次数；turn/end 会再次推进。
          if (result === null) break
          if (!result) {
            entry.failures += 1
            break
          }
          entry.appliedTitle = title
          entry.failures = 0
          if (entry.pendingTitle === title) entry.pendingTitle = undefined
        }
        if (entry.failures >= MAX_RENAME_FAILURES) {
          entry.givenUp = true
          warn(`session-folder: giving up renaming ${entry.dir} after ${entry.failures} attempts`)
        }
      } catch (error) {
        warn(`session-folder: rename skipped (${String(error)})`)
      }
    }).finally(() => {
      entry.draining = false
      entry.drainPromise = undefined
    })
    entry.drainPromise = promise
    return promise
  }

  /** 安全点：不在回合进行中，可以动目录。 */
  const safePoint = (entry) => {
    if (entry.inTurn) return
    if (entry.pendingTitle === undefined || entry.pendingTitle === entry.appliedTitle) return
    void drain(entry)
  }

  /**
   * 回合收尾：先把标题落到目录名上，再决定这个目录要不要留。
   * 空目录先切回工作区根，切换成功才允许删除；失败保目录、保有效 cwd，下次重试。
   * @param {object} entry - 会话状态
   * @returns {Promise<void>} 收尾完成
   */
  const settle = async (entry) => {
    if (entry.settling) return
    entry.settling = true
    try {
      if (entry.dir === undefined) return
      if (entry.pendingTitle !== undefined && entry.pendingTitle !== entry.appliedTitle) await drain(entry)
      if (entry.dir === undefined || !deleteEmpty) return
      // 新一轮已经开始：这时删目录会抽掉正在使用的路径。
      if (entry.inTurn) return
      const dir = entry.dir
      if (!(await isEmptyOwned(dir))) return
      // 上一次 await 期间可能已经来了新一轮，再确认一次。
      if (entry.inTurn) return
      const current = projectedDir(entry.session)
      // 用户已经手动 cd：保留他的目录和这个空文件夹，绝不能把 cwd 拉回工作区根。
      if (typeof current !== 'string' || !samePath(current, dir)) {
        entry.givenUp = true
        info(`session-folder: session ${entry.session.id} changed cwd before cleanup; keeping ${dir}`)
        return
      }
      try {
        entry.session.append('working-directory/change', { cwd: entry.root })
      } catch (error) {
        warn(`session-folder: cannot return ${entry.session.id} to workspace root (${String(error)}); keeping ${dir}`)
        return
      }
      const removed = await removeOwnedEmpty(dir)
      // 无论删除是否成功，内部状态都按当前投影为根目录重建；失败目录下轮可挂回。
      entry.dir = undefined
      entry.appliedTitle = undefined
      entry.pendingTitle = undefined
      entry.failures = 0
      if (!removed) {
        warn(`session-folder: returned to workspace root but could not remove ${dir}; will reattach or retry later`)
        return
      }
      info(`session-folder: session ${entry.session.id} produced nothing, removed ${dir}`)
    } finally {
      entry.settling = false
      // 新回合若恰在收尾期间开始，现在重新就位，不能让它拿到已删除或根目录路径。
      if (entry.inTurn) ensureFolder(entry)
    }
  }

  ctx.on('agent/created', (payload) => {
    try {
      const agent = payload?.agent ?? payload
      const session = agent?.session
      const header = session?.header
      if (!session || !header) return
      // 子代理与 fork：沿用来源会话的目录，不再套一层。
      if (header.origin === 'subagent' || header.parentSession !== undefined) return
      if (typeof header.cwd !== 'string' || header.cwd === '') return
      // 回收站是真工作区，但其中继续聊天不自动建独立文件夹，避免污染回收站根目录。
      if (isTrashWorkspace(header.cwd)) return
      // 不采纳历史会话时，只处理插件加载之后创建的会话。
      if (!adoptExisting && typeof header.createdAt === 'number' && header.createdAt < since) return
      if (entries.has(session.id)) return
      // 投影里已经有自己的目录（恢复的会话、或用户手动 cd 过）：不插手。
      if (projectedDir(session) !== header.cwd) return

      const root = header.cwd
      const base = subdir === '' ? root : resolve(root, subdir)
      const relativeBase = relative(resolve(root), resolve(base))
      if (
        relativeBase === '..' ||
        relativeBase.startsWith('../') ||
        relativeBase.startsWith('..\\') ||
        isAbsolute(relativeBase)
      ) {
        warn(`session-folder: subdir escapes workspace, skipped (${subdir})`)
        return
      }
      if (subdir !== '') {
        try { mkdirSync(base, { recursive: true }) } catch { /* 目录已在 */ }
      }
      entries.set(session.id, {
        session,
        root,
        base,
        dir: undefined,
        createdAt: undefined,
        inTurn: false,
        pendingTitle: undefined,
        appliedTitle: undefined,
        lastTitle: currentTitle(session),
        failures: 0,
        draining: false,
        settling: false,
        givenUp: false,
      })
      info(`session-folder: watching session ${session.id} (no folder until it produces something)`)
      void sweep(base)
    } catch (error) {
      warn(`session-folder: skipped (${String(error)})`)
    }
  })

  ctx.on('session/event', (session, event) => {
    try {
      const entry = entries.get(session?.id)
      if (entry === undefined) return
      switch (event?.type) {
        case 'turn/start':
          entry.inTurn = true
          ensureFolder(entry)
          break
        case 'turn/end':
          entry.inTurn = false
          void settle(entry)
          break
        case 'session/title': {
          const title = event?.data?.title
          if (typeof title !== 'string') return
          entry.lastTitle = title
          entry.pendingTitle = title
          if (useTitle) safePoint(entry)
          break
        }
        default:
          break
      }
    } catch (error) {
      warn(`session-folder: event hook skipped (${String(error)})`)
    }
  })

  ctx.on('session/disposed', (session) => {
    const entry = entries.get(session?.id)
    entries.delete(session?.id)
    if (entry === undefined || entry.dir === undefined || !deleteEmpty) return
    void settle(entry)
  })

  /** 每个工作区只清扫一次：删掉以前遗留的、只有元数据、且不属于活跃会话的空目录。 */
  const sweptBases = new Set()
  const sweep = async (base) => {
    if (!sweepEmpty || sweptBases.has(base)) return
    sweptBases.add(base)
    let names
    try { names = await readdir(base) } catch { return }
    for (const name of names) {
      const dir = join(base, name)
      const meta = readMeta(dir)
      if (meta === undefined) continue
      // 活跃会话的目录可能只是这一轮还没写东西，别删。
      if (typeof meta.sessionId === 'string' && isLive(meta.sessionId)) continue
      if (await removeOwnedEmpty(dir)) info(`session-folder: swept empty folder ${dir}`)
    }
  }

  /** 真实移动提交后同步长期存活 Agent 的根目录；回收站中不再管理独立文件夹。 */
  const relocate = (sessionId, workspacePath, folderPath = undefined) => {
    const entry = entries.get(sessionId)
    if (entry === undefined || typeof workspacePath !== 'string' || workspacePath === '') return false
    if (isTrashWorkspace(workspacePath)) {
      entry.givenUp = true
      entries.delete(sessionId)
      return false
    }
    const root = workspacePath
    const base = subdir === '' ? root : resolve(root, subdir)
    const relativeBase = relative(resolve(root), resolve(base))
    if (relativeBase === '..' || relativeBase.startsWith('../') || relativeBase.startsWith('..\\') || isAbsolute(relativeBase)) return false
    entry.root = root
    entry.base = base
    entry.pendingTitle = undefined
    entry.failures = 0
    entry.givenUp = false
    entry.dir = typeof folderPath === 'string' && folderPath !== '' ? folderPath : undefined
    entry.appliedTitle = entry.dir === undefined ? undefined : readMeta(entry.dir)?.title
    if (entry.dir !== undefined) writeMeta(entry, entry.appliedTitle)
    return true
  }

  info(`session-folder: active (format ${format}${subdir === '' ? '' : `, subdir ${subdir}`}, title ${useTitle ? `on, max ${maxLength}` : 'off'}, deleteEmpty ${deleteEmpty}, sweepEmpty ${sweepEmpty}, adoptExisting ${adoptExisting})`)
  return { relocate }
}
