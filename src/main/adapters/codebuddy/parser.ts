import { basename } from 'node:path'
import type { UsageDelta } from '@shared/types'
import { emptyUsage } from '../base'

export interface CodeBuddyDbMeta {
  id: string
  title?: string
  workspace?: string
  project?: string
  status?: string
  runtimeProvider?: string
  runtimeSessionId?: string
  lastMessageAt?: number
}

export type ParsedCodeBuddyLine =
  | {
      kind: 'title'
      sessionId?: string
      ts: number
      cwd?: string
      title: string
    }
  | {
      kind: 'user_turn'
      sessionId?: string
      ts: number
      cwd?: string
      model?: string
      turnKey: string
    }
  | {
      kind: 'turn_end'
      sessionId?: string
      ts: number
      cwd?: string
      endKey: string
    }
  | {
      kind: 'usage'
      sessionId?: string
      ts: number
      cwd?: string
      model?: string
      dedupeId?: string
      inputTokens: number
      outputTokens: number
      cacheReadTokens: number
      cacheWriteTokens: number
      reasoningTokens: number
    }

export interface CodeBuddyTurnSpan {
  tool: 'codebuddy'
  sessionId: string
  start: number
  end: number | null
}

/** 过滤系统临时目录（如 private-var-folders-...-T/ 下的 0B prewarm 占位文件） */
export function isIgnoredCodeBuddyJsonl(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '')
  const segments = normalized.split('/')
  return segments.some((seg) => seg.includes('private-var-folders-') && seg.endsWith('-T'))
}

export function extractCodeBuddySessionId(relPath: string, objSessionId?: string): string {
  const direct = objSessionId?.trim()
  if (direct) return direct
  const base = basename(relPath)
  return base.replace(/\.jsonl$/i, '') || relPath
}

export function projectFromCwd(cwd?: string): string | undefined {
  if (!cwd) return undefined
  const parts = cwd.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] || undefined
}

export function parseCodeBuddyTs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1_000_000_000_000 ? Math.round(value * 1000) : value
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value.trim())
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null
  }
  return null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

