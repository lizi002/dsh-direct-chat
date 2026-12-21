import assert from 'node:assert/strict'
import { join } from 'node:path'
import type { BrowserContext, Page } from 'playwright'
import { outputMarker, type seedLongTranscripts } from './long-transcripts.mts'

async function checkHistoryJump(page: Page, tailIndex: number) {
  const rail = page.locator('.dchat-transcript-area nav')
  await rail.hover()
  await rail.locator(':scope > div:has(button[data-index])').evaluate(node => { node.scrollTop = 0 })
  await rail.locator('button[data-index="0"]').click()
  const transcript = page.locator('.dchat-transcript')
  await transcript.locator('article[data-message-index="0"]').getByText('Question 0', { exact: true }).waitFor()
  await transcript.locator('article[data-message-index="1"]').getByText('Answer 0', { exact: true }).waitFor()
  const rowsAfterJump = await transcript.locator('article.dchat-message').count()
  for (const [direction, first] of [['later', 32], ['later', 64], ['earlier', 32], ['earlier', 0]] as const) {
    const anchor = await transcript.evaluate((node, direction) => {
      node.scrollTop = direction === 'later' ? node.scrollHeight : 0
      const { top, bottom } = node.getBoundingClientRect()
      const row = [...node.querySelectorAll<HTMLElement>('[data-message-index]')].find(row => {
        const rect = row.getBoundingClientRect()
        return rect.top >= top && rect.bottom <= bottom
      })
      if (!row) throw new Error('No visible anchor')
      return { index:row.dataset.messageIndex, top:row.getBoundingClientRect().top }
    }, direction)
    await page.waitForFunction(first => document.querySelector<HTMLElement>('.dchat-transcript [data-message-index]')?.dataset.messageIndex === String(first), first, { timeout:5000 })
    const after = await transcript.locator(`[data-message-index="${anchor.index}"]`).evaluate(row => row.getBoundingClientRect().top)
    assert.ok(Math.abs(anchor.top - after) < 2, `${direction} anchor moved ${after - anchor.top}px`)
    assert.ok(await transcript.locator('article.dchat-message').count() <= 88)
  }
  const toBottom = page.locator('.dchat-to-bottom')
  if (process.env.THEME_SCREENSHOT_DIR) await page.screenshot({path:join(process.env.THEME_SCREENSHOT_DIR,'scroll-desktop.png')})
  await toBottom.click()
  await transcript.locator(`article[data-message-index="${tailIndex}"]`).waitFor()
  await page.waitForFunction(() => {
    const node = document.querySelector('.dchat-transcript')
    return node && node.scrollHeight - node.clientHeight - node.scrollTop <= 2
  })
  await toBottom.waitFor({ state: 'hidden' })
  return rowsAfterJump
}

type Fixtures = Awaited<ReturnType<typeof seedLongTranscripts>>

async function checkComposerEdge(page: Page, report: (message: string) => void) {
  const transcript = page.locator('.dchat-transcript')
  await page.emulateMedia({colorScheme:'dark'})
  await page.waitForSelector('body[data-ds-dark-theme]')
  const edge = await transcript.evaluate(node => {
    const seat = document.querySelector('.dchat-input-region')!
    const card = seat.querySelector('.dchat-composer')!.getBoundingClientRect()
    const last = node.querySelector('article:last-of-type')!.getBoundingClientRect()
    // Stop halfway through a line, where an early scrollport cutoff is visible.
    const replies = node.querySelectorAll('.dchat-response')
    const line = replies[Math.floor(replies.length / 2)].getBoundingClientRect()
    node.scrollTop += line.top + line.height / 2 - card.top
    return {overlap:node.getBoundingClientRect().bottom-card.top, tailGap:card.top-last.bottom,
      fade:getComputedStyle(seat).backgroundImage.includes('linear-gradient')}
  })
  await page.locator('.dchat-to-bottom').waitFor({timeout:5000})
  if (process.env.THEME_SCREENSHOT_DIR) await page.screenshot({path:join(process.env.THEME_SCREENSHOT_DIR,`edge-${page.viewportSize()!.width}.png`)})
  if (edge.overlap!==36 || edge.tailGap<0 || !edge.fade) report(`Composer edge ${JSON.stringify(edge)}`)
  await page.locator('.dchat-to-bottom').click()
  await page.locator('.dchat-to-bottom').waitFor({state:'hidden'})
  await page.emulateMedia({colorScheme:'light'})
  await page.waitForSelector('body:not([data-ds-dark-theme])')
}

