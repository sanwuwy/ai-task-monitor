import { promises as fsp, closeSync, openSync, readSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, relative } from 'node:path'
import type { AdapterCapabilities, ToolId } from '@shared/types'
import type { AdapterContext } from '../base'
import { BaseAdapter, emptyUsage, type DetectResult } from '../base'
import { JsonlTailer, readAllLines, type LineContext } from '../../collectors/jsonl-tailer'
import { TOOL_PATHS, firstExisting } from '../../collectors/paths'
import { isInstalled } from '../../collectors/process-probe'

interface SessionMeta {
  sessionId: string
  cwd?: string
  model?: string
  provider?: string
}

interface CodexTotals {
  input: number
  cached: number
  output: number
}

/**
 * Codex（CLI + Desktop）适配器。
 * 数据源：~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl
 * - session_meta 建立任务并取 cwd / 模型
 * - event_msg(token_count) 提供 last_token_usage 增量（total_token_usage 为累计值，仅在缺失时差分）
 * - Codex 的 input_tokens 含 cached_input_tokens，计费时需拆分为"新增输入"与"缓存读"
 */
export class CodexAdapter extends BaseAdapter {
  readonly id: ToolId = 'codex'
  readonly displayName = 'Codex'
  readonly channel = 'jsonl' as const
  readonly capabilities: AdapterCapabilities = {
    tokens: true,
    liveStream: true,
    bridgeRequired: false
  }

  private tailer: JsonlTailer | null = null
  /** relPath → 上次 io 心跳的 30s 桶，避免每次追加都发信号 */
  private readonly ioBucket = new Map<string, number>()
  /** session_index.jsonl 的线程展示名：id → thread_name */
  private readonly threadTitles = new Map<string, string>()
  private titleTimer: NodeJS.Timeout | null = null
  private lastIndexMtime = 0
  private readonly sessions = new Map<string, SessionMeta>()
  private readonly totals = new Map<string, CodexTotals>()
  /** guardian_review 线程：内部审查，不计入任务 */
  private readonly skipped = new Set<string>()
  /** 子代理文件集合（只归并 token，不触发父任务开轮/收口/元信息覆盖） */
  private readonly subagents = new Set<string>()
  /** 文件 → 父线程 id（子代理归并用） */
  private readonly parents = new Map<string, string | null>()
  /** 正在运行中的主会话 id（收到 task_started / 新鲜用户输入加入，收到 task_complete / turn_aborted 移除） */
  private readonly activeMainSessions = new Set<string>()

  async detect(): Promise<DetectResult> {
    const spec = TOOL_PATHS.codex()
    const path = firstExisting([spec.primary, ...spec.alternates])
    return {
      installed: isInstalled('codex', path),
      dataPath: path,
      message: path ? undefined : '未找到 ~/.codex/sessions'
    }
  }

  protected async onStart(ctx: AdapterContext): Promise<void> {
    const root = this.dataPath
    if (!root) return
    this.tailer = new JsonlTailer({
      roots: [root],
      glob: '**/rollout-*.jsonl',
      depth: 6,
      debounceMs: ctx.settings().fileDebounceMs,
      backfillDays: ctx.settings().backfillDays,
      maxBytesPerRead: 4 * 1024 * 1024,
      cursors: ctx.cursors,
      onLine: (line, meta) => this.handleLine(line, meta),
      onError: (error) => this.fail(error)
    })
    // 先加载线程展示名，保证第一条事件就带正确的任务名
    await this.loadThreadTitles()
    this.titleTimer = setInterval(() => {
      void this.loadThreadTitles().catch(() => undefined)
    }, 15_000)

    await this.tailer.start()
    void this.primeMeta(root)
    console.log('[adapter:codex] started')
  }

