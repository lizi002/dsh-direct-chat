import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright'

test('isolated MCP dialog works without runtime output, updates only the selected account',async t=>{
  const resolveDir=fileURLToPath(new URL('.',import.meta.url))
  const result=await build({
    stdin:{resolveDir,loader:'tsx',contents:`
      import {createRoot} from 'react-dom/client'
      import {McpStatusDialog} from './session-dialogs.tsx'
      import {zh} from './copy.mts'
      const t=(key,params)=>zh[key].replace(/\\{(\\w+)\\}/g,(_,k)=>params[k])
      createRoot(document.querySelector('main')).render(<McpStatusDialog id="session" close={()=>{}} onChanged={()=>{}} t={t}/>)
    `},bundle:true,jsx:'automatic',write:false,
    plugins:[{name:'primitives',setup(builder){
      builder.onResolve({filter:/^@deepseek-ai\/dsh-client-ui-primitives$/},()=>({path:'ui',namespace:'fixture'}))
      builder.onLoad({filter:/.*/,namespace:'fixture'},()=>({resolveDir,loader:'tsx',contents:`
        export const Modal=({children})=><aside>{children}</aside>
        export const Button=({variant,size,...props})=><button {...props}/>
        export const MarkdownText=()=>null, StateDot=()=>null
        export const IconCheckOutlineRegular=()=>null, IconChevronDownOutlineRegular=()=>null, IconChevronUpOutlineRegular=()=>null
        export const IconCloseOutlineRegular=()=>null, IconCopyOutlineRegular=()=>null, IconPlusOutlineRegular=()=>null, IconRefreshOutlineRegular=()=>null
        export const IconSendOutlineRegular=()=>null, IconStopFillRegular=()=>null
      `}))
    }}],
  })
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE})
  t.after(()=>browser.close())
  const page=await browser.newPage({viewport:{width:360,height:640}})
  page.setDefaultTimeout(4000)
  const changes:unknown[]=[]
  const overview=(status:string)=>({engineId:'agy',profileId:'work',profileName:'Work',hasActiveAdapter:true,
    items:[{name:'docs',status,transport:'stdio'},{name:'private',status:'account-only',transport:'http'}]})
  await page.route('**/*',route=>{
    const request=route.request()
    const path=new URL(request.url()).pathname
    if (path==='/') return route.fulfill({contentType:'text/html',body:'<main></main>'})
    if (path==='/api/direct-chat/sessions/session/mcp') return route.fulfill({json:{
      status:'unavailable',text:'',isolatedMcp:overview('available')}})
    if (path!=='/api/direct-chat/engines/agy/profiles/work/mcp' || request.method()!=='POST') return route.abort()
    changes.push(request.postDataJSON())
    return route.fulfill({json:overview(['outdated','enabled','available'][changes.length-1])})
  })
  await page.goto('http://fixture.test/')
  await page.addScriptTag({content:result.outputFiles[0].text})
  await page.getByText('隔离账号 MCP · Work').waitFor()
  await page.getByText(/重连或新开会话/).waitFor()
  assert.ok(await page.getByRole('checkbox',{name:'private'}).isDisabled())
  const docs=page.getByRole('checkbox',{name:'docs'})
  await docs.click()
  await page.getByRole('button',{name:'同步更新'}).click()
  await page.getByText('stdio · 已启用').waitFor()
  await docs.click()
  await page.getByText('stdio · 未启用').waitFor()
  assert.deepEqual(changes,['enable','sync','disable'].map(action=>({name:'docs',action})))
})
