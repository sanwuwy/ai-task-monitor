import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SnapshotPayload, TaskSnapshot } from '@shared/types'

const {
  buildFromTemplateMock,
  setContextMenuMock,
  popUpContextMenuMock,
  setTitleMock,
  setToolTipMock,
  trayHandlers
} = vi.hoisted(() => ({
  buildFromTemplateMock: vi.fn((items) => items),
  setContextMenuMock: vi.fn(),
  popUpContextMenuMock: vi.fn(),
  setTitleMock: vi.fn(),
  setToolTipMock: vi.fn(),
  trayHandlers: new Map<string, () => void>()
}))

vi.mock('electron', () => ({
  app: { getVersion: () => '1.0.0' },
  Menu: { buildFromTemplate: buildFromTemplateMock },
  Tray: vi.fn().mockImplementation(() => ({
    setToolTip: setToolTipMock,
    setTitle: setTitleMock,
    setImage: vi.fn(),
    setContextMenu: setContextMenuMock,
    popUpContextMenu: popUpContextMenuMock,
    on: vi.fn((event: string, handler: () => void) => {
      trayHandlers.set(event, handler)
    }),
    destroy: vi.fn()
  }))
}))

vi.mock('../src/main/assets/tray-icon', () => ({
  createTrayIcon: vi.fn(() => ({}))
}))

import { TrayController } from '../src/main/tray'

function makeTask(overrides?: Partial<TaskSnapshot>): TaskSnapshot {
  const now = Date.now()
  return {
    id: 'task-1',
    tool: 'codex',
    externalSessionId: 'sess-1',
    title: '默认任务',
    status: 'running',
    startedAt: now - 60_000,
    lastEventAt: now - 1_000,
    durationMs: 59_000,
    inputTokens: 1000,
    outputTokens: 200,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    costUsd: 10,
    costKnown: true,
    cacheHitRate: null,
    tokensSource: 'native',
    eventCount: 2,
    alerts: [],
    stateSource: 'hook',
    lastStateAt: now - 1_000,
    turnStartedAt: now - 10_000,
    turnInputTokens: 100,
    turnOutputTokens: 20,
    turnCacheReadTokens: 0,
    turnCacheWriteTokens: 0,
    turnCostUsd: 0.5,
    ...overrides
  }
}

function makeSnapshot(overrides?: Partial<SnapshotPayload>): SnapshotPayload {
  return {
    generatedAt: Date.now(),
    tasks: [],
    summary: {
      runningCount: 0,
      idleCount: 0,
      todayTasks: 12,
      todayInputTokens: 5_495_000,
      todayOutputTokens: 593_800,
      todayCacheReadTokens: 121_320_000,
      todayCostUsd: 775.55 / 7.2,
      avgCacheHitRate: 0.957,
      runningCostUsd: 0
    },
    adapters: [],
    alerts: [],
    paused: false,
    currency: 'CNY',
    fxRate: 7.2,
    ...overrides
  }
}

function triggerOpenMenu(): Array<{ label?: string }> {
  if (process.platform === 'darwin') {
    const click = trayHandlers.get('click')
    expect(click).toBeTypeOf('function')
    click?.()
    return popUpContextMenuMock.mock.calls.at(-1)?.[0] as Array<{ label?: string }>
  }
  return buildFromTemplateMock.mock.calls.at(-1)?.[0] as Array<{ label?: string }>
}

