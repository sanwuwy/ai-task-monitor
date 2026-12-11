import { promises as fsp } from 'node:fs'
import { createReadStream } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type Database from 'better-sqlite3'
import { appSupportDir, homePath } from '../collectors/paths'
import { listCbIdeConversations, readCbIdeRequests } from '../collectors/codebuddy-ide'
import { parseDshSession } from '../collectors/dsh-session-reader'
import { withReadonlyDb } from '../collectors/sqlite-reader'
import { extractAntigravitySpans, extractConversationId } from '../adapters/antigravity/parser'
import {
  extractCodeBuddyJsonlSpans,
  extractCodeBuddySessionId,
  isIgnoredCodeBuddyJsonl
} from '../adapters/codebuddy/parser'
import { extractWorkBuddySpans } from '../adapters/workbuddy/parser'
import { inspectCodexSessionMeta, isInjectedCodexUserText } from '../adapters/codex'

/**
 * 轮次重建：从源数据还原「用户输入 → AI 完成」的边界。
 *
 * 之前只按任务的 turn_started_at 补了一条，历史会话永远显示 1 轮。
 * 这里改回读源日志：
 *   CodeBuddy 5.0 JSONL: message(user) 开始，acp-terminal-state / turn-metrics 结束
 *   CodeBuddy IDE (4.x): 每条请求 = 一轮
 *   WorkBuddy    user 消息开始，下一条 user 之前结束
 *   DeepSeek     turn/start / turn/end
 *   Codex        task_started / task_complete
 *   Claude Code  type=user 开始，下一条 user 之前结束
 *   Antigravity  USER_INPUT 开始，本轮最后一步完成后结束
 *
 * 读不到的会话回落到任务上保存的本轮边界，保证每个任务至少有一轮。
 */

export const TURNS_VERSION = 50

const DEFAULT_MAX_LINE_BYTES = 8 * 1024 * 1024

interface Span {
  tool: string
  sessionId: string
  start: number
  end: number | null
}

/** 只遍历文件名，不读内容：用来把 uuid 映射到具体文件 */
async function walkFiles(root: string, depth: number): Promise<string[]> {
  const out: string[] = []
  const visit = async (dir: string, left: number): Promise<void> => {
    if (left < 0) return
    let entries
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue
        await visit(full, left - 1)
      } else {
        out.push(full)
      }
    }
  }
  await visit(root, depth)
  return out
}

/**
 * 按字节流逐行扫描 JSONL：
 * - 单行超过 maxLineBytes（如 Codex compacted / 大工具输出）直接流式丢弃至下一个 0x0a，防止 V8 OOM
 * - 回调返回 false 时立刻 destroy 流提前中止扫描
 */
export async function forEachJsonlLine(
  path: string,
  onLine: (line: string) => boolean | void,
  maxLineBytes = DEFAULT_MAX_LINE_BYTES
): Promise<void> {
  const stream = createReadStream(path, { highWaterMark: 256 * 1024 })
  let parts: Buffer[] = []
  let partBytes = 0
  let discarding = false
  let aborted = false

  const emitLine = (raw: string): boolean => {
    const trimmed = raw.trim()
    if (!trimmed) return true
    if (onLine(trimmed) === false) {
      aborted = true
      stream.destroy()
      return false
    }
    return true
  }

  try {
    for await (const rawChunk of stream) {
      if (aborted) break
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
      let start = 0
      while (start < chunk.length) {
        const nl = chunk.indexOf(0x0a, start)
        if (nl === -1) {
          if (!discarding) {
            const seg = chunk.subarray(start)
            if (partBytes + seg.length > maxLineBytes) {
              discarding = true
              parts = []
              partBytes = 0
            } else {
              parts.push(Buffer.from(seg))
              partBytes += seg.length
            }
          }
          break
        }
        if (!discarding) {
          const seg = chunk.subarray(start, nl)
          if (partBytes + seg.length <= maxLineBytes) {
            const text =
              parts.length === 0
                ? seg.toString('utf8')
                : Buffer.concat([...parts, seg], partBytes + seg.length).toString('utf8')
            if (!emitLine(text)) break
          }
        }
        parts = []
        partBytes = 0
        discarding = false
        start = nl + 1
      }
      if (aborted) break
    }
    if (!aborted && !discarding && partBytes > 0) {
      const text = Buffer.concat(parts, partBytes).toString('utf8')
      emitLine(text)
    }
  } catch {
    // 坏文件 / 无权限 / 提前中止均视为容错跳过
  } finally {
    stream.destroy()
  }
}

