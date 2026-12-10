import type { UsageDelta } from '@shared/types'
import { emptyUsage } from '../base'

export interface AntigravityMeta {
  conversationId: string
  title?: string
  workspace?: string
  project?: string
  status?: string
  parentConversationId?: string
  killed?: boolean
  lastModifiedAt?: number
}

export type ParsedTranscriptLine =
  | {
      kind: 'user_input'
      stepIndex: number | null
      ts: number
    }
  | {
      kind: 'planner_usage'
      stepIndex: number | null
      ts: number
      model?: string
      inputTokens: number
      cacheReadTokens: number
      outputTokens: number
      hasToolCalls: boolean
      status: string
      isTurnComplete: boolean
    }

export interface AntigravityTurnSpan {
  tool: 'antigravity'
  sessionId: string
  start: number
  end: number | null
}

/**
 * 仅匹配 `<conversationId>/.system_generated/logs/transcript.jsonl`。
 * 排除 chunks/、transcript_full.jsonl 与 tempmediaStorage 等非主日志路径。
 */
export function extractConversationId(relPath: string): string | null {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '')
  const match = normalized.match(/^([^/]+)\/\.system_generated\/logs\/transcript\.jsonl$/)
  if (!match) return null
  const cid = match[1].trim()
  if (!cid || cid === 'tempmediaStorage') return null
  return cid
}

/** 解析 `conversation_summaries.workspace_uris` JSON 数组，提取首条工作区路径与项目名 */
export function parseWorkspaceUris(raw: string | null | undefined): {
  workspace?: string
  project?: string
} {
  if (!raw || typeof raw !== 'string') return {}
  let list: unknown
  try {
    list = JSON.parse(raw)
  } catch {
    return {}
  }
  if (!Array.isArray(list)) return {}

  const first = list.find((item) => typeof item === 'string' && item.trim().length > 0) as
    | string
    | undefined
  if (!first) return {}

  let workspace = first.trim()
  if (workspace.startsWith('file://')) {
    workspace = workspace.slice('file://'.length)
    try {
      workspace = decodeURIComponent(workspace)
    } catch {
      // 非法转义时保留原串
    }
    // Windows URI 形态 `file:///C:/foo` 剥掉前导 `/`
    if (/^\/[A-Za-z]:[\\/]/.test(workspace)) {
      workspace = workspace.slice(1)
    }
  }
  workspace = workspace.replace(/[\\/]+$/, '') || workspace
  const segments = workspace.split(/[\\/]/).filter(Boolean)
  const project = segments[segments.length - 1]
  return { workspace: workspace || undefined, project: project || undefined }
}

/** 支持 ISO 字符串与秒/毫秒数字时间戳（conversation_summaries 中可能出现 `0001-01-01...` 无效时间） */
export function parseIsoTs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? Math.round(value * 1000) : value
  }
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.startsWith('0001-')) return null
  const ts = Date.parse(trimmed)
  return Number.isFinite(ts) && ts > 0 ? ts : null
}

function positiveInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0
}

function stepIndexOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null
}

/** 解析单行 transcript.jsonl（只提取时间、步骤索引、模型与 token，不读取对话正文） */
export function parseTranscriptObject(obj: Record<string, unknown>): ParsedTranscriptLine | null {
  const type = typeof obj.type === 'string' ? obj.type : ''
  const source = typeof obj.source === 'string' ? obj.source : ''
  const ts = parseIsoTs(obj.created_at)
  if (!ts) return null
  const stepIndex = stepIndexOf(obj.step_index)

  if (type === 'USER_INPUT') {
    if (source === 'SYSTEM') return null
    return { kind: 'user_input', stepIndex, ts }
  }

  if (type === 'PLANNER_RESPONSE') {
    const inputTokens = positiveInt(obj.input_tokens)
    const cacheReadTokens = positiveInt(obj.cache_read_tokens)
    const outputTokens = positiveInt(obj.output_tokens)
    if (inputTokens + cacheReadTokens + outputTokens === 0) return null

    const model =
      typeof obj.model === 'string' && obj.model.trim().length > 0 ? obj.model.trim() : undefined
    const hasToolCalls = Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0
    const status = typeof obj.status === 'string' ? obj.status : ''
    return {
      kind: 'planner_usage',
      stepIndex,
      ts,
      model,
      inputTokens,
      cacheReadTokens,
      outputTokens,
      hasToolCalls,
      status,
      isTurnComplete: status === 'DONE' && !hasToolCalls
    }
  }

  return null
}

