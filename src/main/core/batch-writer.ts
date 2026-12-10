import type Database from 'better-sqlite3'
import type { PricingRow, UsageDelta } from '@shared/types'
import { upsertTasks } from '../db/repositories/tasks'
import { insertUsageEvents, type UsageEventRow } from '../db/repositories/usage'
import { computeCost, CNY_TO_USD, matchPrice } from './pricing'
import type { TaskMachine } from './task-machine'

const MAX_QUEUE = 8000

/**
 * 批量写入器：事件先入内存队列，每 1s 或满 200 条落库，
 * 降低 WAL 抖动；任务主表按脏标记增量更新。
 */
export class BatchWriter {
  private queue: UsageEventRow[] = []
  /** 待落库的轮次操作：start 开新轮并闭合上一条，end 闭合当前轮 */
  private turnOps: Array<{ taskId: string; kind: 'start' | 'end'; ts: number }> = []
  /** 记录首轮模型尚未到达时写了 0 费用事件的任务，模型一到立刻补算 */
  private readonly zeroCostTasks = new Set<string>()
  private readonly pendingReprice = new Map<string, string>()
  private lastFlushAt = 0
  private insertedTotal = 0

  constructor(
    private readonly db: () => Database.Database | null,
    private readonly machine: TaskMachine,
    private readonly pricing: () => PricingRow[],
    private readonly fxRate: () => number = () => CNY_TO_USD
  ) {}

  enqueue(taskId: string, delta: UsageDelta, resolvedModel?: string): void {
    if (this.queue.length >= MAX_QUEUE) {
      this.queue.splice(0, Math.floor(MAX_QUEUE / 4))
    }
    // 优先用事件自身的模型（避免子代理/切模型被任务主模型覆盖），缺失时才用任务当前模型兜底
    const effectiveModel = delta.model ?? resolvedModel
    const price = matchPrice(effectiveModel, this.pricing())
    // 与任务主表口径一致：价目未核实时事件费用也记 0（界面不展示金额）
    const billable =
      (delta.tokensSource === 'native' || delta.tokensSource === 'bridge') && !price.pending
    const hasUsage =
      delta.inputTokens + delta.outputTokens + delta.cacheReadTokens + delta.cacheWriteTokens > 0
    if (delta.turnStart || delta.turnEnd) {
      this.turnOps.push({
        taskId,
        kind: delta.turnStart ? 'start' : 'end',
        // 同条消息既带用量又带 turnEnd 时，ended_at +1ms 避免半开区间 [started_at, ended_at) 漏计自身
        ts: delta.turnEnd && hasUsage ? delta.ts + 1 : delta.ts
      })
    }
    const costUsd = billable ? computeCost(delta, price.row, delta.ts, this.fxRate()) : 0
    if (hasUsage && !delta.skipEventLog) {
      if (!effectiveModel && costUsd === 0) {
        this.zeroCostTasks.add(taskId)
      } else if (effectiveModel && this.zeroCostTasks.has(taskId)) {
        this.zeroCostTasks.delete(taskId)
        this.pendingReprice.set(taskId, effectiveModel)
      }
    }
    this.queue.push({
      taskId,
      ts: delta.ts,
      inputTokens: delta.inputTokens,
      outputTokens: delta.outputTokens,
      cacheReadTokens: delta.cacheReadTokens,
      cacheWriteTokens: delta.cacheWriteTokens,
      reasoningTokens: delta.reasoningTokens,
      // 分时计价：用事件自身时间判定高峰 / 非高峰
      costUsd,
      dedupeKey: delta.dedupeKey,
      model: delta.model,
      allowUpdate: delta.allowUpdate
    })
  }

  /** 返回本次写入的事件条数与任务条数 */
  private flushTurns(db: Database.Database): void {
    if (this.turnOps.length === 0) return
    const close = db.prepare(
      'UPDATE task_turns SET ended_at = ? WHERE task_id = ? AND ended_at IS NULL'
    )
    const open = db.prepare(
      // 3 秒内的连续 turnStart（重试 / 分步提交）算同一次输入：
      // 否则会切出一个几十毫秒的空窗口，那一轮没有用量却出现在轮次历史里
      `INSERT INTO task_turns (task_id, started_at)
       SELECT ?, ?
        WHERE NOT EXISTS (
          SELECT 1 FROM task_turns WHERE task_id = ? AND started_at > ? - 3000
        )`
    )
    db.transaction(() => {
      for (const op of this.turnOps) {
        if (op.kind === 'start') {
          close.run(op.ts, op.taskId)
          open.run(op.taskId, op.ts, op.taskId, op.ts)
        } else {
          close.run(op.ts, op.taskId)
        }
      }
    })()
    this.turnOps = []
  }

