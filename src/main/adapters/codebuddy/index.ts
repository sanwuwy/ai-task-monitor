import { existsSync, promises as fsp } from 'node:fs'
import { basename, join } from 'node:path'
import type { AdapterCapabilities, ToolId } from '@shared/types'
import type { AdapterContext } from '../base'
import { BaseAdapter, emptyUsage, type DetectResult } from '../base'
import { JsonlTailer, type LineContext } from '../../collectors/jsonl-tailer'
import { TOOL_PATHS, appSupportDir, firstExisting, homePath } from '../../collectors/paths'
import { isInstalled } from '../../collectors/process-probe'
import { withReadonlyDb } from '../../collectors/sqlite-reader'
import {
  listCbIdeConversations,
  listCbIdeWorkspaceModels,
  readCbIdeModels,
  readCbIdeProjects,
  readCbIdeSessionSnapshot,
  readCbIdeTitles,
  readCbIdeWorkspaceModels
} from '../../collectors/codebuddy-ide'
import {
  buildCodeBuddyDelta,
  extractCodeBuddySessionId,
  isIgnoredCodeBuddyJsonl,
  parseCodeBuddyLine,
  projectFromCwd,
  type CodeBuddyDbMeta
} from './parser'

interface CbDbRow {
  id: string
  title: string
  custom_title: string | null
  workspace: string
  workspace_display_name: string | null
  status: string
  runtime_provider: string | null
  runtime_session_id: string | null
  last_message_at: number
}

/**
 * CodeBuddy 适配器（兼容 5.0 cbc/ACP 与 4.x IDE 插件双通道）。
 * - 5.0 主通道：~/.codebuddy/projects/<slug>/<sessionId>.jsonl + ~/.codebuddy/codebuddy.db
 * - 4.x 兼容通道：CodeBuddyExtension/Data/.../history/<ws>/<convId>/index.json（仅对尚未迁入 5.0 JSONL 的会话生效）
 */
export class CodeBuddyAdapter extends BaseAdapter {
  readonly id: ToolId = 'codebuddy'
  readonly displayName = 'CodeBuddy'
  readonly channel = 'jsonl' as const
  readonly capabilities: AdapterCapabilities = {
    tokens: true,
    liveStream: true,
    bridgeRequired: false
  }

  private tailer: JsonlTailer | null = null
  private activityTimer: NodeJS.Timeout | null = null
  private ideTimer: NodeJS.Timeout | null = null
  private dbTimer: NodeJS.Timeout | null = null
  private readonly ideMtime = new Map<string, number>()
  private ideProjects = new Map<string, string>()
  private ideProjectsAt = 0
  private ideModels = new Map<string, string>()
  private ideModelsAt = 0
  private readonly ideModelPushed = new Set<string>()
  private readonly ideTitlePushed = new Map<string, string>()
  private readonly ideRunningSessions = new Set<string>()
  private readonly ideFingerprints = new Set<string>()
  private activeSessions = new Set<string>()
  private readonly models = new Map<string, string>()
  private readonly aiTitles = new Map<string, string>()
  private readonly dbMetaMap = new Map<string, CodeBuddyDbMeta>()
  private readonly lastDbStatus = new Map<string, string>()
  private readonly seenJsonlSessions = new Set<string>()
  private readonly jsonlSessions = new Set<string>()
  private jsonlScanAt = 0
  private readonly ioBucket = new Map<string, number>()

  async detect(): Promise<DetectResult> {
    const spec = TOOL_PATHS.codebuddy()
    const path = firstExisting([spec.primary, ...spec.alternates])
    return {
      installed: isInstalled('codebuddy', path),
      dataPath: path,
      message: path ? undefined : '未找到 ~/.codebuddy/projects'
    }
  }

  protected async onStart(ctx: AdapterContext): Promise<void> {
    const root = this.dataPath
    await this.refreshJsonlSessions()
    this.refreshCodeBuddyDb(ctx, false)

    if (root) {
      this.tailer = new JsonlTailer({
        roots: [root],
        glob: '**/*.jsonl',
        depth: 3,
        debounceMs: ctx.settings().fileDebounceMs,
        backfillDays: Math.max(ctx.settings().backfillDays, 30),
        maxBytesPerRead: 4 * 1024 * 1024,
        cursors: ctx.cursors,
        onLine: (line, meta) => this.handleLine(line, meta),
        onError: (error) => this.fail(error)
      })
      await this.tailer.start()
    }

    const poll = (): void => {
      void this.pollActivity().catch((error) => this.fail(error, '读取会话活动失败'))
    }
    poll()
    this.activityTimer = setInterval(poll, Math.max(3000, ctx.settings().processProbeMs))

    const scanIde = (): void => {
      void this.scanIde(ctx).catch((error) => this.fail(error, '读取 IDE 会话索引失败'))
    }
    scanIde()
    this.ideTimer = setInterval(scanIde, Math.max(5_000, ctx.settings().desktopPollMs))

    this.dbTimer = setInterval(() => {
      this.refreshCodeBuddyDb(ctx, true)
    }, Math.max(5_000, ctx.settings().desktopPollMs))

    console.log('[adapter:codebuddy] started (5.0 jsonl + codebuddy.db + ide-compat)')
  }