async function readJsonl(path: string): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = []
  await forEachJsonlLine(path, (trimmed) => {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (parsed && typeof parsed === 'object') out.push(parsed as Record<string, unknown>)
    } catch {
      // 半行 / 坏行跳过
    }
  })
  return out
}

/** 时间戳可能是毫秒数字，也可能是 ISO 字符串（Claude / Codex 混用） */
function tsOf(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value) {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : 0
  }
  return 0
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** 一串时间点 → 相邻起点构成的轮次；最后一条用 fallbackEnd 收口 */
function fromStarts(starts: number[], fallbackEnd: number | null, tool: string, sessionId: string): Span[] {
  const sorted = starts.filter((ts) => ts > 0).sort((a, b) => a - b)
  // 3 秒内的连续输入算同一次（重发 / 回车抖动），否则会切出没有用量的空轮
  const points: number[] = []
  for (const ts of sorted) {
    if (points.length > 0 && ts - points[points.length - 1] < 3_000) continue
    points.push(ts)
  }
  return points.map((start, index) => ({
    tool,
    sessionId,
    start,
    end: points[index + 1] ?? fallbackEnd
  }))
}

async function codebuddyJsonlSpans(): Promise<{ spans: Span[]; covered: Set<string> }> {
  const root = join(homePath('.codebuddy'), 'projects')
  const files = (await walkFiles(root, 3)).filter((file) => file.endsWith('.jsonl'))
  const spans: Span[] = []
  const covered = new Set<string>()

  for (const file of files) {
    const rel = file.slice(root.length)
    if (isIgnoredCodeBuddyJsonl(rel)) continue
    let stat
    try {
      stat = await fsp.stat(file)
    } catch {
      continue
    }
    if (stat.size === 0) continue

    const lines = await readJsonl(file)
    if (lines.length === 0) continue
    const firstSid = lines.find((l) => typeof l.sessionId === 'string' && l.sessionId)?.sessionId
    const sessionId = extractCodeBuddySessionId(rel, typeof firstSid === 'string' ? firstSid : undefined)
    covered.add(sessionId)
    spans.push(...extractCodeBuddyJsonlSpans(lines, sessionId))
  }

  return { spans, covered }
}

async function codebuddyIdeSpans(excludeIds: Set<string>): Promise<Span[]> {
  const root = join(appSupportDir(), 'CodeBuddyExtension', 'Data')
  const conversations = await listCbIdeConversations(root)
  const spans: Span[] = []

  // 与 CodeBuddy 自身的显示对齐：一轮 = 一次完成的请求。
  // 被用户意外中断的那些提问不会生成 request，CodeBuddy 里也不显示，这里同样不计。
  for (const conversation of conversations) {
    if (excludeIds.has(conversation.conversationId)) continue
    let raw: string
    try {
      raw = await fsp.readFile(conversation.filePath, 'utf8')
    } catch {
      continue
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== 'object') continue
    const requests = Array.isArray((parsed as Record<string, unknown>).requests)
      ? ((parsed as Record<string, unknown>).requests as unknown[])
      : []
    // 与 CodeBuddy 对齐：一轮的结束取「下一条请求的起点」，最后一条用文件 mtime。
    // （请求自身只有 startedAt，没有完成时间；实测这样 16:42、16:33 等轮次逐秒一致）
    const points: number[] = []
    for (const item of requests) {
      if (!item || typeof item !== 'object') continue
      const record = item as Record<string, unknown>
      const ts = tsOf(record.startedAt) || tsOf(record.timestamp)
      if (!ts) continue
      const usage = record.usage
      const total = usage && typeof usage === 'object'
        ? ['inputTokens', 'outputTokens', 'cacheTokens', 'cachedMissTokens', 'cachedWriteTokens']
            .reduce((sum, key) => sum + (((usage as Record<string, unknown>)[key] as number) || 0), 0)
        : 0
      if (total <= 0) continue
      points.push(ts)
    }
    points.sort((a, b) => a - b)
    // 同一秒内的连续请求（重试 / 分步提交）属于同一次用户输入：
    // 不合并会切成一个几十毫秒的空窗口，那一轮既没有事件也没有用量。
    const merged: number[] = []
    for (const ts of points) {
      if (merged.length > 0 && ts - merged[merged.length - 1] < 3_000) continue
      merged.push(ts)
    }
    for (let index = 0; index < merged.length; index += 1) {
      spans.push({
        tool: 'codebuddy',
        sessionId: conversation.conversationId,
        start: merged[index],
        end: merged[index + 1] ?? conversation.mtimeMs
      })
    }
  }

  return spans
}

