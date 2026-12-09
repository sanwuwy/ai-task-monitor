import { describe, expect, it } from 'vitest'
import {
  buildWorkBuddyDelta,
  extractWorkBuddySpans,
  parseWorkBuddyLine,
  sessionIdFromWorkBuddyPath
} from '../src/main/adapters/workbuddy/parser'

describe('WorkBuddy 5.12.x 路径与日志解析', () => {
  it('子代理文件按路径归属父会话', () => {
    expect(
      sessionIdFromWorkBuddyPath(
        'Users-demo-project/276a0797-f8ec-433a-ae63-2a571d665ae5/subagents/agent-965c3d43.jsonl',
        'agent-965c3d43'
      )
    ).toBe('276a0797-f8ec-433a-ae63-2a571d665ae5')
    expect(
      sessionIdFromWorkBuddyPath('Users-demo-project/1b21762f-c0a4-49a8-b75f-1362425ce3b3.jsonl')
    ).toBe('1b21762f-c0a4-49a8-b75f-1362425ce3b3')
  })

  it('message(assistant) 提取 rawUsage 且不因 status=completed 提前结束回合', () => {
    const parsed = parseWorkBuddyLine({
      type: 'message',
      role: 'assistant',
      status: 'completed',
      id: 'row-asst-1',
      timestamp: 1796800940000,
      cwd: '/Users/demo/project-x',
      providerData: {
        messageId: 'msg-final-1',
        model: 'hy4-flash-free',
        rawUsage: {
          prompt_tokens: 37971,
          completion_tokens: 270,
          prompt_cache_hit_tokens: 3008,
          prompt_cache_miss_tokens: 34963,
          prompt_cache_write_tokens: 0,
          completion_thinking_tokens: 191
        }
      }
    })
    expect(parsed?.kind).toBe('usage')
    const delta = buildWorkBuddyDelta(parsed!, {
      sessionId: 'sess-wb-1',
      dbMeta: { id: 'sess-wb-1', title: '题材龙头猎手-盘后复盘' }
    })
    expect(delta).toMatchObject({
      tool: 'workbuddy',
      title: '题材龙头猎手-盘后复盘',
      authoritativeTitle: true,
      project: 'project-x',
      model: 'hy4-flash-free',
      inputTokens: 34963,
      outputTokens: 270,
      cacheReadTokens: 3008,
      cacheWriteTokens: 0,
      reasoningTokens: 191,
      tokensSource: 'native',
      keepSession: true,
      dedupeKey: 'wb:usage:sess-wb-1:msg-final-1'
    })
    expect(delta.turnEnd).toBeUndefined()
    expect(delta.endSignal).toBeUndefined()
  })

  it('function_call 正常采集且无 miss 时同时减去 cacheRead 与 cacheWrite', () => {
    const parsed = parseWorkBuddyLine({
      type: 'function_call',
      id: 'fc-1',
      timestamp: 1796800945000,
      providerData: {
        messageId: 'msg-fc-1',
        model: 'minimax-m4',
        rawUsage: {
          prompt_tokens: 40000,
          completion_tokens: 500,
          prompt_cache_hit_tokens: 10000,
          prompt_cache_write_tokens: 20000
        }
      }
    })
    expect(parsed?.kind).toBe('usage')
    if (parsed?.kind === 'usage') {
      expect(parsed.inputTokens).toBe(10000)
      expect(parsed.cacheReadTokens).toBe(10000)
      expect(parsed.cacheWriteTokens).toBe(20000)
    }
  })

  it('user 过滤 skipRun，acp-terminal-state 正确触发回合结束', () => {
    expect(
      parseWorkBuddyLine({
        type: 'message',
        role: 'user',
        timestamp: 1796800900000,
        providerData: { skipRun: true }
      })
    ).toBeNull()

    const endParsed = parseWorkBuddyLine({
      type: 'acp-terminal-state',
      stopReason: 'end_turn',
      requestId: 'req-1',
      timestamp: 1796800950000
    })
    expect(endParsed?.kind).toBe('turn_end')
    const endDelta = buildWorkBuddyDelta(endParsed!, { sessionId: 'sess-wb-1' })
    expect(endDelta).toMatchObject({
      turnEnd: true,
      endSignal: true,
      keepSession: true,
      skipEventLog: true
    })
  })

  it('extractWorkBuddySpans 兼容新版 acp-terminal-state 与老版回落边界', () => {
    const base = 1_796_800_000_000
    const modern = extractWorkBuddySpans(
      [
        { type: 'message', role: 'user', timestamp: base + 1000, providerData: { conversationRequestId: 'r1' } },
        { type: 'message', role: 'assistant', status: 'completed', timestamp: base + 5000 },
        { type: 'acp-terminal-state', stopReason: 'end_turn', requestId: 'r1', timestamp: base + 20_000 },
        { type: 'message', role: 'user', timestamp: base + 40_000, providerData: { conversationRequestId: 'r2' } },
        { type: 'acp-terminal-state', stopReason: 'end_turn', requestId: 'r2', timestamp: base + 55_000 }
      ],
      's-modern'
    )
    expect(modern).toEqual([
      { tool: 'workbuddy', sessionId: 's-modern', start: base + 1000, end: base + 20_000 },
      { tool: 'workbuddy', sessionId: 's-modern', start: base + 40_000, end: base + 55_000 }
    ])

    const legacy = extractWorkBuddySpans(
      [
        { type: 'message', role: 'user', timestamp: base + 1000 },
        { type: 'message', role: 'assistant', timestamp: base + 8000 },
        { type: 'message', role: 'user', timestamp: base + 100_000 },
        { type: 'message', role: 'assistant', timestamp: base + 112_000 }
      ],
      's-legacy'
    )
    expect(legacy).toEqual([
      { tool: 'workbuddy', sessionId: 's-legacy', start: base + 1000, end: base + 100_000 },
      { tool: 'workbuddy', sessionId: 's-legacy', start: base + 100_000, end: base + 112_001 }
    ])
  })
})
