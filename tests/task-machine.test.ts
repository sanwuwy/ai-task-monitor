import { describe, expect, it } from 'vitest'
import type { AppSettings, PricingRow, UsageDelta } from '@shared/types'
import { DEFAULT_SETTINGS } from '@shared/defaults'
import { TaskMachine } from '../src/main/core/task-machine'

const SETTINGS: AppSettings = { ...DEFAULT_SETTINGS, idleThresholdMs: 90_000 }
const PRICING: PricingRow[] = [
  { id: 'codex', provider: 'OpenAI', match: 'codex-*', inputPerM: 1, outputPerM: 10, cacheReadPerM: 0.1, cacheWritePerM: 1, status: 'verified' },
  { id: 'gpt5mini', provider: 'OpenAI', match: 'gpt-5-mini*', inputPerM: 0.25, outputPerM: 2, cacheReadPerM: 0.025, cacheWritePerM: 0, status: 'verified' },
  { id: 'fallback', provider: '未知', match: '*', inputPerM: 0, outputPerM: 0, cacheReadPerM: 0, cacheWritePerM: 0, status: 'pending' }
]

function makeMachine(): TaskMachine {
  return new TaskMachine({ settings: () => SETTINGS, pricing: () => PRICING })
}

function delta(patch: Partial<UsageDelta> & { ts: number }): UsageDelta {
  return {
    tool: 'codex',
    externalSessionId: 'sess-1',
    inputTokens: 1000,
    outputTokens: 100,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    tokensSource: 'native',
    model: 'codex-mini',
    dedupeKey: `k-${patch.ts}`,
    ...patch
  }
}

describe('TaskMachine 任务切分', () => {
  it('同一连续活动段合并为一个任务', () => {
    const machine = makeMachine()
    const t0 = Date.now()
    machine.ingest(delta({ ts: t0 }))
    machine.ingest(delta({ ts: t0 + 30_000, dedupeKey: 'b' }))
    machine.ingest(delta({ ts: t0 + 60_000, dedupeKey: 'c' }))

    const tasks = machine.list()
    expect(tasks).toHaveLength(1)
    expect(tasks[0].eventCount).toBe(3)
    expect(tasks[0].inputTokens).toBe(3000)
  })

  it('间隔超过 10 分钟切分为新任务', () => {
    const machine = makeMachine()
    const t0 = Date.now() - 20 * 60_000
    machine.ingest(delta({ ts: t0 }))
    const result = machine.ingest(delta({ ts: t0 + 15 * 60_000, dedupeKey: 'late' }))

    expect(machine.list()).toHaveLength(2)
    expect(result.taskId).toContain('~')
  })

  it('重复 dedupeKey 被忽略', () => {
    const machine = makeMachine()
    const t0 = Date.now()
    const first = machine.ingest(delta({ ts: t0, dedupeKey: 'same' }))
    const second = machine.ingest(delta({ ts: t0, dedupeKey: 'same' }))

    expect(first.applied).toBe(true)
    expect(second.applied).toBe(false)
    expect(machine.list()[0].inputTokens).toBe(1000)
  })
})

describe('TaskMachine 历史回填', () => {
  it('明显早于当前的事件直接结算，且时长随活动段延伸', () => {
    const machine = makeMachine()
    const start = Date.now() - 3_600_000
    machine.ingest(delta({ ts: start }))
    expect(machine.list()[0].status).toBe('ended')

    machine.ingest(delta({ ts: start + 5 * 60_000, dedupeKey: 'later' }))
    const task = machine.list()[0]
    expect(task.status).toBe('ended')
    expect(task.durationMs).toBe(5 * 60_000)
  })

  it('回填不会把旧任务标记为运行中', () => {
    const machine = makeMachine()
    machine.ingest(delta({ ts: Date.now() - 86_400_000 }))
    expect(machine.summary().runningCount).toBe(0)
  })
})

describe('TaskMachine 状态迁移', () => {
  it('超过空闲窗口转为 idle', () => {
    const machine = makeMachine()
    const t0 = Date.now()
    machine.ingest(delta({ ts: t0 }))
    machine.tick(t0 + 100_000)
    expect(machine.list()[0].status).toBe('idle')
  })

  it('结束后 duration 冻结', () => {
    const machine = makeMachine()
    const t0 = Date.now()
    const { taskId } = machine.ingest(delta({ ts: t0 }))
    const task = machine.getTask(taskId)
    expect(task).not.toBeNull()
    machine.endTask(task!, t0 + 120_000)
    machine.tick(t0 + 600_000)
    expect(machine.getTask(taskId)?.durationMs).toBe(120_000)
  })
})

