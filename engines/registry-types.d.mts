import type { DshProtocol, EngineDefinition, PermissionEngineDefinition } from './types.mjs'

export type QuotaContext = {
  modelProvider?: string
  has(name: string): boolean
  enabled(name: string): boolean
}

export type RegisteredEngine = Readonly<(EngineDefinition | PermissionEngineDefinition) & {
  excludesSubscriptionQuota?(context: QuotaContext): boolean
}>

export interface DshGrant {
  readonly engineId: string
  readonly protocol: DshProtocol
}

export interface EngineRegistryConfig {
  engines?: readonly string[]
  engineModules?: readonly (string | { path: string; dsh: DshGrant })[]
  dshGrants?: readonly DshGrant[]
}

export interface EngineChangeEvent {
  readonly kind: 'registered' | 'unregistered'
  readonly id: string
}

export interface EngineRegistry {
  readonly ready: Promise<void>
  has(id: string): boolean
  get(id: string): RegisteredEngine | undefined
  list(): RegisteredEngine[]
  register<T extends RegisteredEngine>(definition: T): () => void
  subscribe(listener: (event: EngineChangeEvent) => void): () => void
}

/** Public Cordis service exposed by Direct Chat for sibling DSH engine plugins. */
export interface DirectChatService {
  registerEngine<T extends RegisteredEngine>(definition: T): () => void
  hasEngine(id: string): boolean
  listEngines(): readonly { readonly id: string; readonly label: string }[]
  onEnginesChanged(listener: (event: EngineChangeEvent) => void): () => void
}

export declare function createEngineRegistry(config?: EngineRegistryConfig | null): EngineRegistry
