import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { StateSignal, UsageDelta } from '@shared/types'
import { DEFAULT_SETTINGS } from '@shared/defaults'
import {
  CodexAdapter,
  inspectCodexSessionMeta,
  isInjectedCodexUserText
} from '../src/main/adapters/codex'
import type { AdapterContext } from '../src/main/adapters/base'
import type { LineContext } from '../src/main/collectors/jsonl-tailer'
import {
  forEachJsonlLine,
  scanCodexRolloutFile,
  shouldAppendCurrentTurn
} from '../src/main/core/turn-backfill'

const tempDirs: string[] = []

afterEach(async () => {
  vi.useRealTimers()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

type CodexAdapterTestAccess = {
  ctx: AdapterContext
  handleLine: (line: string, meta: LineContext) => void
}

function makeAdapter() {
  const deltas: UsageDelta[] = []
  const signals: StateSignal[] = []
  const adapter = new CodexAdapter()
  const ctx: AdapterContext = {
    settings: () => DEFAULT_SETTINGS,
    pricing: () => [],
    emit: (delta) => deltas.push(delta),
    emitState: (signal) => signals.push(signal),
    cursors: { get: () => null, set: () => undefined },
    reportError: () => undefined,
    isPaused: () => false
  }
  const internal = adapter as unknown as CodexAdapterTestAccess
  internal.ctx = ctx
  return {
    deltas,
    signals,
    feed: (relPath: string, lines: Array<Record<string, unknown>>, mtimeMs = Date.now()) => {
      lines.forEach((obj, idx) => {
        internal.handleLine(JSON.stringify(obj), {
          filePath: `/tmp/codex/${relPath}`,
          relPath,
          offset: idx * 100,
          mtimeMs
        })
      })
    }
  }
}

describe('Codex 注入消息与会话角色判定', () => {
  it('过滤系统注入与轮内交互回复，保留真实用户输入', () => {
    expect(isInjectedCodexUserText('')).toBe(true)
    expect(isInjectedCodexUserText('   \n  ')).toBe(true)
    expect(isInjectedCodexUserText('<environment_context>\n<cwd>/tmp</cwd>')).toBe(true)
    expect(isInjectedCodexUserText('<user_instructions>rules</user_instructions>')).toBe(true)
    expect(isInjectedCodexUserText('<subagent_notification>done</subagent_notification>')).toBe(true)
    expect(isInjectedCodexUserText('<turn_aborted>stop</turn_aborted>')).toBe(true)
    expect(isInjectedCodexUserText('<permissions instructions>ok</permissions instructions>')).toBe(true)
    expect(isInjectedCodexUserText('<collaboration_mode>default</collaboration_mode>')).toBe(true)

    expect(
      isInjectedCodexUserText('<send_user_message_question_reply>选项 A</send_user_message_question_reply>')
    ).toBe(false)
    expect(isInjectedCodexUserText('帮我排查为什么统计了 5 轮')).toBe(false)
  })

  it('正确识别主会话、guardian_review 与子代理线程', () => {
    expect(
      inspectCodexSessionMeta({ id: 'main-1', thread_source: 'user', source: 'vscode' })
    ).toEqual({ isGuardian: false, isSubagent: false, parentId: undefined })

    expect(
      inspectCodexSessionMeta({
        id: 'guard-1',
        parent_thread_id: 'main-1',
        thread_source: 'guardian_review'
      })
    ).toMatchObject({ isGuardian: true, isSubagent: false })

    expect(
      inspectCodexSessionMeta({
        id: 'guard-2',
        source: { subagent: { other: 'guardian' } }
      })
    ).toMatchObject({ isGuardian: true, isSubagent: false })

    expect(
      inspectCodexSessionMeta({
        id: 'sub-1',
        parent_thread_id: 'main-1',
        thread_source: 'subagent'
      })
    ).toEqual({ isGuardian: false, isSubagent: true, parentId: 'main-1' })

    expect(
      inspectCodexSessionMeta({
        id: 'sub-2',
        source: { subagent: { thread_spawn: { parent_thread_id: 'main-1' } } }
      })
    ).toEqual({ isGuardian: false, isSubagent: true, parentId: 'main-1' })

    expect(
      inspectCodexSessionMeta({
        id: 'att-1',
        attached_thread: true,
        forked_from_id: 'main-1',
        thread_source: 'user'
      })
    ).toEqual({ isGuardian: false, isSubagent: true, parentId: 'main-1' })

    expect(
      inspectCodexSessionMeta({
        id: 'att-2',
        attached_thread: true,
        history_base: { thread_id: 'main-1' },
        thread_source: 'user'
      })
    ).toEqual({ isGuardian: false, isSubagent: true, parentId: 'main-1' })

    // 普通手动 fork（无 attached_thread: true）仍为独立会话
    expect(
      inspectCodexSessionMeta({
        id: 'fork-1',
        forked_from_id: 'main-1',
        thread_source: 'user'
      })
    ).toEqual({ isGuardian: false, isSubagent: false, parentId: undefined })
  })
})

describe('CodexAdapter 子代理归并与轮次边界隔离', () => {
  it('主会话 2 次普通输入 + 1 次问答回复产生 3 轮，子代理仅归并 token 不开轮/不收口/不改模型', () => {
    const { deltas, feed } = makeAdapter()
    const base = Date.now() - 60_000
    const iso = (offsetMs: number) => new Date(base + offsetMs).toISOString()
    const mainId = '01a25dd1-39e0-7b73-9b42-367ad74245a7'
    const mainRel = '2026/12/10/rollout-2026-12-10T10-38-44-01a25dd1-39e0-7b73-9b42-367ad74245a7.jsonl'
    const subRel = '2026/12/10/rollout-2026-12-10T10-39-25-01a25dd1-e172-7df3-8c6e-ace34cd72834.jsonl'
    const guardRel = '2026/12/10/rollout-2026-12-10T10-39-13-01a25dd1-b40b-7f33-bd7c-537992244034.jsonl'

    // 1) 主会话第 1 轮开始并收到第 1 次真实用户输入
    feed(mainRel, [
      {
        timestamp: iso(0),
        type: 'session_meta',
        payload: { id: mainId, cwd: '/repo/demo', model: 'gpt-5.3-codex', thread_source: 'user' }
      },
      { timestamp: iso(100), type: 'event_msg', payload: { type: 'task_started' } },
      {
        timestamp: iso(200),
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '环境注入\n<environment_context>' }] }
      },
      {
        timestamp: iso(300),
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '第 1 次真实提问' }] }
      }
    ])

    // 2) 子代理线程启动：L1 为子代理 meta，L2 为重放的父会话 meta（parent_thread_id 为空），
    //    随后重放父会话 user 消息（使用最新时间戳）并产生子代理 token 与 task_complete
    feed(subRel, [
      {
        timestamp: iso(5_000),
        type: 'session_meta',
        payload: {
          id: '01a25dd1-e172-7df3-8c6e-ace34cd72834',
          thread_source: 'subagent',
          source: { subagent: { thread_spawn: { parent_thread_id: mainId, depth: 1 } } }
        }
      },
      {
        timestamp: iso(5_001),
        type: 'session_meta',
        payload: { id: mainId, cwd: '/repo/demo', model: 'gpt-5.3-codex', thread_source: 'user' }
      },
      { timestamp: iso(5_002), type: 'event_msg', payload: { type: 'task_started' } },
      {
        timestamp: iso(5_003),
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '第 1 次真实提问' }] }
      },
      {
        timestamp: iso(6_000),
        type: 'turn_context',
        payload: { model: 'gpt-5-mini' }
      },
      {
        timestamp: iso(7_000),
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { last_token_usage: { input_tokens: 1500, cached_input_tokens: 1000, output_tokens: 200 } }
        }
      },
      { timestamp: iso(8_000), type: 'event_msg', payload: { type: 'task_complete' } }
    ])

    // 3) guardian_review 线程：全部跳过
    feed(guardRel, [
      {
        timestamp: iso(9_000),
        type: 'session_meta',
        payload: {
          id: '01a25dd1-b40b-7f33-bd7c-537992244034',
          parent_thread_id: mainId,
          thread_source: 'guardian_review',
          source: { subagent: { other: 'guardian' } }
        }
      },
      {
        timestamp: iso(9_500),
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { last_token_usage: { input_tokens: 9999, cached_input_tokens: 0, output_tokens: 999 } }
        }
      }
    ])

    // 4) 主会话第 1 轮结束，随后第 2 次用户输入 + 轮内交互回复 + 第 2 轮结束
    feed(mainRel, [
      {
        timestamp: iso(10_000),
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { last_token_usage: { input_tokens: 3000, cached_input_tokens: 2000, output_tokens: 400 } }
        }
      },
      { timestamp: iso(11_000), type: 'event_msg', payload: { type: 'task_complete' } },
      { timestamp: iso(20_000), type: 'event_msg', payload: { type: 'task_started' } },
      {
        timestamp: iso(20_100),
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '第 2 次真实提问' }] }
      },
      {
        timestamp: iso(22_000),
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: '<send_user_message_question_reply>确认</send_user_message_question_reply>' }]
        }
      },
      {
        timestamp: iso(25_000),
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { last_token_usage: { input_tokens: 2000, cached_input_tokens: 1200, output_tokens: 300 } }
        }
      },
      { timestamp: iso(26_000), type: 'event_msg', payload: { type: 'task_complete' } }
    ])

    // 主会话 2 次真实提问 + 1 次问答弹窗回复共发出 3 次 turnStart
    const turnStarts = deltas.filter((d) => d.turnStart)
    expect(turnStarts).toHaveLength(3)
    expect(turnStarts.map((d) => d.ts)).toEqual([base + 300, base + 20_100, base + 22_000])

    // 仅主会话的 task_complete 发出了 turnEnd / endSignal（共 2 次，子代理的未触发）
    const turnEnds = deltas.filter((d) => d.turnEnd)
    expect(turnEnds).toHaveLength(2)
    expect(turnEnds.map((d) => d.ts)).toEqual([base + 11_000, base + 26_000])
    expect(deltas.filter((d) => d.endSignal)).toHaveLength(2)

    // 子代理的 token_count（500 新增输入 + 1000 缓存读 + 200 输出）正确归并到了主会话，guardian 未计入
    const tokenEvents = deltas.filter(
      (d) => d.inputTokens + d.outputTokens + d.cacheReadTokens + d.cacheWriteTokens > 0
    )
    expect(tokenEvents).toHaveLength(3)
    expect(tokenEvents.every((d) => d.externalSessionId === mainId)).toBe(true)
    expect(tokenEvents[0]).toMatchObject({
      model: 'gpt-5-mini',
      keepTaskModel: true,
      inputTokens: 500,
      cacheReadTokens: 1000,
      outputTokens: 200
    })
    expect(tokenEvents[1].keepTaskModel).toBe(false)
    expect(tokenEvents[2].keepTaskModel).toBe(false)

    // 子代理不会推 model:... 事件去覆盖父任务主模型
    expect(deltas.some((d) => d.dedupeKey.startsWith('model:'))).toBe(false)
    // 子代理不会推 meta:... 事件
    expect(deltas.filter((d) => d.dedupeKey.startsWith('meta:'))).toHaveLength(1)
  })

  it('attached_thread=true 附属线程归并到原会话，不建独立任务、不开假轮次', () => {
    const { deltas, signals, feed } = makeAdapter()
    const base = Date.now() - 30_000
    const iso = (offsetMs: number) => new Date(base + offsetMs).toISOString()
    const mainId = '01a25e18-5c31-7990-864c-854d6a53c406'
    const attachedId = '01a25e1f-9ef7-7ab1-8780-168966136cbc'
    const attachedRel = `2026/12/10/rollout-2026-12-10T12-04-21-${attachedId}.jsonl`

    feed(attachedRel, [
      {
        timestamp: iso(0),
        type: 'session_meta',
        payload: {
          id: attachedId,
          attached_thread: true,
          forked_from_id: mainId,
          history_base: { thread_id: mainId },
          thread_source: 'user',
          cwd: '/repo/module-app'
        }
      },
      { timestamp: iso(50), type: 'event_msg', payload: { type: 'turn_aborted' } },
      {
        timestamp: iso(100),
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '重放用户输入' }] }
      },
      {
        timestamp: iso(200),
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: { last_token_usage: { input_tokens: 1200, cached_input_tokens: 800, output_tokens: 150 } }
        }
      }
    ])

    expect(deltas.every((d) => d.externalSessionId === mainId)).toBe(true)
    expect(deltas.some((d) => d.turnStart)).toBe(false)
    expect(deltas.some((d) => d.dedupeKey.startsWith('meta:'))).toBe(false)
    expect(signals).toHaveLength(0)

    const tokenEvents = deltas.filter((d) => d.inputTokens + d.outputTokens + d.cacheReadTokens > 0)
    expect(tokenEvents).toHaveLength(1)
    expect(tokenEvents[0]).toMatchObject({
      externalSessionId: mainId,
      keepTaskModel: true,
      inputTokens: 400,
      cacheReadTokens: 800,
      outputTokens: 150
    })
  })

  it('total_token_usage 差分按文件 relPath 隔离，主会话与子代理互不串扰', () => {
    const { deltas, feed } = makeAdapter()
    const base = Date.now() - 10_000
    const iso = (offsetMs: number) => new Date(base + offsetMs).toISOString()
    const mainId = '01a25e18-5c31-7990-864c-854d6a53c499'
    const mainRel = '2026/12/10/rollout-diff-main.jsonl'
    const subRel = '2026/12/10/rollout-diff-sub.jsonl'

    feed(mainRel, [
      { timestamp: iso(0), type: 'session_meta', payload: { id: mainId, thread_source: 'user' } },
      {
        timestamp: iso(100),
        type: 'event_msg',
        payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 10_000, cached_input_tokens: 6_000, output_tokens: 500 } } }
      }
    ])
    feed(subRel, [
      { timestamp: iso(200), type: 'session_meta', payload: { id: 'sub-diff', parent_thread_id: mainId, thread_source: 'subagent' } },
      {
        timestamp: iso(300),
        type: 'event_msg',
        payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 2_000, cached_input_tokens: 1_000, output_tokens: 100 } } }
      }
    ])
    feed(mainRel, [
      {
        timestamp: iso(400),
        type: 'event_msg',
        payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 11_500, cached_input_tokens: 7_000, output_tokens: 620 } } }
      }
    ])

    const toks = deltas.filter((d) => d.inputTokens + d.outputTokens + d.cacheReadTokens > 0)
    expect(toks).toHaveLength(3)
    expect(toks[0]).toMatchObject({ inputTokens: 4_000, cacheReadTokens: 6_000, outputTokens: 500 })
    expect(toks[1]).toMatchObject({ inputTokens: 1_000, cacheReadTokens: 1_000, outputTokens: 100 })
    expect(toks[2]).toMatchObject({ inputTokens: 500, cacheReadTokens: 1_000, outputTokens: 120 })
  })
})

