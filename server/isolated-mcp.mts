import { randomUUID } from 'node:crypto'
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync, type Stats } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { EngineAssets } from '../engines/types.mjs'
import { isMcpEngine, type McpEngine } from '../shared/session-config-mcp.mjs'
import { displayAssetPath, resolveAssetPath } from './asset-paths.mjs'
import { codexMcp } from './codex-mcp.mjs'
import { isObject, reject } from './http.mjs'
import { convertHostMcpDefinition, type NativeDefinition } from './session-mcp-definitions.mjs'

type Fields = Record<string,unknown>
type Profile = {kind:string;id:string;name?:string}
const limit=4*1024*1024
const owned=(stat:Stats)=>stat.uid===process.geteuid?.()
const safeName=(name:unknown):name is string=>typeof name==='string' && /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,127}$/u.test(name)
  && name.trim()===name && !Object.hasOwn(Object.prototype,name) && name.toLowerCase()!=='dsh_direct_chat'

// Walk missing components one at a time. Never mkdir recursively through a link.
function directory(path:string,create:boolean,leaf=true):boolean {
  const parent=dirname(path)
  if (parent!==path && !directory(parent,create,false)) return false
  let stat=lstatSync(path,{throwIfNoEntry:false})
  if (!stat) {
    if (!create) return false
    mkdirSync(path,{mode:0o700})
    stat=lstatSync(path)
  }
  if (!stat.isDirectory() || (!owned(stat) && (leaf || stat.uid!==0)) ||
      ((stat.mode&0o022) && (leaf || stat.uid!==0 || !(stat.mode&0o1000)))) throw new Error()
  return true
}

function readWithMode(path:string) {
  if (!directory(dirname(path),false)) return
  const stat=lstatSync(path,{throwIfNoEntry:false})
  if (!stat) return
  if (!stat.isFile() || !owned(stat) || stat.nlink!==1 || stat.mode&0o022 || stat.size>limit) throw new Error()
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try {
    const current=fstatSync(fd)
    if (stat.dev!==current.dev || stat.ino!==current.ino || stat.ctimeMs!==current.ctimeMs) throw new Error()
    return { text: new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(readFileSync(fd)), mode: current.mode & 0o777 }
  } finally { closeSync(fd) }
}

function read(path:string) {
  return readWithMode(path)?.text
}

function replace(path:string,previous:string|undefined,next:string,mode=0o600) {
  if (Buffer.byteLength(next)>limit) throw new Error()
  directory(dirname(path),true)
  const tmp=path+'.'+randomUUID()+'.tmp'
  const fd=openSync(tmp,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,mode)
  try {
    try {
      fchmodSync(fd,mode)
      writeFileSync(fd,next)
    } finally { closeSync(fd) }
    if (read(path)!==previous) throw new Error()
    renameSync(tmp,path)
  } catch (error) {
    try { unlinkSync(tmp) } catch {}
    throw error
  }
}