  /**
   * 启动时补读历史会话元信息。
   * 游标已到 EOF 的文件不会再产生行事件，若不主动回读文件头，
   * 这些任务就只剩「会话 xxxx」这种无语义标题、且缺工作区与模型。
   */
  private async primeMeta(root: string): Promise<void> {
    const cutoff = Date.now() - 7 * 86_400_000
    const files: Array<{ filePath: string; relPath: string }> = []
    const stack = [root]
    while (stack.length > 0 && files.length < 300) {
      const dir = stack.pop() as string
      let entries
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) {
          stack.push(full)
          continue
        }
        if (!entry.name.endsWith('.jsonl')) continue
        try {
          const stat = await fsp.stat(full)
          if (stat.mtimeMs >= cutoff) files.push({ filePath: full, relPath: relative(root, full) })
        } catch {
          // 忽略单个文件的读取失败
        }
      }
    }

    for (const file of files) {
      if (this.sessions.has(file.relPath)) continue
      await this.loadMetaFromFile(file)
    }
    console.log(`[adapter:codex] primed meta for ${files.length} session files`)
  }

  private async loadMetaFromFile(file: { filePath: string; relPath: string }): Promise<void> {
    try {
      const lines = await readAllLines(file.filePath, 32 * 1024)
      let cwdOffset = 0
      for (const line of lines) {
        cwdOffset += 1
        let obj: Record<string, unknown>
        try {
          obj = JSON.parse(line) as Record<string, unknown>
        } catch {
          continue
        }
        if (obj.type !== 'session_meta') continue
        const payload = isRecord(obj.payload) ? obj.payload : null
        if (payload) {
          this.handleSessionMeta(payload, {
            filePath: file.filePath,
            relPath: file.relPath,
            offset: cwdOffset,
            mtimeMs: 0
          })
        }
        return
      }
    } catch (error) {
      console.error('[adapter:codex] prime meta failed', file.relPath, error)
    }
  }

  protected async onStop(): Promise<void> {
    await this.tailer?.stop()
    this.tailer = null
    if (this.titleTimer) clearInterval(this.titleTimer)
    this.titleTimer = null
  }

  /** 会话展示名：优先 Codex 侧边栏的 thread_name，回退到工作目录名 */
  private titleFor(session: SessionMeta): string | undefined {
    const fromIndex = this.threadTitles.get(session.sessionId)
    if (fromIndex && fromIndex.trim()) return fromIndex.trim()
    return session.cwd ? basename(session.cwd) : undefined
  }

  /** 所属项目名：取工作目录末段（Codex 侧边栏按项目分组的就是它） */
  private projectFor(session: SessionMeta): string | undefined {
    if (!session.cwd) return undefined
    const seg = session.cwd.split('/').filter(Boolean).pop()
    return seg || undefined
  }

  /**
   * 读取 ~/.codex/session_index.jsonl（id → thread_name），
   * 这是 Codex 桌面端侧边栏里显示的会话名，也是任务名的权威来源。
   * 文件不大但会持续追加，按 mtime 变化重载即可。
   */
  private async loadThreadTitles(): Promise<void> {
    const file = join(homedir(), '.codex', 'session_index.jsonl')
    let stat
    try {
      stat = await fsp.stat(file)
    } catch {
      return
    }
    if (this.lastIndexMtime === stat.mtimeMs) return
    this.lastIndexMtime = stat.mtimeMs

    let raw: string
    try {
      raw = await fsp.readFile(file, 'utf8')
    } catch {
      return
    }
    const changed: string[] = []
    for (const line of raw.split('\n')) {
      const text = line.trim()
      if (!text) continue
      let obj: Record<string, unknown>
      try {
        obj = JSON.parse(text) as Record<string, unknown>
      } catch {
        continue
      }
      const id = typeof obj.id === 'string' ? obj.id : ''
      const name = typeof obj.thread_name === 'string' ? obj.thread_name : ''
      if (!id || !name) continue
      if (this.threadTitles.get(id) !== name) {
        this.threadTitles.set(id, name)
        changed.push(id)
      }
    }

    // 标题被重命名时，即便会话已静默也要把新名字同步到任务上
    if (changed.length === 0) return
    for (const session of this.sessions.values()) {
      if (!changed.includes(session.sessionId)) continue
      this.push({
        tool: this.id,
        externalSessionId: session.sessionId,
        ts: Date.now(),
        title: this.titleFor(session),
        workspace: session.cwd,
        project: this.projectFor(session),
        authoritativeTitle: true,
        tokensSource: 'unavailable',
        skipEventLog: true,
        dedupeKey: `title:${session.sessionId}:${this.threadTitles.get(session.sessionId)}`,
        ...emptyUsage()
      })
    }
  }

  private handleLine(line: string, meta: LineContext): void {
    if (this.skipped.has(meta.relPath)) return
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(line) as Record<string, unknown>
    } catch {
      return
    }
    const type = typeof obj.type === 'string' ? obj.type : ''
    const payload = isRecord(obj.payload) ? obj.payload : null

    if (type === 'session_meta' && payload) {
      this.handleSessionMeta(payload, meta)
      return
    }

    // 会话元信息只在文件首行；进程重启后游标已在末尾，不会再读到它。
    // 必须**同步**补齐：若异步加载，首个 token_count 会先用文件名兜底成子会话 id，
    // 导致子代理被拆成独立任务（且父子关系丢失）。
    this.ensureMetaSync(meta)
    // 元信息加载后可能刚判定为 guardian 线程，必须立刻退出，
    // 否则文件追加的心跳仍会为它建立任务。
    if (this.skipped.has(meta.relPath)) return
    const session = this.sessions.get(meta.relPath) ?? this.fallbackSession(meta.relPath)
    this.sessions.set(meta.relPath, session)
    const isSubagent = this.subagents.has(meta.relPath)

    // 模型名可能出现在 session_meta / turn_context / compacted 等不同位置，
    // 且 session_meta 常常只给 model_provider（"openai"）而不给 model。
    // 这里统一扫一遍，避免把 provider 当成模型名展示。
    const foundModel = extractModel(payload, obj)
    if (foundModel && foundModel !== session.model) {
      const previous = session.model
      session.model = foundModel
      // 已经建过任务时，把新模型同步过去（无用量事件，只更新元信息）；
      // 子代理只更新自身 session.model 用于计价，不覆盖父任务主模型
      if (previous && !isSubagent) {
        this.push({
          tool: this.id,
          externalSessionId: session.sessionId,
          ts: Date.now(),
          title: this.titleFor(session),
          workspace: session.cwd,
          project: this.projectFor(session),
          model: foundModel,
          authoritativeTitle: true,
          tokensSource: 'unavailable',
          skipEventLog: true,
          dedupeKey: `model:${session.sessionId}:${foundModel}`,
          ...emptyUsage()
        })
      }
    }

    // 用户消息 = 一轮的开始（与重建规则一致）：
    // Codex 的 task_started 只在新任务时发，一轮内追问不会重发，
    // 只靠它记录轮次会少算，因此这里显式按用户消息开轮。
    // 子代理文件仅归并 token，不得触发父任务的轮次边界与结束信号。
    const eventKind = type === 'event_msg' && payload && typeof payload.type === 'string' ? payload.type : ''
    const isMainTerminalEvent = !isSubagent && (eventKind === 'task_complete' || eventKind === 'turn_aborted')

    if (!isSubagent && type === 'response_item' && payload) {
      const kind = typeof payload.type === 'string' ? payload.type : ''
      if (kind === 'message' && payload.role === 'user') {
        const blocks = Array.isArray(payload.content) ? payload.content : []
        const text = blocks
          .map((block) => (block && typeof block === 'object' ? String((block as Record<string, unknown>).text ?? '') : ''))
          .join('')
        if (!isInjectedCodexUserText(text)) {
          // 压缩 / 恢复的文件会把历史消息整段重放。这类行的 timestamp 很旧，
          // 用它开轮会产生一串「刚创建就是 0 用量」的假轮次；
          // 只把「最近 10 分钟内」的消息当作真实的新输入。
          const parsed = parseTs(obj.timestamp)
          const fresh = parsed && Date.now() - parsed < 10 * 60_000
          if (fresh) {
            const ts = parsed
            if (Date.now() - meta.mtimeMs <= 180_000) {
              this.activeMainSessions.add(session.sessionId)
            }
            this.push({
              tool: this.id,
              externalSessionId: session.sessionId,
              ts,
              title: this.titleFor(session),
              workspace: session.cwd,
              project: this.projectFor(session),
              model: session.model,
              authoritativeTitle: true,
              tokensSource: 'unavailable',
              skipEventLog: true,
              turnStart: true,
              allowCreate: true,
              keepSession: true,
              dedupeKey: `turn:user:${ts}`,
              ...emptyUsage()
            })
          }
        }
      }
    }

    // Codex 自带的任务边界事件：task_started 是本轮开始，task_complete 是本轮结束
    if (!isSubagent && type === 'event_msg' && payload) {
      if (eventKind === 'turn_aborted') {
        this.activeMainSessions.delete(session.sessionId)
      } else if (eventKind === 'task_started' || eventKind === 'task_complete') {
        const ts = parseTs(obj.timestamp) ?? Date.now()
        if (eventKind === 'task_started') {
          if (Date.now() - ts <= 180_000 && Date.now() - meta.mtimeMs <= 180_000) {
            this.activeMainSessions.add(session.sessionId)
          }
        } else {
          this.activeMainSessions.delete(session.sessionId)
        }
        this.push({
          tool: this.id,
          externalSessionId: session.sessionId,
          ts,
          title: this.titleFor(session),
          workspace: session.cwd,
          project: this.projectFor(session),
          authoritativeTitle: true,
          model: session.model,
          // 一次会话一个任务：与 CodeBuddy / WorkBuddy 一致，轮次由 task_turns 表达
          keepSession: true,
          tokensSource: 'unavailable',
          skipEventLog: true,
          // 轮次起点只认用户消息（重建时统一处理）：task_started 在续写/恢复的分段里
          // 也会发，用它开新轮会比软件里多出一轮
          turnStart: false,
          turnEnd: eventKind === 'task_complete',
          forceActive: eventKind === 'task_started',
          // 新会话的首个 task_started 必须立刻建任务，否则实时任务里看不到
          allowCreate: eventKind === 'task_started',
          // 回合结束即任务结束：Codex 桌面端显示"对话执行完成"时，
          // 这一轮就是终点，不应再挂 30 分钟「静默」
          endSignal: eventKind === 'task_complete',
          dedupeKey: `turn:${eventKind}:${ts}`,
          ...emptyUsage()
        })
      }
    }

    // 文件此刻仍在被写入 = 该会话正在工作。这是运行时 IO 观测，
    // 不解析日志内容，也不改变 token/费用口径。
    // 子代理仅当父会话明确处于运行中时才维持父任务活跃，避免复活已结束任务或独立拉起无终态父任务。
    if (!isMainTerminalEvent && (!isSubagent || this.activeMainSessions.has(session.sessionId))) {
      this.markIo(session, meta)
    }

    if (type === 'event_msg' && payload && payload.type === 'token_count') {
      // 使用原始事件时间，避免把历史会话误判为"刚刚发生"
      this.handleTokenCount(payload, session, meta, parseTs(obj.timestamp))
    }
  }

  /**
   * 同步回读文件头的 session_meta（仅 32KB，首次遇到该文件时执行一次）。
   * 用同步 IO 是为了保证「父子线程 / guardian 判定」先于任何用量事件生效。
   */
  private ensureMetaSync(meta: LineContext): void {
    if (this.sessions.has(meta.relPath) || this.skipped.has(meta.relPath)) return
    let fd: number | null = null
    try {
      fd = openSync(meta.filePath, 'r')
      const buffer = Buffer.allocUnsafe(32 * 1024)
      const bytes = readSync(fd, buffer, 0, buffer.length, 0)
      const head = buffer.subarray(0, bytes).toString('utf8')
      for (const line of head.split('\n')) {
        const raw = line.trim()
        if (!raw) continue
        let obj: Record<string, unknown>
        try {
          obj = JSON.parse(raw) as Record<string, unknown>
        } catch {
          // 首行被截断时跳过；下一次追加会再尝试
          continue
        }
        if (obj.type !== 'session_meta') continue
        const payload = isRecord(obj.payload) ? obj.payload : null
        if (payload) this.handleSessionMeta(payload, meta)
        return
      }
    } catch (error) {
      console.error('[adapter:codex] read session meta failed', meta.relPath, error)
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd)
        } catch {
          // 忽略关闭失败
        }
      }
    }
  }

  private handleSessionMeta(payload: Record<string, unknown>, meta: LineContext): void {
    const info = inspectCodexSessionMeta(payload)
    // 守护审查（guardian_review）是 Codex 内部的安全判定线程，不属于用户任务，
    // 若纳入统计会让「实时任务」凭空多出几条。
    if (info.isGuardian) {
      this.skipped.add(meta.relPath)
      return
    }

    // 子代理日志第 2 行会重放父会话的 session_meta（parent_thread_id 为空）：
    // 绝不能覆盖已有 subagent/parent 标记，也不能向父任务重复 push meta 事件。
    if (this.subagents.has(meta.relPath)) {
      const existing = this.sessions.get(meta.relPath)
      if (existing) {
        if (!existing.cwd) existing.cwd = str(payload.cwd)
        if (!existing.model) existing.model = str(payload.model)
        if (!existing.provider) existing.provider = str(payload.model_provider)
      }
      return
    }

    if (info.isSubagent) {
      this.subagents.add(meta.relPath)
      this.parents.set(meta.relPath, info.parentId ?? null)
      const sessionId = info.parentId || str(payload.id) || sessionIdFromFile(meta.relPath)
      if (!sessionId) return
      const cwd = str(payload.cwd)
      this.sessions.set(meta.relPath, {
        sessionId,
        cwd,
        model: str(payload.model),
        provider: str(payload.model_provider)
      })
      return
    }

    // 主会话
    this.parents.set(meta.relPath, null)

    const sessionId = str(payload.id) || sessionIdFromFile(meta.relPath)
    if (!sessionId) return
    const cwd = str(payload.cwd)
    const metaInfo: SessionMeta = {
      sessionId,
      cwd,
      model: str(payload.model),
      provider: str(payload.model_provider)
    }
    this.sessions.set(meta.relPath, metaInfo)

    const ts = parseTs(payload.timestamp) ?? parseTsFromPath(meta.relPath) ?? Date.now()
    this.push({
      tool: this.id,
      externalSessionId: sessionId,
      ts,
      title: this.titleFor(metaInfo),
      workspace: cwd,
      project: this.projectFor(metaInfo),
      authoritativeTitle: true,
      model: metaInfo.model,
      tokensSource: 'native',
      // 一次会话一个任务：历史回填不再切 ~h 分身
      keepSession: true,
      dedupeKey: `meta:${meta.relPath}`,
      ...emptyUsage()
    })
  }

  /** 刷新 io 活跃信号（30 秒合并一次，仅当文件 3 分钟内被写过） */
  private markIo(session: SessionMeta, meta: LineContext): void {
    if (Date.now() - meta.mtimeMs > 180_000) return
    const bucket = Math.floor(Date.now() / 30_000)
    if (this.ioBucket.get(meta.relPath) === bucket) return
    this.ioBucket.set(meta.relPath, bucket)
    this.emitState({
      tool: this.id,
      sessionId: session.sessionId,
      phase: 'active',
      ts: Date.now(),
      source: 'io',
      workspace: session.cwd,
      model: session.model
    })
  }

  private handleTokenCount(
    payload: Record<string, unknown>,
    session: SessionMeta,
    meta: LineContext,
    eventTs: number | null
  ): void {
    const info = isRecord(payload.info) ? payload.info : null
    if (!info) return
    const last = isRecord(info.last_token_usage) ? info.last_token_usage : null
    const total = isRecord(info.total_token_usage) ? info.total_token_usage : null

    let input = 0
    let cached = 0
    let output = 0
    let reasoning = 0
    let cacheWrite = 0

    if (last) {
      input = num(last.input_tokens)
      cached = num(last.cached_input_tokens)
      output = num(last.output_tokens)
      reasoning = num(last.reasoning_output_tokens)
      cacheWrite = num(last.cache_write_input_tokens)
    } else if (total) {
      const prev = this.totals.get(meta.relPath) ?? { input: 0, cached: 0, output: 0 }
      const cur = {
        input: num(total.input_tokens),
        cached: num(total.cached_input_tokens),
        output: num(total.output_tokens)
      }
      // 累计值回退说明会话被重置，按当前值全量记一次，避免负数
      input = cur.input >= prev.input ? cur.input - prev.input : cur.input
      cached = cur.cached >= prev.cached ? cur.cached - prev.cached : cur.cached
      output = cur.output >= prev.output ? cur.output - prev.output : cur.output
      this.totals.set(meta.relPath, cur)
    } else {
      return
    }

    if (input === 0 && cached === 0 && output === 0) return
    if (total) {
      this.totals.set(meta.relPath, {
        input: num(total.input_tokens),
        cached: num(total.cached_input_tokens),
        output: num(total.output_tokens)
      })
    }

    const billableInput = Math.max(0, input - cached)
    const ts = eventTs ?? Date.now()
    this.push({
      tool: this.id,
      externalSessionId: session.sessionId,
      ts,
      title: this.titleFor(session),
      workspace: session.cwd,
      project: this.projectFor(session),
      authoritativeTitle: true,
      // 没有真实模型时留空：provider 名（openai）不是模型名，写成它会覆盖已知真值
      model: isModelName(session.model) ? session.model : undefined,
      keepTaskModel: this.subagents.has(meta.relPath),
      inputTokens: billableInput,
      outputTokens: output,
      cacheReadTokens: cached,
      cacheWriteTokens: cacheWrite,
      reasoningTokens: reasoning,
      tokensSource: 'native',
      // 一次会话一个任务：历史回填不再切 ~h 分身
      keepSession: true,
      dedupeKey: `tok:${meta.relPath}:${meta.offset}`
    })
  }

  private fallbackSession(relPath: string): SessionMeta {
    return { sessionId: sessionIdFromFile(relPath) ?? relPath }
  }
}