  protected async onStop(): Promise<void> {
    await this.tailer?.stop()
    this.tailer = null
    if (this.activityTimer) clearInterval(this.activityTimer)
    this.activityTimer = null
    if (this.ideTimer) clearInterval(this.ideTimer)
    this.ideTimer = null
    if (this.dbTimer) clearInterval(this.dbTimer)
    this.dbTimer = null
  }

  /** 预扫描 ~/.codebuddy/projects 下已有的非空 5.0 会话，供旧 IDE 通道互斥跳过 */
  private async refreshJsonlSessions(): Promise<void> {
    const now = Date.now()
    if (now - this.jsonlScanAt < 30_000) return
    this.jsonlScanAt = now
    const root = join(homePath('.codebuddy'), 'projects')
    await collectNonEmptyJsonlSessions(root, 3, this.jsonlSessions)
  }

  /** 只读 ~/.codebuddy/codebuddy.db，同步权威会话标题、项目与运行状态 */
  private refreshCodeBuddyDb(ctx: AdapterContext, emitLiveUpdates: boolean): void {
    if (ctx.isPaused()) return
    const dbPath = join(homePath('.codebuddy'), 'codebuddy.db')
    if (!existsSync(dbPath)) return

    withReadonlyDb(dbPath, (db) => {
      const hasTable = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'conversations'")
        .get() as { name: string } | undefined
      if (!hasTable) return null

      const rows = db
        .prepare(
          `SELECT id, title, custom_title, workspace, workspace_display_name, status,
                  runtime_provider, runtime_session_id, last_message_at
             FROM conversations
            WHERE deleted_at IS NULL`
        )
        .all() as CbDbRow[]

      const now = Date.now()
      for (const row of rows) {
        if (!row.id) continue
        const resolvedTitle = row.custom_title?.trim() || row.title?.trim() || undefined
        const workspace = row.workspace?.trim() || undefined
        const project = row.workspace_display_name?.trim() || projectFromCwd(workspace)
        const sessionId = row.runtime_session_id?.trim() || row.id
        const prev = this.dbMetaMap.get(row.id)
        const meta: CodeBuddyDbMeta = {
          id: row.id,
          title: resolvedTitle,
          workspace,
          project,
          status: row.status,
          runtimeProvider: row.runtime_provider ?? undefined,
          runtimeSessionId: sessionId,
          lastMessageAt: row.last_message_at
        }
        this.dbMetaMap.set(row.id, meta)
        if (sessionId !== row.id) this.dbMetaMap.set(sessionId, meta)

        const prevStatus = this.lastDbStatus.get(sessionId)
        this.lastDbStatus.set(sessionId, row.status)
        if (!emitLiveUpdates || !this.seenJsonlSessions.has(sessionId)) continue

        if (resolvedTitle && prev?.title !== resolvedTitle && !this.aiTitles.has(sessionId)) {
          this.push({
            tool: this.id,
            externalSessionId: sessionId,
            ts: now,
            title: resolvedTitle,
            workspace,
            project,
            authoritativeTitle: true,
            keepSession: true,
            tokensSource: 'unavailable',
            skipEventLog: true,
            dedupeKey: `cb:dbtitle:${sessionId}:${resolvedTitle}`,
            ...emptyUsage()
          })
        }

        const isRunning = /running|streaming|inprogress/i.test(row.status)
        const wasRunning = Boolean(prevStatus && /running|streaming|inprogress/i.test(prevStatus))
        if (isRunning) {
          this.emitState({
            tool: this.id,
            sessionId,
            phase: 'active',
            ts: now,
            source: 'heartbeat',
            title: resolvedTitle,
            workspace,
            project,
            keepSession: true
          })
        } else if (wasRunning) {
          this.emitState({
            tool: this.id,
            sessionId,
            phase: 'end',
            ts: now,
            source: 'heartbeat',
            title: resolvedTitle,
            workspace,
            project,
            keepSession: true
          })
        }
      }
      return null
    })
  }