async function checkMobileScroll(page: Page, report: (message: string) => void) {
  const transcript = page.locator('.dchat-transcript')
  const input = page.locator('textarea[data-composer-input]')
  const bottom = page.locator('.dchat-to-bottom')
  const settle = () => page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))))
  const measure = () => transcript.evaluate(node=>({
    gap:node.scrollHeight-node.clientHeight-node.scrollTop, height:node.parentElement!.clientHeight,
    overscroll:getComputedStyle(node).overscrollBehaviorY,
    first:node.querySelector<HTMLElement>('[data-message-index]')!.dataset.messageIndex,
  }))
  await settle()
  const initial = await measure()
  if (initial.overscroll !== 'none') report(`Vertical overscroll: ${initial.overscroll}`)
  await transcript.evaluate(node=>new Promise<void>(resolve=>{
    node.addEventListener('scrollend',()=>resolve(),{once:true})
    node.scrollTop-=12
  }))
  await settle()
  const near = await measure()
  if (Math.abs(near.gap-12)>1 || await bottom.isVisible()) report(`Small scroll snapped to ${near.gap}px`)
  await transcript.evaluate(node=>{node.scrollTop-=400})
  await bottom.waitFor({timeout:5000})
  const offsets = await bottom.evaluate(button=>{
    const rect = button.getBoundingClientRect()
    const viewport = document.querySelector('.dchat-transcript')!.getBoundingClientRect()
    const composer = document.querySelector('.dchat-input-region')!
    return {bottom:composer.querySelector('.dchat-composer')!.getBoundingClientRect().top-rect.bottom,right:viewport.right-rect.right,
      clearance:parseFloat(getComputedStyle(composer).getPropertyValue('--dsh-composer-side-clearance'))}
  })
  if (offsets.bottom!==16 || offsets.right!==offsets.clearance+16) report(`Button offsets ${JSON.stringify(offsets)}`)
  if (process.env.THEME_SCREENSHOT_DIR) await page.screenshot({path:join(process.env.THEME_SCREENSHOT_DIR,'scroll-mobile.png')})

  const screen = await page.context().newCDPSession(page)
  const tapInput = async () => {
    const rect = await input.boundingBox()
    assert.ok(rect)
    await screen.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:rect.x+20,y:rect.y+12}]})
    await screen.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]})
    await page.waitForFunction(()=>document.activeElement?.matches('textarea[data-composer-input]'),undefined,{timeout:3000})
  }
  const touchPoints = [{x:180,y:200}]
  await screen.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints})
  await transcript.evaluate(node=>{node.scrollTop=120})
  await settle()
  await transcript.evaluate(node=>{node.scrollTop=400})
  await screen.send('Input.dispatchTouchEvent',{type:'touchCancel',touchPoints:[]})
  await page.waitForTimeout(200)
  if ((await measure()).first!==initial.first) report('Reversing away from the edge paged history')
  await screen.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints})
  for (let y=240;y<=640;y+=40) {
    await screen.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:180,y}]})
  }
  await page.waitForFunction(()=>document.querySelector('.dchat-transcript')!.scrollTop===0,undefined,{timeout:3000})
  const anchor = await transcript.evaluate(node=>{
    const {top,bottom} = node.getBoundingClientRect()
    const row = [...node.querySelectorAll<HTMLElement>('[data-message-index]')].find(row=>{
      const rect = row.getBoundingClientRect()
      return rect.top>=top && rect.bottom<=bottom
    })!
    return {index:row.dataset.messageIndex,top:row.getBoundingClientRect().top}
  })
  const tracking = await transcript.evaluateHandle((node,anchor)=>{
    const state = {drift:0,frame:0}
    const sample = () => {
      const row = node.querySelector(`[data-message-index="${anchor.index}"]`)
      state.drift = row ? Math.max(state.drift,Math.abs(row.getBoundingClientRect().top-anchor.top)) : Infinity
      state.frame = requestAnimationFrame(sample)
    }
    sample()
    return state
  },anchor)
  await settle()
  const held = await measure()
  if (held.first!==initial.first) report(`History changed while touching: ${initial.first} -> ${held.first}`)
  await screen.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]})
  await page.waitForFunction(first=>document.querySelector<HTMLElement>('.dchat-message[data-message-index]')?.dataset.messageIndex!==first,
    initial.first,{timeout:5000})
  await settle()
  const drift = await tracking.evaluate(state=>{cancelAnimationFrame(state.frame);return state.drift})
  await tracking.dispose()
  if (drift>1) report(`Touch prepend drift: ${drift}px`)
  await tapInput()
  for (const height of [380,800]) {
    await page.setViewportSize({width:390,height})
    await settle()
    const after = await transcript.locator(`[data-message-index="${anchor.index}"]`).evaluate(row=>row.getBoundingClientRect().top)
    if (Math.abs(after-anchor.top)>1 || !await bottom.isVisible()) report(`Keyboard moved history ${after-anchor.top}px`)
  }
  await bottom.click()
  await bottom.waitFor({state:'hidden'})
  await tapInput()
  await screen.detach()
  for (const lines of [1,18]) {
    await input.fill([...Array(lines-1).fill('draft'),'last line'].join('\n'))
    await input.press('End')
    await page.keyboard.type('.')
    for (const height of [540,380,540,800]) {
      await page.setViewportSize({width:390,height})
      await settle()
      const {gap,height:visible} = await measure()
      if (Math.abs(gap)>1 || !visible || await bottom.isVisible()) report(`Keyboard resize ${lines}/${height}: gap=${gap} visible=${visible}`)
      const send = await page.locator('.dchat-send').boundingBox()
      if (!send || send.y+send.height>height) report(`Send button offscreen at ${lines}/${height}`)
      const clipped = await input.evaluate(node=>node.getBoundingClientRect().bottom-node.closest('.dchat-composer-scroll')!.getBoundingClientRect().bottom)
      if (clipped>1) report(`Draft end clipped by ${clipped}px at ${lines}/${height}`)
      await checkScrollOwners(page,report)
      if (height===380 && process.env.THEME_SCREENSHOT_DIR) await page.screenshot({path:join(process.env.THEME_SCREENSHOT_DIR,`keyboard-${lines}.png`)})
    }
  }
  const draftPort = page.locator('.dchat-composer-scroll')
  await draftPort.evaluate(node=>{node.scrollTop=0})
  await page.setViewportSize({width:390,height:380})
  await settle()
  assert.equal(await draftPort.evaluate(node=>node.scrollTop),0,'Reading a draft should not follow its end')
  await page.setViewportSize({width:390,height:800})
  await input.fill('fixture draft')
  console.log('Mobile scrolling',{near:near.gap,offsets,held:held.first,drift})
}