export function buildAntigravityDeltas(
  parsed: ParsedTranscriptLine,
  context: {
    conversationId: string
    rootSessionId: string
    relPath: string
    offset: number
    meta?: AntigravityMeta
  }
): UsageDelta[] {
  const { conversationId, rootSessionId, relPath, offset, meta } = context
  const baseFields = {
    tool: 'antigravity' as const,
    externalSessionId: rootSessionId,
    title: meta?.title?.trim() || undefined,
    workspace: meta?.workspace,
    project: meta?.project,
    authoritativeTitle: Boolean(meta?.title && meta.title.trim()),
    keepSession: true
  }

  if (parsed.kind === 'user_input') {
    const stepKey = parsed.stepIndex !== null ? String(parsed.stepIndex) : `off-${offset}`
    return [
      {
        ...baseFields,
        ts: parsed.ts,
        tokensSource: 'unavailable',
        skipEventLog: true,
        turnStart: true,
        allowCreate: true,
        dedupeKey: `turn:user:${conversationId}:${stepKey}`,
        ...emptyUsage()
      }
    ]
  }

  const stepKey =
    parsed.stepIndex !== null ? String(parsed.stepIndex) : `line:${relPath}:${offset}`
  const deltas: UsageDelta[] = [
    {
      ...baseFields,
      ts: parsed.ts,
      model: parsed.model,
      // 实测 Antigravity 的 input_tokens 已经是不含 cache_read_tokens 的新增输入，严禁再扣减
      inputTokens: parsed.inputTokens,
      outputTokens: parsed.outputTokens,
      cacheReadTokens: parsed.cacheReadTokens,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      tokensSource: 'native',
      dedupeKey: `step:${conversationId}:${stepKey}`
    }
  ]

  if (parsed.isTurnComplete) {
    // created_at 为秒级精度，+1000ms 确保半开区间 [started_at, ended_at) 覆盖同秒单步用量
    deltas.push({
      ...baseFields,
      ts: parsed.ts + 1_000,
      model: parsed.model,
      tokensSource: 'unavailable',
      skipEventLog: true,
      turnEnd: true,
      endSignal: conversationId === rootSessionId,
      dedupeKey: `turn:end:${conversationId}:${stepKey}`,
      ...emptyUsage()
    })
  }

  return deltas
}

/**
 * 从 transcript 行集合还原 Antigravity 轮次边界（供 turn-backfill 与单测共用）。
 * 合并 3s 内连续 USER_INPUT，保证每轮 [start, end) 覆盖其最后一步（秒级精度 +1000ms）。
 */
export function extractAntigravitySpans(
  lines: Array<Record<string, unknown>>,
  sessionId: string
): AntigravityTurnSpan[] {
  const userStarts: number[] = []
  const plannerSteps: Array<{ ts: number; hasToolCalls: boolean; status: string }> = []
  const allSteps: number[] = []

  for (const obj of lines) {
    const ts = parseIsoTs(obj.created_at)
    if (!ts) continue
    allSteps.push(ts)
    const parsed = parseTranscriptObject(obj)
    if (!parsed) continue
    if (parsed.kind === 'user_input') {
      userStarts.push(parsed.ts)
    } else if (parsed.kind === 'planner_usage') {
      plannerSteps.push({
        ts: parsed.ts,
        hasToolCalls: parsed.hasToolCalls,
        status: parsed.status
      })
    }
  }

  const rawStarts =
    userStarts.length > 0 ? userStarts : plannerSteps.length > 0 ? [plannerSteps[0].ts] : []
  if (rawStarts.length === 0) return []

  const starts: number[] = []
  for (const ts of [...rawStarts].sort((a, b) => a - b)) {
    if (starts.length > 0 && ts - starts[starts.length - 1] < 3_000) continue
    starts.push(ts)
  }

  allSteps.sort((a, b) => a - b)
  const completedPlanners = plannerSteps
    .filter((s) => s.status === 'DONE' && !s.hasToolCalls)
    .map((s) => s.ts)
    .sort((a, b) => a - b)

  const spans: AntigravityTurnSpan[] = []
  for (let i = 0; i < starts.length; i += 1) {
    const start = starts[i]
    const nextStart = starts[i + 1]
    const upper = nextStart ?? Number.POSITIVE_INFINITY

    let lastFinalPlanner = 0
    for (const ts of completedPlanners) {
      if (ts >= start && ts < upper && ts > lastFinalPlanner) lastFinalPlanner = ts
    }

    let lastStep = 0
    for (const ts of allSteps) {
      if (ts >= start && ts < upper && ts > lastStep) lastStep = ts
    }

    const anchor = lastFinalPlanner || lastStep
    let end: number | null = null
    if (anchor >= start) {
      end = nextStart !== undefined ? Math.min(nextStart, anchor + 1_000) : anchor + 1_000
    } else if (nextStart !== undefined && nextStart - start <= 3_600_000) {
      end = nextStart
    }

    spans.push({ tool: 'antigravity', sessionId, start, end })
  }

  return spans
}
