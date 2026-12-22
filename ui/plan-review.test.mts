import assert from 'node:assert/strict'
import test from 'node:test'
import { claudeExitPlanRequest, codexPlanConfirmationRequest } from '../server/elicitation.mjs'
import { elicitationPlanReview, extractSubmittedPlans, planModeInfo, planReviewContent, planReviewQuestion } from './plan-review.mts'

test('a malformed plan decision stays in the generic question flow', () => {
  const request = codexPlanConfirmationRequest('Plan')
  const decision = { oneOf: [{ const: 'implement', title: {} }, { const: 'stay' }] }
  assert.equal(elicitationPlanReview({ ...request, requestedSchema: { properties: { decision } } }), null)
})

test('Claude legacy plan details become a host review and preserve revision feedback', () => {
  const plan = elicitationPlanReview(claudeExitPlanRequest('# Migration\n\n1. Expand.'))
  assert.ok(plan)
  assert.equal(plan.markdown, '# Migration\n\n1. Expand.')
  assert.deepEqual(planReviewQuestion(plan, plan.title), {
    id: 'decision',
    question: plan.title,
    detail: '# Migration\n\n1. Expand.',
    options: [
      { label: 'approve', description: 'Exit plan mode and start implementing.' },
      { label: 'revise', description: 'Stay in plan mode and revise the plan.' },
    ],
    intent: { kind: 'plan-review', approve: 'approve' },
  })
  assert.deepEqual(planReviewContent(plan, plan.revise.value, '  Expand in batches.  '), {
    decision: 'revise', decision_other: 'Expand in batches.',
  })
  assert.deepEqual(planReviewContent(plan, plan.approve.value, 'Do not attach to approval'), { decision: 'approve' })
})

test('Codex plan body comes from explicit Markdown and does not use the decision description', () => {
  const request = codexPlanConfirmationRequest('')
  const fallback = elicitationPlanReview(request)
  assert.ok(fallback)
  assert.equal(fallback.markdown, '')
  assert.equal(fallback.description, 'Switch back to Default mode and start coding, or stay in Plan mode.')

  const plan = elicitationPlanReview({ ...request, planText: '# Run the checks\n\n- Unit tests.' })
  assert.ok(plan)
  assert.equal(plan.markdown, '# Run the checks\n\n- Unit tests.')
  assert.equal(planReviewQuestion(plan, plan.title).intent.approve, 'implement')
  assert.deepEqual(planReviewContent(plan, plan.revise.value, '  '), { decision: 'stay' })
})

test('ordinary questions and unrecognized decisions stay in the generic question flow', () => {
  const { kind, ...question } = codexPlanConfirmationRequest('')
  assert.equal(elicitationPlanReview(question), null)
  const decision = question.requestedSchema.properties.decision
  assert.equal(elicitationPlanReview({
    ...question, kind,
    requestedSchema: { properties: { decision: { ...decision, oneOf: [{ const: 'unknown' }, decision.oneOf[1]] } } },
  }), null)
})

test('plan approval and revision keep their meanings when the schema order changes', () => {
  const request = codexPlanConfirmationRequest('')
  request.requestedSchema.properties.decision.oneOf.reverse()
  const plan = elicitationPlanReview(request)
  assert.ok(plan)
  assert.equal(plan.approve.value, 'implement')
  assert.equal(plan.revise.value, 'stay')
})

test('extractSubmittedPlans collects settled plan-review questions and tool planText with deduplication', () => {
  const claude = claudeExitPlanRequest('# Rollout Plan\n\n1. Ship.')
  const codex = { ...codexPlanConfirmationRequest(''), planText: '# Codex Plan\n\n- Check tests.' }
  const agyTool = { toolCallId: 'call-1', title: 'exit_plan_mode: AGY Plan', planText: '# AGY Plan\n\n- Align UI.' }
  const duplicate = { toolCallId: 'call-2', title: 'exit_plan_mode: AGY Plan', planText: '# AGY Plan\n\n- Align UI.' }
  const message = {
    steps: [
      { kind: 'question', question: { id: 'q-claude', ...claude } },
      { kind: 'question', question: { id: 'q-codex', ...codex } },
      { kind: 'tool', tool: agyTool },
      { kind: 'tool', tool: duplicate },
    ],
  }
  assert.deepEqual(extractSubmittedPlans(message, 2).map(p => [p.key, p.title]), [
    ['question:q-claude', 'Rollout Plan'],
    ['question:q-codex', 'Codex Plan'],
    ['tool:call-1', 'AGY Plan'],
  ])
  // Active elicitations stay in the takeover card, not duplicated as turn-end cards.
  assert.deepEqual(extractSubmittedPlans(message, 2, new Set(['q-codex'])).map(p => p.key), [
    'question:q-claude',
    'tool:call-1',
  ])
  // Skipping tool plans avoids duplicating AGY implementation_plan.md artifact cards on the same message.
  assert.deepEqual(extractSubmittedPlans(message, 2, undefined, { skipToolPlans: true }).map(p => p.key), [
    'question:q-claude',
    'question:q-codex',
  ])
})

test('planModeInfo detects support, active state, and preferred exit mode across engines', () => {
  assert.deepEqual(planModeInfo({
    id: 'mode', currentValue: 'plan',
    options: [{ value: 'manual' }, { value: 'auto' }, { value: 'plan' }],
  }), { supported: true, active: true, fallbackValue: 'auto' })
  assert.deepEqual(planModeInfo({
    id: 'mode', currentValue: 'plan',
    options: [{ value: 'build' }, { value: 'plan' }],
  }), { supported: true, active: true, fallbackValue: 'build' })
  assert.deepEqual(planModeInfo({
    id: 'mode', currentValue: 'default',
    options: [{ value: 'default' }, { value: 'plan' }],
  }), { supported: true, active: false, fallbackValue: 'default' })
  assert.deepEqual(planModeInfo({
    id: 'mode', currentValue: 'full-access',
    options: [{ value: 'on-request' }, { value: 'full-access' }],
  }), { supported: false, active: false, fallbackValue: 'on-request' })
})