async function workbuddySpans(sessionIds: Set<string>): Promise<Span[]> {
  const root = join(homePath('.workbuddy'), 'projects')
  const files = await walkFiles(root, 4)
  const spans: Span[] = []
  let matched = 0
  for (const file of files) {
    if (!file.endsWith('.jsonl')) continue
    if (file.includes('/subagents/') || file.includes('\\subagents\\')) continue
    const stem = basename(file, '.jsonl')
    if (!sessionIds.has(stem)) continue
    matched += 1
    const lines = await readJsonl(file)
    spans.push(...extractWorkBuddySpans(lines, stem))
  }
  console.log(`[turns] workbuddy files=${files.length} matched=${matched} spans=${spans.length}`)
  return spans
}

async function dshSpans(): Promise<Span[]> {
  const root = join(homePath('.dsh'), 'sessions')
  const files = (await walkFiles(root, 4)).filter((file) => file.endsWith('.zstd'))
  const spans: Span[] = []
  for (const file of files) {
    let buffer: Buffer
    try {
      buffer = await fsp.readFile(file)
    } catch {
      continue
    }
    // 文件名固定是 session.v4.jsonl.zstd，真正的会话 id 在目录名 session-<uuid> 里
    const sessionId = basename(dirname(file))
    const session = parseDshSession(buffer, sessionId)
    if (!session || session.turns.length === 0) continue
    let open: number | null = null
    let lastEvent = 0
    for (const turn of session.turns) {
      lastEvent = Math.max(lastEvent, turn.time)
      if (turn.kind === 'start') open = turn.time
      else if (turn.kind === 'end' && open !== null) {
        spans.push({ tool: 'deepseek-harness', sessionId, start: open, end: turn.time })
        open = null
      }
    }
    if (open !== null) spans.push({ tool: 'deepseek-harness', sessionId, start: open, end: lastEvent || null })
  }
  return spans
}

export interface CodexRolloutScanResult {
  skipped: boolean
  userStarts: number[]
  taskStarts: number[]
  ends: number[]
}

/**
 * 流式扫描单个 Codex rollout 文件：
 * - 字符串预筛跳过 compacted / token_count / 大工具输出等非关键行，绝不把大对象塞进内存
 * - 识别到 guardian / subagent 的首条 session_meta 立刻中止扫描
 */
export async function scanCodexRolloutFile(
  file: string,
  maxLineBytes = DEFAULT_MAX_LINE_BYTES
): Promise<CodexRolloutScanResult> {
  let checkedMeta = false
  let skipped = false
  const userStarts: number[] = []
  const taskStarts: number[] = []
  const ends: number[] = []

  await forEachJsonlLine(
    file,
    (raw) => {
      const maybeMeta = !checkedMeta && raw.includes('"session_meta"')
      const maybeBoundary =
        raw.includes('"task_started"') ||
        raw.includes('"task_complete"') ||
        raw.includes('"turn_aborted"')
      const maybeUser = raw.includes('"response_item"') && raw.includes('"user"')
      if (!maybeMeta && !maybeBoundary && !maybeUser) return

      let line: Record<string, unknown>
      try {
        const parsed = JSON.parse(raw) as unknown
        if (!parsed || typeof parsed !== 'object') return
        line = parsed as Record<string, unknown>
      } catch {
        return
      }

      const lineType = str(line.type)
      const payload = line.payload
      if (!payload || typeof payload !== 'object') return
      const record = payload as Record<string, unknown>

      if (lineType === 'session_meta') {
        if (!checkedMeta) {
          checkedMeta = true
          const info = inspectCodexSessionMeta(record)
          if (info.isGuardian || info.isSubagent) {
            skipped = true
            return false
          }
        }
        return
      }

      const kind = str(record.type)
      if (
        lineType === 'event_msg' &&
        (kind === 'task_started' || kind === 'task_complete' || kind === 'turn_aborted')
      ) {
        const ts = tsOf(line.timestamp)
        if (ts) (kind === 'task_started' ? taskStarts : ends).push(ts)
        return
      }

      if (lineType !== 'response_item' || kind !== 'message') return
      if (str(record.role) !== 'user') return
      const blocks = Array.isArray(record.content) ? record.content : []
      const text = blocks
        .map((block) => (block && typeof block === 'object' ? str((block as Record<string, unknown>).text) : ''))
        .join('')
      if (isInjectedCodexUserText(text)) return
      const ts = tsOf(line.timestamp)
      if (ts) userStarts.push(ts)
      return
    },
    maxLineBytes
  )

  return { skipped, userStarts, taskStarts, ends }
}