// Inspect the first commit that shows the control, not the text after a later timer.
async function checkFlush(page: Page, index: number, selector: string, marker: string, event: object) {
  const flushed = await page.evaluate(({index,selector,marker,event}) => new Promise<boolean>((resolve,reject) => {
    const timeout = setTimeout(()=>{observer.disconnect();reject(new Error(`Missing ${selector}`))},5000)
    const observer = new MutationObserver(() => {
      if (!document.querySelector(selector)) return
      clearTimeout(timeout)
      observer.disconnect()
      const reply = document.querySelector(`article[data-message-index="${index}"] .dchat-response`)
      resolve(reply?.textContent?.includes(marker) ?? false)
    })
    observer.observe(document.body,{childList:true,subtree:true,attributes:true})
    const send = (detail:object) => window.dispatchEvent(new CustomEvent('fixture-stream',{detail}))
    send({type:'update',data:{update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:marker}}}})
    send(event)
  }),{index,selector,marker,event})
  assert.ok(flushed,`Missing last chunk at ${selector}`)
}

async function checkCodeSizes(page: Page, tail: number) {
  const input = page.locator('textarea[data-composer-input]')
  const transcript = page.locator('.dchat-transcript')
  const codeSelector = `.dchat-transcript article[data-message-index="${tail+2}"] .dchat-response pre`
  const block = page.locator(`${codeSelector}.shiki`)
  const unit = `const sample = "${'0123456789abcde '.repeat(8)}";\n\n`
  const sizes = [16,32,64,128]
  const width = page.viewportSize()?.width
  assert.ok(await page.evaluate(() => PerformanceObserver.supportedEntryTypes.includes('long-animation-frame')))
  async function pressKey() {
    const start = performance.now()
    await page.keyboard.press('x')
    return Math.round(performance.now() - start)
  }
  async function measure(kib: number, intervalMs: number) {
    // Exact ASCII body size. Keep a single fence, including across chunk boundaries.
    const bytes = kib * 1024
    const body = unit.repeat(Math.floor(bytes / unit.length)) + '//'.padEnd(bytes % unit.length,'x')
    assert.equal(Buffer.byteLength(body), bytes)
    await input.fill('')
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('fixture-start',{detail:'```ts\n'})))
    await page.locator('.dchat-send[type=button]').waitFor({timeout:5000})
    await page.waitForFunction(selector => !document.querySelector(selector)?.textContent?.includes('const sample'), codeSelector, {timeout:5000})
    await input.focus()
    const frames = await page.evaluateHandle(() => {
      const durations: number[] = []
      const observer = new PerformanceObserver(list => durations.push(...list.getEntries().map(e => e.duration)))
      observer.observe({type:'long-animation-frame'})
      return {observer,durations}
    })
    const keys: number[] = []
    const stream = async (text: string) => {
      let streaming = true
      const sending = page.evaluate(async ({text, intervalMs}) => {
        for (let i = 0; i < text.length; i += 2048) {
          const update = {sessionUpdate:'agent_message_chunk',content:{type:'text',text:text.slice(i,i+2048)}}
          window.dispatchEvent(new CustomEvent('fixture-stream',{detail:{type:'update',data:{update}}}))
          await new Promise(resolve => setTimeout(resolve,intervalMs))
        }
      }, {text, intervalMs}).finally(() => { streaming = false })
      // Drive keys from outside the renderer so a blocked page cannot delay the probe timer.
      const typing = async () => {
        while (streaming) {
          await new Promise(resolve => setTimeout(resolve, 53))
          if (!streaming) break
          keys.push(await pressKey())
        }
      }
      await Promise.all([sending, typing()])
    }
    await stream(body.slice(0,bytes/2))
    await page.waitForFunction(({codeSelector,bytes}) => (document.querySelector(codeSelector)?.textContent?.length ?? 0) >= bytes/2-1,
      {codeSelector,bytes},{timeout:5000})
    const top = await transcript.evaluate(node => { node.scrollTop -= 1200; return node.scrollTop })
    await page.locator('.dchat-to-bottom').waitFor({timeout:5000})
    await stream(body.slice(bytes/2))
    await page.evaluate(() => {
      const update = {sessionUpdate:'agent_message_chunk',content:{type:'text',text:'\n```\n'}}
      for (const detail of [{type:'update',data:{update}}, {type:'done',data:{stopReason:'end_turn'}}]) {
        window.dispatchEvent(new CustomEvent('fixture-stream',{detail}))
      }
    })
    await page.locator('.dchat-send[type=submit]').waitFor({timeout:5000})
    await block.waitFor({timeout:5000})
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    const durations = await frames.evaluate(({observer,durations}) => {
      durations.push(...observer.takeRecords().map(e => e.duration))
      observer.disconnect()
      return durations.map(Math.round)
    })
    await frames.dispose()
    assert.ok(await block.evaluate((node,text) => node.textContent?.trimEnd() === text,body),'Code body changed')
    assert.ok(keys.length > 0)
    assert.equal(await input.inputValue(),'x'.repeat(keys.length))
    const drift = (await transcript.evaluate(node => node.scrollTop)) - top
    assert.ok(Math.abs(drift)<2,`Code streaming moved history by ${drift}px`)
    await page.locator('.dchat-to-bottom').click()
    await page.locator('.dchat-to-bottom').waitFor({state:'hidden'})
    return {longFrames:durations.length, worstLongFrameMs:Math.max(0,...durations), keys, drift}
  }
  await measure(16,20) // Warm the native TypeScript highlighter once per viewport.
  await input.fill('')
  const idleKeys: number[] = []
  for (let i = 0; i < 24; i++) {
    await new Promise(resolve => setTimeout(resolve,53))
    idleKeys.push(await pressKey())
  }
  assert.equal(await input.inputValue(),'x'.repeat(idleKeys.length))
  console.log('Idle sample', JSON.stringify({width,keys:idleKeys}))
  for (const order of [sizes, sizes.toReversed(), [32,128,16,64]]) {
    for (const kib of order) {
      for (const intervalMs of kib <= 32 ? [20,200] : [20]) {
        console.log('Code sample', JSON.stringify({width,kib,intervalMs,...await measure(kib,intervalMs)}))
      }
    }
  }
}