describe('CodexAdapter 子代理 IO 信号约束', () => {
  it('仅当父会话活跃时子代理才发送 io 信号，主会话结束或未激活时禁止发送', () => {
    vi.useFakeTimers()
    const start = Date.UTC(2026, 11, 10, 12, 0, 0)
    vi.setSystemTime(start)

    const { signals, feed } = makeAdapter()
    const mainId = '01a25dd1-0000-0000-0000-000000000001'
    const orphanParentId = '01a25dd1-0000-0000-0000-000000000002'
    const mainRel = '2026/12/10/rollout-main.jsonl'
    const subRel = '2026/12/10/rollout-sub-1.jsonl'
    const orphanSubRel = '2026/12/10/rollout-sub-orphan.jsonl'

    // 1) 未激活的父会话：单独收到子代理写入不得触发 io 信号
    feed(
      orphanSubRel,
      [
        {
          timestamp: new Date(start).toISOString(),
          type: 'session_meta',
          payload: { id: 'sub-orphan', parent_thread_id: orphanParentId, thread_source: 'subagent' }
        },
        { timestamp: new Date(start + 1000).toISOString(), type: 'event_msg', payload: { type: 'task_started' } }
      ],
      start
    )
    expect(signals).toHaveLength(0)

    // 2) 主会话激活期间：子代理写盘可发送 io 维持父任务活跃
    feed(
      mainRel,
      [
        {
          timestamp: new Date(start).toISOString(),
          type: 'session_meta',
          payload: { id: mainId, cwd: '/repo/demo', thread_source: 'user' }
        },
        { timestamp: new Date(start + 100).toISOString(), type: 'event_msg', payload: { type: 'task_started' } }
      ],
      start
    )
    feed(
      subRel,
      [
        {
          timestamp: new Date(start + 200).toISOString(),
          type: 'session_meta',
          payload: { id: 'sub-active', parent_thread_id: mainId, thread_source: 'subagent' }
        },
        { timestamp: new Date(start + 300).toISOString(), type: 'event_msg', payload: { type: 'agent_message' } }
      ],
      start
    )
    expect(signals.filter((s) => s.sessionId === mainId)).toHaveLength(2)

    // 3) 主会话结束后（推进 60s 避开 30s io 桶）：task_complete 本行与之后子代理写入都不再发送 io
    vi.setSystemTime(start + 60_000)
    feed(
      mainRel,
      [{ timestamp: new Date(start + 60_000).toISOString(), type: 'event_msg', payload: { type: 'task_complete' } }],
      start + 60_000
    )
    feed(
      subRel,
      [{ timestamp: new Date(start + 60_500).toISOString(), type: 'event_msg', payload: { type: 'agent_message' } }],
      start + 60_500
    )
    expect(signals.filter((s) => s.sessionId === mainId)).toHaveLength(2)
  })

  it('主会话收到 turn_aborted 时立即发出 turnEnd 与 endSignal 并清除活跃态，子代理 turn_aborted 不触发', () => {
    vi.useFakeTimers()
    const start = Date.UTC(2026, 11, 10, 12, 0, 0)
    vi.setSystemTime(start)

    const { deltas, signals, feed } = makeAdapter()
    const mainId = '01a25dd1-0000-0000-0000-000000000088'
    const mainRel = '2026/12/10/rollout-abort-main.jsonl'
    const subRel = '2026/12/10/rollout-abort-sub.jsonl'

    feed(
      mainRel,
      [
        {
          timestamp: new Date(start).toISOString(),
          type: 'session_meta',
          payload: { id: mainId, cwd: '/repo/demo', thread_source: 'user' }
        },
        { timestamp: new Date(start + 100).toISOString(), type: 'event_msg', payload: { type: 'task_started' } }
      ],
      start
    )
    feed(
      subRel,
      [
        {
          timestamp: new Date(start + 200).toISOString(),
          type: 'session_meta',
          payload: { id: 'sub-abort', parent_thread_id: mainId, thread_source: 'subagent' }
        },
        { timestamp: new Date(start + 300).toISOString(), type: 'event_msg', payload: { type: 'turn_aborted', reason: 'interrupted' } }
      ],
      start
    )
    expect(deltas.filter((d) => d.endSignal)).toHaveLength(0)

    vi.setSystemTime(start + 60_000)
    feed(
      mainRel,
      [{ timestamp: new Date(start + 60_000).toISOString(), type: 'event_msg', payload: { type: 'turn_aborted', reason: 'interrupted' } }],
      start + 60_000
    )
    expect(deltas.filter((d) => d.endSignal)).toHaveLength(1)
    expect(deltas.find((d) => d.endSignal)).toMatchObject({
      externalSessionId: mainId,
      ts: start + 60_000,
      turnEnd: true,
      endSignal: true,
      dedupeKey: `turn:turn_aborted:${start + 60_000}`
    })

    // 主会话被中断后，后续子代理写入不再发送 io(active) 信号
    const beforeSignals = signals.filter((s) => s.sessionId === mainId).length
    feed(
      subRel,
      [{ timestamp: new Date(start + 60_500).toISOString(), type: 'event_msg', payload: { type: 'agent_message' } }],
      start + 60_500
    )
    expect(signals.filter((s) => s.sessionId === mainId)).toHaveLength(beforeSignals)
  })
})