function jsonMcp(raw:string) {
  const data:unknown=raw.trim()==='' ? {} : JSON.parse(raw,(_key,value:unknown)=>{
    // A rewrite must never round a stored integer or turn an overflow into null.
    if (typeof value==='number' && (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) throw new Error()
    return value
  })
  if (!isObject(data)) throw new Error()
  const servers=Object.hasOwn(data,'mcpServers') ? data.mcpServers : {}
  if (!isObject(servers)) throw new Error()
  return {servers,edit(name:string,definition:Fields|undefined) {
    const next={...servers}
    if (definition) next[name]=definition
    else delete next[name]
    return JSON.stringify({...data,mcpServers:next},null,2)+'\n'
  }}
}

function metadata(name:string,host:Fields,local:Fields) {
  const source=host[name], account=local[name]
  const value=account??source
  if (!isObject(value) || (Object.hasOwn(host,name) && !isObject(source)) ||
      (Object.hasOwn(local,name) && !isObject(account))) throw new Error()
  const status = !account ? 'available' : !source ? 'account-only'
    : isDeepStrictEqual(source,account) ? 'enabled' : 'outdated'
  const transport = value.type==='sse' || value.sseUrl ? 'sse'
    : value.url || value.serverUrl || value.httpUrl ? 'http' : value.command ? 'stdio' : 'unknown'
  const hasSecrets=[account,source].some(item=>isObject(item) && Object.keys(item).some(key=>/env|header|token|key|auth|args|url|secret|password/i.test(key)))
  return {name,status,transport,hasSecrets} as const
}

function nativeMcpLocation(engineId:string) {
  if (!['agy','claude','codex'].includes(engineId)) return
  const home=homedir()
  const root=engineId==='codex'?process.env.CODEX_HOME||resolve(home,'.codex'):
    engineId==='claude'?process.env.CLAUDE_CONFIG_DIR||home:home
  const file=engineId==='codex'?'config.toml':engineId==='claude'?'.claude.json':'.gemini/config/mcp_config.json'
  const native=resolve(root,file)
  const displayPath=native.startsWith(home+sep) ? '~/'+native.slice(home.length+1).replaceAll('\\','/') : native
  return {home,file,native,displayPath}
}

export function hostMcpInventory(engineId:string,mcpConfig?:EngineAssets['mcpConfig']) {
  const loc=nativeMcpLocation(engineId)
  if (loc) {
    try {
      const parse=engineId==='codex'?codexMcp:jsonMcp
      const host:Fields=parse(read(loc.native)??'').servers
      const items=Object.keys(host).filter(safeName).sort().map(name=>{
        const {transport}=metadata(name,host,{})
        return {name,transport}
      })
      return {displayPath:loc.displayPath,items}
    } catch {
      return
    }
  }
  if (!mcpConfig) return
  const home=homedir()
  const native=resolveAssetPath(mcpConfig.file,home)
  if (!native) return
  try {
    const parse=mcpConfig.format==='toml'?codexMcp:jsonMcp
    const host:Fields=parse(read(native)??'').servers
    const items=Object.keys(host).filter(safeName).sort().map(name=>{
      const {transport}=metadata(name,host,{})
      return {name,transport}
    })
    return {displayPath:displayAssetPath(native,home),items}
  } catch {
    return
  }
}

export function seedIsolatedMcp(store:string,engineId:string,profile:Profile|undefined):boolean {
  if (!profile || profile.kind!=='isolated') return false
  const loc=nativeMcpLocation(engineId)
  if (!loc) return false
  const profileId=profile.id
  if (!profileId || /[\\/\0]/.test(profileId) || profileId==='.' || profileId==='..') return false
  try {
    if (loc.native.startsWith(resolve(store,'profiles')+sep)) return false
    const parse=engineId==='codex'?codexMcp:jsonMcp
    const target=resolve(store,'profiles',engineId,profileId,loc.file)
    const previous=read(target)
    const host:Fields=parse(read(loc.native)??'').servers
    const local:Fields=parse(previous??'').servers
    const toCopy=Object.keys(host).filter(name=>safeName(name) && !Object.hasOwn(local,name) && isObject(host[name])).sort()
    if (!toCopy.length) return false
    let current=previous??''
    for (const name of toCopy) current=parse(current).edit(name,host[name] as Fields)
    replace(target,previous,current)
    return true
  } catch {
    return false
  }
}

export function isolatedMcp(store:string,engineId:string,profile:Profile|undefined,change?:Fields) {
  if (!profile || profile.kind!=='isolated') return
  const loc=nativeMcpLocation(engineId)
  if (!loc) return
  const profileId=profile.id
  if (!profileId || /[\\/\0]/.test(profileId) || profileId==='.' || profileId==='..') throw reject(400,'Invalid profile')
  if (change) {
    const action=change.action
    if (typeof action!=='string' || !['enable','disable','sync','sync-all'].includes(action)) {
      throw reject(400,'Invalid MCP operation')
    }
    if (action!=='sync-all' && !safeName(change.name)) throw reject(400,'Invalid MCP operation')
  }
  try {
    const target=resolve(store,'profiles',engineId,profileId,loc.file)
    if (loc.native.startsWith(resolve(store,'profiles')+sep)) throw new Error()
    const parse=engineId==='codex'?codexMcp:jsonMcp
    const previous=read(target)
    const host:Fields=parse(read(loc.native)??'').servers
    let local:Fields=parse(previous??'').servers
    const list=()=>Array.from(new Set([...Object.keys(host),...Object.keys(local)])).filter(safeName).sort().map(name=>metadata(name,host,local))
    if (change) {
      if (change.action==='sync-all') {
        const pending=list().filter(entry=>entry.status==='available' || entry.status==='outdated')
        if (pending.length) {
          let current=previous??''
          for (const entry of pending) {
            const definition=host[entry.name]
            if (!isObject(definition)) throw new Error()
            current=parse(current).edit(entry.name,definition)
          }
          local=parse(current).servers
          replace(target,previous,current)
        }
      } else {
        const {name,action}=change
        const item=list().find(entry=>entry.name===name)
        if (!safeName(name) || !item || !(action==='enable' && item.status==='available' ||
          action==='sync' && item.status==='outdated' || action==='disable' && ['enabled','outdated'].includes(item.status))) throw new Error()
        const definition=host[name]
        if (!isObject(definition)) throw new Error()
        const next=parse(previous??'').edit(name,action==='disable'?undefined:definition)
        local=parse(next).servers
        replace(target,previous,next)
      }
    }
    return {engineId,profileId,profileName:profile.name||profileId,items:list()}
  } catch {
    // Native parser errors can include entire lines with credentials.
    throw reject(409,'Cannot safely read or update MCP configuration')
  }
}

const copyError = (status:number,message:string,code:string) => Object.assign(reject(status,message),{code})

export function copyHostMcp(input:unknown,files?:Partial<Record<McpEngine,string>>):McpEngine {
  if (!isObject(input) || !safeName(input.name) || !isMcpEngine(input.from) || !isMcpEngine(input.to) || input.from===input.to) {
    throw copyError(400,'Invalid MCP copy request','mcp_copy_invalid')
  }
  const {name,from,to}=input
  const sourcePath=files?.[from] ?? nativeMcpLocation(from)?.native
  const targetPath=files?.[to] ?? nativeMcpLocation(to)?.native
  if (!sourcePath || !targetPath) throw copyError(400,'Invalid MCP copy request','mcp_copy_invalid')
  let sourceServers:Fields, targetInfo:{text:string;mode:number}|undefined, targetServers:Fields
  const parseFrom=from==='codex'?codexMcp:jsonMcp
  const parseTo=to==='codex'?codexMcp:jsonMcp
  try {
    sourceServers=parseFrom(read(sourcePath)??'').servers
    targetInfo=readWithMode(targetPath)
    targetServers=parseTo(targetInfo?.text??'').servers
  } catch {
    throw copyError(409,'Cannot safely read or update MCP configuration','mcp_copy_failed')
  }
  if (!Object.hasOwn(sourceServers,name) || !isObject(sourceServers[name])) {
    throw copyError(404,'MCP server not found in source CLI','mcp_source_missing')
  }
  if (Object.hasOwn(targetServers,name)) {
    throw copyError(409,'MCP server already exists in target CLI','mcp_already_exists')
  }
  const converted=convertHostMcpDefinition(from,sourceServers[name] as NativeDefinition,to)
  if (!converted) {
    throw copyError(409,'This MCP server uses engine-specific syntax and cannot be copied automatically','mcp_not_portable')
  }
  try {
    const next=parseTo(targetInfo?.text??'').edit(name,converted)
    replace(targetPath,targetInfo?.text,next,targetInfo?.mode??0o600)
  } catch {
    throw copyError(409,'Cannot safely read or update MCP configuration','mcp_copy_failed')
  }
  return to
}
