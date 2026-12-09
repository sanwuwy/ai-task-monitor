import type { UsageDelta } from '@shared/types'
import { emptyUsage } from '../base'

export interface WorkBuddyDbMeta {
  id: string
  title?: string
  workspace?: string
  project?: string
  model?: string
  isAutomation?: boolean
  lastActivityAt?: number
}

export type ParsedWorkBuddyLine =
  | {
      kind: 'title'
      sessionId?: string
      ts: number
      cwd?: string
      title: string
    }
  | {
      kind: 'session_meta'
      sessionId?: string
      ts: number
      cwd?: string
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

export interface WorkBuddyTurnSpan {
  tool: 'workbuddy'
  sessionId: string
  start: number
  end: number | null
}

/** 子代理文件按路径归属父会话，避免一个会话裂成多条任务 */
export function sessionIdFromWorkBuddyPath(relPath: string, recordSessionId?: string): string {
  const parts = relPath.replace(/\\/g, '/').split('/').filter(Boolean)
  const subIndex = parts.indexOf('subagents')
  if (subIndex > 0) return parts[subIndex - 1]
  const direct = recordSessionId?.trim()
  if (direct) return direct
  const file = parts[parts.length - 1] ?? relPath
  return file.replace(/\.jsonl$/i, '') || relPath
}

export function projectFromCwd(cwd?: string): string | undefined {
  if (!cwd) return undefined
  const parts = cwd.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] || undefined
}

export function parseWorkBuddyTs(value: unknown): number | null {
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
 * 解析单行 WorkBuddy 5.12.x（ACP）及历史 JSONL 事件：
 * - 不再于 `type === 'message'` 提前 return，从而放行提取最终 assistant 回复的 rawUsage
 * - 不再将中间 `assistant(status=completed)` 误当成回合结束，改用 `acp-terminal-state` / `turn-metrics`
 */
export function parseWorkBuddyLine(obj: Record<string, unknown>): ParsedWorkBuddyLine | null {
  const type = str(obj.type) ?? ''
  const role = str(obj.role)
  const ts = parseWorkBuddyTs(obj.timestamp) ?? Date.now()
  const cwd = str(obj.cwd)
  const sessionId = str(obj.sessionId)
  const pd = isRecord(obj.providerData) ? obj.providerData : null
  const model = pd ? (str(pd.model) ?? str(pd.requestModelName)) : undefined

  if (type === 'ai-title') {
    const title = str(obj.aiTitle) ?? str(obj.title)
    if (!title) return null
    return { kind: 'title', sessionId, ts, cwd, title }
  }

  if (type === 'session-meta') {
    return { kind: 'session_meta', sessionId, ts, cwd }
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

  const usage = pd && isRecord(pd.rawUsage) ? pd.rawUsage : null
  if (!usage) return null

  const cached = positive(usage, ['prompt_cache_hit_tokens', 'cache_read_input_tokens'])
  const cacheWrite = positive(usage, [
    'prompt_cache_write_tokens',
    'cache_write_input_tokens',
    'cache_creation_input_tokens'
  ])
  const prompt = num(usage.prompt_tokens) || num(usage.input_tokens)
  const miss = num(usage.prompt_cache_miss_tokens)
  const input = miss > 0 ? miss : Math.max(0, prompt - cached - cacheWrite)
  const output = num(usage.completion_tokens) || num(usage.output_tokens)
  const compDetails = isRecord(usage.completion_tokens_details) ? usage.completion_tokens_details : null
  const reasoning =
    positive(usage, ['completion_thinking_tokens', 'reasoning_tokens']) ||
    (compDetails ? num(compDetails.reasoning_tokens) : 0)

  if (input + output + cached + cacheWrite === 0) return null

  return {
    kind: 'usage',
    sessionId,
    ts,
    cwd,
    model,
    dedupeId: (pd ? str(pd.messageId) : undefined) ?? str(obj.id),
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cached,
    cacheWriteTokens: cacheWrite,
    reasoningTokens: reasoning
  }
}

export function buildWorkBuddyDelta(
  parsed: ParsedWorkBuddyLine,
  context: {
    sessionId: string
    aiTitle?: string
    dbMeta?: WorkBuddyDbMeta
  }
): UsageDelta {
  const { sessionId, aiTitle, dbMeta } = context
  const cwd = parsed.cwd ?? dbMeta?.workspace
  const resolvedTitle = dbMeta?.title ?? aiTitle
  const base = {
    tool: 'workbuddy' as const,
    externalSessionId: sessionId,
    ts: parsed.ts,
    title: resolvedTitle,
    workspace: cwd,
    project: projectFromCwd(cwd),
    authoritativeTitle: Boolean(resolvedTitle),
    keepSession: true
  }

  if (parsed.kind === 'title') {
    const title = dbMeta?.title ?? parsed.title
    return {
      ...base,
      title,
      authoritativeTitle: true,
      tokensSource: 'unavailable',
      skipEventLog: true,
      dedupeKey: `wb:title:${sessionId}:${title}`,
      ...emptyUsage()
    }
  }

  if (parsed.kind === 'session_meta') {
    return {
      ...base,
      startedAtHint: parsed.ts || undefined,
      tokensSource: 'unavailable',
      skipEventLog: true,
      dedupeKey: `wb:meta:${sessionId}`,
      ...emptyUsage()
    }
  }

  if (parsed.kind === 'user_turn') {
    return {
      ...base,
      model: parsed.model ?? dbMeta?.model,
      tokensSource: 'unavailable',
      skipEventLog: true,
      turnStart: true,
      allowCreate: true,
      dedupeKey: `wb:turn:${sessionId}:${parsed.turnKey}`,
      ...emptyUsage()
    }
  }

  if (parsed.kind === 'turn_end') {
    return {
      ...base,
      tokensSource: 'unavailable',
      skipEventLog: true,
      turnEnd: true,
      endSignal: true,
      dedupeKey: `wb:end:${sessionId}:${parsed.endKey}`,
      ...emptyUsage()
    }
  }

  const dedupe = parsed.dedupeId ?? `${parsed.ts}:${parsed.inputTokens}:${parsed.outputTokens}`
  return {
    ...base,
    model: parsed.model ?? dbMeta?.model,
    inputTokens: parsed.inputTokens,
    outputTokens: parsed.outputTokens,
    cacheReadTokens: parsed.cacheReadTokens,
    cacheWriteTokens: parsed.cacheWriteTokens,
    reasoningTokens: parsed.reasoningTokens,
    tokensSource: 'native',
    dedupeKey: `wb:usage:${sessionId}:${dedupe}`
  }
}

/** 从 WorkBuddy JSONL 还原轮次边界：新版优先取 acp-terminal-state，老版回落活动窗口 */
export function extractWorkBuddySpans(
  lines: Array<Record<string, unknown>>,
  sessionId: string
): WorkBuddyTurnSpan[] {
  const rawStarts: number[] = []
  const ends: number[] = []
  const activity: number[] = []

  for (const obj of lines) {
    const ts = parseWorkBuddyTs(obj.timestamp)
    if (!ts) continue
    if (str(obj.type) === 'message' || str(obj.type) === 'function_call') {
      activity.push(ts)
    }
    const parsed = parseWorkBuddyLine(obj)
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
  activity.sort((a, b) => a - b)

  const spans: WorkBuddyTurnSpan[] = []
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
      for (const ts of activity) {
        if (ts >= start && ts < upper && ts > lastActivity) lastActivity = ts
      }
      if (lastActivity >= start) end = lastActivity + 1
    }

    spans.push({ tool: 'workbuddy', sessionId, start, end })
  }

  return spans
}
