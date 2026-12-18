import { isAbsolute } from 'node:path'
import type { EngineOption, EngineUpdate, ResetCreditRequest, ResetCreditOutcome } from '../types.d.mts'
import { withCodexServer } from '../../server/cli-control.mjs'
import { EFFORT, MODE, MODELS, SERVICE_TIER, cliDefaultMode, effortChoice, select } from '../../server/cli-options.mjs'
import type { connect } from '../../server/cli-wire.mjs'
import { codexCommands } from './commands.mjs'
import { codexRateLimits } from './usage.mjs'
import { reject } from '../../server/http.mjs'

type LaunchOptions = Pick<Parameters<typeof withCodexServer>[0], 'cwd' | 'signal' | 'env' | 'extraArgs'>
type ThreadOptions = Omit<LaunchOptions, 'extraArgs'> & { remoteId: string }
type Wire = Pick<ReturnType<typeof connect>, 'request'>
type Choice = Extract<EngineOption['options'][number], { value: string }>
type Command = Extract<EngineUpdate, { sessionUpdate: 'available_commands_update' }>['availableCommands'][number]
export type CodexOption = ReturnType<typeof select<Choice & { routeMode?: string }, string>>

type CodexModel = {
  choice: Choice
  efforts?: Choice[]
  defaultEffort?: string | null
  serviceTiers?: Choice[]
  defaultServiceTier?: string | null
  image?: boolean
  isDefault?: boolean
}
type CodexSkill = { name: string; path: string; description: string }

export type CodexModelCatalog = Map<string, CodexModel>
export type CodexSkillCatalog = Map<string, CodexSkill>

export type CodexMode = Choice & {
  sandbox?: 'workspaceWrite' | 'dangerFullAccess' | 'readOnly'
  approvalPolicy?: 'on-request' | 'untrusted' | 'never'
  approvalsReviewer?: 'user' | 'auto_review'
  collaborationMode?: 'plan'
}

type PermissionSettings = {
  sandbox?: { type?: string } | null
  approvalPolicy?: string | null
  approvalsReviewer?: string | null
  activePermissionProfile?: { id?: unknown } | null
  collaborationMode?: { mode?: string } | null
}

type DshOptions = {
  models: readonly { id: string; name: string; routeMode?: string }[]
  effort?: { currentValue: string; options: readonly Choice[] }
}

