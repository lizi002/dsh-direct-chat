export type ChatSendGrant = { id: string; title: string; engine: string; cwd: string }
export type ChatSendTarget = ChatSendGrant & { busy: boolean }

export type ChatSendPeerState = 'running' | 'done' | 'interrupted' | 'error' | 'idle'
export type ChatSendPeer = {
  id: string
  targetId: string
  title: string
  engine: string
  cwd: string
  state: ChatSendPeerState
  canReturn: boolean
  autoReturn?: boolean
  autoReturned?: boolean
  autoReturnError?: string
  canToggleAutoReturn?: boolean
  lastSentAt: number
}

export type ChatSendRequest = {
  id: string
  text: string
  engine: string
  title: string
  pinned?: boolean
  targets: readonly ChatSendTarget[]
}

export type ChatSendStatusItem = ChatSendRequest & {
  sourceSessionId: string
  sourceTitle?: string
  textTruncated?: boolean
}

export type ChatSendState = {
  requests?: readonly ChatSendRequest[]
  peers?: readonly ChatSendPeer[]
}

export type ChatSendAction = { sourceSessionId: string } & (
  | { action: 'send'; requestId: string; targetSessionId: string; text: string; autoReturn?: boolean }
  | { action: 'cancel'; requestId: string }
  | { action: 'revoke'; grantId: string }
  | { action: 'return'; peerId: string }
  | { action: 'autoReturn'; peerId: string; enabled: boolean }
)

export type ChatSendDraft = { text?: string; selectedId?: string; autoReturn?: boolean }

const AUTO_RETURN_STORAGE_KEY = 'dsh-direct-chat.chat-send-auto-return'

export function readAutoReturnPreference(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(AUTO_RETURN_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

export function saveAutoReturnPreference(enabled: boolean): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(AUTO_RETURN_STORAGE_KEY, enabled ? '1' : '0')
  } catch {}
}

export function chatSendTarget(targets: ChatSendRequest['targets'], selectedId: string) {
  const id = selectedId || (targets.length === 1 ? targets[0].id : undefined)
  return targets.find(target => target.id === id && !target.busy)
}

export function readyChatSendBatch(
  requests: readonly ChatSendRequest[],
  drafts: ReadonlyMap<string, ChatSendDraft>,
) {
  const ready: { request: ChatSendRequest; target: ChatSendTarget; text: string }[] = []
  for (const request of requests) {
    const draft = drafts.get(request.id)
    const target = chatSendTarget(request.targets, draft?.selectedId ?? '')
    const text = draft?.text ?? request.text
    if (!target || !text.trim()) continue
    ready.push({ request, target, text })
  }
  return ready
}

export function chatSendRequestedLabel(
  request: Pick<ChatSendRequest, 'pinned' | 'title' | 'engine' | 'targets'>,
  labelForEngine: (engine: string) => string,
): string {
  const single = request.targets.length === 1 ? request.targets[0] : undefined
  if (request.pinned && single) {
    return [single.title || single.id, labelForEngine(single.engine)].filter(Boolean).join(' · ')
  }
  return [request.title, request.engine && labelForEngine(request.engine)].filter(Boolean).join(' / ')
    || (single ? [single.title || single.id, labelForEngine(single.engine)].filter(Boolean).join(' · ') : request.targets[0]?.id || '')
}

export function chatSendErrorMessage(reason: unknown, t: (key: string) => string): string {
  const code = reason instanceof Error && 'code' in reason && typeof reason.code === 'string' ? reason.code : ''
  if (code === 'handoff_target_busy') return t('manualHandoff.targetBusy')
  if (code === 'handoff_target_conflict') return t('manualHandoff.targetConflict')
  const message = code ? t(code) : ''
  return message && message !== code ? message : t('request.failed')
}

export function chatSendAutoReturnErrorText(reason: string, t: (key: string) => string): string {
  if (reason === 'handoff_target_busy') return t('manualHandoff.targetBusy')
  if (reason === 'handoff_target_conflict') return t('manualHandoff.targetConflict')
  const message = reason ? t(reason) : ''
  if (message && message !== reason) return message
  return reason.trim() || t('request.failed')
}

export function petChatSendPayload(
  req: Pick<ChatSendStatusItem, 'sourceSessionId' | 'id' | 'text'>,
  target: Pick<ChatSendTarget, 'id' | 'engine'>,
  autoReturnEnabled = readAutoReturnPreference(),
): ChatSendAction {
  return {
    sourceSessionId: req.sourceSessionId,
    requestId: req.id,
    action: 'send',
    targetSessionId: target.id,
    text: req.text,
    ...(autoReturnEnabled && target.engine !== 'native' ? { autoReturn: true } : {}),
  }
}

export function canPetSendDirectly(request: Pick<ChatSendStatusItem, 'pinned' | 'targets' | 'textTruncated'>): boolean {
  return Boolean(request.pinned && request.targets.length === 1 && !request.targets[0].busy && !request.textTruncated)
}

export function chatSendTargetSummary(
  target: Pick<ChatSendTarget, 'id' | 'title' | 'engine' | 'cwd'>,
  labelForEngine: (engine: string) => string,
): string {
  const folder = target.cwd ? target.cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? '' : ''
  return [target.title || target.id, labelForEngine(target.engine), folder].filter(Boolean).join(' · ')
}
