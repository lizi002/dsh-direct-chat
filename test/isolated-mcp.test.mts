import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { getStaticTOMLValue, parseTOML } from 'toml-eslint-parser'
import { fixture } from './session-account-fixture.mts'
import { portableAgyMcp } from '../server/agy-default-mcp.mjs'
import { copyHostMcp, hostMcpInventory, seedIsolatedMcp } from '../server/isolated-mcp.mjs'
import { matchesAgyAccount } from '../server/session-mcp-definitions.mjs'

type Overview = { profileId:string; profileName:string; engineId:string; hasActiveAdapter:boolean
  items:{name:string;status:string;transport:string;hasSecrets:boolean}[] }
async function setup(t:TestContext, engine:string) {
  for (const key of ['CLAUDE_CONFIG_DIR','CODEX_HOME']) {
    const previous=process.env[key]
    delete process.env[key]
    t.after(()=>{
      if (previous===undefined) delete process.env[key]
      else process.env[key]=previous
    })
  }
  const account={kind:'isolated',id:'work',name:'Work'}
  const f=await fixture(t,{[engine]:{list:[account]}})
  const rel=engine==='agy'?'.gemini/config/mcp_config.json':engine==='claude'?'.claude.json':'config.toml'
  const root=join(f.store,'profiles',engine,'work')
  // Always derive write destinations from the fixture, independently of process-wide HOME.
  const home=join(f.dir,'native-home')
  assert.equal(homedir(),home)
  const host=join(home,engine==='codex'?'.codex':'',rel), local=join(root,rel)
  mkdirSync(dirname(host),{recursive:true,mode:0o700})
  const route='/engines/'+engine+'/profiles/work/mcp'
  const request=(action?:string,name='docs')=>f.call<Overview>(action?'POST':'GET',route,{action,name})
  return {...f,home,host,local,request,route,root}
}

for(const engine of ['agy','claude','codex']) test(engine+' explicit single MCP lifecycle and safe projection',async t=>{
  const {host,local,request,call,route}=await setup(t,engine)
  const def={command:'run',args:['fixture-secret'],env:{TOKEN:'fixture-secret'},headers:{Authorization:'fixture-secret'}}
  const toml=engine==='codex'
  const source=toml?`# local
[mcp_servers."docs"] # inline
command="run"
args=["fixture-secret"]
[mcp_servers.docs.env]
TOKEN="fixture-secret"
[mcp_servers.docs.http_headers]
Authorization="fixture-secret"
[other]
value=1
`:JSON.stringify({mcpServers:{docs:def,dsh_direct_chat:def}})
  const keep=toml?`# keep
model="x"
[mcp_servers]
mine={command="custom"}
[other]
value="""hello
[mcp_servers.docs]
"""
`:JSON.stringify({other:{value:1},mcpServers:{mine:{command:'custom'},dsh_direct_chat:{command:'builtin'}}})
  writeFileSync(host,source)
  assert.equal((await request()).status,200)
  assert.equal(existsSync(local),false)
  mkdirSync(dirname(local),{recursive:true})
  writeFileSync(local,keep)
  const check=async(action:string|undefined,status:string)=>{
    const result=await request(action)
    assert.equal(result.status,200)
    assert.doesNotMatch(JSON.stringify(result.data),/fixture-secret|Authorization|TOKEN|args|headers|command/)
    assert.deepEqual(result.data.items.map(x=>[x.name,x.status]).sort(),[['docs',status],['mine','account-only']])
    assert.equal(result.data.items.find(x=>x.name==='docs')?.hasSecrets,true)
  }
  await check(undefined,'available')
  assert.equal(readFileSync(local,'utf8'),keep)
  for(const name of ['dsh_direct_chat','docs\n[x]','__proto__']) assert.ok((await request('enable',name)).status>=400)
  assert.equal((await call('GET',route.replace('work','default'))).status,404)
  await check('enable','enabled')
  assert.equal(statSync(local).mode&0o777,0o600)
  if(engine==='agy'){
    assert.equal(portableAgyMcp(host,local).has('docs'),false)
    assert.ok(matchesAgyAccount(def,JSON.parse(readFileSync(local,'utf8')).mcpServers.docs))
  }
  writeFileSync(host,source.replaceAll('fixture-secret','fixture-secret-new'))
  await check(undefined,'outdated')
  assert.ok((await request('enable')).status>=400)
  await check('sync','enabled')
  const raw=readFileSync(local,'utf8')
  assert.match(raw,/fixture-secret-new/)
  if(toml){
    assert.ok(raw.includes('# keep'))
    const parsed=getStaticTOMLValue(parseTOML(raw))
    assert.deepEqual(parsed.mcp_servers,{mine:{command:'custom'},docs:(getStaticTOMLValue(parseTOML(readFileSync(host,'utf8'))).mcp_servers as Record<string,unknown>).docs})
  }
  await check('disable','available')
  if(toml) assert.ok(readFileSync(local,'utf8').includes('[other]\nvalue="""hello\n[mcp_servers.docs]'))
  else assert.deepEqual(JSON.parse(readFileSync(local,'utf8')),JSON.parse(keep))
  assert.equal(readFileSync(host,'utf8'),source.replaceAll('fixture-secret','fixture-secret-new'))
})

