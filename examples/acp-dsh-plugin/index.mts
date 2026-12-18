import { createAcpEngine } from 'dsh-direct-chat/acp'
import type { DirectChatService } from 'dsh-direct-chat/registry'

export interface Config {
  readonly id?: string
  readonly label?: string
  readonly command?: string
  readonly args?: readonly string[]
}

export const name = 'direct-chat-my-acp'
export const inject = ['directChat'] as const

export function apply(
  ctx: { directChat: DirectChatService; effect(register: () => () => void): void },
  config: Config = {},
) {
  const engine = createAcpEngine({
    id: config.id ?? 'my-acp',
    label: config.label ?? 'My ACP Agent',
    command: config.command ?? 'my-acp-cli',
    args: config.args ?? ['acp'],
    // Optional: declare a DSH bridge protocol to let users enable DSH providers in Direct Chat Settings.
    // dshProtocol: 'openai-responses',
  })
  ctx.effect(() => ctx.directChat.registerEngine(engine))
}