  flush(force = false): { events: number; tasks: number } {
    const now = Date.now()
    const due = force || this.queue.length >= 200 || now - this.lastFlushAt >= 1000
    if (!due) return { events: 0, tasks: 0 }

    const db = this.db()
    if (!db) return { events: 0, tasks: 0 }
    this.lastFlushAt = now

    let events = 0
    const pending = this.queue
    this.queue = []
    let taskCount = 0
    try {
      // 顺序不可颠倒：usage_events 外键引用 tasks，必须先落任务主表
      const dirty = this.machine.drainDirty()
      if (dirty.length > 0) {
        upsertTasks(db, dirty)
        taskCount = dirty.length
      }
      // 轮次先落库：turnStart 要闭合上一条并插入新行，turnEnd 闭合当前行
      this.flushTurns(db)
      // 仅当新的用量落在「已闭合的最后一轮」之后时才重开该最新轮次，
      // 避免把历史已闭合轮次的 ended_at 一并清空
      const reopen = db.prepare(
        `UPDATE task_turns SET ended_at = NULL
          WHERE id = (
            SELECT id FROM task_turns WHERE task_id = ? ORDER BY started_at DESC LIMIT 1
          )
            AND ended_at IS NOT NULL
            AND ended_at < ?`
      )
      const latestByTask = new Map<string, number>()
      for (const row of pending) {
        latestByTask.set(row.taskId, Math.max(latestByTask.get(row.taskId) ?? 0, row.ts))
      }
      for (const [taskId, ts] of latestByTask) reopen.run(taskId, ts)
      if (pending.length > 0) {
        events = insertUsageEvents(db, pending)
        this.insertedTotal += events
      }
      if (this.pendingReprice.size > 0) {
        this.repriceZeroCostEvents(db)
      }
      return { events, tasks: taskCount }
    } catch (error) {
      console.error('[writer] flush failed', error)
      return { events: 0, tasks: 0 }
    }
  }

  /** 模型首次确认后，把同一任务此前无模型、记成 0 费用的早期流水事件补算出来 */
  private repriceZeroCostEvents(db: Database.Database): void {
    const reprices = Array.from(this.pendingReprice.entries())
    this.pendingReprice.clear()
    const selectZero = db.prepare(
      `SELECT id, ts, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens
         FROM usage_events
        WHERE task_id = ? AND cost_usd = 0 AND (model IS NULL OR model = '')`
    )
    const updateCost = db.prepare('UPDATE usage_events SET cost_usd = ?, model = ? WHERE id = ?')
    const syncTask = db.prepare(
      `UPDATE tasks
          SET cost_usd = COALESCE((SELECT SUM(cost_usd) FROM usage_events WHERE task_id = tasks.id), 0),
              cost_known = CASE
                WHEN COALESCE((SELECT SUM(cost_usd) FROM usage_events WHERE task_id = tasks.id), 0) > 0
                THEN 1 ELSE cost_known END
        WHERE id = ?`
    )
    const pricingRows = this.pricing()
    const fx = this.fxRate()
    db.transaction(() => {
      for (const [taskId, model] of reprices) {
        const matched = matchPrice(model, pricingRows)
        if (matched.pending || !matched.row) continue
        const zeroRows = selectZero.all(taskId) as Array<{
          id: number
          ts: number
          input_tokens: number
          output_tokens: number
          cache_read_tokens: number
          cache_write_tokens: number
          reasoning_tokens: number
        }>
        if (zeroRows.length === 0) continue
        let changed = 0
        for (const r of zeroRows) {
          const value = computeCost(
            {
              inputTokens: r.input_tokens,
              outputTokens: r.output_tokens,
              cacheReadTokens: r.cache_read_tokens,
              cacheWriteTokens: r.cache_write_tokens,
              reasoningTokens: r.reasoning_tokens
            },
            matched.row,
            r.ts,
            fx
          )
          if (value > 0) {
            updateCost.run(value, model, r.id)
            changed += 1
          }
        }
        if (changed > 0) syncTask.run(taskId)
      }
    })()
  }

  get pending(): number {
    return this.queue.length
  }

  get totalInserted(): number {
    return this.insertedTotal
  }

  clear(): void {
    this.queue = []
  }
}
