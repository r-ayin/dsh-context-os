/**
 * 官方 dsh-compaction-basic 的摘要契约镜像。
 *
 * 官方包只从入口导出 `BasicCompactionEngine`，`SummarizationInput` /
 * `SummaryResult` 位于 `src/summarizer.ts` 但未进 package exports 的
 * 类型入口——直接 import 子路径会在 tsc 下报 TS2307。
 *
 * 这里按官方 `.d.ts` 逐字镜像（2026-11 版 0.2.2-rc.5），只声明我们实际
 * 用到的字段。结构兼容：若上游后续收紧/放宽可选字段，赋值方向仍成立。
 */
import type { ContentBlock, Message, TokenUsage, ToolSchema } from '@deepseek-ai/dsh-llm'

/**
 * 官方 summarize() 的输入：被 shadow 的会话 surface。
 * 完整复现最后一次路由请求的 system/tools/leading messages，
 * 使辅助调用能复用 provider 的暖前缀缓存。
 */
export interface SummarizationInput {
  /** 会话工具 schema，用于前缀缓存对齐；请求未携带工具时为 undefined。 */
  readonly tools?: readonly ToolSchema[]
  /** 派生的 system 头部（若存在）+ 按 surface 顺序排列的被 shadow 区域。 */
  readonly messages: readonly Message[]
}

/**
 * 官方 SummaryResult 的模板分支。
 *
 * 官方类型是「LLM 分支 | 模板分支」的判别联合：
 *   LLM 分支   → llmStreamCall: true, rawOutput: ContentBlock[]（必填）
 *  模板分支   → llmStreamCall?: never, rawOutput?: ContentBlock[]
 *
 * 本包只走模板分支（Tier 1/3 零 LLM 调用；Tier 2 的 LLM 调用由我们自己
 * 发起并用 result.summary 投影，不经过官方 llmStreamCall 记账通道）。
 */
export interface SummaryResult {
  /** 安全的文本摘要块。 */
  summary: ContentBlock[]
  /** 实际产出该摘要的 provider 标识（本包用作三层遥测标签）。 */
  provider: string
  /** 模型标识。 */
  model: string
  /** 摘要请求的输出上限（模板分支可缺省）。 */
  maxTokens?: number
  /** provider 上报的用量（模板分支可缺省）。 */
  usage?: TokenUsage
  /** 模板/远端摘要器的完整输出（可选）。 */
  rawOutput?: ContentBlock[]
  /** 模板结果不标识一次 ctx.llm.stream() 调用。 */
  llmStreamCall?: never
}

/**
 * Tier 2 的 LLM 投影结果——我们只需要文本，不需要官方的记账信封。
 */
export interface ProjectedSummary {
  text: string
  provider: string
  model: string
  usage?: TokenUsage
}