describe('TrayController', () => {
  beforeEach(() => {
    buildFromTemplateMock.mockClear()
    setContextMenuMock.mockClear()
    popUpContextMenuMock.mockClear()
    setTitleMock.mockClear()
    setToolTipMock.mockClear()
    trayHandlers.clear()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('includes todayCacheReadTokens in today token summary matching Dashboard', () => {
    const snap = makeSnapshot()
    const controller = new TrayController({
      snapshot: () => snap,
      onTogglePause: vi.fn(),
      onShow: vi.fn(),
      onQuit: vi.fn()
    })

    controller.init()

    const items = triggerOpenMenu()
    if (process.platform === 'darwin') {
      expect(setContextMenuMock).not.toHaveBeenCalled()
      expect(popUpContextMenuMock).toHaveBeenCalledTimes(1)
    }
    expect(items[1]?.label).toBe('今日 12 个任务 · 127.41M tokens · ¥775.55')
  })

  it('updates tooltip/title and popup menu when todayCacheReadTokens or currency changes while idle', () => {
    let snap = makeSnapshot()
    const controller = new TrayController({
      snapshot: () => snap,
      onTogglePause: vi.fn(),
      onShow: vi.fn(),
      onQuit: vi.fn()
    })

    controller.init()
    // init() 设置初始 tooltip + 内部 update(true) 刷新一次，共 2 次
    expect(setToolTipMock).toHaveBeenCalledTimes(2)

    // 相同快照不应重复刷新
    controller.update()
    expect(setToolTipMock).toHaveBeenCalledTimes(2)

    // 仅 todayCacheReadTokens 变化应触发刷新
    snap = makeSnapshot({
      summary: {
        ...snap.summary,
        todayCacheReadTokens: 122_000_000
      }
    })
    controller.update()
    expect(setToolTipMock).toHaveBeenCalledTimes(3)
    const afterCacheItems = triggerOpenMenu()
    expect(afterCacheItems[1]?.label).toBe('今日 12 个任务 · 128.09M tokens · ¥775.55')

    // 仅币种切换应触发刷新
    snap = makeSnapshot({
      summary: {
        ...snap.summary,
        todayCacheReadTokens: 122_000_000
      },
      currency: 'USD'
    })
    controller.update()
    const afterCurrencyItems = triggerOpenMenu()
    expect(afterCurrencyItems[1]?.label).toBe('今日 12 个任务 · 128.09M tokens · $107.72')
  })

  it('uses per-turn cost (turnCostUsd) in title, tooltip, and task rows while active', () => {
    const t1 = makeTask({
      id: 'running-1',
      title: '重构托盘费用',
      status: 'running',
      costUsd: 15,
      turnCostUsd: 0.5,
      costKnown: true
    })
    const t2 = makeTask({
      id: 'idle-2',
      title: '静默任务',
      status: 'idle',
      costUsd: 8,
      turnCostUsd: 0.25,
      costKnown: true
    })
    const t3 = makeTask({
      id: 'unknown-3',
      title: '未核价任务',
      status: 'running',
      costUsd: 5,
      turnCostUsd: 1.5,
      costKnown: false
    })

    let snap = makeSnapshot({
      currency: 'USD',
      tasks: [t1, t2, t3],
      summary: {
        runningCount: 2,
        idleCount: 1,
        todayTasks: 3,
        todayInputTokens: 1000,
        todayOutputTokens: 200,
        todayCacheReadTokens: 0,
        todayCostUsd: 28,
        avgCacheHitRate: null,
        runningCostUsd: 99
      }
    })

    const controller = new TrayController({
      snapshot: () => snap,
      onTogglePause: vi.fn(),
      onShow: vi.fn(),
      onQuit: vi.fn()
    })

    controller.init()

    if (process.platform === 'darwin') {
      expect(setTitleMock).toHaveBeenLastCalledWith(' 3 · $0.7500', { fontType: 'monospacedDigit' })
    }
    expect(setToolTipMock).toHaveBeenLastCalledWith(
      '3 个任务进行中（运行中 2 / 静默 1）· 实时费用 $0.7500'
    )

    const items = triggerOpenMenu()
    expect(items[3]?.label).toContain('重构托盘费用')
    expect(items[3]?.label).toContain('$0.5000')
    expect(items[3]?.label).not.toContain('$15.00')
    expect(items[4]?.label).toContain('静默任务')
    expect(items[4]?.label).toContain('$0.2500')
    expect(items[5]?.label).toContain('未核价任务')
    expect(items[5]?.label).toMatch(/· —$/)

    // 仅 turnCostUsd 变化应触发托盘与菜单更新
    snap = {
      ...snap,
      tasks: [{ ...t1, turnCostUsd: 1.25 }, t2, t3]
    }
    controller.update()
    if (process.platform === 'darwin') {
      expect(setTitleMock).toHaveBeenLastCalledWith(' 3 · $1.50', { fontType: 'monospacedDigit' })
    }
    expect(setToolTipMock).toHaveBeenLastCalledWith(
      '3 个任务进行中（运行中 2 / 静默 1）· 实时费用 $1.50'
    )
    const updatedItems = triggerOpenMenu()
    expect(updatedItems[3]?.label).toContain('$1.25')
  })

  it('computes live elapsed duration at menu open time without waiting for snapshot push', () => {
    vi.useFakeTimers()
    const t0 = 1_700_000_000_000
    vi.setSystemTime(t0 + 10_000)

    const task = makeTask({
      id: 'live-timer',
      title: '安装 Orca 软件',
      status: 'running',
      startedAt: t0,
      turnStartedAt: t0,
      lastEventAt: t0 + 10_000,
      durationMs: 10_000,
      turnCostUsd: 0
    })

    const snap = makeSnapshot({
      currency: 'CNY',
      tasks: [task],
      summary: {
        runningCount: 1,
        idleCount: 0,
        todayTasks: 1,
        todayInputTokens: 1000,
        todayOutputTokens: 200,
        todayCacheReadTokens: 0,
        todayCostUsd: 0,
        avgCacheHitRate: null,
        runningCostUsd: 0
      }
    })

    const controller = new TrayController({
      snapshot: () => snap,
      onTogglePause: vi.fn(),
      onShow: vi.fn(),
      onQuit: vi.fn()
    })

    controller.init()

    // 时钟推进 16 秒到 t0 + 26s，不推送新快照也不主动调用 update()
    vi.setSystemTime(t0 + 26_000)

    if (process.platform === 'darwin') {
      const items = triggerOpenMenu()
      expect(items[3]?.label).toBe('安装 Orca 软件 · 26s · ¥0.00')
    } else {
      controller.update()
      const items = triggerOpenMenu()
      expect(items[3]?.label).toBe('安装 Orca 软件 · 26s · ¥0.00')
    }
  })
})
