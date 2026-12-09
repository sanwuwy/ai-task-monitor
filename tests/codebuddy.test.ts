import { describe, expect, it } from 'vitest'
import {
  buildCodeBuddyDelta,
  extractCodeBuddyJsonlSpans,
  isIgnoredCodeBuddyJsonl,
  parseCodeBuddyLine
} from '../src/main/adapters/codebuddy/parser'
import { parseCbIdeSnapshot } from '../src/main/collectors/codebuddy-ide'
import { emptyUsage } from '../src/main/adapters/base'
import { TaskMachine } from '../src/main/core/task-machine'
import { DEFAULT_SETTINGS, PRICING_SEED } from '../src/shared/defaults'

describe('CodeBuddy 5.0 路径过滤与解析', () => {
  it('忽略临时目录 -T 下的 prewarm 文件，保留正常项目路径', () => {
    expect(
      isIgnoredCodeBuddyJsonl(
        'private-var-folders-jx-y_kpdpx10vb9h7dt5rb6fmk40000gn-T/01a2596a-f1b2-705e-8b43-ecf2222fd3ac.jsonl'
      )
    ).toBe(true)
    expect(
      isIgnoredCodeBuddyJsonl('Users-demo-CodeBuddy-task-time-record/24d1221f-415e-483d-8530-09d4d7a9a611.jsonl')
    ).toBe(false)
  })

  it('采集 function_call 步骤用量并使用 miss 或减去 cacheWrite 避免重复计费', () => {
    const line = {
      type: 'function_call',
      id: 'fc-1',
      sessionId: 'sess-50',
      timestamp: 1796629900000,
      cwd: '/Users/demo/project-a',
      providerData: {
        messageId: 'msg-step-1',
        model: 'claude-opus-5.5',
        rawUsage: {
          prompt_tokens: 48692,
          completion_tokens: 959,
          prompt_cache_hit_tokens: 21174,
          prompt_cache_write_tokens: 24421,
          prompt_cache_miss_tokens: 3097
        }
      }
    }
    const parsed = parseCodeBuddyLine(line)
    expect(parsed).not.toBeNull()
    const delta = buildCodeBuddyDelta(parsed!, {
      sessionId: 'sess-50',
      relPath: 'project-a/sess-50.jsonl',
      offset: 120,
      aiTitle: '更换关联命令'
    })

    expect(delta).toMatchObject({
      tool: 'codebuddy',
      externalSessionId: 'sess-50',
      title: '更换关联命令',
      authoritativeTitle: true,
      project: 'project-a',
      model: 'claude-opus-5.5',
      inputTokens: 3097,
      cacheReadTokens: 21174,
      cacheWriteTokens: 24421,
      outputTokens: 959,
      keepSession: true,
      tokensSource: 'native',
      dedupeKey: 'msg:msg-step-1'
    })
  })

  it('缺失 prompt_cache_miss_tokens 时同时减去 cacheRead 与 cacheWrite', () => {
    const parsed = parseCodeBuddyLine({
      type: 'message',
      role: 'assistant',
      timestamp: 1796629905000,
      providerData: {
        messageId: 'msg-step-2',
        model: 'claude-sonnet-5.5',
        rawUsage: {
          prompt_tokens: 50000,
          completion_tokens: 500,
          prompt_cache_hit_tokens: 20000,
          prompt_cache_write_tokens: 25000
        }
      }
    })
    expect(parsed?.kind).toBe('usage')
    if (parsed?.kind === 'usage') {
      expect(parsed.inputTokens).toBe(5000)
      expect(parsed.cacheReadTokens).toBe(20000)
      expect(parsed.cacheWriteTokens).toBe(25000)
    }
  })

  it('4.x 转换日志中同一 messageId 出现在 reasoning 与 function_call 时生成相同去重键', () => {
    const reasoning = parseCodeBuddyLine({
      type: 'reasoning',
      id: 'row-r',
      timestamp: 1794916400000,
      providerData: {
        messageId: 'c0a1bafa6bd24fadaa',
        model: 'claude-opus-5.5',
        rawUsage: { prompt_tokens: 1000, completion_tokens: 100, prompt_cache_hit_tokens: 200 }
      }
    })
    const fc = parseCodeBuddyLine({
      type: 'function_call',
      id: 'row-fc',
      timestamp: 1794916400000,
      providerData: {
        messageId: 'c0a1bafa6bd24fadaa',
        model: 'claude-opus-5.5',
        rawUsage: { prompt_tokens: 1000, completion_tokens: 100, prompt_cache_hit_tokens: 200 }
      }
    })
    const d1 = buildCodeBuddyDelta(reasoning!, { sessionId: 's', relPath: 'a.jsonl', offset: 0 })
    const d2 = buildCodeBuddyDelta(fc!, { sessionId: 's', relPath: 'a.jsonl', offset: 200 })
    expect(d1.dedupeKey).toBe('msg:c0a1bafa6bd24fadaa')
    expect(d2.dedupeKey).toBe('msg:c0a1bafa6bd24fadaa')
  })

  it('正确识别 ai-title、过滤 skipRun 用户消息，并解析 acp-terminal-state/turn-metrics', () => {
    const title = parseCodeBuddyLine({ type: 'ai-title', aiTitle: '新会话名', timestamp: 1000 })
    expect(title).toMatchObject({ kind: 'title', title: '新会话名' })

    expect(
      parseCodeBuddyLine({
        type: 'message',
        role: 'user',
        timestamp: 2000,
        providerData: { skipRun: true }
      })
    ).toBeNull()

    const user = parseCodeBuddyLine({
      type: 'message',
      role: 'user',
      timestamp: 3000,
      providerData: { conversationRequestId: 'req-1' }
    })
    expect(buildCodeBuddyDelta(user!, { sessionId: 's', relPath: 'a.jsonl', offset: 0 })).toMatchObject({
      turnStart: true,
      allowCreate: true,
      keepSession: true,
      skipEventLog: true
    })

    const endAcp = parseCodeBuddyLine({
      type: 'acp-terminal-state',
      stopReason: 'end_turn',
      requestId: 'req-1',
      timestamp: 9000
    })
    expect(buildCodeBuddyDelta(endAcp!, { sessionId: 's', relPath: 'a.jsonl', offset: 0 })).toMatchObject({
      turnEnd: true,
      endSignal: true,
      keepSession: true
    })

    const endMetrics = parseCodeBuddyLine({ type: 'turn-metrics', id: 'tm-1', timestamp: 12000 })
    expect(endMetrics).toMatchObject({ kind: 'turn_end', endKey: 'tm-1' })
  })

  it('extractCodeBuddyJsonlSpans 正确还原多轮并跳过 skipRun 命令', () => {
    const base = 1_796_629_800_000
    const spans = extractCodeBuddyJsonlSpans(
      [
        { type: 'message', role: 'user', timestamp: base + 1000, providerData: { skipRun: true } },
        { type: 'message', role: 'user', timestamp: base + 10_000, providerData: { conversationRequestId: 'r1' } },
        { type: 'function_call', timestamp: base + 12_000, providerData: { rawUsage: { prompt_tokens: 100, completion_tokens: 10 } } },
        { type: 'acp-terminal-state', stopReason: 'end_turn', requestId: 'r1', timestamp: base + 20_000 },
        { type: 'message', role: 'user', timestamp: base + 30_000, providerData: { conversationRequestId: 'r2' } },
        { type: 'turn-metrics', id: 'tm-2', timestamp: base + 35_000 }
      ],
      'sess-1'
    )
    expect(spans).toEqual([
      { tool: 'codebuddy', sessionId: 'sess-1', start: base + 10_000, end: base + 20_000 },
      { tool: 'codebuddy', sessionId: 'sess-1', start: base + 30_000, end: base + 35_000 }
    ])
  })
})