const CODEX_INJECTED_MARKERS = [
  'environment_context',
  '<user_instructions>',
  '<subagent_notification>',
  '<turn_aborted>',
  '<permissions instructions>',
  '<collaboration_mode>'
]

/** 判断 Codex 的 user 消息是否属于系统注入（不应算作用户新开一轮）；问答弹窗回复（<send_user_message_question_reply>）视为真实用户输入，独立开轮 */
export function isInjectedCodexUserText(text: string): boolean {
  if (!text || !text.trim()) return true
  return CODEX_INJECTED_MARKERS.some((marker) => text.includes(marker))
}

/**
 * 识别 Codex session_meta 的线程角色：guardian_review / subagent（含 attached_thread）/ 主会话。
 * Codex Desktop 的 attached_thread: true 附属线程归并到 forked_from_id / history_base.thread_id 对应的原会话；
 * 普通手动 fork（attached_thread 不为 true 且 thread_source === 'user'）仍保持独立会话。
 */
export function inspectCodexSessionMeta(payload: Record<string, unknown>): {
  isGuardian: boolean
  isSubagent: boolean
  parentId?: string
} {
  const source = isRecord(payload.source) ? payload.source : null
  const subagent = source && isRecord(source.subagent) ? source.subagent : null
  const threadSource = str(payload.thread_source)
  const isGuardian =
    threadSource === 'guardian_review' || Boolean(subagent && str(subagent.other) === 'guardian')
  const spawn = subagent && isRecord(subagent.thread_spawn) ? subagent.thread_spawn : null
  const attachedThread = payload.attached_thread === true
  const historyBase = isRecord(payload.history_base) ? payload.history_base : null
  const attachedParentId = attachedThread
    ? (str(payload.forked_from_id) ?? (historyBase ? str(historyBase.thread_id) : undefined))
    : undefined
  const parentId =
    str(payload.parent_thread_id) ??
    (spawn ? str(spawn.parent_thread_id) : undefined) ??
    attachedParentId
  const isSubagent =
    !isGuardian && Boolean(parentId || threadSource === 'subagent' || subagent || attachedThread)
  return { isGuardian, isSubagent, parentId }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * 从事件 payload 里挖出真实模型名。
 * 跳过 provider 名（openai / anthropic / google 等）与空值，只认带标识符特征的模型 id。
 */
const PROVIDER_NAMES = new Set(['openai', 'anthropic', 'google', 'azure', 'vertex', 'bedrock', 'custom'])

function isModelName(value: string | undefined): boolean {
  if (!value) return false
  return !PROVIDER_NAMES.has(value.trim().toLowerCase())
}

function extractModel(payload: unknown, whole: unknown): string | null {
  const seen = new Set<unknown>()
  const walk = (node: unknown, depth: number): string | null => {
    if (!node || typeof node !== 'object' || depth > 4 || seen.has(node)) return null
    seen.add(node)
    if (Array.isArray(node)) {
      for (const item of node) {
        const hit = walk(item, depth + 1)
        if (hit) return hit
      }
      return null
    }
    const record = node as Record<string, unknown>
    for (const [key, value] of Object.entries(record)) {
      if ((key === 'model' || key === 'modelId' || key === 'model_name') && typeof value === 'string') {
        const name = value.trim()
        if (name && !PROVIDER_NAMES.has(name.toLowerCase())) return name
      }
      const hit = walk(value, depth + 1)
      if (hit) return hit
    }
    return null
  }
  return walk(payload, 0) ?? walk(whole, 0)
}

function parseTs(value: unknown): number | null {
  if (typeof value !== 'string') return null
  const ts = Date.parse(value)
  return Number.isFinite(ts) ? ts : null
}

/** rollout-2026-11-03T22-23-34-<uuid>.jsonl → uuid */
function sessionIdFromFile(relPath: string): string | null {
  const name = basename(relPath)
  const match = name.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i)
  if (match) return match[1]
  const loose = name.match(/([0-9a-f]{8,})\.jsonl$/i)
  return loose ? loose[1] : null
}

function parseTsFromPath(relPath: string): number | null {
  const match = relPath.match(/rollout-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})/)
  if (!match) return null
  const [, y, mo, d, h, mi, s] = match
  const ts = new Date(
    Number(y),
    Number(mo) - 1,
    Number(d),
    Number(h),
    Number(mi),
    Number(s)
  ).getTime()
  return Number.isFinite(ts) ? ts : null
}