async function checkStreaming(page: Page, tail: number) {
  const transcript = page.locator('.dchat-transcript')
  const reply = transcript.locator(`article[data-message-index="${tail+2}"] .dchat-response`)
  const paragraphs = process.argv.includes('--stream-paragraphs')
  const rich = process.argv.includes('--stream-markdown')
  const code = process.argv.includes('--stream-code')
  const plain = !paragraphs && !rich && !code
  const profiler = process.argv.includes('--profile-stream') ? await page.context().newCDPSession(page) : null
  if (profiler) {
    await profiler.send('Profiler.enable')
    await profiler.send('Profiler.start')
  }
  const frames = await page.evaluateHandle(() => {
    const samples:{duration:number;script:number;layout:number}[] = []
    const observer = new PerformanceObserver(list => {
      for (const entry of list.getEntries()) {
        const frame = entry as PerformanceEntry & {styleAndLayoutStart:number;scripts:{duration:number;forcedStyleAndLayoutDuration:number}[]}
        const forced = frame.scripts.reduce((ms,script) => ms+script.forcedStyleAndLayoutDuration,0)
        const render = frame.styleAndLayoutStart ? frame.startTime+frame.duration-frame.styleAndLayoutStart : 0
        samples.push({duration:Math.round(frame.duration),layout:Math.round(forced+render),
          script:Math.round(frame.scripts.reduce((ms,script) => ms+script.duration,0)-forced)})
      }
    })
    observer.observe({type:'long-animation-frame'})
    return {samples,observer}
  })
  const atBottom = () => page.waitForFunction(() => {
    const node = document.querySelector('.dchat-transcript')
    return node && node.scrollHeight - node.scrollTop - node.clientHeight <= 2
  },undefined,{timeout:5000})
  const stream = async (part:number) => {
    const maxTickMs = await page.evaluate(async ({part,paragraphs,rich,code}) => {
      const send = (frame:object) => window.dispatchEvent(new CustomEvent('fixture-stream',{detail:frame}))
      const token = '0123456789abcde'
      const unit = code ? `const sample = "${(token+' ').repeat(8)}";\n\n`
        : rich ? `**Details** [file](https://example.org)\n\n\`\`\`ts\nconst n = 123\n\`\`\`\n\n${(token+' ').repeat(128)}\n\n`
        : (token+' ').repeat(126) + (paragraphs ? token+token+'\n\n' : (token+' ').repeat(2))
      const text = code ? unit.repeat(16) : unit
      let maxTick = 0
      for (let i=0;i<64;i++) {
        const start = performance.now()
        send({type:'update',data:{update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}})
        await new Promise(resolve => setTimeout(resolve,20))
        maxTick = Math.max(maxTick,performance.now()-start)
      }
      const marker = code ? `// PART${part}\n${part === 2 ? '\n```\n' : ''}` : `PART${part} `
      send({type:'update',data:{update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:marker}}}})
      return Math.round(maxTick)
    },{part,paragraphs,rich,code})
    await page.waitForFunction(({index,part}) => document.querySelector(`article[data-message-index="${index}"] .dchat-response`)?.textContent?.includes(`PART${part}`),
      {index:tail+2,part},{timeout:10000})
    return maxTickMs
  }
  await page.locator('textarea[data-composer-input]').fill('')
  await page.evaluate(code=>window.dispatchEvent(new CustomEvent('fixture-start',{detail:code ? '```ts\n' : 'Start '})),code)
  await page.locator('.dchat-send[type=button]').waitFor({timeout:5000})
  const changes = await reply.evaluateHandle(node => {
    const state = { start:performance.now(), updates:0 }
    const observer = new MutationObserver(() => state.updates++)
    observer.observe(node,{characterData:true,childList:true,subtree:true})
    return {state,observer}
  })
  const first = await stream(1)
  assert.equal(await reply.locator('.dchat-plain-paragraph').count(),plain ? 1 : 0)
  await atBottom()
  const top = await transcript.evaluate(node => { node.scrollTop -= 1200; return node.scrollTop })
  await page.locator('.dchat-to-bottom').waitFor({timeout:5000})
  if (plain) await reply.locator('p').evaluate(node => {
    const text = node.firstChild!
    getSelection()!.setBaseAndExtent(text,6,text,21)
  })
  const second = await stream(2)
  if (plain) assert.equal(await page.evaluate(() => {
    const selection = getSelection()!
    const selected = selection.toString()
    selection.removeAllRanges()
    return selected
  }),'0123456789abcde')
  const progress = await changes.evaluate(({state,observer}) => {
    observer.disconnect()
    return {updates:state.updates,elapsedMs:Math.round(performance.now()-state.start)}
  })
  await changes.dispose()
  if (profiler) {
    const {profile} = await profiler.send('Profiler.stop')
    await profiler.detach()
    const byId = new Map(profile.nodes.map(node=>[node.id,node]))
    const counts = new Map<string,number>()
    function visit(id:number):number {
      const node = byId.get(id)!
      const total = (node.hitCount ?? 0) + (node.children ?? []).reduce((sum,child)=>sum+visit(child),0)
      const name = node.callFrame.functionName
      if (name && name !== '(root)') counts.set(name,Math.max(counts.get(name) ?? 0,total))
      return total
    }
    const samples = visit(profile.nodes[0].id)
    console.log('Stream CPU samples (largest inclusive stack per function)',samples,
      [...counts].sort((a,b)=>b[1]-a[1]).slice(0,24))
  }
  await checkFlush(page,tail+2,'.dchat-approval','PREVIEW',{
    type:'permission',data:{toolCall:{title:'fixture',toolCallId:'test'},options:[]},
  })
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent('fixture-stream',{detail:{type:'permission_resolved',data:{id:'test'}}})))
  await page.locator('.dchat-approval').waitFor({state:'detached',timeout:5000})
  await checkFlush(page,tail+2,'.dchat-send[type=submit]','FINISHED',{type:'done',data:{stopReason:'end_turn'}})
  const count = await reply.evaluate(node => node.textContent?.split('0123456789abcde').length)
  assert.equal(count,128*128+1)
  const drift = (await transcript.evaluate(node => node.scrollTop))-top
  assert.ok(Math.abs(drift)<2,`Reading position changed by ${drift}px`)
  await page.locator('.dchat-to-bottom').click()
  await atBottom()
  const timing = await frames.evaluate(({samples,observer}) => {
    observer.disconnect()
    return {longFrames:samples.length,worstMs:samples.sort((a,b)=>b.duration-a.duration)[0]}
  })
  await frames.dispose()
  console.log('Streamed reply',{width:page.viewportSize()?.width,paragraphs,rich,code,...progress,maxTickMs:Math.max(first,second),drift,...timing})
  if (rich) {
    assert.equal(await reply.locator('strong').count(),128)
    assert.equal(await reply.locator('a').count(),128)
  }
  if (code) assert.equal(await reply.locator('pre.shiki').count(),1)
  assert.ok(progress.updates > 18 && progress.updates < 80,
    `Unexpected number of streaming DOM updates: ${progress.updates}`)
  // Reopen the same row with a different snapshot; a queued paint must not undo an error.
  const replace = (text: string) => page.evaluate(detail => window.dispatchEvent(new CustomEvent('fixture-start',{detail})),text)
  const replacement = 'replacement '.repeat(3000)
  await replace(replacement)
  await page.locator('.dchat-send[type=button]').waitFor({timeout:5000})
  assert.equal(await reply.textContent(),replacement)
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent('fixture-stream',{detail:{type:'update',
    data:{update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'**rich** [url](https://example.org)'}}}}})))
  await reply.locator('strong').waitFor({timeout:3000})
  assert.equal(await reply.locator('a').textContent(),'url')
  await replace(`1. ${replacement}www.example.org`)
  await reply.locator('ol li a').waitFor({timeout:3000})
  await replace(replacement)
  await reply.locator('.dchat-plain-paragraph').waitFor({timeout:3000})
  await checkFlush(page,tail+2,'.dchat-error','LAST',{type:'error',data:{message:'fixture-error'}})
  await page.getByText('fixture-error',{exact:true}).waitFor({timeout:5000})
}

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/33sAAAAASUVORK5CYII='

