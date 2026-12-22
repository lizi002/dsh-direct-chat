const approveValues = new Set(['approve', 'implement'])
const reviseValues = new Set(['revise', 'stay'])

type Option = {const:string;title?:string;description?:string}
type Request = { id?: string; kind?: unknown; message?: unknown; planText?: unknown; requestedSchema?: unknown }
type Plan = NonNullable<ReturnType<typeof elicitationPlanReview>>

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isOption(value: unknown): value is Option {
  return record(value) && typeof value.const === 'string' &&
    (value.title === undefined || typeof value.title === 'string') &&
    (value.description === undefined || typeof value.description === 'string')
}

function schemaOption(option:Option) {
  return { value: option.const, label: option.title || option.const, description: option.description }
}

export function elicitationPlanReview(request:Request) {
  if (request.kind !== 'plan-review') return null
  if (!record(request.requestedSchema)) return null
  const properties = request.requestedSchema.properties
  if (!record(properties) || !record(properties.decision)) return null
  const decision = properties.decision
  if (!Array.isArray(decision.oneOf) || decision.oneOf.length !== 2 || !decision.oneOf.every(isOption)) return null
  const approve = decision.oneOf.find(option => approveValues.has(option?.const))
  const revise = decision.oneOf.find(option => reviseValues.has(option?.const))
  if (!approve || !revise) return null

  const legacyClaude = approve.const === 'approve' && revise.const === 'revise'
  const planText = typeof request.planText === 'string' ? request.planText.trim() : ''
  const description = typeof decision.description === 'string' ? decision.description : ''
  const markdown = planText || (legacyClaude ? description.trim() : '')
  return {
    title: typeof decision.title === 'string' && decision.title ? decision.title : typeof request.message === 'string' ? request.message : '',
    description: legacyClaude || description === markdown ? '' : description,
    markdown,
    approve: schemaOption(approve),
    revise: schemaOption(revise),
    supportsFeedback: record(properties.decision_other) && properties.decision_other.type === 'string',
  }
}

export function planReviewQuestion(plan:Plan, title:string) {
  return {
    id: 'decision',
    question: title,
    detail: plan.markdown,
    options: [plan.approve, plan.revise].map(option => ({
      label: option.value,
      ...(option.description ? { description: option.description } : {}),
    })),
    intent: { kind: 'plan-review', approve: plan.approve.value },
  }
}

export function planReviewContent(plan:Plan, value:string, feedback?:string) {
  const note = plan.supportsFeedback && value === plan.revise.value ? feedback?.trim() : ''
  return { decision: value, ...(note ? { decision_other: note } : {}) }
}

export type SubmittedPlanCard = { key: string; title: string; markdown: string }

function plainPlanTitle(markdown: string, fallback: string) {
  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim()
      .replace(/^#{1,6}\s+/, '')
      .replace(/^>\s*/, '')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .trim()
    if (line && !/^[-*_]{3,}$/.test(line)) return line.slice(0, 120)
  }
  return fallback
}

type PlanMessageLike = {
  steps?: readonly ({
    kind: string
    question?: { id?: string; kind?: string; message?: string; planText?: string; requestedSchema?: unknown }
    tool?: { toolCallId?: string | null; title?: string | null; planText?: string }
  } | null | undefined)[]
}

export function extractSubmittedPlans(
  message: PlanMessageLike | null | undefined,
  messageIndex: number,
  activeElicitationIds?: ReadonlySet<string>,
  { skipToolPlans = false } = {},
): SubmittedPlanCard[] {
  const steps = message?.steps
  if (!Array.isArray(steps) || !steps.length) return []
  const cards: SubmittedPlanCard[] = []
  const seen = new Set<string>()
  for (const [stepIndex, step] of steps.entries()) {
    if (!step) continue
    if (step.kind === 'question' && step.question) {
      const q = step.question
      if (q.id && activeElicitationIds?.has(q.id)) continue
      const parsed = elicitationPlanReview(q)
      if (!parsed?.markdown) continue
      const norm = parsed.markdown.trim()
      if (!norm || seen.has(norm)) continue
      seen.add(norm)
      cards.push({
        key: `question:${q.id || `${messageIndex}:${stepIndex}`}`,
        title: plainPlanTitle(norm, parsed.title || 'Plan'),
        markdown: norm,
      })
    } else if (!skipToolPlans && step.kind === 'tool' && step.tool?.planText) {
      const norm = step.tool.planText.trim()
      if (!norm || seen.has(norm)) continue
      seen.add(norm)
      cards.push({
        key: `tool:${step.tool.toolCallId || `${messageIndex}:${stepIndex}`}`,
        title: plainPlanTitle(norm, step.tool.title || 'Plan'),
        markdown: norm,
      })
    }
  }
  return cards
}

type ModeChoice = { value?: string; options?: readonly ({ value?: string } | null | undefined)[] }
type ModeOptionLike = {
  id: string
  currentValue?: string
  options?: readonly (ModeChoice | null | undefined)[]
}

const preferredExitModes = ['auto', 'default', 'build', 'on-request', 'manual']

export function planModeInfo(modeOption?: ModeOptionLike | null): { supported: boolean; active: boolean; fallbackValue?: string } {
  if (!modeOption || !Array.isArray(modeOption.options)) return { supported: false, active: false }
  const values: string[] = []
  for (const item of modeOption.options) {
    if (!item) continue
    if (Array.isArray(item.options)) {
      for (const sub of item.options) if (typeof sub?.value === 'string' && sub.value) values.push(sub.value)
    } else if (typeof item.value === 'string' && item.value) {
      values.push(item.value)
    }
  }
  const supported = values.includes('plan')
  const active = supported && modeOption.currentValue === 'plan'
  const fallbackValue = preferredExitModes.find(value => values.includes(value)) ?? values.find(value => value !== 'plan')
  return { supported, active, ...(fallbackValue ? { fallbackValue } : {}) }
}