async function codexSpans(sessionIds: Set<string>): Promise<Span[]> {
  const root = join(homePath('.codex'), 'sessions')
  const files = (await walkFiles(root, 5)).filter((file) => file.endsWith('.jsonl'))

  // 同一会话可能被切成多个 rollout 文件（压缩后续写 / 恢复）。
  // 必须按会话合并后再判轮次：否则某个分段里「只有 task_started、没有用户消息」，
  // 会被当成新的一轮，比软件里显示的多一轮。
  const bySession = new Map<string, { userStarts: number[]; taskStarts: number[]; ends: number[] }>()

  for (const file of files) {
    const match = /rollout-.*-([0-9a-f-]{36})\.jsonl$/.exec(basename(file))
    if (!match) continue
    const sessionId = match[1]
    if (!sessionIds.has(sessionId)) continue
    const scanned = await scanCodexRolloutFile(file)
    if (scanned.skipped) continue
    const bucket = bySession.get(sessionId) ?? { userStarts: [], taskStarts: [], ends: [] }
    bySession.set(sessionId, bucket)
    bucket.userStarts.push(...scanned.userStarts)
    bucket.taskStarts.push(...scanned.taskStarts)
    bucket.ends.push(...scanned.ends)
  }

  const spans: Span[] = []
  for (const [sessionId, bucket] of bySession) {
    // 用户消息是权威起点；只有整个会话都没有用户消息时才退回 task_started
    const starts = bucket.userStarts.length > 0 ? bucket.userStarts : bucket.taskStarts
    const merged: number[] = []
    for (const ts of [...starts].sort((a, b) => a - b)) {
      if (merged.length > 0 && ts - merged[merged.length - 1] < 3_000) continue
      merged.push(ts)
    }
    if (bucket.userStarts.length > 0) {
      const extra = merged.filter(
        (ts) => !bucket.userStarts.some((u) => Math.abs(u - ts) < 1000)
      )
      if (extra.length > 0) {
        console.log(
          `[turns] codex ${sessionId.slice(0, 8)} user=${bucket.userStarts.length} task=${bucket.taskStarts.length} extra=`,
          extra.map((ts) => new Date(ts).toTimeString().slice(0, 8))
        )
      }
    }
    const ends = [...bucket.ends].sort((a, b) => a - b)
    for (let index = 0; index < merged.length; index += 1) {
      const start = merged[index]
      const nextStart = merged[index + 1]
      // 这一轮的 task_complete 落在 [start, nextStart) 就用它收口，否则用下一条起点
      const complete = ends.find((ts) => ts >= start && (nextStart === undefined || ts < nextStart))
      spans.push({ tool: 'codex', sessionId, start, end: complete ?? nextStart ?? null })
    }
  }
  return spans
}

async function claudeSpans(sessionIds: Set<string>): Promise<Span[]> {
  const root = join(homePath('.claude'), 'projects')
  const files = (await walkFiles(root, 3)).filter((file) => file.endsWith('.jsonl'))
  const spans: Span[] = []
  for (const file of files) {
    const sessionId = basename(file, '.jsonl')
    if (!sessionIds.has(sessionId)) continue
    const starts: number[] = []
    let last = 0
    await forEachJsonlLine(file, (raw) => {
      if (!raw.includes('"timestamp"') && !raw.includes('"user"')) return
      let line: Record<string, unknown>
      try {
        const parsed = JSON.parse(raw) as unknown
        if (!parsed || typeof parsed !== 'object') return
        line = parsed as Record<string, unknown>
      } catch {
        return
      }
      const ts = tsOf(line.timestamp)
      if (ts) last = Math.max(last, ts)
      if (str(line.type) !== 'user' || !ts) return
      // 工具调用结果也是 role=user，必须排除 —— 否则一轮会被拆成十几次
      const message = line.message
      const content = message && typeof message === 'object'
        ? (message as Record<string, unknown>).content
        : undefined
      const isToolResult =
        Array.isArray(content) &&
        content.some((block) => block && typeof block === 'object' && str((block as Record<string, unknown>).type) === 'tool_result')
      if (isToolResult || line.isMeta === true) return
      starts.push(ts)
    })
    spans.push(...fromStarts(starts, last || null, 'claude-code', sessionId))
  }
  return spans
}

