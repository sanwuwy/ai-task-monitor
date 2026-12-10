import { describe, expect, it } from 'vitest'
import {
  buildAntigravityDeltas,
  extractAntigravitySpans,
  extractConversationId,
  parseIsoTs,
  parseTranscriptObject,
  parseWorkspaceUris
} from '../src/main/adapters/antigravity/parser'
import { shouldEmitAntigravityIo } from '../src/main/adapters/antigravity'

describe('Antigravity 路径与元数据解析', () => {
  it('仅匹配标准 transcript.jsonl 路径', () => {
    expect(
      extractConversationId('2a025711-ee3d-4d32-b71e-e78183181c1e/.system_generated/logs/transcript.jsonl')
    ).toBe('2a025711-ee3d-4d32-b71e-e78183181c1e')
    expect(
      extractConversationId('2a025711-ee3d-4d32-b71e-e78183181c1e\\.system_generated\\logs\\transcript.jsonl')
    ).toBe('2a025711-ee3d-4d32-b71e-e78183181c1e')
    expect(
      extractConversationId('2a025711-ee3d-4d32-b71e-e78183181c1e/.system_generated/logs/transcript_full.jsonl')
    ).toBeNull()
    expect(
      extractConversationId(
        '2a025711-ee3d-4d32-b71e-e78183181c1e/.system_generated/logs/chunks/transcript/00000000.jsonl'
      )
    ).toBeNull()
    expect(extractConversationId('tempmediaStorage/.system_generated/logs/transcript.jsonl')).toBeNull()
  })

  it('解析 macOS 与 Windows workspace_uris 并提取项目名', () => {
    expect(parseWorkspaceUris('["file:///Users/demo/code/my%20app"]')).toEqual({
      workspace: '/Users/demo/code/my app',
      project: 'my app'
    })
    expect(parseWorkspaceUris('["file:///C:/Users/demo/repo"]')).toEqual({
      workspace: 'C:/Users/demo/repo',
      project: 'repo'
    })
    expect(parseWorkspaceUris('[]')).toEqual({})
    expect(parseWorkspaceUris('invalid-json')).toEqual({})
  })

  it('忽略 0001-01-01 哨兵时间，支持 ISO 与秒/毫秒数字', () => {
    expect(parseIsoTs('0001-01-01 00:00:00+00:00')).toBeNull()
    expect(parseIsoTs('2026-12-09T06:18:14Z')).toBe(Date.parse('2026-12-09T06:18:14Z'))
    expect(parseIsoTs(1_700_000_000)).toBe(1_700_000_000_000)
    expect(parseIsoTs(1_700_000_000_123)).toBe(1_700_000_000_123)
  })
})

