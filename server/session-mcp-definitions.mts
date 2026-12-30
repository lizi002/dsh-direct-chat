import { isDeepStrictEqual } from 'node:util'
import { isAbsolute } from 'node:path'
import type { McpEngine as Engine } from '../shared/session-config-mcp.mjs'

export type Fields = Record<string, unknown>

export type NativeDefinition = Fields & {
  headers?: Record<string,string>
  http_headers?: Record<string,string>
  env_http_headers?: Record<string,string>
  env?: Record<string,string>
}

export const plainObject = (value: unknown): value is Fields => value != null && [Object.prototype, null].includes(Object.getPrototypeOf(value))
export const stringList = (value: unknown): value is string[] => Array.isArray(value) && [...value].every(item => typeof item === 'string')
const stringMap = (value: unknown): value is Record<string,string> => plainObject(value) && Object.values(value).every(item => typeof item === 'string')
const headerName = /^[!#$%&'*+.^_`|~0-9a-z-]+$/i

export function transport(engine: Engine, definition: unknown): 'stdio' | 'sse' | 'http' | undefined {
  if (!plainObject(definition)) return
  const selectors = ['command', 'url', 'serverUrl', 'httpUrl', 'sseUrl'].filter(key => Object.hasOwn(definition,key))
  if (selectors.length !== 1) return
  const [selector] = selectors
  const type = Object.hasOwn(definition,'type') ? definition.type : undefined
  const value = definition[selector]
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') ||
      (Object.hasOwn(definition,'disabled') && definition.disabled !== false) ||
      (engine === 'codex' && Object.hasOwn(definition,'enabled') && definition.enabled !== true) ||
      (Object.hasOwn(definition,'args') && !stringList(definition.args)) ||
      (Object.hasOwn(definition,'env') && !stringMap(definition.env)) ||
      (Object.hasOwn(definition,'headers') && !stringMap(definition.headers)) ||
      (Object.hasOwn(definition,'http_headers') && !stringMap(definition.http_headers)) ||
      (Object.hasOwn(definition,'env_http_headers') && !stringMap(definition.env_http_headers))) return
  if (selector === 'command' && (type === undefined || type === 'stdio')) return 'stdio'
  if (selector !== 'url' && !(engine === 'agy' && selector === 'serverUrl')) return
  const remote = (engine === 'agy' || engine === 'codex') && type === undefined ? 'http' : type
  if (remote !== 'http' && !(engine === 'claude' && remote === 'sse') &&
      !(engine === 'codex' && (remote === 'streamable_http' || remote === 'sse'))) return
  if (Object.entries(definition.headers ?? {}).some(([key,value])=>!headerName.test(key) || /[\0\r\n]/.test(value))) return
  if (engine === 'codex' &&
      [definition.http_headers ?? {}, definition.env_http_headers ?? {}].some(map =>
        Object.entries(map).some(([key,value])=>!headerName.test(key) || /[\0\r\n]/.test(value)))) return
  const normalized = remote === 'streamable_http' ? 'http' : remote
  const template = /\$\{[a-z_][a-z0-9_]*(?::-([^{}]*))?\}/gi
  if (engine === 'claude' && /^\$\{[a-z_][a-z0-9_]*\}$/i.test(value)) return normalized
  const url = engine === 'claude' ? value.replace(template, (_,fallback)=>fallback ?? '1') : value
  if (!/^https?:\/\//i.test(url) || /\s|\$\{/.test(url)) return
  const protocol = URL.parse(url)?.protocol
  if (protocol === 'https:' || protocol === 'http:') return normalized
}

function remoteUrl(definition: NativeDefinition) {
  const value = Object.hasOwn(definition,'serverUrl') ? definition.serverUrl : definition.url
  // Query parameters, userinfo, and templates can mix identity with credentials.
  if (typeof value !== 'string' || /[?#\\]|\$\{|^https?:\/\/[^/]*@/i.test(value)) return
  return URL.parse(value) ? value : undefined
}

function routingHeaders(headers: Record<string,string>={}) {
  const normalized = new Map<string,string>()
  for (const [header,value] of Object.entries(headers)) {
    const key = header.toLowerCase()
    if (normalized.has(key)) return
    normalized.set(key,value)
  }
  normalized.delete('authorization')
  if ([...normalized.values()].some(value=>value.includes('${'))) return
  return normalized
}

function httpIdentity(engine: Engine, definition: NativeDefinition) {
  const url=remoteUrl(definition), headers=routingHeaders(engine==='codex' ? definition.http_headers : definition.headers)
  if (url && headers) return {url,headers}
}

function comparableDefinition(engine: Engine, definition: NativeDefinition) {
  // agy mcp add writes disabled: false and Codex writes enabled: true as defaults.
  if (engine==='agy' && definition.disabled===false) {
    const {disabled,...fields}=definition
    return fields
  }
  if (engine==='codex' && definition.enabled===true) {
    const {enabled,...fields}=definition
    return fields
  }
  return definition
}

function stdioIdentity(engine: Engine, definition: NativeDefinition) {
  definition=comparableDefinition(engine,definition)
  const keys = engine==='claude' || engine==='codex' ? ['command','args','env','type'] : ['command','args','env']
  if (Object.keys(definition).some(key=>!keys.includes(key)) || JSON.stringify(definition).includes('${')) return
  return {command:definition.command,args:definition.args ?? [],env:definition.env ?? {}}
}

export function compareDefinitions(sourceEngine: Engine, source: NativeDefinition, targetEngine: Engine, target?: NativeDefinition) {
  if (!source || !target) return
  const from = transport(sourceEngine,source), to = transport(targetEngine,target)
  if (from==='stdio' && to==='stdio') {
    const a=stdioIdentity(sourceEngine,source), b=stdioIdentity(targetEngine,target)
    if (a && b && isDeepStrictEqual(a,b)) return 'equivalent'
    // Arguments and environment can contain credentials, even when their keys don't say so.
    if (source.command!==target.command && [source.command,target.command].every(value=>typeof value==='string' && !value.includes('${'))) return 'distinct'
    return
  }
  if (from!=='http' || to!=='http') return
  const a=httpIdentity(sourceEngine,source), b=httpIdentity(targetEngine,target)
  if (!a || !b) return
  if (new URL(a.url).href!==new URL(b.url).href) return 'distinct'
  if (isDeepStrictEqual(a,b) && ([[sourceEngine,comparableDefinition(sourceEngine,source)],[targetEngine,comparableDefinition(targetEngine,target)]] as const)
    .every(([eng,definition])=>Object.keys(definition).every(key=>
      ['type','url','serverUrl',eng==='codex'?'http_headers':'headers'].includes(key)))) return 'equivalent'
}

export function matchesAgyAccount(global: NativeDefinition, account: NativeDefinition | undefined): account is NativeDefinition {
  if (!account) return false
  global=comparableDefinition('agy',global)
  account=comparableDefinition('agy',account)
  if (transport('agy',global)!=='http' || transport('agy',account)!=='http') return isDeepStrictEqual(global,account)
  const fields = ({headers,url,serverUrl,...rest}: NativeDefinition) => rest
  const a=httpIdentity('agy',global), b=httpIdentity('agy',account)
  return !!(a && b && isDeepStrictEqual(a,b) && isDeepStrictEqual(fields(global),fields(account)))
}

export function matchesCodexAccount(global: NativeDefinition, account: NativeDefinition | undefined): account is NativeDefinition {
  if (!account) return false
  return isDeepStrictEqual(comparableDefinition('codex',global),comparableDefinition('codex',account))
}

export function matchesClaudeAccount(global: NativeDefinition, account: NativeDefinition | undefined): account is NativeDefinition {
  if (!account) return false
  return isDeepStrictEqual(global,account)
}

export function canAlias(engine: Engine, definition: NativeDefinition) {
  return transport(engine,definition)==='stdio' && stdioIdentity(engine,definition) &&
    !Object.keys(definition.env ?? {}).length
}

// A local command may carry credentials even in positional arguments. Never strip
// options to make a definition portable: that could also drop a tool restriction.
export function standaloneAgyCommand(definition: NativeDefinition) {
  const {command, args} = definition
  if (typeof command !== 'string' || !isAbsolute(command) || /[\x00-\x1f$]/.test(command) ||
      !canAlias('agy', definition) || (Array.isArray(args) && args.length)) return
  return command
}

const stdioConvertibleKeys = (engine: Engine) =>
  engine === 'claude' || engine === 'codex' ? ['command', 'args', 'env', 'type'] : ['command', 'args', 'env']

const remoteConvertibleKeys = (engine: Engine) =>
  engine === 'codex' ? ['type', 'url', 'http_headers']
    : engine === 'agy' ? ['type', 'url', 'serverUrl', 'headers']
    : ['type', 'url', 'headers']

function hasTemplateSyntax(value: unknown): boolean {
  if (typeof value === 'string') return value.includes('${')
  if (Array.isArray(value)) return value.some(hasTemplateSyntax)
  if (plainObject(value)) return Object.entries(value).some(([k, v]) => k.includes('${') || hasTemplateSyntax(v))
  return false
}

function cleanConvertibleHeaders(headers: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!headers) return {}
  const seen = new Set<string>()
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase()
    if (!headerName.test(key) || seen.has(lower) || typeof value !== 'string' || /[\0\r\n]/.test(value) || value.includes('${')) {
      return
    }
    seen.add(lower)
    out[key] = value
  }
  return out
}

// Lossless host-to-host MCP conversion for explicit user-triggered copy actions.
// Rejects templates, unknown engine-specific fields, or unsupported transports rather than silently dropping semantics.
export function convertHostMcpDefinition(from: Engine, definition: NativeDefinition, to: Engine): Fields | undefined {
  if (from === to) return
  const kind = transport(from, definition)
  if (!kind) return
  const source = comparableDefinition(from, definition)
  if (hasTemplateSyntax(source)) return
  if (kind === 'stdio') {
    const allowed = stdioConvertibleKeys(from)
    if (Object.keys(source).some(key => !allowed.includes(key))) return
    const command = source.command
    if (typeof command !== 'string' || !command.trim() || command.includes('\0')) return
    const args = source.args === undefined ? undefined : stringList(source.args) ? [...source.args] : undefined
    if (source.args !== undefined && (!args || args.some(arg => arg.includes('\0')))) return
    const env = source.env === undefined ? undefined : stringMap(source.env) ? { ...source.env } : undefined
    if (source.env !== undefined && (!env || Object.entries(env).some(([k, v]) => k.includes('\0') || v.includes('\0')))) return
    const out: Fields = {
      ...(to === 'claude' ? { type: 'stdio' } : {}),
      command,
      ...(args?.length ? { args } : {}),
      ...(env && Object.keys(env).length ? { env } : {}),
    }
    return transport(to, out) === 'stdio' ? out : undefined
  }
  if (kind === 'sse' && to === 'agy') return
  const allowed = remoteConvertibleKeys(from)
  if (Object.keys(source).some(key => !allowed.includes(key))) return
  const url = Object.hasOwn(source, 'serverUrl') ? source.serverUrl : source.url
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url) || /[\0\r\n\s]/.test(url)) return
  const parsedUrl = URL.parse(url)
  if (!parsedUrl || (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:')) return
  const rawHeaders = from === 'codex' ? source.http_headers : source.headers
  const headers = cleanConvertibleHeaders(rawHeaders as Record<string, string> | undefined)
  if (!headers) return
  const hasHeaders = Object.keys(headers).length > 0
  const out: Fields = to === 'codex'
    ? {
        ...(kind === 'sse' ? { type: 'sse' } : {}),
        url,
        ...(hasHeaders ? { http_headers: headers } : {}),
      }
    : to === 'agy'
      ? {
          serverUrl: url,
          ...(hasHeaders ? { headers } : {}),
        }
      : {
          type: kind,
          url,
          ...(hasHeaders ? { headers } : {}),
        }
  return transport(to, out) === kind ? out : undefined
}
