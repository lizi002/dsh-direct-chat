import { isMcpEngine, mcpEngines, type McpEngine } from '../shared/session-config-mcp.mjs'

export type Binding = McpEngine | 'engine'
type Resources = { name: string; skills: string[]; mcpServers: string[] }
export type Config = Resources & { id: string; readOnly: boolean; mcpBindings?: Record<string, Binding> }
export type Draft = Resources & { id?: string; mcpBindings: Record<string, Binding> }
export type ConfigChange = ({ action: 'save' } & Draft) | { action: 'delete'; id: string } | { action: 'copy-mcp'; name: string; from: McpEngine; to: McpEngine }
export type ConfigSnapshot = {
  skills: string[]; mcpServers: string[]; mcpOrigins?: Record<string, McpEngine[]>; mcpCopySources?: Record<string, Partial<Record<McpEngine, McpEngine>>>; configs: Config[]
}
const knownErrors = new Set(['config_claude_mcp_unavailable', 'config_agy_mcp_unavailable', 'config_codex_mcp_unavailable',
  'config_saved_unavailable', 'config_resources_unavailable', 'config_in_use',
  'config_active', 'config_duplicate_name', 'mcp_already_exists', 'mcp_not_portable',
  'mcp_source_missing', 'mcp_copy_failed', 'mcp_copy_invalid'])

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

export function isBinding(value: unknown): value is Binding {
  return value === 'engine' || isMcpEngine(value)
}

function isConfig(item: unknown): item is Config {
  return record(item) && typeof item.id === 'string' && typeof item.name === 'string' &&
    typeof item.readOnly === 'boolean' && strings(item.skills) && strings(item.mcpServers) &&
    (item.mcpBindings === undefined || (record(item.mcpBindings) && Object.values(item.mcpBindings).every(isBinding)))
}

function isOrigins(value: unknown): value is Record<string, McpEngine[]> {
  return record(value) && Object.values(value).every(owners => Array.isArray(owners) && owners.every(isMcpEngine))
}

function isCopySources(value: unknown): value is Record<string, Partial<Record<McpEngine, McpEngine>>> {
  return record(value) && Object.values(value).every(targets =>
    record(targets) && Object.entries(targets).every(([to, from]) => isMcpEngine(to) && isMcpEngine(from) && to !== from))
}

export function parseConfigSnapshot(value: unknown): ConfigSnapshot {
  if (!record(value) || !Array.isArray(value.configs) || !value.configs.every(isConfig) || !strings(value.skills) ||
      (value.mcpOrigins !== undefined && !isOrigins(value.mcpOrigins)) ||
      (value.mcpCopySources !== undefined && !isCopySources(value.mcpCopySources)) ||
      (value.mcpOrigins === undefined && !strings(value.mcpServers))) {
    throw new Error('Invalid session configuration snapshot')
  }
  const { skills, configs, mcpOrigins, mcpCopySources } = value
  const names = strings(value.mcpServers) ? value.mcpServers : []
  const mcpServers = mcpOrigins ? [...new Set([...names, ...Object.keys(mcpOrigins)])] : names
  return { skills, configs, mcpServers, mcpOrigins, ...(mcpCopySources ? { mcpCopySources } : {}) }
}

export function mcpCopyTargets(snapshot: ConfigSnapshot, name: string): { to: McpEngine; from: McpEngine }[] {
  const map = snapshot.mcpCopySources && Object.hasOwn(snapshot.mcpCopySources, name) ? snapshot.mcpCopySources[name] : undefined
  if (!map) return []
  return mcpEngines.flatMap(to => {
    const from = map[to]
    return from ? [{ to, from }] : []
  })
}

export function mcpOwners(snapshot: ConfigSnapshot, name: string): McpEngine[] {
  if (!snapshot.mcpOrigins) return snapshot.mcpServers.includes(name) ? ['claude'] : []
  return Object.hasOwn(snapshot.mcpOrigins, name) ? snapshot.mcpOrigins[name] : []
}

export function mcpBinding({ mcpBindings }: Config | Draft, name: string): Binding {
  return mcpBindings && Object.hasOwn(mcpBindings, name) ? mcpBindings[name] : 'claude'
}

export function defaultMcpBinding(): Binding {
  return 'engine'
}

export function showMcpBindingControl(binding: Binding, owners: readonly McpEngine[]): boolean {
  return binding !== 'engine' && (owners.length > 1 || !owners.includes(binding))
}

export function sessionConfigButtonLabel(
  accountLabel: string,
  selectedId?: string,
  choices?: readonly { id: string; name: string }[],
): string {
  if (!selectedId || selectedId === 'default') return accountLabel
  const name = choices?.find(choice => choice.id === selectedId)?.name ?? selectedId
  return `${accountLabel} · ${name}`
}

class ConfigRequestError extends Error {
  status: number
  noticeKey?: string
  constructor(status: number, body: unknown) {
    super(`HTTP ${status}`)
    this.status = status
    if (record(body) && typeof body.code === 'string' && knownErrors.has(body.code)) this.noticeKey = body.code
  }
}

export function configError(error: unknown, fallback: string) {
  return error instanceof ConfigRequestError ? { key: error.noticeKey ?? fallback, error: true, status: error.status }
    : { key: fallback, error: true }
}

export async function requestConfigs(payload?: ConfigChange, signal?: AbortSignal) {
  const response = await fetch('/api/direct-chat/session-configs', {
    credentials: 'same-origin',
    ...(payload ? {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    } : { signal }),
  })
  const snapshot: unknown = await response.json().catch(() => undefined)
  if (!response.ok) throw new ConfigRequestError(response.status, snapshot)
  return parseConfigSnapshot(snapshot)
}