async function antigravitySpans(sessionIds: Set<string>): Promise<Span[]> {
  if (sessionIds.size === 0) return []
  const brainRoot = homePath('.gemini', 'antigravity', 'brain')
  const summaryDbPath = homePath('.gemini', 'antigravity', 'conversation_summaries.db')
  const parentById = new Map<string, string>()

  withReadonlyDb(summaryDbPath, (db) => {
    const hasTable = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'conversation_summaries'")
      .get() as { name: string } | undefined
    if (!hasTable) return null
    const rows = db
      .prepare("SELECT conversation_id, parent_conversation_id FROM conversation_summaries WHERE parent_conversation_id <> ''")
      .all() as Array<{ conversation_id: string; parent_conversation_id: string }>
    for (const row of rows) {
      if (row.conversation_id && row.parent_conversation_id) {
        parentById.set(row.conversation_id, row.parent_conversation_id)
      }
    }
    return null
  })

  const resolveRoot = (id: string): string => {
    let cur = id
    const seen = new Set<string>()
    for (let i = 0; i < 6; i += 1) {
      if (seen.has(cur)) break
      seen.add(cur)
      const parent = parentById.get(cur)
      if (!parent || parent === cur) break
      cur = parent
    }
    return cur
  }

  const files = (await walkFiles(brainRoot, 4)).filter((file) => file.endsWith('transcript.jsonl'))
  const linesBySession = new Map<string, Array<Record<string, unknown>>>()

  for (const file of files) {
    const rel = file.slice(brainRoot.length)
    const cid = extractConversationId(rel)
    if (!cid) continue
    const rootId = resolveRoot(cid)
    if (!sessionIds.has(rootId)) continue
    const lines = await readJsonl(file)
    if (lines.length === 0) continue
    const bucket = linesBySession.get(rootId) ?? []
    bucket.push(...lines)
    linesBySession.set(rootId, bucket)
  }

  const spans: Span[] = []
  for (const [sessionId, lines] of linesBySession) {
    spans.push(...extractAntigravitySpans(lines, sessionId))
  }
  return spans
}

interface TaskRow {
  id: string
  tool: string
  external_session_id: string
  turn_started_at: number | null
  turn_ended_at: number | null
  started_at: number
}