test('empty AGY placeholders, unsafe files and symlink ancestors fail closed',async t=>{
  const {host,local,home,request,root}=await setup(t,'agy')
  writeFileSync(host,'')
  assert.deepEqual((await request()).data.items,[])
  writeFileSync(host,'  \n')
  assert.deepEqual((await request()).data.items,[])
  mkdirSync(dirname(local),{recursive:true,mode:0o700})
  writeFileSync(local,'  \n',{mode:0o600})
  writeFileSync(host,'{"mcpServers":{"docs":{"command":"run"}}}')
  assert.equal((await request('enable')).data.items[0]?.status,'enabled')
  assert.equal((await request('disable')).data.items[0]?.status,'available')
  const {rmSync}=await import('node:fs')
  rmSync(join(root,'.gemini'),{recursive:true,force:true})
  symlinkSync(join(home,'.gemini'),join(root,'.gemini'))
  assert.equal((await request('enable')).status,409)
  assert.equal(readFileSync(host,'utf8'),'{"mcpServers":{"docs":{"command":"run"}}}')
})

test('Codex inline root, quoted dotted name and file symlink',async t=>{
  const {host,local,request}=await setup(t,'codex')
  writeFileSync(host,'mcp_servers = {"doc.x"={url="https://fixture-secret@example.test"}}')
  mkdirSync(dirname(local),{recursive:true})
  writeFileSync(local,'mcp_servers = {mine={command="custom"}} # keep')
  const enabled=await request('enable','doc.x')
  assert.equal(enabled.status,200)
  assert.doesNotMatch(JSON.stringify(enabled),/fixture-secret/)
  assert.equal((await request('disable','doc.x')).status,200)
  assert.match(readFileSync(local,'utf8'),/mine=.*# keep/)
  const {unlinkSync}=await import('node:fs')
  unlinkSync(local)
  symlinkSync(host,local)
  assert.equal((await request('disable','doc.x')).status,409)
})

test('session MCP includes the bound isolated profile without runtime output',async t=>{
  const {host,call,dir,request}=await setup(t,'claude')
  writeFileSync(host,'{"mcpServers":{"docs":{"command":"fixture-secret"}}}')
  const created=await call('POST','/sessions',{engine:'claude',profileId:'work',cwd:dir})
  assert.equal(created.status,201)
  const result=await call<{isolatedMcp:Overview}>('GET','/sessions/'+created.data.id+'/mcp')
  assert.equal(result.status,200)
  assert.doesNotMatch(JSON.stringify(result.data),/fixture-secret/)
  const info=result.data.isolatedMcp
  assert.deepEqual([info.profileId,info.engineId,info.profileName,info.hasActiveAdapter],['work','claude','Work',true])
  assert.equal(info.items[0].status,'available')
  assert.equal((await request('enable')).data.hasActiveAdapter,false)
})

test('busy adapters stay connected until the user reconnects',async t=>{
  const {host,call,dir,request,engine}=await setup(t,'claude')
  writeFileSync(host,'{"mcpServers":{"docs":{"command":"run"}}}')
  const created=await call('POST','/sessions',{engine:'claude',profileId:'work',cwd:dir})
  assert.equal((await call('POST','/sessions/'+created.data.id+'/prompt',{text:'active'})).status,202)
  try {
    assert.equal((await request('enable')).data.hasActiveAdapter,true)
    assert.equal(engine.closes.length,0)
  } finally { engine.turns[0].resolve({stopReason:'end_turn'}) }
})

test('Codex removes only selected quoted tables and sub-tables, including after a host change',async t=>{
  const {host,local,request}=await setup(t,'codex')
  const other='[mcp_servers.docs2]\ncommand="custom" # neighbor\n'
  mkdirSync(dirname(local),{recursive:true})
  writeFileSync(local,`# keep
["mcp_servers".'docs'] # comment
command="old"
# keep here too
[mcp_servers."docs".env]
A="old"
${other}[mcp_servers.docs.http_headers]
Authorization="old"
`)
  writeFileSync(host,'[mcp_servers.docs]\ncommand="run"\nstartup_timeout_sec=2.5\n')
  assert.equal((await request('sync')).status,200)
  const raw=readFileSync(local,'utf8')
  assert.ok(raw.includes(other) && raw.includes('# keep here too') && !raw.includes('old'))
  assert.equal((await request('disable')).status,200)
  assert.deepEqual(getStaticTOMLValue(parseTOML(readFileSync(local,'utf8'))),{mcp_servers:{docs2:{command:'custom'}}})
})

test('invalid files, unsafe modes and config overrides cannot leak credentials or clobber a profile',async t=>{
  const {host,local,request,dir}=await setup(t,'claude')
  process.env.CLAUDE_CONFIG_DIR=join(dir,'alternate')
  mkdirSync(process.env.CLAUDE_CONFIG_DIR)
  const file=join(process.env.CLAUDE_CONFIG_DIR,'.claude.json')
  writeFileSync(host,'{}')
  writeFileSync(file,'{"fixture-secret": bad}')
  const response=await request()
  assert.equal(response.status,409)
  assert.doesNotMatch(JSON.stringify(response),/fixture-secret/)
  writeFileSync(file,'{"mcpServers":{"docs":{"command":"run"}}}')
  chmodSync(file,0o666)
  assert.equal((await request('enable')).status,409)
  chmodSync(file,0o600)
  assert.equal((await request('enable')).status,200)
  const original=readFileSync(local,'utf8')
  chmodSync(local,0o666)
  assert.equal((await request('disable')).status,409)
  assert.equal(readFileSync(local,'utf8'),original)
})

test('an explicit AGY copy takes ownership from portable discovery and satisfies named bindings',async t=>{
  const {host,local,request,call}=await setup(t,'agy')
  const def={command:process.execPath}
  const source=JSON.stringify({mcpServers:{docs:def}})
  writeFileSync(host,source,{mode:0o600})
  mkdirSync(dirname(local),{recursive:true,mode:0o700})
  writeFileSync(local,'',{mode:0o600})
  const saved=await call('POST','/session-configs',{action:'save',name:'Fixture',skills:[],mcpServers:['docs'],mcpBindings:{docs:'agy'}})
  assert.equal(saved.status,200)
  assert.equal((await request('enable')).status,200)
  const copy=JSON.parse(readFileSync(local,'utf8')).mcpServers.docs
  assert.ok(matchesAgyAccount(def,copy))
  assert.equal(portableAgyMcp(host,local).has('docs'),false)
  assert.equal((await request('disable')).status,200)
  if (process.platform==='linux') assert.equal(portableAgyMcp(host,local).has('docs'),true)
})

test('Codex honors CODEX_HOME, rejects malformed syntax and refuses to use other accounts as a source',async t=>{
  const {dir,store,local,request}=await setup(t,'codex')
  process.env.CODEX_HOME=join(dir,'override')
  mkdirSync(process.env.CODEX_HOME)
  const file=join(process.env.CODEX_HOME,'config.toml')
  writeFileSync(file,'[mcp_servers.docs]\ncommand=fixture-secret')
  const invalid=await request('enable')
  assert.equal(invalid.status,409)
  assert.doesNotMatch(JSON.stringify(invalid),/fixture-secret/)
  assert.equal(existsSync(local),false)
  writeFileSync(file,'mcp_servers.docs.command="run"')
  assert.equal((await request('enable')).status,200)
  process.env.CODEX_HOME=join(store,'profiles','codex','other')
  assert.equal((await request()).status,409)
})

test('seedIsolatedMcp copies missing host entries for AGY/Claude/Codex cleanly and sync-all updates all pending entries in one write',async t=>{
  for (const engine of ['agy','claude','codex']) {
    const {host,local,store,call,dir,route}=await setup(t,engine)
    const toml=engine==='codex'
    assert.equal(seedIsolatedMcp(store,engine,{kind:'isolated',id:'work',name:'Work'}),false)
    const initialHost=toml
      ? `# host\n[mcp_servers.alpha]\ncommand="run-a"\nargs=["fixture-secret-a"]\n[mcp_servers.beta]\ncommand="run-b"\n`
      : JSON.stringify({mcpServers:{alpha:{command:'run-a',args:['fixture-secret-a']},beta:{command:'run-b'}}})
    writeFileSync(host,initialHost,{mode:0o600})
    const localKeep=toml
      ? `# keep comment\n[mcp_servers.mine]\ncommand="custom"\n`
      : JSON.stringify({mcpServers:{mine:{command:'custom'}}})
    mkdirSync(dirname(local),{recursive:true,mode:0o700})
    writeFileSync(local,localKeep,{mode:0o600})
    assert.equal(seedIsolatedMcp(store,engine,{kind:'isolated',id:'work',name:'Work'}),true)
    assert.equal(statSync(local).mode&0o777,0o600)
    assert.equal(seedIsolatedMcp(store,engine,{kind:'isolated',id:'work',name:'Work'}),false)
    const seededRaw=readFileSync(local,'utf8')
    assert.equal(readFileSync(host,'utf8'),initialHost)
    if (toml) {
      assert.ok(seededRaw.includes('# keep comment'))
      const parsed=getStaticTOMLValue(parseTOML(seededRaw)).mcp_servers as Record<string,unknown>
      assert.deepEqual(Object.keys(parsed).sort(),['alpha','beta','mine'])
    } else {
      assert.deepEqual(Object.keys(JSON.parse(seededRaw).mcpServers).sort(),['alpha','beta','mine'])
    }
    const updatedHost=toml
      ? `# host\n[mcp_servers.alpha]\ncommand="run-a-v2"\nargs=["fixture-secret-a2"]\n[mcp_servers.beta]\ncommand="run-b"\n[mcp_servers.gamma]\nurl="https://example.test/mcp"\n`
      : JSON.stringify({mcpServers:{alpha:{command:'run-a-v2',args:['fixture-secret-a2']},beta:{command:'run-b'},gamma:{url:'https://example.test/mcp'}}})
    writeFileSync(host,updatedHost,{mode:0o600})
    const synced=await call<Overview>('POST',route,{action:'sync-all'})
    assert.equal(synced.status,200)
    assert.doesNotMatch(JSON.stringify(synced.data),/fixture-secret/)
    assert.deepEqual(synced.data.items.map(item=>[item.name,item.status]),[
      ['alpha','enabled'],['beta','enabled'],['gamma','enabled'],['mine','account-only'],
    ])
    const hostInfo=hostMcpInventory(engine)
    assert.ok(hostInfo && hostInfo.displayPath.startsWith('~/'))
    assert.deepEqual(hostInfo.items.map(item=>item.name),['alpha','beta','gamma'])
    assert.doesNotMatch(JSON.stringify(hostInfo),/fixture-secret/)
    const created=await call('POST','/sessions',{engine,profileId:'work',cwd:dir})
    assert.equal(created.status,201)
    const sessionRes=await call<{summary:{engineId:string;configId:string;sourceKind:string;hostConfigPath?:string;hostServers?:{name:string}[]};isolatedMcp:Overview}>('GET','/sessions/'+created.data.id+'/mcp')
    assert.equal(sessionRes.status,200)
    assert.equal(sessionRes.data.summary.engineId,engine)
    assert.equal(sessionRes.data.summary.configId,'default')
    assert.equal(sessionRes.data.summary.sourceKind,'isolated')
    assert.ok(sessionRes.data.summary.hostConfigPath?.startsWith('~/'))
    assert.deepEqual(sessionRes.data.summary.hostServers?.map(item=>item.name),['alpha','beta','gamma'])
    assert.doesNotMatch(JSON.stringify(sessionRes.data),/fixture-secret/)
  }
})

test('hostMcpInventory reads declared json and toml mcpConfig for external engines without exposing secrets',t=>{
  const root=mkdtempSync(join(tmpdir(),'dc-ext-mcp-'))
  const oldHome=process.env.HOME
  process.env.HOME=root
  t.after(()=>{
    if (oldHome===undefined) delete process.env.HOME
    else process.env.HOME=oldHome
    rmSync(root,{recursive:true,force:true})
  })
  const jsonFile=join(root,'.ext-json','mcp.json')
  mkdirSync(dirname(jsonFile),{recursive:true,mode:0o700})
  writeFileSync(jsonFile,JSON.stringify({mcpServers:{docs:{command:'docs-bin',env:{KEY:'secret-json'}},web:{type:'sse',url:'https://x.test/sse'}}}),{mode:0o600})
  const tomlFile=join(root,'.ext-toml','config.toml')
  mkdirSync(dirname(tomlFile),{recursive:true,mode:0o700})
  writeFileSync(tomlFile,'[mcp_servers.search]\ncommand="search-bin"\nenv={TOKEN="secret-toml"}\n',{mode:0o600})

  const jsonInfo=hostMcpInventory('ext-json',{file:'~/.ext-json/mcp.json',format:'json'})
  assert.deepEqual(jsonInfo,{displayPath:'~/.ext-json/mcp.json',items:[{name:'docs',transport:'stdio'},{name:'web',transport:'sse'}]})
  assert.doesNotMatch(JSON.stringify(jsonInfo),/secret-json/)

  const tomlInfo=hostMcpInventory('ext-toml',{file:tomlFile,format:'toml'})
  assert.deepEqual(tomlInfo,{displayPath:'~/.ext-toml/config.toml',items:[{name:'search',transport:'stdio'}]})
  assert.doesNotMatch(JSON.stringify(tomlInfo),/secret-toml/)
})

test('copyHostMcp converts and writes safely in isolated temp files preserving permissions, comments, and refusing overwrites',t=>{
  const root=mkdtempSync(join(tmpdir(),'dc-copy-host-mcp-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const files={
    agy:join(root,'.gemini','config','mcp_config.json'),
    claude:join(root,'.claude.json'),
    codex:join(root,'.codex','config.toml'),
  }
  mkdirSync(dirname(files.agy),{recursive:true,mode:0o700})
  mkdirSync(dirname(files.codex),{recursive:true,mode:0o700})
  writeFileSync(files.agy,JSON.stringify({
    keepKey:true,
    mcpServers:{
      gitea:{serverUrl:'https://gitea.test/mcp',headers:{Authorization:'Bearer secret-gitea'}},
      gitee:{command:'npx',args:['-y','@gitee/mcp-gitee'],env:{TOKEN:'secret-gitee'}},
      unportable:{command:'tool',trust:true},
    },
  },null,2),{mode:0o644})
  writeFileSync(files.codex,'# preserve this comment\nmodel = "gpt-5"\n',{mode:0o600})
  writeFileSync(files.claude,JSON.stringify({theme:'dark',mcpServers:{}},null,2),{mode:0o644})

  assert.equal(copyHostMcp({name:'gitea',from:'agy',to:'codex'},files),'codex')
  assert.equal(statSync(files.codex).mode&0o777,0o600)
  const codexRaw=readFileSync(files.codex,'utf8')
  assert.match(codexRaw,/# preserve this comment/)
  const parsedCodex=getStaticTOMLValue(parseTOML(codexRaw)) as {model:string;mcp_servers:Record<string,unknown>}
  assert.equal(parsedCodex.model,'gpt-5')
  assert.deepEqual(parsedCodex.mcp_servers.gitea,{
    url:'https://gitea.test/mcp',
    http_headers:{Authorization:'Bearer secret-gitea'},
  })

  // Copy stdio AGY -> Claude preserves existing 0o644 mode and unrelated keys.
  assert.equal(copyHostMcp({name:'gitee',from:'agy',to:'claude'},files),'claude')
  assert.equal(statSync(files.claude).mode&0o777,0o644)
  const parsedClaude=JSON.parse(readFileSync(files.claude,'utf8')) as {theme:string;mcpServers:Record<string,unknown>}
  assert.equal(parsedClaude.theme,'dark')
  assert.deepEqual(parsedClaude.mcpServers.gitee,{
    type:'stdio',
    command:'npx',
    args:['-y','@gitee/mcp-gitee'],
    env:{TOKEN:'secret-gitee'},
  })

  // Duplicate copy refuses overwrite.
  assert.throws(()=>copyHostMcp({name:'gitea',from:'agy',to:'codex'},files),{status:409,code:'mcp_already_exists'})
  // Unportable definition is rejected cleanly.
  assert.throws(()=>copyHostMcp({name:'unportable',from:'agy',to:'codex'},files),{status:409,code:'mcp_not_portable'})
  // Missing source is rejected cleanly.
  assert.throws(()=>copyHostMcp({name:'missing',from:'agy',to:'codex'},files),{status:404,code:'mcp_source_missing'})
  // Symlink target is rejected cleanly.
  const linkTarget=join(root,'symlink.json')
  symlinkSync(files.claude,linkTarget)
  assert.throws(()=>copyHostMcp({name:'gitea',from:'agy',to:'claude'},{...files,claude:linkTarget}),{status:409,code:'mcp_copy_failed'})
})