const planMode: CodexMode = { value: 'plan', name: 'Plan mode', description: 'Plan changes without executing edits.', collaborationMode: 'plan' }
export const codexModes: readonly CodexMode[] = [
  { value: 'on-request', name: 'Default', description: 'Edit within the workspace and ask for approval outside it.',
    sandbox: 'workspaceWrite', approvalPolicy: 'on-request', approvalsReviewer: 'user' },
  planMode,
  { value: 'auto-review', name: 'Approve for me', description: 'Let Codex review requests to go outside the workspace sandbox.',
    sandbox: 'workspaceWrite', approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' },
  { value: 'untrusted', name: 'Untrusted', description: 'Require approval for untrusted operations.',
    sandbox: 'workspaceWrite', approvalPolicy: 'untrusted', approvalsReviewer: 'user' },
  { value: 'never', name: 'No approvals', description: 'Stay within the workspace sandbox without asking for approval.',
    sandbox: 'workspaceWrite', approvalPolicy: 'never', approvalsReviewer: 'user' },
  { value: 'full-access', name: 'Full Access', description: 'Run without file or network sandbox restrictions or approval prompts.',
    sandbox: 'dangerFullAccess', approvalPolicy: 'never', approvalsReviewer: 'user' },
  { value: 'read-only', name: 'Read Only', description: 'Ask for approval before writing files or accessing the internet.',
    sandbox: 'readOnly', approvalPolicy: 'on-request', approvalsReviewer: 'user' },
]
export const codexImageTypes: readonly string[] = Object.freeze(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

export function setCodexArchived({ remoteId, cwd, archived, signal, env }: ThreadOptions & { archived: boolean }) {
  return withCodexServer({ cwd, signal, env }, wire => wire.request(archived ? 'thread/archive' : 'thread/unarchive', { threadId: remoteId }))
}

export async function renameCodexThread({ remoteId, cwd, title, signal, env }: ThreadOptions & { title: string }) {
  await withCodexServer({ cwd, signal, env }, wire => wire.request('thread/name/set', { threadId: remoteId, name: title }))
}

export async function readCodexAccountUsage({ cwd, signal, env, extraArgs }: LaunchOptions) {
  try {
    return codexRateLimits(await withCodexServer({ cwd, signal, env, extraArgs, waitForExit: false }, wire => wire.request('account/rateLimits/read', undefined, 5_000)))
  } catch {
    signal?.throwIfAborted()
    return codexRateLimits()
  }
}

export function consumeCodexResetCredit({ cwd, signal, env, extraArgs, accountKey, availableCount, creditId, idempotencyKey, assertCurrent }: LaunchOptions & ResetCreditRequest) {
  return withCodexServer<ResetCreditOutcome>({ cwd, signal, env, extraArgs, waitForExit: false }, async wire => {
    const { resetCredits } = codexRateLimits(await wire.request('account/rateLimits/read', undefined, 5_000))
    if (!resetCredits || !accountKey || resetCredits.accountKey !== accountKey || resetCredits.availableCount !== availableCount ||
      !availableCount || (creditId === undefined ? resetCredits.credits !== undefined : !resetCredits.credits?.some(row => row.id === creditId))) {
      throw reject(409, 'Account or reset credits changed')
    }
    assertCurrent()
    const reply: unknown = await wire.request('account/rateLimitResetCredit/consume', { idempotencyKey, creditId }, 15_000)
    const outcome = reply && typeof reply === 'object' && 'outcome' in reply ? reply.outcome : undefined
    if (outcome === 'reset' || outcome === 'noCredit' || outcome === 'nothingToReset' || outcome === 'alreadyRedeemed') return outcome
    throw new Error('Unrecognized reset outcome')
  })
}

type Skill = {
  name?: unknown; path?: unknown; enabled?: unknown
  interface?: { shortDescription?: string | null } | null
  shortDescription?: string | null; description?: string | null
}
type SkillsReply = { data?: readonly ({ cwd?: string; skills?: readonly (Skill | null)[] } | null)[] }
function arrayOrEmpty<T>(value: readonly T[] | undefined): readonly T[] {
  return Array.isArray(value) ? value : []
}

export async function readCodexSkills(wire: Wire, cwd: string): Promise<CodexSkillCatalog> {
  const reply = await wire.request('skills/list', { cwds: [cwd] }, 1_500).catch(() => undefined) as SkillsReply | undefined
  const entries = arrayOrEmpty(reply?.data).find(entry => entry?.cwd === cwd)?.skills
  const skills: CodexSkillCatalog = new Map()
  const ambiguous = new Set<string>()
  for (const skill of arrayOrEmpty(entries)) {
    const { name, path, enabled } = skill ?? {}
    if (enabled !== true || typeof name !== 'string' || !/^[\p{L}\p{N}_][\p{L}\p{N}_.:-]*$/u.test(name) ||
        typeof path !== 'string' || !isAbsolute(path) || ambiguous.has(name) || codexCommands.some(command => command.name === name)) continue
    const existing = skills.get(name)
    if (existing && existing.path !== path) {
      ambiguous.add(name)
      skills.delete(name)
      continue
    }
    skills.set(name, { name, path, description: skill?.interface?.shortDescription ?? skill?.shortDescription ?? skill?.description ?? '' })
  }
  return skills
}

type Page<T> = { data?: readonly T[]; nextCursor?: string | null }

export async function readCodexGoals(wire: Wire, threadId?: string): Promise<boolean> {
  let cursor: string | null | undefined
  const seen = new Set<string | null | undefined>()
  do {
    const reply = await wire.request('experimentalFeature/list', { threadId, cursor, limit: 100 }, 1_000).catch(() => undefined) as Page<{ name?: string; enabled?: unknown } | null> | undefined
    const feature = arrayOrEmpty(reply?.data).find(entry => entry?.name === 'goals')
    if (feature) return feature.enabled === true
    cursor = reply?.nextCursor
    if (seen.has(cursor)) break
    seen.add(cursor)
  } while (cursor)
  return false
}

type ModelServiceTier = { id?: unknown; name?: unknown; description?: unknown }
type ModelEntry = {
  model?: unknown; hidden?: unknown; displayName?: string | null; description?: string
  supportedReasoningEfforts?: readonly { reasoningEffort: string; description?: string }[] | null
  defaultReasoningEffort?: string | null; inputModalities?: unknown; isDefault?: unknown
  serviceTiers?: readonly ModelServiceTier[] | null
  additionalSpeedTiers?: readonly unknown[] | null
  defaultServiceTier?: string | null
}

function normalizeServiceTiers(entry: ModelEntry): Choice[] {
  const tiers: Choice[] = []
  const seen = new Set<string>()
  const add = (value: string, name: string, description?: string) => {
    if (!value || seen.has(value)) return
    seen.add(value)
    tiers.push({ value, name, ...(description ? { description } : {}) })
  }
  for (const tier of entry.serviceTiers ?? []) {
    if (typeof tier?.id !== 'string' || !tier.id.trim()) continue
    const id = tier.id.trim()
    const name = typeof tier.name === 'string' && tier.name.trim() ? tier.name.trim() : effortChoice(id).name
    const description = typeof tier.description === 'string' && tier.description.trim() ? tier.description.trim() : undefined
    add(id, name, description)
  }
  if (!tiers.length && Array.isArray(entry.additionalSpeedTiers)) {
    for (const raw of entry.additionalSpeedTiers) {
      if (typeof raw !== 'string' || !raw.trim()) continue
      const id = raw.trim()
      add(id, effortChoice(id).name)
    }
  }
  if (!tiers.length) return []
  if (!seen.has('default')) {
    tiers.unshift({ value: 'default', name: 'Standard', description: 'Standard response speed.' })
  }
  return tiers.length > 1 ? tiers : []
}

export async function readCodexModels(wire: Wire, modelProvider?: string | null,
  { timeout, signal, requireComplete = false }: { timeout?: number; signal?: AbortSignal; requireComplete?: boolean } = {}): Promise<CodexModelCatalog> {
  const catalog: CodexModelCatalog = new Map()
  const seen = new Set<string | null | undefined>()
  let cursor: string | null | undefined
  do {
    const page = await wire.request('model/list', { modelProvider, cursor }, timeout, signal) as Page<ModelEntry> | undefined
    if (requireComplete && !Array.isArray(page?.data)) throw new Error('Incomplete Codex model list')
    for (const entry of page?.data ?? []) {
      if (typeof entry.model !== 'string' || !entry.model.trim() || entry.hidden) continue
      const serviceTiers = normalizeServiceTiers(entry)
      catalog.set(entry.model, {
        choice: { value: entry.model, name: entry.displayName ?? entry.model, description: entry.description },
        efforts: (entry.supportedReasoningEfforts ?? []).map(option => effortChoice(option.reasoningEffort, option.description)),
        defaultEffort: entry.defaultReasoningEffort,
        ...(serviceTiers.length ? { serviceTiers } : {}),
        defaultServiceTier: typeof entry.defaultServiceTier === 'string' && entry.defaultServiceTier.trim() ? entry.defaultServiceTier.trim() : null,
        image: Array.isArray(entry.inputModalities) && entry.inputModalities.includes('image'),
        isDefault: entry.isDefault === true,
      })
    }
    cursor = page?.nextCursor
    if (seen.has(cursor)) {
      if (requireComplete) throw new Error('Incomplete Codex model list')
      break
    }
    seen.add(cursor)
  } while (cursor)
  if (requireComplete && !catalog.size) throw new Error('Empty Codex model list')
  return catalog
}

export function refreshCodexModels(wire: Wire, provider?: string | null, signal?: AbortSignal) {
  // An optional timeout rejects this request without closing a running app-server.
  return readCodexModels(wire, provider, { timeout: 5_000, signal, requireComplete: true })
}

export async function inspectCodexModels({ remoteId, cwd, env, extraArgs, signal, modelProvider }: LaunchOptions & {
  remoteId: string; modelProvider?: string
}) {
  return withCodexServer({ cwd, env, extraArgs, signal }, async wire => {
    const provider = modelProvider ?? (await readThread(wire, remoteId)).modelProvider
    const catalog = await refreshCodexModels(wire, provider, signal)
    return [...catalog.values()].map(entry => entry.choice)
  })
}

export function defaultCodexModel(catalog: ReadonlyMap<string, CodexModel>): string | undefined {
  return [...catalog].find(([, entry]) => entry.isDefault)?.[0] ?? catalog.keys().next().value
}

export function codexPermissionMode({ sandbox, approvalPolicy, approvalsReviewer, activePermissionProfile, collaborationMode }: PermissionSettings): CodexMode {
  if (collaborationMode?.mode === 'plan') return planMode
  if (!sandbox?.type) return cliDefaultMode
  const known = codexModes.find(choice => choice.sandbox === sandbox.type && choice.approvalPolicy === approvalPolicy &&
    (approvalPolicy === 'never' || choice.approvalsReviewer === approvalsReviewer))
  if (typeof activePermissionProfile?.id === 'string' && !activePermissionProfile.id.startsWith(':')) {
    return { value: 'custom', name: 'Custom permissions', description: 'Use the active Codex permission profile.' }
  }
  if (known) return known
  if (sandbox.type === 'dangerFullAccess' && approvalPolicy === 'never') {
    return { value: 'full-access', name: 'Full Access', description: 'Run without file or network sandbox restrictions or approval prompts.' }
  }
  const sandboxNames: Record<string, string | undefined> = { readOnly: 'Read Only', workspaceWrite: 'Workspace', dangerFullAccess: 'Full filesystem access', externalSandbox: 'External sandbox' }
  const approvalNames: Record<string, string | undefined> = { 'on-request': approvalsReviewer === 'auto_review' ? 'Approve for me' : 'Ask for approval', never: 'No approvals', untrusted: 'Untrusted' }
  const name = [sandboxNames[sandbox.type], approvalPolicy == null ? undefined : approvalNames[approvalPolicy]].filter(Boolean).join(' \u00b7 ') || 'Custom permissions'
  return { value: 'custom', name, description: 'Use the active Codex sandbox and approval policy.' }
}

export function codexOptions(
  catalog: ReadonlyMap<string, CodexModel>,
  model: string | null | undefined,
  effort: string | undefined,
  mode: CodexMode,
  codexDsh?: DshOptions,
  serviceTier?: string,
): CodexOption[] {
  if (!model) return []
  const native = catalog.get(model)
  const dshEffort = codexDsh?.effort
  const selectedEffort = codexDsh ? dshEffort?.currentValue : effort
  const efforts = codexDsh ? dshEffort?.options ?? [] : native?.efforts ?? []
  const tiers = codexDsh ? [] : native?.serviceTiers ?? []
  const selectedTier = tiers.length ? (serviceTier && tiers.some(t => t.value === serviceTier) ? serviceTier : native?.defaultServiceTier ?? 'default') : undefined
  const models = codexDsh ? codexDsh.models.map(({ id, name, routeMode }) => ({ value: id, name, ...(routeMode ? { routeMode } : {}) })) : [...catalog.values()].map(entry => entry.choice)
  const choices = codexModes.includes(mode) ? codexModes : [mode, ...codexModes]
  return [select(MODELS, 'Model', 'model', model, models),
    ...efforts.length && selectedEffort ? [select(EFFORT, 'Reasoning effort', 'thought_level', selectedEffort, efforts)] : [],
    select(MODE, 'Permission', 'mode', mode.value, choices.map(({ value, name, description }) => ({ value, name, description }))),
    ...tiers.length && selectedTier ? [select(SERVICE_TIER, 'Speed', 'speed', selectedTier, tiers)] : [],
  ]
}

export function codexCapabilities(catalog: ReadonlyMap<string, CodexModel>, model: string | null | undefined, goals: boolean) {
  return { steer: true, ...(model != null && catalog.get(model)?.image ? { image: true, imageMimeTypes: codexImageTypes } : {}), ...(goals ? { goal: true } : {}) }
}

export function codexCommandList(skills: ReadonlyMap<string, CodexSkill>, goals: boolean, allowCompact = true): Command[] {
  return [...codexCommands.filter(command => (command.name !== 'goal' || goals) && (command.name !== 'compact' || allowCompact)),
    ...[...skills.values()].map(({ name, description }) => ({ name, description })),
  ]
}

type SavedOption = { id: string; currentValue?: string; options?: EngineOption['options'] }
type InspectOptions = LaunchOptions & {
  remoteId: string; model?: string | null; effort?: string | null; savedOptions?: readonly (SavedOption | null)[]
}

async function readThread(wire: Wire, remoteId: string) {
  const { thread } = await wire.request('thread/read', { threadId: remoteId, includeTurns: false }, 4_000) as {
    thread?: { id?: string; modelProvider?: string | null; cwd?: string | null } | null
  }
  if (thread?.id !== remoteId) throw new Error('Codex returned an invalid conversation')
  return thread
}

export async function inspectCodexThread({ remoteId, cwd, model: persistedModel, effort: persistedEffort, savedOptions, signal, env, extraArgs }: InspectOptions) {
  return withCodexServer({ cwd, signal, env, extraArgs }, async wire => {
    const thread = await readThread(wire, remoteId)
    const [catalog, skills, goals] = await Promise.all([
      readCodexModels(wire, thread.modelProvider, { timeout: 2_500 }).catch((): CodexModelCatalog => new Map()),
      readCodexSkills(wire, thread.cwd ?? cwd),
      // This app server does not load the thread. It resolves feature settings from its workspace config.
      readCodexGoals(wire),
    ])
    const wanted = arrayOrEmpty(savedOptions)
    const defaultModel = defaultCodexModel(catalog)
    const savedModel = wanted.find(option => option?.id === MODELS)?.currentValue
    const model = [savedModel, persistedModel].find(value => value != null && catalog.has(value)) ??
      (defaultModel && thread.modelProvider === 'openai' ? defaultModel : persistedModel ?? defaultModel)
    if (model && !catalog.has(model)) catalog.set(model, { choice: { value: model, name: model } })
    const modelInfo = model == null ? undefined : catalog.get(model)
    const savedEffort = wanted.find(option => option?.id === EFFORT)?.currentValue
    const effort = [savedEffort, persistedEffort, modelInfo?.defaultEffort].find((value): value is string => value != null && Boolean(modelInfo?.efforts?.some(choice => choice.value === value)))
      ?? modelInfo?.efforts?.[0]?.value
    const savedMode = wanted.find(option => option?.id === MODE)
    const savedModes = arrayOrEmpty(savedMode?.options)
    const mode = codexModes.find(choice => choice.value === savedMode?.currentValue)
      ?? savedModes.find((choice): choice is Choice => !!choice && typeof choice === 'object' && 'value' in choice &&
        typeof choice.value === 'string' && choice.value === savedMode?.currentValue && typeof choice.name === 'string')
      ?? cliDefaultMode
    const savedTier = wanted.find(option => option?.id === SERVICE_TIER)?.currentValue
    const serviceTier = [savedTier, modelInfo?.defaultServiceTier].find((value): value is string => value != null && Boolean(modelInfo?.serviceTiers?.some(choice => choice.value === value)))
      ?? (modelInfo?.serviceTiers?.length ? 'default' : undefined)
    return { options: codexOptions(catalog, model, effort, mode, undefined, serviceTier), capabilities: codexCapabilities(catalog, model, goals), commands: codexCommandList(skills, goals) }
  })
}