  private async scanIde(ctx: AdapterContext): Promise<void> {
    if (ctx.isPaused()) return
    await this.refreshJsonlSessions()

    const dataRoot = join(appSupportDir(), 'CodeBuddyExtension', 'Data')
    const conversations = await listCbIdeConversations(dataRoot)

    if (Date.now() - this.ideProjectsAt > 300_000) {
      this.ideProjects = await readCbIdeProjects(
        join(
          appSupportDir(),
          'CodeBuddy CN',
          'User',
          'globalStorage',
          'tencent-cloud.coding-copilot',
          'genie-history'
        )
      )
      this.ideProjectsAt = Date.now()
    }

    if (Date.now() - this.ideModelsAt > 60_000) {
      const fromQueue = await readCbIdeModels(
        join(
          appSupportDir(),
          'CodeBuddy CN',
          'User',
          'globalStorage',
          'tencent-cloud.coding-copilot',
          'message-queue'
        )
      )
      const fromWorkspace = await listCbIdeWorkspaceModels(dataRoot)
      for (const [id, model] of fromWorkspace) {
        if (!fromQueue.has(id)) fromQueue.set(id, model)
      }
      this.ideModels = fromQueue
      this.ideModelsAt = Date.now()
    }

    if (conversations.length === 0) return

    const titlesByWs = new Map<string, Map<string, string>>()
    const modelsByWs = new Map<string, Map<string, string>>()
    for (const conversation of conversations) {
      if (this.jsonlSessions.has(conversation.conversationId)) continue
      let models = modelsByWs.get(conversation.workspaceIndex)
      if (!models) {
        models = await readCbIdeWorkspaceModels(conversation.workspaceIndex)
        modelsByWs.set(conversation.workspaceIndex, models)
      }
      for (const [convId, model] of models) {
        if (!this.ideModels.has(convId)) this.ideModels.set(convId, model)
      }
    }

    for (const conversation of conversations) {
      // 互斥去重：5.0 已有原生或转换后的 JSONL 时，以 5.0 JSONL 为单一真值，跳过旧 IDE 索引
      if (this.jsonlSessions.has(conversation.conversationId)) continue

      let titles = titlesByWs.get(conversation.workspaceIndex)
      if (!titles) {
        titles = await readCbIdeTitles(conversation.workspaceIndex)
        titlesByWs.set(conversation.workspaceIndex, titles)
      }

      const title = titles.get(conversation.conversationId)
      const project = this.ideProjects.get(conversation.conversationId)
      const model = this.ideModels.get(conversation.conversationId)

      // 标题可能在会话创建后数秒才写入工作区 index.json，一旦出现或变更即补同步
      if (title && this.ideTitlePushed.get(conversation.conversationId) !== title) {
        this.ideTitlePushed.set(conversation.conversationId, title)
        this.push({
          tool: this.id,
          externalSessionId: conversation.conversationId,
          ts: conversation.mtimeMs,
          title,
          project,
          model,
          authoritativeTitle: true,
          keepSession: true,
          tokensSource: 'unavailable',
          skipEventLog: true,
          dedupeKey: `cbide:title:${conversation.conversationId}:${title}`,
          ...emptyUsage()
        })
      }

      if (model && !this.ideModelPushed.has(`${conversation.conversationId}:${model}`)) {
        this.ideModelPushed.add(`${conversation.conversationId}:${model}`)
        this.push({
          tool: this.id,
          externalSessionId: conversation.conversationId,
          ts: conversation.mtimeMs,
          title,
          project,
          model,
          authoritativeTitle: true,
          keepSession: true,
          tokensSource: 'unavailable',
          skipEventLog: true,
          dedupeKey: `cbide:model:${conversation.conversationId}:${model}`,
          ...emptyUsage()
        })
      }

      const wasRunning = this.ideRunningSessions.has(conversation.conversationId)
      if (this.ideMtime.get(conversation.filePath) === conversation.mtimeMs && !wasRunning) continue
      this.ideMtime.set(conversation.filePath, conversation.mtimeMs)

      const snapshot = await readCbIdeSessionSnapshot(conversation)
      const requests = snapshot.requests
      const freshWindow = Math.max(ctx.settings().idleThresholdMs, 120_000)
      const isActive = snapshot.active && Date.now() - conversation.mtimeMs < freshWindow

      if (requests.length === 0) {
        if (!snapshot.terminal) {
          const fresh = Date.now() - conversation.mtimeMs < 10 * 60_000
          const key = `cbide:new:${conversation.conversationId}`
          if (fresh && !this.ideModelPushed.has(key)) {
            this.ideModelPushed.add(key)
            this.push({
              tool: this.id,
              externalSessionId: conversation.conversationId,
              ts: conversation.mtimeMs,
              title,
              project,
              model,
              authoritativeTitle: Boolean(title),
              keepSession: true,
              forceActive: isActive,
              tokensSource: 'unavailable',
              skipEventLog: true,
              allowCreate: true,
              dedupeKey: key,
              ...emptyUsage()
            })
          }
        } else {
          const endKey = snapshot.latestRequestId ?? Math.round(conversation.mtimeMs)
          this.push({
            tool: this.id,
            externalSessionId: conversation.conversationId,
            ts: conversation.mtimeMs,
            title,
            project,
            authoritativeTitle: Boolean(title),
            tokensSource: 'unavailable',
            skipEventLog: true,
            endSignal: true,
            keepSession: true,
            dedupeKey: `cbide:end:${conversation.conversationId}:${endKey}`,
            ...emptyUsage()
          })
        }
      } else {
        const last = requests[requests.length - 1]
        if (!last.endTs || last.endTs < last.ts) last.endTs = conversation.mtimeMs
        const cursorKey = `cbide:${conversation.filePath}`
        const cursor = ctx.cursors.get(cursorKey)
        const maxRequestTs = requests[requests.length - 1].ts
        let since = cursor?.offset ?? 0
        if (since > maxRequestTs) since = 0

        for (const request of requests) {
          if (request.ts <= since) continue
          if (this.ideFingerprints.has(request.fingerprint)) continue
          this.ideFingerprints.add(request.fingerprint)
          this.push({
            tool: this.id,
            externalSessionId: conversation.conversationId,
            ts: request.ts,
            title,
            project,
            model,
            authoritativeTitle: Boolean(title),
            inputTokens: request.usage.input,
            outputTokens: request.usage.output,
            cacheReadTokens: request.usage.cacheRead,
            cacheWriteTokens: request.usage.cacheWrite,
            reasoningTokens: 0,
            tokensSource: 'native',
            keepSession: true,
            turnStart: true,
            dedupeKey: `cbide:${request.fingerprint}`
          })
        }

        if (snapshot.terminal) {
          const tailNoUsage = Boolean(snapshot.latestRequestId && snapshot.latestRequestId !== last.requestId)
          const endTs = tailNoUsage ? Math.max(conversation.mtimeMs, last.endTs) : last.endTs
          const endKey = tailNoUsage ? snapshot.latestRequestId! : last.requestId
          if (endTs >= last.ts) {
            this.push({
              tool: this.id,
              externalSessionId: conversation.conversationId,
              ts: endTs,
              title,
              project,
              authoritativeTitle: Boolean(title),
              tokensSource: 'unavailable',
              skipEventLog: true,
              turnEnd: true,
              endSignal: true,
              keepSession: true,
              dedupeKey: `cbide:end:${conversation.conversationId}:${endKey}`,
              ...emptyUsage()
            })
          }
        }

        if (this.ideFingerprints.size > 200_000) this.ideFingerprints.clear()
        ctx.cursors.set(cursorKey, Math.max(requests[requests.length - 1].ts, since), null, conversation.mtimeMs)
      }

      if (isActive) {
        this.ideRunningSessions.add(conversation.conversationId)
        this.emitState({
          tool: this.id,
          sessionId: conversation.conversationId,
          phase: 'active',
          ts: Date.now(),
          source: 'io',
          title,
          project,
          model,
          keepSession: true
        })
      } else if (wasRunning && snapshot.terminal) {
        this.ideRunningSessions.delete(conversation.conversationId)
        this.emitState({
          tool: this.id,
          sessionId: conversation.conversationId,
          phase: 'end',
          ts: conversation.mtimeMs,
          source: 'io',
          title,
          project,
          model,
          keepSession: true
        })
      } else if (wasRunning) {
        this.ideRunningSessions.delete(conversation.conversationId)
      }
    }
  }