async function checkImageUpload(page: Page, id: string, engine: Fixtures[number]['engine']) {
  const name = `${engine}.png`
  const composer = page.locator('.dchat-composer')
  if (engine === 'agy') {
    await composer.locator('input[type=file]').setInputFiles({name,mimeType:'image/png',buffer:Buffer.from(png,'base64')})
  } else {
    await composer.locator('textarea[data-composer-input]').evaluate((node,{name,png,engine}) => {
      const files = new DataTransfer()
      files.items.add(new File([Uint8Array.from(atob(png),c=>c.charCodeAt(0))],name,{type:'image/png'}))
      node.dispatchEvent(engine === 'claude' ? new ClipboardEvent('paste',{clipboardData:files,bubbles:true})
        : new DragEvent('drop',{dataTransfer:files,bubbles:true}))
    },{name,png,engine})
  }
  await composer.getByText(name,{exact:true}).first().waitFor({timeout:5000})
  const path = `**/sessions/${id}/prompt`
  await page.route(path, route => route.fulfill({status:202,json:{accepted:true}}))
  const sent = page.waitForRequest(path,{timeout:5000})
  await page.locator('.dchat-send[type=submit]').click({timeout:5000})
  assert.deepEqual((await sent).postDataJSON().attachments,[{name,mimeType:'image/png',type:'image',data:png}])
  await composer.getByText(name,{exact:true}).waitFor({state:'hidden',timeout:5000})
}