function positive(obj: Record<string, unknown>, keys: string[]): number {
  for (const key of keys) {
    const val = num(obj[key])
    if (val > 0) return val
  }
  return 0
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

/**
 * 解析单行 CodeBuddy 5.0（cbc/ACP）及旧 CLI JSONL 事件：
 * - ai-title → 权威会话名
 * - message(role=user 且非 skipRun) → 轮次开始
 * - acp-terminal-state / turn-metrics → 轮次结束
 * - 任意携带 providerData.rawUsage 的记录（message/function_call/reasoning）→ 步级真实用量
 */
export function parseCodeBuddyLine(obj: Record<string, unknown>): ParsedCodeBuddyLine | null {
  const type = str(obj.type) ?? ''
  const role = str(obj.role)
  const ts = parseCodeBuddyTs(obj.timestamp) ?? Date.now()
  const cwd = str(obj.cwd)
  const sessionId = str(obj.sessionId)
  const pd = isRecord(obj.providerData) ? obj.providerData : null
  const model = pd ? (str(pd.model) ?? str(pd.requestModelId)) : undefined

  if (type === 'ai-title') {
    const title = str(obj.aiTitle) ?? str(obj.title)
    if (!title) return null
    return { kind: 'title', sessionId, ts, cwd, title }
  }

  if (type === 'acp-terminal-state') {
    const stopReason = str(obj.stopReason)
    const finishReason = pd ? str(pd.finishReason) : undefined
    const isTerminal =
      stopReason === 'end_turn' || finishReason === 'stop' || pd?.acpTerminalState === true
    if (!isTerminal) return null
    return {
      kind: 'turn_end',
      sessionId,
      ts,
      cwd,
      endKey: str(obj.requestId) ?? str(obj.id) ?? String(ts)
    }
  }

  if (type === 'turn-metrics') {
    return {
      kind: 'turn_end',
      sessionId,
      ts,
      cwd,
      endKey: str(obj.id) ?? String(ts)
    }
  }

  if (type === 'message' && role === 'user') {
    if (pd?.skipRun === true) return null
    return {
      kind: 'user_turn',
      sessionId,
      ts,
      cwd,
      model,
      turnKey: (pd ? str(pd.conversationRequestId) : undefined) ?? str(obj.id) ?? String(ts)
    }
  }

  // 5.0 Agent 执行工具时的步骤落在 function_call/reasoning 上，不再只认 type=message
  const raw = pd && isRecord(pd.rawUsage) ? pd.rawUsage : null
  if (!raw) return null

  const promptTotal = num(raw.prompt_tokens) || num(raw.input_tokens) || num(raw.inputTokens)
  const promptDetails = isRecord(raw.prompt_tokens_details) ? raw.prompt_tokens_details : null
  const cacheRead =
    positive(raw, ['prompt_cache_hit_tokens', 'cache_read_input_tokens']) ||
    (promptDetails ? num(promptDetails.cached_tokens) : 0)
  const cacheWrite = positive(raw, ['prompt_cache_write_tokens', 'cache_creation_input_tokens'])
  const miss = num(raw.prompt_cache_miss_tokens)
  const output = num(raw.completion_tokens) || num(raw.output_tokens) || num(raw.outputTokens)
  const compDetails = isRecord(raw.completion_tokens_details) ? raw.completion_tokens_details : null
  const reasoning =
    num(raw.completion_thinking_tokens) ||
    num(raw.reasoning_tokens) ||
    (compDetails ? num(compDetails.reasoning_tokens) : 0)

  // 实测 5.0 JSONL 的 prompt_tokens = cache_hit + cache_write + cache_miss，
  // 优先取 miss，否则同时减去 cacheRead 与 cacheWrite，避免缓存写被重复计为新输入。
  const billableInput = miss > 0 ? miss : Math.max(0, promptTotal - cacheRead - cacheWrite)
  if (billableInput + output + cacheRead + cacheWrite === 0) return null

  // 4.x 转换日志中同一 messageId 可能同时挂在 reasoning 与 function_call，优先用 messageId 去重
  const dedupeId = (pd ? str(pd.messageId) : undefined) ?? str(obj.id)

  return {
    kind: 'usage',
    sessionId,
    ts,
    cwd,
    model,
    dedupeId,
    inputTokens: billableInput,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    reasoningTokens: reasoning
  }
}

export function buildCodeBuddyDelta(
  parsed: ParsedCodeBuddyLine,
  context: {
    sessionId: string
    relPath: string
    offset: number
    aiTitle?: string
    dbMeta?: CodeBuddyDbMeta
    fallbackModel?: string
  }
): UsageDelta {
  const { sessionId, relPath, offset, aiTitle, dbMeta, fallbackModel } = context
  const cwd = parsed.cwd ?? dbMeta?.workspace
  const resolvedTitle = aiTitle ?? dbMeta?.title ?? (cwd ? basename(cwd) : undefined)
  const authoritativeTitle = Boolean(aiTitle || dbMeta?.title)
  const project = dbMeta?.project ?? projectFromCwd(cwd)
  const base = {
    tool: 'codebuddy' as const,
    externalSessionId: sessionId,
    ts: parsed.ts,
    title: resolvedTitle,
    workspace: cwd,
    project,
    authoritativeTitle,
    keepSession: true
  }

  if (parsed.kind === 'title') {
    return {
      ...base,
      title: parsed.title,
      authoritativeTitle: true,
      tokensSource: 'unavailable',
      skipEventLog: true,
      dedupeKey: `cb:title:${sessionId}:${parsed.title}`,
      ...emptyUsage()
    }
  }

  if (parsed.kind === 'user_turn') {
    return {
      ...base,
      model: parsed.model ?? fallbackModel,
      tokensSource: 'unavailable',
      skipEventLog: true,
      turnStart: true,
      allowCreate: true,
      dedupeKey: `cb:turn:start:${sessionId}:${parsed.turnKey}`,
      ...emptyUsage()
    }
  }

  if (parsed.kind === 'turn_end') {
    return {
      ...base,
      model: fallbackModel,
      tokensSource: 'unavailable',
      skipEventLog: true,
      turnEnd: true,
      endSignal: true,
      dedupeKey: `cb:turn:end:${sessionId}:${parsed.endKey}`,
      ...emptyUsage()
    }
  }

  const dedupe = parsed.dedupeId ?? `${relPath}:${offset}`
  return {
    ...base,
    model: parsed.model ?? fallbackModel,
    inputTokens: parsed.inputTokens,
    outputTokens: parsed.outputTokens,
    cacheReadTokens: parsed.cacheReadTokens,
    cacheWriteTokens: parsed.cacheWriteTokens,
    reasoningTokens: parsed.reasoningTokens,
    tokensSource: 'native',
    dedupeKey: `msg:${dedupe}`
  }
}

/** 从 CodeBuddy 5.0 JSONL 行列表还原轮次边界（供 turn-backfill 与单测共用） */
export function extractCodeBuddyJsonlSpans(
  lines: Array<Record<string, unknown>>,
  sessionId: string
): CodeBuddyTurnSpan[] {
  const rawStarts: number[] = []
  const ends: number[] = []
  const allTs: number[] = []

  for (const obj of lines) {
    const ts = parseCodeBuddyTs(obj.timestamp)
    if (!ts) continue
    allTs.push(ts)
    const parsed = parseCodeBuddyLine(obj)
    if (!parsed) continue
    if (parsed.kind === 'user_turn') rawStarts.push(parsed.ts)
    else if (parsed.kind === 'turn_end') ends.push(parsed.ts)
  }

  if (rawStarts.length === 0) return []

  const starts: number[] = []
  for (const ts of [...rawStarts].sort((a, b) => a - b)) {
    if (starts.length > 0 && ts - starts[starts.length - 1] < 3_000) continue
    starts.push(ts)
  }

  ends.sort((a, b) => a - b)
  allTs.sort((a, b) => a - b)

  const spans: CodeBuddyTurnSpan[] = []
  for (let i = 0; i < starts.length; i += 1) {
    const start = starts[i]
    const nextStart = starts[i + 1]
    const upper = nextStart ?? Number.POSITIVE_INFINITY

    let explicitEnd = 0
    for (const ts of ends) {
      if (ts >= start && ts < upper && ts > explicitEnd) explicitEnd = ts
    }

    let end: number | null = null
    if (explicitEnd > start) {
      end = explicitEnd
    } else if (explicitEnd === start) {
      end = nextStart !== undefined ? Math.min(nextStart, start + 1) : start + 1
    } else if (nextStart !== undefined && nextStart - start <= 3_600_000) {
      end = nextStart
    } else {
      let lastActivity = 0
      for (const ts of allTs) {
        if (ts >= start && ts < upper && ts > lastActivity) lastActivity = ts
      }
      if (lastActivity >= start) end = lastActivity + 1
    }

    spans.push({ tool: 'codebuddy', sessionId, start, end })
  }

  return spans
}
