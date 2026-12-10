import { existsSync } from 'node:fs'
import type { AdapterCapabilities, ToolId } from '@shared/types'
import type { AdapterContext } from '../base'
import { BaseAdapter, emptyUsage, type DetectResult } from '../base'
import { JsonlTailer, type LineContext } from '../../collectors/jsonl-tailer'
import { TOOL_PATHS, firstExisting, homePath } from '../../collectors/paths'
import { isInstalled } from '../../collectors/process-probe'
import { withReadonlyDb } from '../../collectors/sqlite-reader'
import {
  buildAntigravityDeltas,
  extractConversationId,
  parseIsoTs,
  parseTranscriptObject,
  parseWorkspaceUris,
  type AntigravityMeta
} from './parser'

interface SummaryDbRow {
  conversation_id: string
  title: string
  workspace_uris: string
  status: string
  parent_conversation_id: string
  killed: number
  last_modified_time: string
}

/**
 * Antigravity 适配器。
 * 数据源：
 *  - ~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl（每步模型与原生 token、USER_INPUT 轮次起点）
 *  - ~/.gemini/antigravity/conversation_summaries.db（只读 SQLite：标题、工作区 URI、CASCADE_RUN_STATUS_* 状态与父子关系）
 */
export class AntigravityAdapter extends BaseAdapter {
  readonly id: ToolId = 'antigravity'
  readonly displayName = 'Antigravity'
  readonly channel = 'jsonl' as const
  readonly capabilities: AdapterCapabilities = {
    tokens: true,
    liveStream: true,
    bridgeRequired: false
  }

  private tailer: JsonlTailer | null = null
  private pollTimer: NodeJS.Timeout | null = null
  private readonly metaMap = new Map<string, AntigravityMeta>()
  private readonly lastStatus = new Map<string, string>()
  private readonly seenConversations = new Set<string>()
  private readonly ioBucket = new Map<string, number>()

  async detect(): Promise<DetectResult> {
    const spec = TOOL_PATHS.antigravity()
    const path = firstExisting([spec.primary, ...spec.alternates])
    const hasBrain = existsSync(spec.primary)
    return {
      installed: isInstalled('antigravity', path),
      dataPath: path,
      message: hasBrain
        ? undefined
        : path
          ? '未发现 ~/.gemini/antigravity/brain 会话日志'
          : '未找到 ~/.gemini/antigravity'
    }
  }

  protected async onStart(ctx: AdapterContext): Promise<void> {
    const brainPath = TOOL_PATHS.antigravity().primary
    const brainRoot = existsSync(brainPath) ? brainPath : this.dataPath
    if (!brainRoot) return

    // 先加载元数据，确保 JsonlTailer 首轮回填时就能带出权威标题与工作区
    this.refreshSummaries(ctx, false)

    this.tailer = new JsonlTailer({
      roots: [brainRoot],
      glob: '**/.system_generated/logs/transcript.jsonl',
      depth: 4,
      debounceMs: ctx.settings().fileDebounceMs,
      backfillDays: ctx.settings().backfillDays,
      maxBytesPerRead: 4 * 1024 * 1024,
      cursors: ctx.cursors,
      onLine: (line, meta) => this.handleLine(line, meta),
      onError: (error) => this.fail(error)
    })
    await this.tailer.start()

    const interval = Math.max(5_000, ctx.settings().desktopPollMs)
    this.pollTimer = setInterval(() => {
      this.refreshSummaries(ctx, true)
    }, interval)
    console.log('[adapter:antigravity] started')
  }

  protected async onStop(): Promise<void> {
    await this.tailer?.stop()
    this.tailer = null
    if (this.pollTimer) clearInterval(this.pollTimer)
    this.pollTimer = null
  }

  private handleLine(line: string, meta: LineContext): void {
    const conversationId = extractConversationId(meta.relPath)
    if (!conversationId) return

    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(line) as Record<string, unknown>
    } catch {
      return
    }

    const rootSessionId = this.resolveRootSession(conversationId)
    this.seenConversations.add(rootSessionId)

    const parsed = parseTranscriptObject(obj)
    if (!parsed) {
      this.markIo(rootSessionId, meta)
      return
    }

    const isMainFinalReply =
      parsed.kind === 'planner_usage' && parsed.isTurnComplete && conversationId === rootSessionId
    if (!isMainFinalReply) {
      this.markIo(rootSessionId, meta)
    }

