export declare const directChatMessageActionsSlot = 'direct-chat.message.actions'
export declare const directChatToolCardSlot = 'direct-chat.tool.card'
export declare const directChatComposerActionsSlot = 'direct-chat.composer.actions'
export declare const directChatSettingsEngineSlot = 'direct-chat.settings.engine'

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
    readonly rawInput?: unknown
    readonly rawOutput?: unknown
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
