import { Menu, Tray, app } from 'electron'
import type { SnapshotPayload } from '@shared/types'
import {
  displayInput,
  formatCost,
  formatDurationShort,
  formatTaskCost,
  formatTokens,
  turnElapsed
} from '@shared/format'
import { createTrayIcon } from './assets/tray-icon'

export interface TrayDeps {
  snapshot: () => SnapshotPayload | null
  onTogglePause: () => void
  onShow: () => void
  onQuit: () => void
}

/**
 * 菜单栏/托盘控制器。
 * 缩略信息：进行中任务数 + 本轮实时费用；展开后逐行展示每个任务（标题 · 本轮时长 · 本轮费用）。
 * macOS 上在点击托盘时按当前时刻实时构建并弹出菜单，保证任务耗时与主界面同步到同一秒；
 * 仅在关键指标变化时重建非 macOS 静态菜单或刷新图标/标题，避免高频重绘开销。
 */
export class TrayController {
  private tray: Tray | null = null
  private lastKey = ''
  private lastActive = false

  constructor(private readonly deps: TrayDeps) {}

  init(): void {
    if (this.tray) return
    this.tray = new Tray(createTrayIcon(false))
    this.tray.setToolTip('AI Task Monitor · 暂无运行中任务')
    if (process.platform === 'darwin') {
      // 不挂静态 setContextMenu，避免 macOS 拦截 click 并展示过期耗时
      this.tray.on('click', () => this.showContextMenu())
      this.tray.on('right-click', () => this.showContextMenu())
    } else {
      this.tray.on('click', () => this.deps.onShow())
    }
    this.update(true)
  }

  update(force = false, now = Date.now()): void {
    if (!this.tray) return
    const snapshot = this.deps.snapshot()
    if (!snapshot) {
      this.setTitle('—')
      if (process.platform !== 'darwin' && force) {
        this.tray.setContextMenu(this.buildContextMenu(null, now))
      }
      return
    }

    const { summary, currency, fxRate } = snapshot
    const idleCount = summary.idleCount
    const activeCount = summary.runningCount + idleCount
    const active = activeCount > 0
    const liveAll = snapshot.tasks.filter((t) => t.status !== 'ended')
    const live = liveAll.slice(0, 5)
    // 与实时任务一致：进行中费用按当前这一轮（turnCostUsd）汇总
    const liveTurnCostUsd =
      liveAll.length > 0
        ? liveAll.reduce((sum, t) => sum + (t.costKnown ? t.turnCostUsd : 0), 0)
        : summary.runningCostUsd
    const todayTotalTokens =
      displayInput(summary.todayInputTokens, summary.todayCacheReadTokens) +
      summary.todayOutputTokens
    const key = [
      active,
      activeCount,
      summary.runningCount,
      idleCount,
      summary.todayTasks,
      todayTotalTokens,
      Math.round(summary.todayCostUsd * 1000),
      Math.round(liveTurnCostUsd * 1000),
      currency,
      fxRate,
      snapshot.paused,
      live
        .map((t) => `${t.id}:${Math.floor(turnElapsed(t, now) / 1000)}:${Math.round(t.turnCostUsd * 1000)}:${t.costKnown ? 1 : 0}`)
        .join(',')
    ].join('|')

    if (!force && key === this.lastKey) return
    this.lastKey = key

    if (active !== this.lastActive) {
      this.lastActive = active
      this.tray.setImage(createTrayIcon(active))
    }

    const costText = formatCost(liveTurnCostUsd, currency, fxRate)
    this.setTitle(active ? `${activeCount} · ${costText}` : costText)
    this.tray.setToolTip(
      active
        ? `${activeCount} 个任务进行中（运行中 ${summary.runningCount} / 静默 ${idleCount}）· 实时费用 ${costText}`
        : `AI Task Monitor · 今日 ${formatCost(summary.todayCostUsd, currency, fxRate)}`
    )

    if (process.platform !== 'darwin') {
      this.tray.setContextMenu(this.buildContextMenu(snapshot, now))
    }
  }

  private showContextMenu(): void {
    if (!this.tray) return
    const now = Date.now()
    this.update(true, now)
    this.tray.popUpContextMenu(this.buildContextMenu(this.deps.snapshot(), now))
  }

  private buildContextMenu(snapshot: SnapshotPayload | null, now = Date.now()): Electron.Menu {
    if (!snapshot) {
      return Menu.buildFromTemplate([
        { label: '加载中…', enabled: false },
        { type: 'separator' },
        { label: '显示主窗口', click: () => this.deps.onShow() },
        { type: 'separator' },
        { label: `AI Task Monitor ${app.getVersion()}`, enabled: false },
        { label: '退出', click: () => this.deps.onQuit() }
      ])
    }

    const { summary, currency, fxRate } = snapshot
    const idleCount = summary.idleCount
    const activeCount = summary.runningCount + idleCount
    const active = activeCount > 0
    const live = snapshot.tasks.filter((t) => t.status !== 'ended').slice(0, 5)
    const todayTotalTokens =
      displayInput(summary.todayInputTokens, summary.todayCacheReadTokens) +
      summary.todayOutputTokens

    const items: Electron.MenuItemConstructorOptions[] = [
      {
        label: active
          ? `${activeCount} 个任务进行中（运行中 ${summary.runningCount} / 静默 ${idleCount}）`
          : '暂无进行中任务',
        enabled: false
      },
      {
        label: `今日 ${summary.todayTasks} 个任务 · ${formatTokens(todayTotalTokens)} tokens · ${formatCost(summary.todayCostUsd, currency, fxRate)}`,
        enabled: false
      },
      { type: 'separator' }
    ]

    if (live.length === 0) {
      items.push({ label: '开始使用任一 AI 工具，数据会自动出现', enabled: false })
    } else {
      for (const task of live) {
        items.push({
          // 与界面一致：显示当次问答的耗时与本轮费用，而不是整段会话
          label: `${task.title} · ${formatDurationShort(turnElapsed(task, now))} · ${formatTaskCost(task.turnCostUsd, task.costKnown, currency, fxRate)}`,
          click: () => this.deps.onShow()
        })
      }
    }

    items.push(
      { type: 'separator' },
      {
        label: snapshot.paused ? '继续采集' : '暂停采集',
        click: () => this.deps.onTogglePause()
      },
      { label: '显示主窗口', click: () => this.deps.onShow() },
      { type: 'separator' },
      { label: `AI Task Monitor ${app.getVersion()}`, enabled: false },
      { label: '退出', click: () => this.deps.onQuit() }
    )

    return Menu.buildFromTemplate(items)
  }

  private setTitle(title: string): void {
    if (!this.tray) return
    if (process.platform === 'darwin') this.tray.setTitle(` ${title}`, { fontType: 'monospacedDigit' })
  }

  destroy(): void {
    this.tray?.destroy()
    this.tray = null
  }
}