  /** 兼容旧版 4.x edit-sessions；5.0 中该目录为空时零开销退出 */
  private async pollActivity(): Promise<void> {
    if (!this.ctx || this.ctx.isPaused()) return
    const dir = join(
      appSupportDir(),
      'CodeBuddy CN',
      'User',
      'globalStorage',
      'tencent-cloud.coding-copilot',
      'edit-sessions'
    )

    let names: string[]
    try {
      names = await fsp.readdir(dir)
    } catch {
      return
    }

    const now = Date.now()
    const freshMs = Math.max(this.settings().idleThresholdMs, 120_000)
    const alive = new Set<string>()

    for (const name of names) {
      if (!name.endsWith('.json')) continue
      let raw: string
      try {
        raw = await fsp.readFile(join(dir, name), 'utf8')
      } catch {
        continue
      }
      let parsed: Record<string, unknown>
      try {
        parsed = JSON.parse(raw) as Record<string, unknown>
      } catch {
        continue
      }
      const updatedAt = typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0
      const conversationId =
        typeof parsed.conversationId === 'string' ? parsed.conversationId : name.replace(/\.json$/, '')
      if (!updatedAt || now - updatedAt > freshMs) continue

      alive.add(conversationId)
      this.emitState({
        tool: this.id,
        sessionId: conversationId,
        phase: 'active',
        ts: updatedAt,
        source: 'io',
        keepSession: true,
        title: 'CodeBuddy 会话',
        project: 'CodeBuddy',
        startedAtHint: typeof parsed.createdAt === 'number' ? parsed.createdAt : undefined
      })
    }

    for (const id of this.activeSessions) {
      if (alive.has(id)) continue
      this.emitState({
        tool: this.id,
        sessionId: id,
        phase: 'end',
        ts: now,
        source: 'io'
      })
    }
    this.activeSessions = alive
  }