describe('TaskMachine 计费与汇总', () => {
  it('native 数据源按价目表计价', () => {
    const machine = makeMachine()
    machine.ingest(delta({ ts: Date.now(), inputTokens: 1_000_000, outputTokens: 0 }))
    expect(machine.list()[0].costUsd).toBeCloseTo(1, 5)
  })

  it('partial 数据源不产生费用', () => {
    const machine = makeMachine()
    machine.ingest(
      delta({ ts: Date.now(), tokensSource: 'partial', inputTokens: 1_000_000, externalSessionId: 'wb-1' })
    )
    expect(machine.list()[0].costUsd).toBe(0)
  })

  it('「待确认」价目下不产生费用且 costKnown 为 false', () => {
    const machine = new TaskMachine({
      settings: () => SETTINGS,
      pricing: () => [
        { id: 'codex-pending', provider: 'OpenAI', match: 'codex-*', inputPerM: 0, outputPerM: 0, cacheReadPerM: 0, cacheWritePerM: 0, status: 'pending' },
        { id: 'fallback', provider: '未知', match: '*', inputPerM: 0, outputPerM: 0, cacheReadPerM: 0, cacheWritePerM: 0, status: 'pending' }
      ]
    })
    machine.ingest(delta({ ts: Date.now(), inputTokens: 1_000_000 }))
    const task = machine.list()[0]
    expect(task.costKnown).toBe(false)
    expect(task.costUsd).toBe(0)
  })

  it('心跳给出早于首个事件的真实开始时间', () => {
    const machine = makeMachine()
    const started = Date.now() - 10 * 60_000
    machine.ingest(
      delta({
        ts: Date.now(),
        startedAtHint: started,
        tokensSource: 'unavailable',
        externalSessionId: 'hb-session'
      })
    )
    const task = machine.list()[0]
    expect(task.startedAt).toBe(started)
    expect(task.durationMs).toBeGreaterThanOrEqual(10 * 60_000)
  })

  it('历史回填事件不会污染当前活动段', () => {
    const machine = makeMachine()
    const now = Date.now()
    machine.ingest(delta({ ts: now, dedupeKey: 'live' }))
    const liveId = machine.list()[0].id

    // 合并进来的子代理可能在昨天写过日志，这些事件必须单独归入历史任务
    machine.ingest(delta({ ts: now - 20 * 3_600_000, inputTokens: 500, dedupeKey: 'old' }))

    const tasks = machine.list()
    const live = tasks.find((task) => task.id === liveId)
    const backfill = tasks.find((task) => task.id !== liveId)

    expect(live?.inputTokens).toBe(1000)
    expect(live?.eventCount).toBe(1)
    expect(backfill?.inputTokens).toBe(500)
    expect(backfill?.status).toBe('ended')
    expect(backfill?.id).toContain('~h')
  })

  it('汇总只统计当天启动的任务', () => {
    const machine = makeMachine()
    machine.ingest(delta({ ts: Date.now() }))
    machine.ingest(delta({ ts: Date.now() - 3 * 86_400_000, dedupeKey: 'old', externalSessionId: 'sess-2' }))
    const summary = machine.summary()
    expect(summary.todayTasks).toBe(1)
    expect(summary.todayInputTokens).toBe(1000)
  })

  it('运行时状态信号直接决定状态，不与日志事件混淆', () => {
    const machine = makeMachine()
    const now = Date.now()

    machine.applyState({
      tool: 'claude-code',
      sessionId: 'hook-session',
      phase: 'start',
      ts: now,
      source: 'hook'
    })
    const running = machine.list()[0]
    expect(running.status).toBe('running')
    expect(running.stateSource).toBe('hook')

    // 日志里有事件也不能改变 hook 给出的状态
    machine.ingest(delta({ ts: now + 1_000, tool: 'claude-code', externalSessionId: 'hook-session' }))
    expect(machine.list()[0].status).toBe('running')

    machine.applyState({
      tool: 'claude-code',
      sessionId: 'hook-session',
      phase: 'end',
      ts: now + 5_000,
      source: 'hook'
    })
    const ended = machine.list()[0]
    expect(ended.status).toBe('ended')
    expect(ended.endedAt).toBe(now + 5_000)
  })

  it('状态来源只升不降：hook 不被进程探活覆盖', () => {
    const machine = makeMachine()
    const now = Date.now()
    machine.applyState({ tool: 'codex', sessionId: 's', phase: 'start', ts: now, source: 'hook' })
    machine.applyState({ tool: 'codex', sessionId: 's', phase: 'active', ts: now + 1000, source: 'process' })
    expect(machine.list()[0].stateSource).toBe('hook')
  })

  it('本轮开始时间随新的问答重置，不等于会话开始时间', () => {
    const machine = makeMachine()
    const t0 = Date.now() - 30 * 60_000
    machine.ingest(delta({ ts: t0, dedupeKey: 'a' }))
    const first = machine.list()[0]
    expect(first.turnStartedAt).toBe(t0)

    // 用户 3 分钟后再次提问（同一活动段内）
    machine.ingest(delta({ ts: t0 + 3 * 60_000, turnStart: true, dedupeKey: 'b' }))
    const second = machine.list()[0]
    expect(second.turnStartedAt).toBe(t0 + 3 * 60_000)
    expect(second.startedAt).toBe(t0)
  })

  it('模型迟到时同步补算累计费用与本轮费用', () => {
    const machine = makeMachine()
    const t0 = Date.now()
    machine.ingest(
      delta({
        ts: t0,
        externalSessionId: 'late-model',
        model: undefined,
        inputTokens: 1_000_000,
        outputTokens: 0,
        dedupeKey: 'e1'
      })
    )
    expect(machine.list()[0].costUsd).toBe(0)
    expect(machine.list()[0].turnCostUsd).toBe(0)

    machine.ingest(
      delta({
        ts: t0 + 1000,
        externalSessionId: 'late-model',
        model: 'codex-mini',
        inputTokens: 1_000_000,
        outputTokens: 0,
        dedupeKey: 'e2'
      })
    )
    const task = machine.list()[0]
    expect(task.costUsd).toBeCloseTo(2, 5)
    expect(task.turnCostUsd).toBeCloseTo(2, 5)
  })

  it('已结束任务收到更晚的新用量后拉回运行中并清掉 endedAt', () => {
    const machine = makeMachine()
    const t0 = Date.now() - 5000
    machine.ingest(
      delta({
        ts: t0,
        externalSessionId: 'resume-sess',
        keepSession: true,
        endSignal: true,
        dedupeKey: 'end-1'
      })
    )
    expect(machine.list()[0].status).toBe('ended')
    expect(machine.list()[0].endedAt).toBe(t0)

    machine.ingest(
      delta({
        ts: t0 + 3000,
        externalSessionId: 'resume-sess',
        keepSession: true,
        dedupeKey: 'resume-2'
      })
    )
    const resumed = machine.list()[0]
    expect(resumed.status).toBe('running')
    expect(resumed.endedAt).toBeUndefined()
  })

  it('纯元信息补录不推进历史任务的 lastEventAt 也不复活已结束状态', () => {
    const machine = makeMachine()
    const oldTs = Date.now() - 10 * 86_400_000
    machine.ingest(
      delta({
        ts: oldTs,
        tool: 'codebuddy',
        externalSessionId: 'old-cb',
        model: undefined,
        title: '旧名',
        keepSession: true,
        dedupeKey: 'usage-old'
      })
    )
    const before = machine.list()[0]
    expect(before.status).toBe('ended')
    expect(before.lastEventAt).toBe(oldTs)

    // 几天后适配器补录模型/权威标题（使用 Date.now()，无用量、无轮次信号）
    machine.ingest(
      delta({
        ts: Date.now(),
        tool: 'codebuddy',
        externalSessionId: 'old-cb',
        model: 'codex-mini',
        title: '权威新名',
        authoritativeTitle: true,
        keepSession: true,
        skipEventLog: true,
        tokensSource: 'unavailable',
        inputTokens: 0,
        outputTokens: 0,
        dedupeKey: 'meta-sync'
      })
    )
    const after = machine.list()[0]
    expect(after.title).toBe('权威新名')
    expect(after.model).toBe('codex-mini')
    expect(after.costKnown).toBe(true)
    expect(after.status).toBe('ended')
    expect(after.lastEventAt).toBe(oldTs)
    expect(after.endedAt).toBe(oldTs)
  })

  it('summary().runningCostUsd 仅汇总进行中任务的当前轮次费用', () => {
    const machine = makeMachine()
    const t0 = Date.now() - 10_000

    // 第 1 轮产生 $1 费用（codex-mini 测试夹具输入 $1/M）
    machine.ingest(
      delta({
        ts: t0,
        externalSessionId: 'multi-turn-cost',
        inputTokens: 1_000_000,
        outputTokens: 0,
        dedupeKey: 'turn1-u1'
      })
    )
    expect(machine.list()[0].costUsd).toBeCloseTo(1, 5)
    expect(machine.summary(t0 + 1_000).runningCostUsd).toBeCloseTo(1, 5)

    // 新开第 2 轮（先发送 turnStart 信号，再接收第 2 轮的 $0.25 用量事件，会话累计 $1.25）
    machine.ingest(
      delta({
        ts: t0 + 5_000,
        externalSessionId: 'multi-turn-cost',
        turnStart: true,
        inputTokens: 0,
        outputTokens: 0,
        dedupeKey: 'turn2-start'
      })
    )
    machine.ingest(
      delta({
        ts: t0 + 6_000,
        externalSessionId: 'multi-turn-cost',
        inputTokens: 250_000,
        outputTokens: 0,
        dedupeKey: 'turn2-u1'
      })
    )
    const task = machine.list()[0]
    expect(task.status).toBe('running')
    expect(task.costUsd).toBeCloseTo(1.25, 5)
    expect(task.turnCostUsd).toBeCloseTo(0.25, 5)
    expect(machine.summary(t0 + 7_000).runningCostUsd).toBeCloseTo(0.25, 5)
  })

  it('keepTaskModel=true 时保留父任务主模型并按子事件自身模型计费', () => {
    const machine = makeMachine()
    const t0 = Date.now() - 5_000
    machine.ingest(
      delta({
        ts: t0,
        externalSessionId: 'sub-model-sess',
        model: 'codex-mini',
        inputTokens: 1_000_000,
        outputTokens: 0,
        dedupeKey: 'main-1'
      })
    )
    machine.ingest(
      delta({
        ts: t0 + 1_000,
        externalSessionId: 'sub-model-sess',
        model: 'gpt-5-mini',
        keepTaskModel: true,
        inputTokens: 1_000_000,
        outputTokens: 0,
        dedupeKey: 'sub-1'
      })
    )
    const task = machine.list()[0]
    expect(task.model).toBe('codex-mini')
    expect(task.costUsd).toBeCloseTo(1 + 0.25, 5)
  })

  it('allowUpdate=true 时同 dedupeKey 按更大用量差值升级且不重复计 eventCount', () => {
    const machine = makeMachine()
    const t0 = Date.now() - 5_000
    machine.ingest(
      delta({
        ts: t0,
        tool: 'claude-code',
        externalSessionId: 'cc-stream',
        model: 'codex-mini',
        inputTokens: 1000,
        outputTokens: 5,
        dedupeKey: 'msg:m1',
        allowUpdate: true
      })
    )
    // 同 message.id 收到流式最终行（output=205）
    const res = machine.ingest(
      delta({
        ts: t0 + 500,
        tool: 'claude-code',
        externalSessionId: 'cc-stream',
        model: 'codex-mini',
        inputTokens: 1000,
        outputTokens: 205,
        dedupeKey: 'msg:m1',
        allowUpdate: true
      })
    )
    // 再次到达相同/更小值不重复计
    const resDup = machine.ingest(
      delta({
        ts: t0 + 600,
        tool: 'claude-code',
        externalSessionId: 'cc-stream',
        model: 'codex-mini',
        inputTokens: 1000,
        outputTokens: 205,
        dedupeKey: 'msg:m1',
        allowUpdate: true
      })
    )
    expect(res.applied).toBe(true)
    expect(resDup.applied).toBe(false)
    const task = machine.list()[0]
    expect(task.eventCount).toBe(1)
    expect(task.inputTokens).toBe(1000)
    expect(task.outputTokens).toBe(205)
    expect(task.costUsd).toBeCloseTo((1000 / 1e6) * 1 + (205 / 1e6) * 10, 6)
  })
})
