import type { PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots'

export const directChatMessageActionsSlot = 'direct-chat.message.actions'
export const directChatToolCardSlot = 'direct-chat.tool.card'
export const directChatComposerActionsSlot = 'direct-chat.composer.actions'
export const directChatSettingsEngineSlot = 'direct-chat.settings.engine'

export interface DirectChatMessageActionsOwnerProps {
  readonly sessionId: string
  readonly engine: string
  readonly cwd: string
  readonly role: 'user' | 'assistant'
  readonly text: string
  readonly messageIndex: number
}

export interface DirectChatToolCardOwnerProps {
  readonly sessionId?: string
  readonly engine?: string
  readonly cwd?: string
  readonly tool: {
    readonly toolCallId?: string | null
    readonly kind?: string | null
    readonly status?: string | null
    readonly title?: string | null
    readonly locations?: readonly { readonly path?: string; readonly uri?: string; readonly line?: number }[]
    readonly execution?: {
      readonly command?: string
      readonly input?: string
      readonly output?: string
      readonly outputTail?: string
      readonly stdout?: string
      readonly stdoutTail?: string
      readonly stderr?: string
      readonly stderrTail?: string
      readonly exitCode?: number
      readonly background?: boolean
      readonly commandTruncated?: boolean
      readonly inputTruncated?: boolean
      readonly outputTruncated?: boolean
    }
    readonly diffs?: readonly unknown[]
    readonly read?: unknown
    readonly search?: unknown
    readonly error?: string
    readonly output?: string
  }
}

export interface DirectChatComposerActionsOwnerProps {
  readonly sessionId?: string
  readonly engine: string
  readonly cwd: string
  readonly busy: boolean
  readonly readOnly: boolean
  insertText(text: string): void
}

export interface DirectChatSettingsEngineOwnerProps {
  readonly engineId: string
  readonly label: string
}

export interface DirectChatPublicSlotOwners {
  [directChatMessageActionsSlot]: DirectChatMessageActionsOwnerProps
  [directChatToolCardSlot]: DirectChatToolCardOwnerProps
  [directChatComposerActionsSlot]: DirectChatComposerActionsOwnerProps
  [directChatSettingsEngineSlot]: DirectChatSettingsEngineOwnerProps
}

export type DirectChatMainSlotName =
  | typeof directChatMessageActionsSlot
  | typeof directChatToolCardSlot
  | typeof directChatComposerActionsSlot

export type DirectChatPublicSlotName = keyof DirectChatPublicSlotOwners

export type RenderDirectChatSlot = PropsRenderSlots<DirectChatMainSlotName>['renderSlot']
export type RenderDirectChatSettingsSlot = PropsRenderSlots<typeof directChatSettingsEngineSlot>['renderSlot']

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    [directChatMessageActionsSlot]: { kind: 'list'; scope: 'root'; owner: DirectChatMessageActionsOwnerProps; injected: Record<string, never> }
    [directChatToolCardSlot]: { kind: 'list'; scope: 'root'; owner: DirectChatToolCardOwnerProps; injected: Record<string, never> }
    [directChatComposerActionsSlot]: { kind: 'list'; scope: 'root'; owner: DirectChatComposerActionsOwnerProps; injected: Record<string, never> }
    [directChatSettingsEngineSlot]: { kind: 'list'; scope: 'root'; owner: DirectChatSettingsEngineOwnerProps; injected: Record<string, never> }
  }
}
