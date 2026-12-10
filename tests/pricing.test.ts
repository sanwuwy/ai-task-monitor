import { describe, expect, it } from 'vitest'
import { PRICING_SEED } from '@shared/defaults'
import type { PricingRow } from '@shared/types'
import { CNY_TO_USD, computeCost, matchPrice } from '../src/main/core/pricing'

const ROWS: PricingRow[] = [
  { id: 'sonnet', provider: 'Anthropic', match: 'claude-sonnet*', inputPerM: 3, outputPerM: 15, cacheReadPerM: 0.3, cacheWritePerM: 3.75, status: 'verified' },
  { id: 'claude-any', provider: 'Anthropic', match: 'claude-*', inputPerM: 5, outputPerM: 20, cacheReadPerM: 0.5, cacheWritePerM: 5, status: 'verified' },
  { id: 'fallback', provider: '未知', match: '*', inputPerM: 0, outputPerM: 0, cacheReadPerM: 0, cacheWritePerM: 0, status: 'pending' }
]

describe('matchPrice', () => {
  it('优先命中更长的匹配模式', () => {
    const result = matchPrice('claude-sonnet-4-5', ROWS)
    expect(result.row?.id).toBe('sonnet')
    expect(result.unknown).toBe(false)
  })

  it('未列名的同族模型走兜底通配', () => {
    const result = matchPrice('claude-opus-9', ROWS)
    expect(result.row?.id).toBe('claude-any')
  })

  it('完全未知的模型标记 unknown 并使用 * 行', () => {
    const result = matchPrice('unknown-model-v1', ROWS)
    expect(result.row?.id).toBe('fallback')
    expect(result.unknown).toBe(true)
    expect(result.pending).toBe(true)
  })

  it('模型为空时视为未知', () => {
    const result = matchPrice(undefined, ROWS)
    expect(result.unknown).toBe(true)
    expect(result.pending).toBe(true)
  })

  it('命中「待确认」价目行时不可计价', () => {
    const rows: PricingRow[] = [
      ...ROWS,
      { id: 'codex-unknown', provider: 'OpenAI', match: 'codex-*', inputPerM: 0, outputPerM: 0, cacheReadPerM: 0, cacheWritePerM: 0, status: 'pending' }
    ]
    const result = matchPrice('codex-auto-review', rows)
    expect(result.row?.id).toBe('codex-unknown')
    expect(result.unknown).toBe(false)
    expect(result.pending).toBe(true)
  })

  it('已核实行不标记 pending', () => {
    expect(matchPrice('claude-sonnet-4-5', ROWS).pending).toBe(false)
  })
})