async function checkSendFeedback(page: Page, id: string, width: number, engine: string) {
  const release = Promise.withResolvers<void>()
  const path = `/api/direct-chat/sessions/${id}/prompt`
  await page.route(url => url.pathname === path, async route => {
    await release.promise
    await route.fulfill({ status: 409, json: { error: 'Fixture rejected prompt' } })
  })
  const send = page.locator('.dchat-send[type="submit"]')
  await send.evaluate(button => {
    button.addEventListener('click', () => performance.mark('fixture-send'), { once: true })
    const observer = new MutationObserver(() => {
      if (button.getAttribute('aria-busy') !== 'true') return
      performance.mark('fixture-sending')
      observer.disconnect()
    })
    observer.observe(button, { attributes: true, attributeFilter: ['aria-busy'] })
  })
  try {
    await send.click()
    await page.locator('.dchat-send[aria-busy="true"]:disabled').waitFor({ timeout: 5000 })
    const feedbackMs = await page.evaluate(() => Math.round(performance.measure('feedback', 'fixture-send', 'fixture-sending').duration))
    console.log(engine, 'click to sending state', { width, feedbackMs })
  } finally { release.resolve() }
  await page.locator('.dchat-send:enabled').waitFor({ timeout: 5000 })
  assert.equal(await page.locator('textarea[data-composer-input]').inputValue(), 'fixture draft')
}

async function checkScrollOwners(page: Page, reportFailure: (message: string) => void) {
  const result = await page.locator('.dchat-transcript').evaluate(node => {
    const outside = []
    for (let el = node.parentElement; el; el = el.parentElement) {
      const {overflowY, scrollbarGutter} = getComputedStyle(el)
      const range = el.scrollHeight - el.clientHeight
      if ((el.classList.contains('dchat-scroll-body') || ['scroll','auto'].includes(overflowY)) &&
          (range > 0 || scrollbarGutter === 'stable')) {
        outside.push({name:el.className, range, gutter:el.offsetWidth - el.clientWidth, scrollbarGutter})
      }
    }
    return {outside, range:node.scrollHeight - node.clientHeight}
  })
  if (result.outside.length || result.range <= 0) reportFailure(`expected only the transcript to scroll: ${JSON.stringify(result)}`)
}

