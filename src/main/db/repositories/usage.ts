import type Database from 'better-sqlite3'
import type { UsageEventItem } from '@shared/types'

export interface UsageEventRow {
  taskId: string
  ts: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  costUsd: number
  dedupeKey: string
  /** 这条事件写入时实际使用的模型，用于按各自单价计价 */
  model?: string
  /** 同 dedupeKey 再次到达且用量更大时按差值升级更新 */
  allowUpdate?: boolean
}

const INSERT_SQL = `
INSERT OR IGNORE INTO usage_events
  (task_id, ts, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, cost_usd, dedupe_key, model)
VALUES
  (@taskId, @ts, @inputTokens, @outputTokens, @cacheReadTokens, @cacheWriteTokens, @reasoningTokens, @costUsd, @dedupeKey, @model)
`

/** 批量幂等写入，返回实际插入或差值升级的条数（重复 dedupeKey 且未启用 allowUpdate 被忽略） */
export function insertUsageEvents(db: Database.Database, rows: UsageEventRow[]): number {
  if (rows.length === 0) return 0
  const stmt = db.prepare(INSERT_SQL)
  // 任务上的 token 是事件流水的聚合结果：只在真正插入成功或差值升级时累加，
  // 重复 dedupeKey 被 IGNORE 时 changes=0，不会重复计入。
  const bump = db.prepare(`
    UPDATE tasks SET
      input_tokens = input_tokens + @inputTokens,
      output_tokens = output_tokens + @outputTokens,
      cache_read_tokens = cache_read_tokens + @cacheReadTokens,
      cache_write_tokens = cache_write_tokens + @cacheWriteTokens,
      reasoning_tokens = reasoning_tokens + @reasoningTokens,
      event_count = event_count + 1
    WHERE id = @taskId`)
  const findExisting = db.prepare(`
    SELECT input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, cost_usd
      FROM usage_events
     WHERE task_id = @taskId AND dedupe_key = @dedupeKey`)
  const updateEvent = db.prepare(`
    UPDATE usage_events
       SET input_tokens = @inputTokens,
           output_tokens = @outputTokens,
           cache_read_tokens = @cacheReadTokens,
           cache_write_tokens = @cacheWriteTokens,
           reasoning_tokens = @reasoningTokens,
           cost_usd = @costUsd,
           model = COALESCE(@model, model)
     WHERE task_id = @taskId AND dedupe_key = @dedupeKey`)
  const bumpDiff = db.prepare(`
    UPDATE tasks SET
      input_tokens = input_tokens + @inputTokens,
      output_tokens = output_tokens + @outputTokens,
      cache_read_tokens = cache_read_tokens + @cacheReadTokens,
      cache_write_tokens = cache_write_tokens + @cacheWriteTokens,
      reasoning_tokens = reasoning_tokens + @reasoningTokens
    WHERE id = @taskId`)

  let inserted = 0
  const tx = db.transaction((list: UsageEventRow[]) => {
    for (const row of list) {
      const info = stmt.run(row)
      if (info.changes > 0) {
        bump.run(row)
        inserted += 1
        continue
      }
      if (!row.allowUpdate) continue
      const existing = findExisting.get({ taskId: row.taskId, dedupeKey: row.dedupeKey }) as
        | {
            input_tokens: number
            output_tokens: number
            cache_read_tokens: number
            cache_write_tokens: number
            reasoning_tokens: number
            cost_usd: number
          }
        | undefined
      if (!existing) continue

      const nextInput = Math.max(existing.input_tokens, row.inputTokens)
      const nextOutput = Math.max(existing.output_tokens, row.outputTokens)
      const nextCacheRead = Math.max(existing.cache_read_tokens, row.cacheReadTokens)
      const nextCacheWrite = Math.max(existing.cache_write_tokens, row.cacheWriteTokens)
      const nextReasoning = Math.max(existing.reasoning_tokens, row.reasoningTokens)
      const nextCost = Math.max(existing.cost_usd, row.costUsd)

      const diffInput = nextInput - existing.input_tokens
      const diffOutput = nextOutput - existing.output_tokens
      const diffCacheRead = nextCacheRead - existing.cache_read_tokens
      const diffCacheWrite = nextCacheWrite - existing.cache_write_tokens
      const diffReasoning = nextReasoning - existing.reasoning_tokens
      const diffCost = nextCost - existing.cost_usd

      if (
        diffInput + diffOutput + diffCacheRead + diffCacheWrite + diffReasoning === 0 &&
        diffCost <= 1e-9
      ) {
        continue
      }

      updateEvent.run({
        taskId: row.taskId,
        dedupeKey: row.dedupeKey,
        inputTokens: nextInput,
        outputTokens: nextOutput,
        cacheReadTokens: nextCacheRead,
        cacheWriteTokens: nextCacheWrite,
        reasoningTokens: nextReasoning,
        costUsd: nextCost,
        model: row.model
      })
      bumpDiff.run({
        taskId: row.taskId,
        inputTokens: diffInput,
        outputTokens: diffOutput,
        cacheReadTokens: diffCacheRead,
        cacheWriteTokens: diffCacheWrite,
        reasoningTokens: diffReasoning
      })
      inserted += 1
    }
  })
  tx(rows)
  return inserted
}