  private handleLine(line: string, meta: LineContext): void {
    if (isIgnoredCodeBuddyJsonl(meta.relPath)) return
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(line) as Record<string, unknown>
    } catch {
      return
    }

    const parsed = parseCodeBuddyLine(obj)
    if (!parsed) return

    const sessionId = extractCodeBuddySessionId(meta.relPath, parsed.sessionId)
    this.jsonlSessions.add(sessionId)
    this.seenJsonlSessions.add(sessionId)

    if (parsed.kind === 'title') {
      if (this.aiTitles.get(sessionId) === parsed.title) return
      this.aiTitles.set(sessionId, parsed.title)
    }
    if ((parsed.kind === 'user_turn' || parsed.kind === 'usage') && parsed.model) {
      this.models.set(sessionId, parsed.model)
    }

    const dbMeta = this.dbMetaMap.get(sessionId)
    this.markIo(sessionId, meta, parsed.cwd ?? dbMeta?.workspace, dbMeta)

    const delta = buildCodeBuddyDelta(parsed, {
      sessionId,
      relPath: meta.relPath,
      offset: meta.offset,
      aiTitle: this.aiTitles.get(sessionId),
      dbMeta,
      fallbackModel: this.models.get(sessionId)
    })
    this.push(delta)

    // 实时回复完成（3 分钟内写入的文件）直接闭合运行时状态，无需等 90s 静默
    if (parsed.kind === 'turn_end' && Date.now() - meta.mtimeMs <= 180_000) {
      this.emitState({
        tool: this.id,
        sessionId,
        phase: 'end',
        ts: parsed.ts,
        source: 'io',
        title: this.aiTitles.get(sessionId) ?? dbMeta?.title,
        workspace: parsed.cwd ?? dbMeta?.workspace,
        project: dbMeta?.project ?? projectFromCwd(parsed.cwd ?? dbMeta?.workspace),
        keepSession: true
      })
    }
  }

  private markIo(
    sessionId: string,
    meta: LineContext,
    cwd: string | undefined,
    dbMeta: CodeBuddyDbMeta | undefined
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
      title: this.aiTitles.get(sessionId) ?? dbMeta?.title,
      workspace: cwd ?? dbMeta?.workspace,
      project: dbMeta?.project ?? projectFromCwd(cwd ?? dbMeta?.workspace),
      keepSession: true
    })
  }
}

async function collectNonEmptyJsonlSessions(
  root: string,
  depth: number,
  out: Set<string>
): Promise<void> {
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
        if (entry.name.includes('private-var-folders-') && entry.name.endsWith('-T')) continue
        if (existsSync(join(full, '.codebuddy-ide-4-conversion.json'))) {
          out.add(entry.name)
        }
        await visit(full, left - 1)
        continue
      }
      if (!entry.name.endsWith('.jsonl')) continue
      try {
        const stat = await fsp.stat(full)
        if (stat.size > 0) out.add(basename(entry.name, '.jsonl'))
      } catch {
        // 忽略单个文件失败
      }
    }
  }
  await visit(root, depth)
}