describe('Antigravity 用量与轮次转换', () => {
  const cid = 'conv-1'
  const meta = {
    conversationId: cid,
    title: '实现监控适配器',
    workspace: '/Users/demo/task-time-record',
    project: 'task-time-record'
  }

  it('USER_INPUT 生成轮次开始标记', () => {
    const parsed = parseTranscriptObject({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-09T06:18:14Z'
    })
    expect(parsed).not.toBeNull()
    const deltas = buildAntigravityDeltas(parsed!, {
      conversationId: cid,
      rootSessionId: cid,
      relPath: `${cid}/.system_generated/logs/transcript.jsonl`,
      offset: 0,
      meta
    })
    expect(deltas).toHaveLength(1)
    expect(deltas[0]).toMatchObject({
      tool: 'antigravity',
      externalSessionId: cid,
      turnStart: true,
      allowCreate: true,
      skipEventLog: true,
      keepSession: true,
      dedupeKey: 'turn:user:conv-1:0'
    })
  })

  it('PLANNER_RESPONSE 带 tool_calls 只记原生用量且不扣减 cache_read_tokens', () => {
    const parsed = parseTranscriptObject({
      step_index: 3,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-09T06:18:20Z',
      model: 'gemini-4-neon-high',
      input_tokens: 4061,
      cache_read_tokens: 13930,
      output_tokens: 455,
      tool_calls: [{ name: 'read_file' }]
    })
    const deltas = buildAntigravityDeltas(parsed!, {
      conversationId: cid,
      rootSessionId: cid,
      relPath: `${cid}/.system_generated/logs/transcript.jsonl`,
      offset: 120,
      meta
    })
    expect(deltas).toHaveLength(1)
    expect(deltas[0]).toMatchObject({
      model: 'gemini-4-neon-high',
      inputTokens: 4061,
      cacheReadTokens: 13930,
      outputTokens: 455,
      cacheWriteTokens: 0,
      tokensSource: 'native',
      dedupeKey: 'step:conv-1:3'
    })
  })

  it('PLANNER_RESPONSE 无 tool_calls 且 DONE 时补发 ts+1000 的 turnEnd', () => {
    const rawTs = Date.parse('2026-12-09T06:18:54Z')
    const parsed = parseTranscriptObject({
      step_index: 9,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-09T06:18:54Z',
      model: 'gemini-4-neon-high',
      input_tokens: 2113,
      cache_read_tokens: 18605,
      output_tokens: 493
    })
    const deltas = buildAntigravityDeltas(parsed!, {
      conversationId: cid,
      rootSessionId: 'root-parent',
      relPath: `${cid}/.system_generated/logs/transcript.jsonl`,
      offset: 500,
      meta
    })
    expect(deltas).toHaveLength(2)
    expect(deltas[0].externalSessionId).toBe('root-parent')
    expect(deltas[1]).toMatchObject({
      externalSessionId: 'root-parent',
      ts: rawTs + 1000,
      turnEnd: true,
      endSignal: false,
      skipEventLog: true,
      dedupeKey: 'turn:end:conv-1:9'
    })

    const mainDeltas = buildAntigravityDeltas(parsed!, {
      conversationId: cid,
      rootSessionId: cid,
      relPath: `${cid}/.system_generated/logs/transcript.jsonl`,
      offset: 500,
      meta
    })
    expect(mainDeltas[1]).toMatchObject({
      externalSessionId: cid,
      turnEnd: true,
      endSignal: true
    })
  })

  it('shouldEmitAntigravityIo 尊重摘要库非 RUNNING 状态并允许更新的实时写入', () => {
    const baseTs = Date.UTC(2026, 11, 10, 4, 14, 52)
    expect(shouldEmitAntigravityIo(undefined, baseTs)).toBe(true)
    expect(
      shouldEmitAntigravityIo(
        { conversationId: cid, status: 'CASCADE_RUN_STATUS_RUNNING', lastModifiedAt: baseTs },
        baseTs
      )
    ).toBe(true)
    expect(
      shouldEmitAntigravityIo(
        { conversationId: cid, status: 'CASCADE_RUN_STATUS_RUNNING', killed: true, lastModifiedAt: baseTs },
        baseTs + 10_000
      )
    ).toBe(false)
    expect(
      shouldEmitAntigravityIo(
        { conversationId: cid, status: 'CASCADE_RUN_STATUS_IDLE', lastModifiedAt: baseTs },
        baseTs + 1_000
      )
    ).toBe(false)
    expect(
      shouldEmitAntigravityIo(
        { conversationId: cid, status: 'CASCADE_RUN_STATUS_IDLE', lastModifiedAt: baseTs },
        baseTs + 3_000
      )
    ).toBe(true)
  })

  it('extractAntigravitySpans 正确处理单步同秒与多轮边界', () => {
    const t1 = Date.parse('2026-12-09T06:18:14Z')
    const t2 = Date.parse('2026-12-09T06:21:25Z')
    const t2End = Date.parse('2026-12-09T06:24:35Z')
    const spans = extractAntigravitySpans(
      [
        { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-09T06:18:14Z' },
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          source: 'MODEL',
          status: 'DONE',
          created_at: '2026-12-09T06:18:14Z',
          input_tokens: 100,
          output_tokens: 20,
          cache_read_tokens: 0
        },
        { step_index: 2, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-09T06:21:25Z' },
        {
          step_index: 3,
          type: 'PLANNER_RESPONSE',
          source: 'MODEL',
          status: 'DONE',
          created_at: '2026-12-09T06:24:35Z',
          input_tokens: 200,
          output_tokens: 30,
          cache_read_tokens: 50
        }
      ],
      cid
    )

    expect(spans).toEqual([
      { tool: 'antigravity', sessionId: cid, start: t1, end: t1 + 1000 },
      { tool: 'antigravity', sessionId: cid, start: t2, end: t2End + 1000 }
    ])
  })
})