export function listEventsForTask(
  db: Database.Database,
  taskId: string,
  limit = 300
): UsageEventItem[] {
  const rows = db
    .prepare(
      `SELECT id, ts, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, cost_usd, dedupe_key
       FROM usage_events WHERE task_id = ? ORDER BY ts DESC LIMIT ?`
    )
    .all(taskId, limit) as Array<{
    id: number
    ts: number
    input_tokens: number
    output_tokens: number
    cache_read_tokens: number
    cache_write_tokens: number
    reasoning_tokens: number
    cost_usd: number
    dedupe_key: string
  }>
  return rows.map((r) => ({
    id: r.id,
    ts: r.ts,
    inputTokens: r.input_tokens,
    outputTokens: r.output_tokens,
    cacheReadTokens: r.cache_read_tokens,
    cacheWriteTokens: r.cache_write_tokens,
    reasoningTokens: r.reasoning_tokens,
    costUsd: r.cost_usd,
    dedupeKey: r.dedupe_key
  }))
}

export function countEventsForTask(db: Database.Database, taskId: string): number {
  return (
    db.prepare('SELECT COUNT(*) AS c FROM usage_events WHERE task_id = ?').get(taskId) as {
      c: number
    }
  ).c
}

export interface TurnRow {
  id: number
  startedAt: number
  endedAt: number | null
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  costUsd: number
}

/** 按轮次聚合用量：事件落在 [started_at, ended_at) 内即归属该轮 */
export function listTaskTurns(db: Database.Database, taskId: string): TurnRow[] {
  const rows = db
    .prepare(
      `SELECT t.id, t.started_at, t.ended_at,
              COALESCE(SUM(e.input_tokens), 0) AS i,
              COALESCE(SUM(e.output_tokens), 0) AS o,
              COALESCE(SUM(e.cache_read_tokens), 0) AS r,
              COALESCE(SUM(e.cache_write_tokens), 0) AS w,
              COALESCE(SUM(e.cost_usd), 0) AS c
         FROM task_turns t
         LEFT JOIN usage_events e
           ON e.task_id = t.task_id
          AND e.ts >= t.started_at
          AND e.ts < COALESCE(t.ended_at, 9223372036854775807)
        WHERE t.task_id = ?
        GROUP BY t.id
        ORDER BY t.started_at DESC
        LIMIT 200`
    )
    .all(taskId) as Array<{
    id: number
    started_at: number
    ended_at: number | null
    i: number
    o: number
    r: number
    w: number
    c: number
  }>
  return rows.map((row) => ({
    id: row.id,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    inputTokens: row.i,
    outputTokens: row.o,
    cacheReadTokens: row.r,
    cacheWriteTokens: row.w,
    costUsd: row.c
  }))
}