/** 重建全部轮次，返回写入行数 */
export async function rebuildTaskTurns(db: Database.Database): Promise<{ spans: number; rows: number }> {
  const tasks = db
    .prepare('SELECT id, tool, external_session_id, turn_started_at, turn_ended_at, started_at FROM tasks')
    .all() as TaskRow[]

  const idsByTool = new Map<string, Set<string>>()
  for (const task of tasks) {
    const set = idsByTool.get(task.tool) ?? new Set<string>()
    set.add(task.external_session_id)
    idsByTool.set(task.tool, set)
  }

  const spans: Span[] = []
  const cbCovered = new Set<string>()
  try {
    const cbJsonl = await codebuddyJsonlSpans()
    spans.push(...cbJsonl.spans)
    for (const id of cbJsonl.covered) cbCovered.add(id)
    console.log(`[turns] codebuddy-jsonl: ${cbJsonl.spans.length} spans`)
  } catch (error) {
    console.error('[turns] codebuddy-jsonl failed:', error)
  }

  const collectors: Array<() => Promise<Span[]>> = [
    () => codebuddyIdeSpans(cbCovered),
    () => dshSpans(),
    () => workbuddySpans(idsByTool.get('workbuddy') ?? new Set()),
    () => codexSpans(idsByTool.get('codex') ?? new Set()),
    () => claudeSpans(idsByTool.get('claude-code') ?? new Set()),
    () => antigravitySpans(idsByTool.get('antigravity') ?? new Set())
  ]
  const names = ['codebuddy-ide', 'deepseek-harness', 'workbuddy', 'codex', 'claude-code', 'antigravity']
  for (let index = 0; index < collectors.length; index += 1) {
    try {
      const value = await collectors[index]()
      spans.push(...value)
      console.log(`[turns] ${names[index]}: ${value.length} spans`)
    } catch (error) {
      console.error(`[turns] ${names[index]} failed:`, error)
    }
  }

  const spansByKey = new Map<string, Span[]>()
  for (const span of spans) {
    const key = `${span.tool}:${span.sessionId}`
    const list = spansByKey.get(key) ?? []
    list.push(span)
    spansByKey.set(key, list)
  }

  const tasksByKey = new Map<string, TaskRow[]>()
  for (const task of tasks) {
    const key = `${task.tool}:${task.external_session_id}`
    const list = tasksByKey.get(key) ?? []
    list.push(task)
    tasksByKey.set(key, list)
  }
  for (const list of tasksByKey.values()) list.sort((a, b) => a.started_at - b.started_at)

  const insert = db.prepare('INSERT INTO task_turns (task_id, started_at, ended_at) VALUES (?, ?, ?)')
  const touched = new Set<string>()
  /** 每个任务已写入的最新一轮边界，用来判断是否需要补「当前这一轮」 */
  const latestSpan = new Map<string, { start: number; end: number | null }>()
  let rows = 0
  db.transaction(() => {
    db.prepare('DELETE FROM task_turns').run()

    // 一个会话可能对应多条任务（Codex / Claude 每轮一个任务）：
    // 每段轮次归给「它开始时正在进行的那个任务」，避免同会话的所有轮次
    // 被重复挂到每一条任务上。
    for (const [key, sessionSpans] of spansByKey) {
      const sessionTasks = tasksByKey.get(key)
      if (!sessionTasks || sessionTasks.length === 0) continue
      // 同一会话里可能重复出现相同的起点（子代理副本），先按起点去重
      const uniqueByStart = new Map<number, Span>()
      for (const span of sessionSpans) if (!uniqueByStart.has(span.start)) uniqueByStart.set(span.start, span)
      for (const span of [...uniqueByStart.values()].sort((a, b) => a.start - b.start)) {
        let target = sessionTasks[0]
        for (const task of sessionTasks) {
          if (task.started_at <= span.start) target = task
          else break
        }
        insert.run(target.id, span.start, span.end ?? null)
        touched.add(target.id)
        latestSpan.set(target.id, { start: span.start, end: span.end ?? null })
        rows += 1
      }
    }

    // 源数据取不到（子代理、已清理的文件）：回落任务上保存的本轮边界
    for (const task of tasks) {
      if (touched.has(task.id)) continue
      insert.run(task.id, task.turn_started_at ?? task.started_at, task.turn_ended_at ?? null)
      rows += 1
    }
    // 源日志还没落盘的「当前这一轮」：只有当最后一轮已闭合且任务上的起点
    // 严格晚于最后一轮结束时间时才补一条，防止被旧子代理污染的 turn_started_at 再次入表。
    for (const task of tasks) {
      const latest = latestSpan.get(task.id)
      if (!latest) continue
      const currentStart = task.turn_started_at ?? task.started_at
      if (!shouldAppendCurrentTurn(latest, currentStart)) continue
      insert.run(task.id, currentStart, task.turn_ended_at ?? null)
      rows += 1
    }
  })()

  // 重建后把任务上的「本轮」也对齐到轮次表的最新一条：
  // 否则任务行里残留的旧起点（来自已废弃的 task_started 信号）会在启动时
  // 被「补当前轮」再插一行，凭空多出一轮。
  db.exec(`
UPDATE tasks
   SET turn_started_at = (SELECT MAX(tt.started_at) FROM task_turns tt WHERE tt.task_id = tasks.id),
       turn_ended_at   = (SELECT tt.ended_at FROM task_turns tt
                           WHERE tt.task_id = tasks.id
                           ORDER BY tt.started_at DESC LIMIT 1)
 WHERE EXISTS (SELECT 1 FROM task_turns tt WHERE tt.task_id = tasks.id)
`)

  return { spans: spans.length, rows }
}

/**
 * 判断任务行上的 turn_started_at 是否代表「源日志尚未落盘的新一轮」：
 * 只有当重建得到的最新一轮已闭合，且 currentStart 严格晚于其 start 与 end 时才补入。
 */
export function shouldAppendCurrentTurn(
  latest: { start: number; end: number | null },
  currentStart: number
): boolean {
  if (latest.end === null) return false
  return currentStart > latest.start && currentStart > latest.end
}