async function checkViewport(page: Page, address: string, width: number,
  { id, engine, turns, large, recordBytes }: Fixtures[number], reportFailure: (message: string) => void) {
  const tail = turns * 2 - 1
  await page.setViewportSize({ width, height: 800 })
  await page.addInitScript(({ sessionId, tail }) => {
    localStorage.setItem('dsh-direct-chat.active-session', sessionId)
    localStorage.setItem('dsh-direct-chat.active-panel', '1')
    const NativeSource = window.EventSource
    window.EventSource = class extends NativeSource {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init)
        if (!this.url.includes(`/sessions/${sessionId}/events`)) return
        performance.mark('fixture-open')
        this.addEventListener('message', event => {
          const startTime = performance.now()
          performance.mark('fixture-frame', { startTime, detail: new TextEncoder().encode(event.data).byteLength })
          // Inject only the synthetic turn. Keep the real host's snapshot and SSE consumer.
          const emit = (frame:object) => this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(frame)}))
          window.addEventListener('fixture-start',e=>{
            const frame = JSON.parse(event.data)
            frame.data.busy = true
            frame.data.messages.push({role:'user',text:'Stream fixture'},{role:'assistant',text:(e as CustomEvent).detail || 'Start '})
            emit(frame)
          })
          window.addEventListener('fixture-stream',e=>emit((e as CustomEvent).detail))
        }, { once: true })
      }
    }
    const observer = new MutationObserver(() => {
      if (!document.querySelector(`article.dchat-message[data-message-index="${tail}"]`)) return
      performance.mark('fixture-render')
      observer.disconnect()
    })
    observer.observe(document, { childList: true, subtree: true })
  }, { sessionId: id, tail })
  const intro = page.getByRole('dialog').getByRole('button', { name: '继续', exact: true })
  await page.addLocatorHandler(intro, () => intro.click())
  let preparations = 0
  // Hold back the stream update: sending immediately must use the POST's media capabilities.
  await page.route(`**/sessions/${id}/prepare`, route => {
    preparations++
    return route.fulfill({json:{capabilities:{image:true}}})
  })
  page.on('request', request => {
    const url = new URL(request.url())
    if (url.pathname.endsWith(`/sessions/${id}/usage`) && !url.searchParams.has('cached')) reportFailure('unexpected live quota request')
  })
  await page.goto(address)
  const rows = page.locator('article.dchat-message')
  await rows.last().getByText(`Answer ${turns - 1}`, { exact: true }).waitFor()
  if (process.argv.includes('--code-sizes')) return checkCodeSizes(page, tail)
  const initialRows = await rows.count()
  assert.ok(initialRows > 0 && initialRows < turns * 2, `unexpected initial row count: ${initialRows}`)
  await page.locator('textarea[data-composer-input]').fill('fixture draft')
  await page.locator('.dchat-send:enabled').waitFor()
  await page.waitForFunction(() => performance.getEntriesByName('fixture-frame').length > 0)
  const metrics = await page.evaluate(() => {
    const [open] = performance.getEntriesByName('fixture-open')
    const [frame] = performance.getEntriesByName('fixture-frame') as PerformanceMark[]
    const [render] = performance.getEntriesByName('fixture-render')
    return { frameBytes: frame.detail as number, frameMs: Math.round(frame.startTime - open.startTime),
      renderMs: Math.round(render.startTime - frame.startTime) }
  })
  if (large && metrics.frameBytes > recordBytes * 0.2) {
    reportFailure(`first SSE frame ${metrics.frameBytes} bytes exceeds 20% of ${recordBytes} bytes`)
  }
  console.log(engine, large ? 'large' : 'control', { width, recordBytes, ...metrics, initialRows })
  await checkScrollOwners(page, reportFailure)
  if (large) {
    if (engine === 'agy') await page.getByText('本轮已结束，未返回正文', { exact:true }).waitFor({ timeout:5000 })
    const turn = turns - 2
    const replySelector = `article.dchat-message[data-message-index="${turn * 2 + 1}"]`
    const reply = page.locator(replySelector)
    const terminal = reply.locator('.dchat-flow-terminal')
    await terminal.waitFor({ state: 'hidden' })
    await page.locator(`button.dchat-turn-process:has(+ ${replySelector})`).click()
    await reply.locator('[data-disclosure-row]').filter({ hasText: 'fixture-command-0' }).click()
    await terminal.getByText(outputMarker(engine, turn, 0), { exact: true }).waitFor()
    if (engine === 'codex') {
      await reply.getByText('网页搜索', { exact:true }).waitFor({timeout:5000})
      await reply.getByText('fixture web query', { exact:true }).waitFor({timeout:5000})
      await reply.getByText(`Answer ${turn}`, { exact:true }).waitFor({timeout:5000})
    }
    if (engine === 'claude' && width === 1280) await page.getByText('<1%', {exact:true}).first().waitFor({timeout:5000})
    await checkScrollOwners(page, reportFailure)
    await checkSendFeedback(page, id, width, engine)
    const prepare = page.getByRole('button',{name:'加载模型和权限选项'})
    await page.waitForFunction(() => document.querySelector('button[aria-label="加载模型和权限选项"]:enabled'),undefined,{timeout:5000})
    assert.equal(preparations,1)
    await prepare.click({timeout:5000})
    await page.waitForFunction(() => document.querySelector('button[aria-label="加载模型和权限选项"]:enabled'),undefined,{timeout:5000})
    assert.equal(preparations,2)
    await checkImageUpload(page,id,engine)
    assert.equal(preparations,3)
  }
  if (!large) {
    await checkComposerEdge(page,reportFailure)
    const oldUser = rows.nth(-4)
    const oldAssistant = rows.nth(-3)
    const opacity = () => Promise.all([oldUser, oldAssistant].map(row =>
      row.locator('.dchat-message-actions').evaluate(node => getComputedStyle(node).opacity)))
    if (width === 390) {
      assert.equal(await page.evaluate(() => matchMedia('(hover: hover)').matches), false)
      assert.deepEqual(await opacity(), ['1','1'])
      await checkMobileScroll(page,reportFailure)
      await checkStreaming(page,tail)
      return
    }
    const settle = () => page.waitForFunction(() =>
      [...document.querySelectorAll('.dchat-message-actions')].every(node => !node.getAnimations().length))
    await settle()
    assert.deepEqual(await opacity(), ['0','0'])
    await oldUser.hover()
    await settle()
    assert.deepEqual(await opacity(), ['1','0'])
    await oldAssistant.hover()
    await settle()
    assert.deepEqual(await opacity(), ['0','1'])
    await oldUser.locator('.dchat-message-actions button:enabled').first().focus()
    await settle()
    assert.deepEqual(await opacity(), ['1','1'])
    const rowsAfterJump = await checkHistoryJump(page, tail)
    await checkScrollOwners(page, reportFailure)
    console.log({ rowsAfterJump, returnedToBottom: true })
    if (rowsAfterJump > 88) reportFailure(`jump to first turn mounted ${rowsAfterJump} rows (expected <=88)`)
    await checkStreaming(page,tail)
  }
}