describe('computeCost', () => {
  const price = ROWS[0]

  it('按每百万 token 累加四类用量', () => {
    const cost = computeCost(
      {
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
        cacheReadTokens: 1_000_000,
        cacheWriteTokens: 1_000_000,
        reasoningTokens: 500_000
      },
      price
    )
    expect(cost).toBeCloseTo(3 + 15 + 0.3 + 3.75, 6)
  })

  it('reasoning tokens 不重复计价', () => {
    const base = computeCost(
      { inputTokens: 0, outputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
      price
    )
    const withReasoning = computeCost(
      { inputTokens: 0, outputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 900 },
      price
    )
    expect(withReasoning).toBe(base)
  })

  it('无价目时返回 0', () => {
    const cost = computeCost(
      { inputTokens: 1000, outputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
      null
    )
    expect(cost).toBe(0)
  })
})

describe('PRICING_SEED 新增模型与前缀归一', () => {
  it('命中 Gemini 4 全系官方单价（含隐式缓存读）', () => {
    const neon = matchPrice('gemini-4-neon-high', PRICING_SEED)
    expect(neon.pending).toBe(false)
    expect(neon.row?.id).toBe('google-gemini-4-neon')
    const neonCost = computeCost(
      { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 0, reasoningTokens: 0 },
      neon.row
    )
    expect(neonCost).toBeCloseTo(3 + 15 + 0.15, 6)

    const hydrogen = matchPrice('gemini-4-hydrogen-medium', PRICING_SEED)
    expect(hydrogen.pending).toBe(false)
    expect(hydrogen.row?.id).toBe('google-gemini-4-hydrogen')

    const carbon = matchPrice('gemini-4-carbon-high', PRICING_SEED)
    expect(carbon.pending).toBe(false)
    expect(carbon.row?.id).toBe('google-gemini-4-carbon')
  })

  it('命中 Kimi K3.1 Pro 与 Step 5（CNY 折算 USD）', () => {
    const kimi = matchPrice('kimi-k3.1-pro', PRICING_SEED)
    expect(kimi.pending).toBe(false)
    expect(kimi.row?.id).toBe('moonshot-kimi-k3.1-pro')

    const step = matchPrice('step-5', PRICING_SEED)
    expect(step.pending).toBe(false)
    expect(step.row?.id).toBe('stepfun-step-5')
    const cost = computeCost(
      { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 0, reasoningTokens: 0 },
      step.row
    )
    expect(cost).toBeCloseTo((7 + 20 + 0.7) / CNY_TO_USD, 5)
  })

  it('剥离 custom-local: 前缀并命中对应官方单价', () => {
    const matched = matchPrice('custom-local:deepseek-v4-flash', PRICING_SEED)
    expect(matched.pending).toBe(false)
    expect(matched.row?.id).toBe('deepseek-v4-flash-legacy')
  })

  it('命中 WorkBuddy 补齐的 MiniMax / GLM / Kimi / MiMo / Hy4 变体', () => {
    const m4 = matchPrice('minimax-m4', PRICING_SEED)
    expect(m4.pending).toBe(false)
    expect(m4.row?.id).toBe('minimax-m4')
    expect(
      computeCost(
        { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 0, reasoningTokens: 0 },
        m4.row
      )
    ).toBeCloseTo(0.8 + 3.1 + 0.05, 6)

    expect(matchPrice('minimax-m3.1-flash', PRICING_SEED).pending).toBe(false)
    expect(matchPrice('space-bunny', PRICING_SEED).row?.id).toBe('minimax-space-bunny')
    expect(matchPrice('glm-5.4', PRICING_SEED).row?.id).toBe('zhipu-glm-5.4')
    expect(matchPrice('kimi-k3-1', PRICING_SEED).row?.id).toBe('moonshot-kimi-k3-1')
    expect(matchPrice('kimi-k3.1-pro', PRICING_SEED).row?.id).toBe('moonshot-kimi-k3.1-pro')
    expect(matchPrice('mimo-v2.6-pro', PRICING_SEED).row?.id).toBe('xiaomi-mimo-v2.6-pro')

    // WorkBuddy 无连字符混元变体：flash 与 free 不应误按 hy4 标准价计费
    expect(matchPrice('hy4flash', PRICING_SEED).row?.id).toBe('tencent-hy4flash')
    expect(matchPrice('hy4flash-free', PRICING_SEED).pending).toBe(true)
    expect(matchPrice('hy4free', PRICING_SEED).pending).toBe(true)
  })

  it('版本号横杠归一命中 Claude 5.5/4.6 精确价目，不误伤 kimi-k3-1 与自定义 fxRate', () => {
    const opus55 = matchPrice('claude-opus-5-5-medium', PRICING_SEED)
    expect(opus55.row?.id).toBe('anthropic-opus-5.5')
    expect(opus55.pending).toBe(false)

    const opus46 = matchPrice('claude-opus-4-6-20260205', PRICING_SEED)
    expect(opus46.row?.id).toBe('anthropic-opus-4.6')

    // 显式横杠别名仍命中各自精确规则
    expect(matchPrice('kimi-k3-1', PRICING_SEED).row?.id).toBe('moonshot-kimi-k3-1')

    // 人民币模型按传入 fxRate 折算成美元，与界面展示往返无偏差
    const glm = matchPrice('glm-5.3', PRICING_SEED)
    expect(glm.row?.id).toBe('zhipu-glm-5.3')
    const usdAt72 = computeCost(
      { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
      glm.row,
      undefined,
      7.2
    )
    expect(usdAt72 * 7.2).toBeCloseTo(8, 5)
  })
})
