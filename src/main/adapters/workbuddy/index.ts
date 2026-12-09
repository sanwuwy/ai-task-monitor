import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { AdapterCapabilities, ToolId } from '@shared/types'
import type { AdapterContext, DetectResult } from '../base'
import { BaseAdapter, emptyUsage } from '../base'
import { JsonlTailer, type LineContext } from '../../collectors/jsonl-tailer'
import { TOOL_PATHS, homePath } from '../../collectors/paths'
import { isInstalled } from '../../collectors/process-probe'
import { withReadonlyDb } from '../../collectors/sqlite-reader'
import {
  buildWorkBuddyDelta,
  parseWorkBuddyLine,
  projectFromCwd,
  sessionIdFromWorkBuddyPath,
  type WorkBuddyDbMeta
} from './parser'

interface WbSessionRow {
  id: string
  cwd: string | null
  title: string | null
  custom_title: string | null
  model: string | null
  is_background_automation: number | null
  last_activity_at: number | null
}

interface WbAutomationRow {
  automation_id: string
  running: number
  running_conversation_id: string | null
}

/**
 * WorkBuddy 适配器（兼容 5.12.x ACP/JSONL 与历史会话）。
 * - 主通道：~/.workbuddy/projects/<工作区 slug>/<会话>.jsonl（含 subagents 归并）
 * - 元数据与自动化通道：~/.workbuddy/workbuddy.db（只读 sessions 权威标题、automation_runtime_state 实时状态）
 */
export class WorkBuddyAdapter extends BaseAdapter {
  readonly id: ToolId = 'workbuddy'
  readonly displayName = 'WorkBuddy'
  readonly channel = 'jsonl' as const
  readonly capabilities: AdapterCapabilities = {
    tokens: true,
    liveStream: true,
    bridgeRequired: false
  }

  private tailer: JsonlTailer | null = null
  private dbTimer: NodeJS.Timeout | null = null
  private readonly titles = new Map<string, string>()
  private readonly dbMetaMap = new Map<string, WorkBuddyDbMeta>()
  private readonly pushedDbTitles = new Set<string>()
  private readonly runningAutomations = new Set<string>()
  private readonly ioBucket = new Map<string, number>()

  async detect(): Promise<DetectResult> {
    const projects = join(homePath('.workbuddy'), 'projects')
    if (existsSync(projects)) {
      return { installed: true, dataPath: projects }
    }
    const spec = TOOL_PATHS.workbuddy()
    return {
      installed: isInstalled('workbuddy', spec.primary),
      dataPath: existsSync(spec.primary) ? spec.primary : null,
      message: '未找到 ~/.workbuddy/projects，无法读取会话日志'
    }
  }

  protected async onStart(ctx: AdapterContext): Promise<void> {
    this.refreshWorkBuddyDb(ctx, false)

    const root = this.dataPath
    if (root && existsSync(join(homePath('.workbuddy'), 'projects'))) {
      this.tailer = new JsonlTailer({
        roots: [root],
        glob: '**/*.jsonl',
        depth: 3,
        debounceMs: ctx.settings().fileDebounceMs,
        backfillDays: Math.max(ctx.settings().backfillDays, 30),
        maxBytesPerRead: 8 * 1024 * 1024,
        cursors: ctx.cursors,
        onLine: (line, meta) => this.handleLine(line, meta),
        onError: (error) => this.fail(error)
      })
      await this.tailer.start()
    }

    // 把 30 天前保留下来的历史「会话 xxxxxxxx」任务也补齐权威标题
    this.syncDbTitles()

    this.dbTimer = setInterval(() => {
      this.refreshWorkBuddyDb(ctx, true)
    }, Math.max(5_000, ctx.settings().desktopPollMs))

    console.log('[adapter:workbuddy] started (jsonl + workbuddy.db)')
  }

  protected async onStop(): Promise<void> {
    await this.tailer?.stop()
    this.tailer = null
    if (this.dbTimer) clearInterval(this.dbTimer)
    this.dbTimer = null
  }

  private syncDbTitles(): void {
    for (const meta of this.dbMetaMap.values()) {
      if (!meta.title) continue
      const key = `${meta.id}:${meta.title}`
      if (this.pushedDbTitles.has(key)) continue
      this.pushedDbTitles.add(key)
      this.push({
        tool: this.id,
        externalSessionId: meta.id,
        keepSession: true,
        ts: meta.lastActivityAt ?? Date.now(),
        title: meta.title,
        workspace: meta.workspace,
        project: meta.project,
        authoritativeTitle: true,
        tokensSource: 'unavailable',
        skipEventLog: true,
        dedupeKey: `wb:dbtitle:${key}`,
        ...emptyUsage()
      })
    }
  }