    const convMeta = this.metaMap.get(rootSessionId) ?? this.metaMap.get(conversationId)
    const deltas = buildAntigravityDeltas(parsed, {
      conversationId,
      rootSessionId,
      relPath: meta.relPath,
      offset: meta.offset,
      meta: convMeta
    })
    for (const delta of deltas) {
      this.push(delta)
    }
  }

  private markIo(sessionId: string, meta: LineContext): void {
    if (Date.now() - meta.mtimeMs > 180_000) return
    const convMeta = this.metaMap.get(sessionId)
    if (!shouldEmitAntigravityIo(convMeta, meta.mtimeMs)) return
    const bucket = Math.floor(Date.now() / 30_000)
    if (this.ioBucket.get(sessionId) === bucket) return
    this.ioBucket.set(sessionId, bucket)
    this.emitState({
      tool: this.id,
      sessionId,
      phase: 'active',
      ts: Date.now(),
      source: 'io',
      title: convMeta?.title,
      workspace: convMeta?.workspace,
      project: convMeta?.project,
      keepSession: true
    })
  }

  private resolveRootSession(conversationId: string): string {
    let cur = conversationId
    const visited = new Set<string>()
    for (let depth = 0; depth < 6; depth += 1) {
      if (visited.has(cur)) break
      visited.add(cur)
      const parent = this.metaMap.get(cur)?.parentConversationId
      if (!parent || parent === cur) break
      cur = parent
    }
    return cur
  }

  private refreshSummaries(ctx: AdapterContext, emitLiveUpdates: boolean): void {
    if (ctx.isPaused()) return
    const summaryDbPath = homePath('.gemini', 'antigravity', 'conversation_summaries.db')
    if (!existsSync(summaryDbPath)) return

    withReadonlyDb(summaryDbPath, (db) => {
      const hasTable = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'conversation_summaries'")
        .get() as { name: string } | undefined
      if (!hasTable) return null

      const rows = db
        .prepare(
          `SELECT conversation_id, title, workspace_uris, status, parent_conversation_id, killed, last_modified_time
             FROM conversation_summaries`
        )
        .all() as SummaryDbRow[]

      const now = Date.now()
      for (const row of rows) {
        if (!row.conversation_id) continue
        const prev = this.metaMap.get(row.conversation_id)
        const { workspace, project } = parseWorkspaceUris(row.workspace_uris)
        const nextTitle = row.title?.trim() || undefined
        const nextMeta: AntigravityMeta = {
          conversationId: row.conversation_id,
          title: nextTitle,
          workspace,
          project,
          status: row.status || undefined,
          parentConversationId: row.parent_conversation_id?.trim() || undefined,
          killed: Boolean(row.killed),
          lastModifiedAt: parseIsoTs(row.last_modified_time) ?? undefined
        }
        this.metaMap.set(row.conversation_id, nextMeta)

        const rootId = this.resolveRootSession(row.conversation_id)
        const prevStatus = this.lastStatus.get(row.conversation_id)
        this.lastStatus.set(row.conversation_id, row.status)

        if (!emitLiveUpdates || !this.seenConversations.has(rootId)) continue

        if (nextTitle && prev?.title !== nextTitle && rootId === row.conversation_id) {
          this.push({
            tool: this.id,
            externalSessionId: rootId,
            ts: now,
            title: nextTitle,
            workspace,
            project,
            authoritativeTitle: true,
            keepSession: true,
            tokensSource: 'unavailable',
            skipEventLog: true,
            dedupeKey: `title:${rootId}:${nextTitle}`,
            ...emptyUsage()
          })
        }

        const isRunning = row.status === 'CASCADE_RUN_STATUS_RUNNING' && !row.killed
        const wasRunning = prevStatus === 'CASCADE_RUN_STATUS_RUNNING'
        if (isRunning) {
          this.emitState({
            tool: this.id,
            sessionId: rootId,
            phase: 'active',
            ts: now,
            source: 'heartbeat',
            title: nextTitle,
            workspace,
            project,
            keepSession: true
          })
        } else if (wasRunning) {
          this.emitState({
            tool: this.id,
            sessionId: rootId,
            phase: 'end',
            ts: now,
            source: 'heartbeat',
            title: nextTitle,
            workspace,
            project,
            keepSession: true
          })
        }
      }
      return null
    })
  }
}

/**
 * 判断 Antigravity transcript 的写入是否允许触发 io(active) 信号：
 * 当摘要库已明确标注为非 RUNNING（如 IDLE / ERROR / killed）且文件没有明显晚于摘要时间的新写入时，
 * 不再因 mtime 在 3 分钟内就把已完成任务拉回运行中。
 */
export function shouldEmitAntigravityIo(
  meta: AntigravityMeta | undefined,
  fileMtimeMs: number
): boolean {
  if (!meta) return true
  if (meta.killed) return false
  if (meta.status && meta.status !== 'CASCADE_RUN_STATUS_RUNNING') {
    return meta.lastModifiedAt !== undefined && fileMtimeMs > meta.lastModifiedAt + 2_000
  }
  return true
}