describe('turn-backfill 流式扫描与超大行跳过', () => {
  it('forEachJsonlLine 跳过超长单行后继续提取后续有效行，不 OOM', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'atm-backfill-'))
    tempDirs.push(dir)
    const file = join(dir, 'huge.jsonl')
    const oversized = JSON.stringify({ type: 'compacted', pad: 'z'.repeat(400) })
    await writeFile(file, `{"n":1}\n${oversized}\n{"n":2}\n`, 'utf8')

    const seen: string[] = []
    await forEachJsonlLine(
      file,
      (line) => {
        seen.push(line)
      },
      128
    )
    expect(seen).toEqual(['{"n":1}', '{"n":2}'])
  })

  it('scanCodexRolloutFile 跳过超长 compacted 并准确提取主会话历史轮次，子代理提前中止', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'atm-codex-scan-'))
    tempDirs.push(dir)

    const mainFile = join(dir, 'rollout-2026-12-10T10-00-00-01a25dd1-39e0-7b73-9b42-367ad74245a7.jsonl')
    const t0 = Date.UTC(2026, 11, 10, 2, 0, 0)
    const iso = (ms: number) => new Date(t0 + ms).toISOString()
    const oversizedCompacted = JSON.stringify({
      timestamp: iso(5_000),
      type: 'compacted',
      payload: { summary: 'x'.repeat(500) }
    })

    await writeFile(
      mainFile,
      [
        JSON.stringify({ timestamp: iso(0), type: 'session_meta', payload: { id: 'main-id', thread_source: 'user' } }),
        JSON.stringify({ timestamp: iso(100), type: 'event_msg', payload: { type: 'task_started' } }),
        JSON.stringify({
          timestamp: iso(200),
          type: 'response_item',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '旧时段输入1' }] }
        }),
        oversizedCompacted,
        JSON.stringify({ timestamp: iso(10_000), type: 'event_msg', payload: { type: 'task_complete' } }),
        JSON.stringify({
          timestamp: iso(20_000),
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: '<send_user_message_question_reply>B</send_user_message_question_reply>' }]
          }
        }),
        JSON.stringify({ timestamp: iso(25_000), type: 'event_msg', payload: { type: 'turn_aborted', reason: 'interrupted' } })
      ].join('\n') + '\n',
      'utf8'
    )

    const scanned = await scanCodexRolloutFile(mainFile, 256)
    expect(scanned.skipped).toBe(false)
    expect(scanned.userStarts).toEqual([t0 + 200, t0 + 20_000])
    expect(scanned.taskStarts).toEqual([t0 + 100])
    expect(scanned.ends).toEqual([t0 + 10_000, t0 + 25_000])

    const subFile = join(dir, 'rollout-sub.jsonl')
    await writeFile(
      subFile,
      [
        JSON.stringify({
          timestamp: iso(0),
          type: 'session_meta',
          payload: { id: 'sub-id', parent_thread_id: 'main-id', thread_source: 'subagent' }
        }),
        JSON.stringify({
          timestamp: iso(500),
          type: 'response_item',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '子代理重放输入' }] }
        })
      ].join('\n') + '\n',
      'utf8'
    )
    const subScanned = await scanCodexRolloutFile(subFile, 256)
    expect(subScanned.skipped).toBe(true)
    expect(subScanned.userStarts).toEqual([])
  })
})

describe('rebuildTaskTurns 补当前轮保护', () => {
  it('tasks.turn_started_at 落在已重建轮次区间内时不重复插入', () => {
    expect(shouldAppendCurrentTurn({ start: 1000, end: 5000 }, 3000)).toBe(false)
    expect(shouldAppendCurrentTurn({ start: 1000, end: 5000 }, 5000)).toBe(false)
    expect(shouldAppendCurrentTurn({ start: 1000, end: null }, 3000)).toBe(false)
    expect(shouldAppendCurrentTurn({ start: 1000, end: 5000 }, 6000)).toBe(true)
  })
})