describe('CodeBuddy IDE 插件快照状态解析', () => {
  it('未完成且无 usage 的末条请求判定为 active=true 且 terminal=false', () => {
    const snap = parseCbIdeSnapshot(
      JSON.stringify({
        requests: [{ id: 'r1', type: 'craft', state: 'running' }]
      }),
      'conv-1',
      1_796_803_686_000
    )
    expect(snap.active).toBe(true)
    expect(snap.terminal).toBe(false)
    expect(snap.latestRequestId).toBe('r1')
    expect(snap.requests).toHaveLength(0)

    const noState = parseCbIdeSnapshot(
      JSON.stringify({
        requests: [{ id: 'r1', type: 'craft' }]
      }),
      'conv-1',
      1_796_803_686_000
    )
    expect(noState.active).toBe(true)
    expect(noState.terminal).toBe(false)

    const empty = parseCbIdeSnapshot(JSON.stringify({ requests: [] }), 'conv-1', 1_796_803_686_000)
    expect(empty.active).toBe(false)
    expect(empty.terminal).toBe(false)
  })

  it('complete 且带 usage 的末条请求判定为 active=false, terminal=true 并归一化用量', () => {
    const snap = parseCbIdeSnapshot(
      JSON.stringify({
        requests: [
          {
            id: 'r1',
            type: 'craft',
            state: 'complete',
            startedAt: 1_796_803_686_057,
            usage: {
              inputTokens: 1554680,
              outputTokens: 14582,
              cacheTokens: 1468288,
              cachedWriteTokens: 0,
              cachedMissTokens: 86392
            }
          }
        ]
      }),
      'conv-1',
      1_796_803_707_534
    )
    expect(snap.active).toBe(false)
    expect(snap.terminal).toBe(true)
    expect(snap.latestRequestId).toBe('r1')
    expect(snap.requests).toHaveLength(1)
    expect(snap.requests[0].usage).toEqual({
      input: 86392,
      output: 14582,
      cacheRead: 1468288,
      cacheWrite: 0
    })
  })

  it('cancelled / error 终态判定为 active=false 且 terminal=true（即使无 usage）', () => {
    const cancelled = parseCbIdeSnapshot(
      JSON.stringify({ requests: [{ id: 'r1', state: 'cancelled' }] }),
      'c',
      1000
    )
    expect(cancelled.active).toBe(false)
    expect(cancelled.terminal).toBe(true)
    expect(cancelled.latestRequestId).toBe('r1')

    const failed = parseCbIdeSnapshot(
      JSON.stringify({ requests: [{ id: 'r1', state: 'error' }] }),
      'c',
      1000
    )
    expect(failed.active).toBe(false)
    expect(failed.terminal).toBe(true)
    expect(failed.latestRequestId).toBe('r1')
  })

  it('TaskMachine: 重启恢复的静默 IDE 任务在收到明确终态增量后立刻收尾', () => {
    const machine = new TaskMachine({
      settings: () => DEFAULT_SETTINGS,
      pricing: () => PRICING_SEED
    })
    const baseTs = 1_796_807_035_000
    machine.hydrate([
      {
        id: 'codebuddy:conv-restart',
        tool: 'codebuddy',
        externalSessionId: 'conv-restart',
        title: 'Audio export preload log analysis',
        model: 'hy4std',
        status: 'idle',
        startedAt: baseTs - 3_600_000,
        lastEventAt: baseTs + 62_000,
        durationMs: 3_662_000,
        inputTokens: 14929,
        outputTokens: 4832,
        cacheReadTokens: 971840,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        costUsd: 0.1,
        costKnown: true,
        cacheHitRate: 0.98,
        tokensSource: 'native',
        eventCount: 2,
        alerts: [],
        stateSource: 'io',
        lastStateAt: baseTs + 8_000,
        turnStartedAt: baseTs,
        turnEndedAt: baseTs + 62_000,
        turnInputTokens: 14929,
        turnOutputTokens: 4832,
        turnCacheReadTokens: 971840,
        turnCacheWriteTokens: 0,
        turnCostUsd: 0.1
      }
    ])

    // 模拟监控重启后扫描 index.json 发现末条已 complete，推送 turnEnd + endSignal
    machine.ingest({
      tool: 'codebuddy',
      externalSessionId: 'conv-restart',
      ts: baseTs + 62_000,
      tokensSource: 'unavailable',
      skipEventLog: true,
      turnEnd: true,
      endSignal: true,
      keepSession: true,
      dedupeKey: 'cbide:end:conv-restart:req-1',
      ...emptyUsage()
    })

    const task = machine.getTask('codebuddy:conv-restart')
    expect(task?.status).toBe('ended')
    expect(task?.endedAt).toBe(baseTs + 62_000)
  })

  it('TaskMachine: 无 usage 终态能结束已有运行中任务，但不会给历史空会话新建幽灵任务', () => {
    const machine = new TaskMachine({
      settings: () => DEFAULT_SETTINGS,
      pricing: () => PRICING_SEED
    })
    const startTs = Date.now() - 10_000

    machine.ingest({
      tool: 'codebuddy',
      externalSessionId: 'conv-active',
      ts: startTs,
      tokensSource: 'unavailable',
      skipEventLog: true,
      forceActive: true,
      allowCreate: true,
      keepSession: true,
      dedupeKey: 'cbide:new:conv-active',
      ...emptyUsage()
    })
    expect(machine.getTask('codebuddy:conv-active')?.status).toBe('running')

    // 无 usage 终态（取消/报错）推送不带 allowCreate 的 endSignal
    machine.ingest({
      tool: 'codebuddy',
      externalSessionId: 'conv-active',
      ts: startTs + 5_000,
      tokensSource: 'unavailable',
      skipEventLog: true,
      endSignal: true,
      keepSession: true,
      dedupeKey: 'cbide:end:conv-active:req-cancel',
      ...emptyUsage()
    })
    expect(machine.getTask('codebuddy:conv-active')?.status).toBe('ended')

    // 从未建过任务的历史空会话不应产生幽灵任务
    const orphan = machine.ingest({
      tool: 'codebuddy',
      externalSessionId: 'conv-orphan',
      ts: startTs,
      tokensSource: 'unavailable',
      skipEventLog: true,
      endSignal: true,
      keepSession: true,
      dedupeKey: 'cbide:end:conv-orphan:req-cancel',
      ...emptyUsage()
    })
    expect(orphan.applied).toBe(false)
    expect(machine.getTask('codebuddy:conv-orphan')).toBeNull()
  })

  it('TaskMachine: 长耗时步骤超时未写盘仅转入 idle，不提前 ended，恢复写入后回到 running', () => {
    const machine = new TaskMachine({
      settings: () => DEFAULT_SETTINGS,
      pricing: () => PRICING_SEED
    })
    const t0 = 1_796_807_000_000

    machine.applyState({
      tool: 'codebuddy',
      sessionId: 'conv-long',
      phase: 'active',
      ts: t0,
      source: 'io',
      keepSession: true
    })
    expect(machine.getTask('codebuddy:conv-long')?.status).toBe('running')

    // 超过 idleThresholdMs（90s）和 freshWindow（120s），因 snapshot.active 仍为 true 不发 endSignal
    machine.tick(t0 + 130_000)
    expect(machine.getTask('codebuddy:conv-long')?.status).toBe('idle')

    // 插件恢复写盘后再次收到 active，回到 running
    machine.applyState({
      tool: 'codebuddy',
      sessionId: 'conv-long',
      phase: 'active',
      ts: t0 + 150_000,
      source: 'io',
      keepSession: true
    })
    expect(machine.getTask('codebuddy:conv-long')?.status).toBe('running')
  })
})
