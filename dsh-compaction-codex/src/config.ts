/**
 * 三层自适应换窗策略配置。
 *
 * 所有阈值集中在此，便于 preset 覆盖与探针断言。默认值面向「编码 agent」
 * 场景调优：留出足够长的预算跑道，使 Tier 1（暖缓存自交接）能在大输出
 * （跑一次测试、读多个文件）之后仍来得及触发，而不至于被动撞上 80% 硬阈值。
 */

export interface RolloverStrategyConfig {
  /**
   * adaptive    —— 允许 Tier 2 受控 LLM 摘要（Tier 1 命中时仍然零调用）。
   * strict-zero-llm —— 永不调用 LLM，只走 Tier 1 / Tier 3。
   */
  mode: 'adaptive' | 'strict-zero-llm'
  /** Tier 1 有效期：交接产生后最多容忍多少轮增量。 */
  freshHandoffMaxTurns: number
  /** Tier 1 有效期：交接产生后最多容忍多少字符增量。 */
  freshHandoffMaxChars: number
  /** Tier 2 最小归档体积；低于此值直接 Tier 3（摘要不划算且易违收缩校验）。 */
  fallbackMinArchiveChars: number
  /** Tier 2 单次摘要输出上限。 */
  fallbackMaxTokens: number
  /** Tier 2 单次摘要超时（毫秒）。超时即熔断到 Tier 3。 */
  fallbackTimeoutMs: number
  /** 摘要帧总字符上限。 */
  maxTemplateChars: number
  /** 是否采集确定性工作区快照（git status/diff + 近期命令退出码）。 */
  enableWorkspaceSnapshot: boolean
  /** Section 1 指针路由器字符上限。 */
  maxPointerChars: number
  /** Section 2 工作区快照字符上限。 */
  maxWorkspaceChars: number
  /** Section 3 认知交接字符上限。 */
  maxCognitiveChars: number
  /** Section 4 未做梦检查点指针字符上限。 */
  maxUnDreamedChars: number
  /** Section 5 尾部锚点字符上限。 */
  maxTailChars: number
}

export const DEFAULT_STRATEGY_CONFIG: RolloverStrategyConfig = {
  mode: 'adaptive',
  freshHandoffMaxTurns: 4,
  freshHandoffMaxChars: 12000,
  fallbackMinArchiveChars: 6000,
  fallbackMaxTokens: 1500,
  fallbackTimeoutMs: 15000,
  maxTemplateChars: 9000,
  enableWorkspaceSnapshot: true,
  maxPointerChars: 600,
  maxWorkspaceChars: 1200,
  maxCognitiveChars: 4500,
  maxUnDreamedChars: 1000,
  maxTailChars: 2000,
}

function num(value: unknown, fallback: number, min = 0): number {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n) || n < min) return fallback
  return n
}

/** 把用户/平台传入的松散配置规范化成完整策略配置（非法值回落默认）。 */
export function resolveStrategyConfig(raw: Record<string, unknown> = {}): RolloverStrategyConfig {
  const d = DEFAULT_STRATEGY_CONFIG
  return {
    mode: raw.mode === 'strict-zero-llm' ? 'strict-zero-llm' : 'adaptive',
    freshHandoffMaxTurns: num(raw.freshHandoffMaxTurns, d.freshHandoffMaxTurns, 1),
    freshHandoffMaxChars: num(raw.freshHandoffMaxChars, d.freshHandoffMaxChars, 1),
    fallbackMinArchiveChars: num(raw.fallbackMinArchiveChars, d.fallbackMinArchiveChars, 0),
    fallbackMaxTokens: num(raw.fallbackMaxTokens, d.fallbackMaxTokens, 1),
    fallbackTimeoutMs: num(raw.fallbackTimeoutMs, d.fallbackTimeoutMs, 1),
    maxTemplateChars: num(raw.maxTemplateChars, d.maxTemplateChars, 1),
    enableWorkspaceSnapshot: raw.enableWorkspaceSnapshot !== false,
    maxPointerChars: num(raw.maxPointerChars, d.maxPointerChars, 0),
    maxWorkspaceChars: num(raw.maxWorkspaceChars, d.maxWorkspaceChars, 0),
    maxCognitiveChars: num(raw.maxCognitiveChars, d.maxCognitiveChars, 0),
    maxUnDreamedChars: num(raw.maxUnDreamedChars, d.maxUnDreamedChars, 0),
    maxTailChars: num(raw.maxTailChars, d.maxTailChars, 0),
  }
}