  /** 只读 ~/.workbuddy/workbuddy.db：提取权威标题并同步后台定时任务运行态 */
  private refreshWorkBuddyDb(ctx: AdapterContext, emitLiveUpdates: boolean): void {
    if (ctx.isPaused()) return
    const dbPath = join(homePath('.workbuddy'), 'workbuddy.db')
    if (!existsSync(dbPath)) return

    withReadonlyDb(dbPath, (db) => {
      const hasSessions = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sessions'")
        .get() as { name: string } | undefined
      if (!hasSessions) return null

      const rows = db
        .prepare(
          `SELECT id, cwd, title, custom_title, model, is_background_automation, last_activity_at
             FROM sessions
            WHERE deleted_at IS NULL`
        )
        .all() as WbSessionRow[]

      for (const row of rows) {
        if (!row.id) continue
        const resolvedTitle = row.custom_title?.trim() || row.title?.trim() || undefined
        const workspace = row.cwd?.trim() || undefined
        const meta: WorkBuddyDbMeta = {
          id: row.id,
          title: resolvedTitle,
          workspace,
          project: projectFromCwd(workspace),
          model: row.model?.trim() || undefined,
          isAutomation: row.is_background_automation === 1,
          lastActivityAt: typeof row.last_activity_at === 'number' ? row.last_activity_at : undefined
        }
        const prev = this.dbMetaMap.get(row.id)
        this.dbMetaMap.set(row.id, meta)

        if (emitLiveUpdates && resolvedTitle && prev?.title !== resolvedTitle) {
          const key = `${row.id}:${resolvedTitle}`
          if (!this.pushedDbTitles.has(key)) {
            this.pushedDbTitles.add(key)
            this.push({
              tool: this.id,
              externalSessionId: row.id,
              keepSession: true,
              ts: meta.lastActivityAt ?? Date.now(),
              title: resolvedTitle,
              workspace,
              project: meta.project,
              authoritativeTitle: true,
              tokensSource: 'unavailable',
              skipEventLog: true,
              dedupeKey: `wb:dbtitle:${key}`,
              ...emptyUsage()
            })
          }
        }
      }

      if (!emitLiveUpdates) return null
      const hasAuto = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'automation_runtime_state'"
        )
        .get() as { name: string } | undefined
      if (!hasAuto) return null

      const autoRows = db
        .prepare(
          'SELECT automation_id, running, running_conversation_id FROM automation_runtime_state'
        )
        .all() as WbAutomationRow[]

      const now = Date.now()
      const activeConvIds = new Set<string>()
      for (const auto of autoRows) {
        if (auto.running !== 1 || !auto.running_conversation_id) continue
        const convId = auto.running_conversation_id
        activeConvIds.add(convId)
        this.runningAutomations.add(convId)
        const meta = this.dbMetaMap.get(convId)
        this.emitState({
          tool: this.id,
          sessionId: convId,
          phase: 'active',
          ts: now,
          source: 'heartbeat',
          title: meta?.title,
          workspace: meta?.workspace,
          project: meta?.project,
          keepSession: true
        })
      }

      for (const convId of Array.from(this.runningAutomations)) {
        if (activeConvIds.has(convId)) continue
        this.runningAutomations.delete(convId)
        const meta = this.dbMetaMap.get(convId)
        this.emitState({
          tool: this.id,
          sessionId: convId,
          phase: 'end',
          ts: now,
          source: 'heartbeat',
          title: meta?.title,
          workspace: meta?.workspace,
          project: meta?.project,
          keepSession: true
        })
      }

      return null
    })
  }

  private handleLine(line: string, meta: LineContext): void {
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(line) as Record<string, unknown>
    } catch {
      return
    }

    const parsed = parseWorkBuddyLine(obj)
    if (!parsed) return

    const sessionId = sessionIdFromWorkBuddyPath(meta.relPath, parsed.sessionId)
    if (!sessionId) return

    if (parsed.kind === 'title') {
      if (this.titles.get(sessionId) === parsed.title) return
      this.titles.set(sessionId, parsed.title)
    }

    const dbMeta = this.dbMetaMap.get(sessionId)
    this.markIo(sessionId, meta, parsed.cwd ?? dbMeta?.workspace, dbMeta)

    const delta = buildWorkBuddyDelta(parsed, {
      sessionId,
      aiTitle: this.titles.get(sessionId),
      dbMeta
    })
    this.push(delta)

    if (parsed.kind === 'turn_end' && Date.now() - meta.mtimeMs <= 180_000) {
      this.emitState({
        tool: this.id,
        sessionId,
        phase: 'end',
        ts: parsed.ts,
        source: 'io',
        title: dbMeta?.title ?? this.titles.get(sessionId),
        workspace: parsed.cwd ?? dbMeta?.workspace,
        project: projectFromCwd(parsed.cwd ?? dbMeta?.workspace),
        keepSession: true
      })
    }
  }

  private markIo(
    sessionId: string,
    meta: LineContext,
    cwd: string | undefined,
    dbMeta: WorkBuddyDbMeta | undefined
  ): void {
    if (Date.now() - meta.mtimeMs > 180_000) return
    const bucket = Math.floor(Date.now() / 30_000)
    if (this.ioBucket.get(sessionId) === bucket) return
    this.ioBucket.set(sessionId, bucket)
    this.emitState({
      tool: this.id,
      sessionId,
      phase: 'active',
      ts: Date.now(),
      source: 'io',
      title: dbMeta?.title ?? this.titles.get(sessionId),
      workspace: cwd ?? dbMeta?.workspace,
      project: projectFromCwd(cwd ?? dbMeta?.workspace),
      keepSession: true
    })
  }
}
