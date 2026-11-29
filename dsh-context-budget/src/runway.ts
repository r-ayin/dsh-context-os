/**
 * 两级预算跑道配置与档位判定。
 *
 * 单阈值（旧的 reminderRemainingPct=30）在编码场景里太窄：一次全量测试
 * 输出或几轮多文件读取就可能从 30% 直接撞到 20% 硬阈值，Tier 1 暖缓存
 * 自交接口根本来不及触发。所以拆成三级台阶，逐级收窄工作范围：
 *
 *   softReminderPct   32  → 已用 68%：开始收敛当前子任务，准备交接材料
 *   handoffReminderPct 26 → 已用 74%：强提示必须先 new_window 自交接
 *   hardCompactionPct  20 → 已用 80%：harness 被动压缩触发点
 */

export type SteeringMode = 'auto' | 'minimal' | 'guided'

export interface BudgetRunwayConfig {
  /** 已用 68%（剩余 32%）→ 软提醒：收敛当前子任务。 */
  softReminderPct: number
  /** 已用 74%（剩余 26%）→ 强提示：立即 new_window 自交接。 */
  handoffReminderPct: number
  /** 已用 80%（剩余 20%）→ harness 被动压缩阈值（只读，HARNESS 决定）。 */
  hardCompactionPct: number
  /** 引导强度：auto 按模型自适应，minimal 只说目的，guided 给显式清单。 */
  steeringMode: SteeringMode
}

export const DEFAULT_RUNWAY: BudgetRunwayConfig = {
  softReminderPct: 32,
  handoffReminderPct: 26,
  hardCompactionPct: 20,
  steeringMode: 'auto',
}

/** 当前所处档位。 */
export type RunwayStage = 'normal' | 'soft' | 'handoff' | 'hard'

/**
 * 判定当前档位。remainingPct 为**剩余**百分比。
 *
 * 注意：harness 的 80% 触发是按已用算的，而这里传的是剩余，
 * 所以 hardCompactionPct=20 对应已用 80%，语义对齐。
 */
export function classifyRunway(remainingPct: number, config: BudgetRunwayConfig): RunwayStage {
  if (!Number.isFinite(remainingPct)) return 'normal'
  if (remainingPct <= config.hardCompactionPct) return 'hard'
  if (remainingPct <= config.handoffReminderPct) return 'handoff'
  if (remainingPct <= config.softReminderPct) return 'soft'
  return 'normal'
}

/**
 * 按档位与引导强度渲染预算行。
 *
 * 设计原则（Anthropic 显著性 / 最小引导）：
 * 不写死流程清单——只说明「目的」和「反模式」，让模型自己判断该记什么。
 * guided 模式才给显式步骤，供弱模型兜底。
 */
export function renderRunwayLine(opts: {
  stage: RunwayStage
  remaining: number | null
  window: number | null
  used: number | null
  compactions: number
  config: BudgetRunwayConfig
}): string {
  const { stage, remaining, window, used, compactions, config } = opts
  const hint =
    '全部历史轮次原文均已保留：history_search 检索 / history_read 读原文 / notes 写读检查点。'

  if (used == null || window == null) {
    return used != null || compactions > 0
      ? `[上下文预算] 已用约 ${used ?? '?'} tokens${window ? `/${window}` : ''}；压缩 ${compactions} 次。${hint}`
      : ''
  }

  const pct = Math.round(((remaining ?? 0) / window) * 100)
  const base = `[上下文预算] 已用约 ${used}/${window} tokens，剩余 ${pct}%；压缩 ${compactions} 次。`

  switch (stage) {
    case 'hard':
      return (
        `[上下文预算] ⚠⚠ 剩余 ${pct}%（${remaining} tokens），已到被动压缩线。` +
        '被动压缩是保底手段而非首选——若当前子任务还没做完，现在换窗成本已经很高。' +
        '请立刻用 notes 落一份检查点（目的/关键约束/已完成/下一步），然后继续。' +
        hint
      )
    case 'handoff':
      return (
        `[上下文预算] ⚠ 剩余 ${pct}%（${remaining} tokens），接近被动压缩线。` +
        renderSteering(config.steeringMode) +
        hint
      )
    case 'soft':
      return (
        `[上下文预算] 剩余 ${pct}%（${remaining} tokens）。` +
        '建议开始收敛当前子任务：把正在做的事收成一个可交付的小步，' +
        '同时把「下一步要做什么」想清楚，方便随时交接。' +
        hint
      )
    default:
      return base + hint
  }
}

/** 按引导强度生成换窗指引（auto 落在最小引导。只有 guided 才给显式清单）。 */
function renderSteering(mode: SteeringMode): string {
  if (mode === 'guided') {
    return (
      '请在继续之前调用 new_window，一次性写清：' +
      '① 当前状态与目标；② 已否决的路径及击穿它的确切原因；' +
      '③ 已验证的跨文件结论（引用 file:symbol 或 turn seq）；' +
      '④ 仍未证实的假设（单独列出，别当事实）；⑤ 下一步的第一个原子动作。'
    )
  }
  if (mode === 'minimal') {
    return '若当前子任务适合在此收束，调用 new_window 交接给下一个窗口。'
  }
  // auto：说目的与反模式，让模型判断
  return (
    '此时换窗的性价比最高（还能复用当前暖缓存）。' +
    '值得交接的是「环境看不到的东西」：试过并失败的路径、跨文件的隐含契约、' +
    '已证实与待证实结论的边界、下一步动作。' +
    '不需要复述 git diff、文件内容或完整日志——这些可以直接重跑或检索。'
  )
}
