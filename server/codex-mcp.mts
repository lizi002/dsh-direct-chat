import { getStaticTOMLValue, parseTOML, traverseNodes, type AST } from 'toml-eslint-parser'
import { isDeepStrictEqual } from 'node:util'

type Fields = Record<string,unknown>
const keys = (node: AST.TOMLKey) => node.keys.map(key => key.type === 'TOMLBare' ? key.name : key.value)
const quote = (value:string) => JSON.stringify(value).replaceAll('\x7f','\\u007f')

// Only emit native MCP value types. Never interpolate unchecked table names or raw arguments.
function literal(value:unknown):string {
  if (typeof value === 'string') return quote(value)
  if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)))) return String(value)
  if (Array.isArray(value)) return '[' + value.map(literal).join(', ') + ']'
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    return '{' + Object.entries(value).map(([key,v]) => quote(key)+' = '+literal(v)).join(', ') + '}'
  }
  throw new Error()
}

export function codexMcp(raw:string) {
  const ast = parseTOML(raw)
  // The static evaluator uses ordinary objects for intermediate tables.
  traverseNodes(ast, { enterNode(node) {
    if (node.type === 'TOMLKey' && keys(node).some(key => Object.hasOwn(Object.prototype,key))) throw new Error()
  }, leaveNode() {} })
  const config = getStaticTOMLValue(ast)
  const inventory = config.mcp_servers ?? {}
  if (!inventory || typeof inventory !== 'object' || Array.isArray(inventory) || inventory instanceof Date) throw new Error()
  const servers:Fields=inventory
  function edit(name:string, definition:Fields | undefined) {
    const ranges:[number,number][] = []
    let inline:AST.TOMLInlineTable | undefined
    let group:AST.TOMLTable | undefined
    let dotted=false
    for (const node of ast.body[0].body) {
      const [root,server] = keys(node.key)
      if (root !== 'mcp_servers') continue
      if (node.type === 'TOMLKeyValue') {
        if (server === undefined) {
          if (node.value.type !== 'TOMLInlineTable') throw new Error()
          inline=node.value
        } else {
          dotted=true
          if (server === name) ranges.push(node.range)
        }
      } else if (server === undefined) {
        group=node
        for (const entry of node.body) if (keys(entry.key)[0] === name) ranges.push(entry.range)
      } else if (server === name) {
        // Delete syntax only, retaining standalone comments between assignments.
        ranges.push([node.range[0],raw.indexOf(']',node.key.range[1]) + (node.kind === 'array' ? 2 : 1)])
        for (const entry of node.body) ranges.push(entry.range)
      }
    }
    const entry=definition ? quote(name)+' = '+literal(definition) : ''
    let next=raw
    if (inline) {
      const entries=inline.body.filter(item=>keys(item.key)[0]!==name).map(item=>raw.slice(...item.range))
      if (entry) entries.push(entry)
      next=raw.slice(0,inline.range[0])+'{'+entries.join(', ')+'}'+raw.slice(inline.range[1])
    } else {
      if (group && entry) {
        const at=raw.indexOf(']',group.key.range[1])+1
        // Apply the insertion in reverse source order alongside removals below.
        ranges.push([at,at])
      }
      for (const [start,end] of ranges.sort((a,b)=>b[0]-a[0])) {
        next=next.slice(0,start)+(start===end?'\n'+entry:'')+next.slice(end)
      }
      if (entry && !group) {
        if (dotted) next='mcp_servers.'+entry+'\n'+next
        else next+='\n[mcp_servers.'+quote(name)+']\n'+Object.entries(definition!).map(([key,v])=>quote(key)+' = '+literal(v)+'\n').join('')
      }
    }
    const expected:Fields={...servers}
    if (definition) expected[name]=definition
    else delete expected[name]
    const actual=getStaticTOMLValue(parseTOML(next))
    if (!isDeepStrictEqual({...actual,mcp_servers:actual.mcp_servers??{}},{...config,mcp_servers:expected})) throw new Error()
    return next
  }
  return {servers,edit}
}