async function checkSwitches(page: Page, address: string, fixtures: Fixtures) {
  const ids = fixtures.filter(f => f.large).map(f => f.id)
  await page.addInitScript(id => {
    localStorage.setItem('dsh-direct-chat.active-session', id)
    localStorage.setItem('dsh-direct-chat.active-panel', '1')
    const NativeSource = window.EventSource
    window.EventSource = class extends NativeSource {
      readonly session = new URL(this.url).pathname.match(/^\/api\/direct-chat\/sessions\/([^/]+)\/events$/)?.[1]
      closed = false
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init)
        if (this.session) performance.mark('session-open', { detail: this.session })
      }
      close() {
        if (this.session && !this.closed) performance.mark('session-close', { detail: this.session })
        this.closed = true
        super.close()
      }
    }
  }, ids[0])
  const intro = page.getByRole('dialog').getByRole('button', { name: '继续', exact: true })
  await page.addLocatorHandler(intro, () => intro.click())
  const cdp = await page.context().newCDPSession(page)
  const sample = async () => {
    await cdp.send('HeapProfiler.collectGarbage')
    const { usedSize } = await cdp.send('Runtime.getHeapUsage')
    const { nodes, jsEventListeners } = await cdp.send('Memory.getDOMCounters')
    return { heapMiB: +(usedSize / 1048576).toFixed(2), nodes, jsEventListeners }
  }
  const row = (id: string) => page.locator(`[data-row-key="session:direct-chat:session:${id}"]`)
  const verify = async (id: string) => {
    const transcript = page.locator('.dchat-transcript')
    await transcript.getByText(`Latest ${id}`, { exact: true }).waitFor({timeout:8000})
    assert.equal(await transcript.count(), 1)
    assert.equal(await transcript.locator('article.dchat-message').count(), 24)
    const active = await page.evaluate(() => {
      const counts = new Map<string, number>()
      for (const {name, detail} of performance.getEntriesByType('mark') as PerformanceMark[]) {
        if (name === 'session-open' || name === 'session-close') {
          counts.set(detail, (counts.get(detail) ?? 0) + (name === 'session-open' ? 1 : -1))
        }
      }
      return [...counts].filter(([, count]) => count !== 0)
    })
    assert.deepEqual(active, [[id, 1]])
  }
  await page.goto(address)
  await verify(ids[0])
  const folder = page.locator('[data-row-key="workspace:"]')
  if (await folder.getAttribute('aria-expanded', {timeout:5000}) === 'false') await folder.click({position:{x:14,y:14}})
  const samples = []
  for (let i = 0; i < 5; i++) {
    for (const id of [...ids.slice(1), ids[0]]) {
      await row(id).click({timeout:5000})
      await verify(id)
    }
    samples.push(await sample())
  }
  await row(ids[1]).click()
  await row(ids[2]).click()
  await verify(ids[2])
  await cdp.detach()
  console.log('Three-engine switches, post-GC samples', samples)
}

export async function checkLongTranscript(context: BrowserContext, address: string, fixtures: Fixtures) {
  if (process.argv.includes('--switch-sessions')) {
    const page = await context.newPage()
    try { await checkSwitches(page, address, fixtures) } finally { await page.close() }
    return
  }
  const failures: string[] = []
  for (const width of [1280, 390]) {
    for (const fixture of fixtures) {
      if (fixture.large && process.argv.includes('--code-sizes')) continue
      const label = `${fixture.engine} ${fixture.large ? 'large' : 'control'} at ${width}px`
      const reportFailure = (message: string) => failures.push(`${label}: ${message}`)
      const page = await context.newPage()
      try {
        if (width === 390) {
          const cdp = await context.newCDPSession(page)
          await cdp.send('Emulation.setTouchEmulationEnabled', { enabled:true })
        }
        await checkViewport(page, address, width, fixture, reportFailure)
      } catch (error) {
        reportFailure(error instanceof Error ? error.message : String(error))
      } finally {
        await page.close()
      }
    }
  }
  assert.equal(failures.length, 0, failures.join('\n'))
}
