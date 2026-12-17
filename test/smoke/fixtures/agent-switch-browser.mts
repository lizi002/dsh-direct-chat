import assert from 'node:assert/strict'
import { join } from 'node:path'
import type { Locator, Page } from 'playwright'

async function controlStyle(button: Locator) {
  return button.evaluate(async el=>{
    await Promise.allSettled(el.getAnimations().filter(a=>a instanceof CSSTransition).map(a=>a.finished))
    const {backgroundColor,backgroundImage,boxShadow,color,fontWeight} = getComputedStyle(el)
    return {backgroundColor,backgroundImage,boxShadow,color,fontWeight}
  },undefined,{timeout:4000})
}

export async function checkAgentThemes(page: Page, theme: string) {
  const selectors: Record<string,string> = {
    'dsh-plugin-eva-theme':'html[data-eva-magi] .eva-corner-stack',
    'dsh-theme-endfield':'[data-plugin="dsh-theme-endfield"]',
    'dsh-theme-cyberpunk2077':'#cp2077-hud',
    'dsh-claude-style':'body[data-dsh-claude-style]',
  }
  if (selectors[theme]) await page.locator(selectors[theme]).first().waitFor({state:'attached',timeout:6000})
  for (const width of [1280,390]) {
    await page.setViewportSize({width,height:800})
    for (const colorScheme of ['light','dark'] as const) {
      if (theme==='dsh-theme-cyberpunk2077' && colorScheme==='light') continue
      await page.emulateMedia({colorScheme})
      await page.waitForFunction(dark=>document.body.hasAttribute('data-ds-dark-theme')===dark,colorScheme==='dark',{timeout:4000})
      await checkAgentSwitch(page,`${theme}-${width}-${colorScheme}`)
      if (theme === 'dsh-claude-style') await checkComposerControls(page, width)
    }
  }
  if (theme === 'dsh-claude-style') await checkModelControl(page)
  if (theme === 'default') await checkControlFallback(page)
  console.log(theme,'agent menu passed')
}

async function checkControlFallback(page: Page) {
  const trigger = page.locator('.dchat-model-trigger')
  const draft = page.locator('.dchat-composer textarea[data-composer-input]')
  const label = await trigger.getAttribute('aria-label')
  await draft.fill('Draft survives changes of presentation')
  const changes: unknown[] = []
  await page.route('**/api/direct-chat/sessions/*/configure', async route => {
    changes.push(route.request().postDataJSON())
    await route.fulfill({json:{}})
  })
  await page.evaluate(() => document.body.setAttribute('data-dsh-claude-style',''))
  await page.locator('.dchat-composer:not([data-composer-card])').waitFor({timeout:3000})
  assert.equal(await trigger.getAttribute('aria-label'),label)
  assert.equal(await page.locator('.dchat-composer [data-slot="conversation.input.permission"]').count(),0)
  await page.evaluate(() => {
    type Directory = {select(selection: {provider:string;model:string;reasoningEffort?:string}):Promise<void>}
    let previous: Directory | undefined
    let mounts = 0
    Object.assign(window,{__DSH_CLAUDE_STYLE_CONTROLS__:{
      has: () => true,
      mount(_: string, {slot,directory}: {slot:HTMLElement;directory:Directory}) {
        const button = document.createElement('button')
        button.type = 'button'
        button.textContent = `Fixture ${++mounts}`
        slot.append(button)
        if (mounts === 1) throw new Error('Failed after partial mount')
        const stale = previous
        previous = directory
        button.onclick = () => {
          const selection = {provider:'group-0',model:'beta'}
          void stale?.select(selection)
          void directory.select({...selection,provider:'unknown'})
          void directory.select({...selection,reasoningEffort:'high'})
          void directory.select({provider:'group-0',model:'unknown'})
          void directory.select(selection)
          void directory.select(selection)
        }
        return () => { throw new Error('Failed cleanup') }
      },
    }})
  })
  const replace = (id: string) => page.evaluate(id=>{
    const options = [{id,type:'select',category:'model',currentValue:'alpha',options:[
      {value:'alpha',name:id},{value:'beta',name:'Beta'},
    ]}]
    window.dispatchEvent(new CustomEvent('queue-fixture',{detail:{busy:false,options}}))
  },id)
  await replace('Fallback')
  await trigger.getByText('Fallback').waitFor({timeout:3000})
  assert.equal(await page.locator('.dchat-model-control button').count(),0)
  await replace('previous')
  await page.getByText('Fixture 2',{exact:true}).waitFor({timeout:3000})
  await replace('current')
  await draft.fill('Keep this new draft')
  await Promise.all([page.waitForResponse(response=>response.url().endsWith('/configure'),{timeout:3000}),
    page.getByText('Fixture 3',{exact:true}).click({timeout:3000})])
  await page.evaluate(() => document.body.removeAttribute('data-dsh-claude-style'))
  await page.locator('.dchat-composer[data-composer-card]').waitFor({timeout:3000})
  await trigger.getByText('current').waitFor({timeout:3000})
  assert.deepEqual(changes,[{id:'current',value:'beta'}])
  assert.equal(await draft.inputValue(),'Keep this new draft')
}

async function checkModelControl(page: Page) {
  const slot = page.locator('.dchat-model-control')
  const model = slot.getByRole('button',{name:/Local Alpha/})
  const changes: unknown[] = []
  const loads: unknown[] = []
  const id = await page.evaluate(() => localStorage.getItem('dsh-direct-chat.active-session'))
  assert.ok(id)
  for (const [action, log] of [['configure',changes],['refresh-models',loads]] as const) {
    await page.route(`**/api/direct-chat/sessions/${id}/${action}`, async route => {
      log.push(route.request().postDataJSON())
      await route.fulfill({json:{}})
    })
  }
  const snapshot = (busy = false) => page.evaluate(busy => {
    const options = [
      {id:'fixture-model', category:'model',type:'select',currentValue:'one',options:[
        {name:'Local Alpha',value:'one'},{name:'Local Beta',value:'two'},
      ]},
      {id:'fixture-effort',category:'thought_level',type:'select',currentValue:'low',options:[
        {name:'Low',value:'low'},{name:'High',value:'high'},
      ]},
    ]
    window.dispatchEvent(new CustomEvent('queue-fixture',{detail:{busy,options,capabilities:{refreshModels:true}}}))
  },busy)
  await snapshot()
  await model.waitFor({timeout:3500})
  assert.deepEqual(loads,[])
  await model.click({timeout:3000})
  const configured = () => page.waitForResponse(response=>response.url().endsWith('/configure'),{timeout:3000})
  await Promise.all([configured(),page.getByText('Local Beta',{exact:true}).click({timeout:3000})])
  assert.deepEqual(loads,[{force:false}])
  assert.deepEqual(changes,[{id:'fixture-model',value:'two'}])
  await slot.locator('button').nth(1).click({timeout:3000})
  if (process.env.THEME_SCREENSHOT_DIR) await page.screenshot({animations:'disabled',path:join(process.env.THEME_SCREENSHOT_DIR,'effort.png')})
  await Promise.all([configured(),page.getByRole('slider').last().press('ArrowRight',{timeout:3000})])
  assert.deepEqual(changes[1],{id:'fixture-effort',value:'high'})
  await snapshot(true)
  await slot.locator('button:disabled').first().waitFor({timeout:3000})
}

async function checkComposerControls(page: Page, width: number) {
  const composer = page.locator('.dchat-composer')
  const draft = composer.locator('textarea[data-composer-input]')
  await draft.fill('Keep this draft')
  await composer.locator('.dchat-model-trigger').click({timeout:3000})
  await page.locator('.dchat-model-menu').waitFor({timeout:3000})
  await page.keyboard.press('Escape')
  const options = composer.locator('.dchat-mobile-options')
  const permission = composer.locator('.dchat-composer-options .dchat-option-trigger').first()
  if (width === 390) {
    assert.equal(await permission.isVisible(),false)
    await options.click({timeout:3000})
  }
  await permission.click({timeout:3000})
  await page.locator('.dchat-config-menu').waitFor({timeout:3000})
  await page.keyboard.press('Escape')
  if (width === 390) await options.click({timeout:3000})
  await composer.locator('.dchat-send').click({trial:true,timeout:3000})
  assert.equal(await draft.inputValue(),'Keep this draft')
  await draft.fill('')
}

export async function checkAgentSwitch(page: Page, capture: string) {
  const trigger = page.locator('.dchat-agent-switch:visible')
  const name = await trigger.locator('.dchat-agent-switch-label').textContent({timeout:4000})
  assert.ok(name)
  const eva = await page.locator('html[data-eva-magi]').count()
  let hover
  if (eva) {
    await page.mouse.move(1,1)
    const model = page.locator('[data-slot="conversation.input.model"] button:visible').first()
    const idle = await controlStyle(model)
    assert.notEqual(idle.backgroundImage,'none')
    assert.deepEqual(await controlStyle(trigger),idle,`${capture}: Agent should match the model selector`)
    await trigger.hover({timeout:4000})
    hover = await controlStyle(trigger)
    assert.equal(hover.backgroundImage,idle.backgroundImage)
    assert.notEqual(hover.backgroundColor,idle.backgroundColor)
  }
  await trigger.click({timeout:4000})
  if (hover) {
    await page.mouse.move(1,1)
    assert.deepEqual(await controlStyle(trigger),hover,`${capture}: expanded Agent keeps the hover treatment`)
  }
  const current = page.getByRole('menuitem',{name,exact:true})
  await current.waitFor({timeout:4000})
  if (process.env.THEME_SCREENSHOT_DIR) await page.screenshot({animations:'disabled',
    path:join(process.env.THEME_SCREENSHOT_DIR,`agent-${capture}.png`)})
  const state = await current.evaluate(el=>{
    const menu = el.closest('[role=menu]')!.getBoundingClientRect()
    const check = el.querySelector(':scope > svg')?.getBoundingClientRect()
    return {opacity:getComputedStyle(el).opacity, disabled:el.matches(':disabled'),
      checkVisible:!!check && el.contains(document.elementFromPoint(check.x+check.width/2,check.y+check.height/2)),
      fits:menu.left>=0 && menu.top>=0 && menu.right<=innerWidth && menu.bottom<=innerHeight}
  })
  assert.deepEqual(state,{opacity:'1',disabled:false,checkVisible:true,fits:true},capture)
  await current.click({timeout:3000})
  await current.waitFor({state:'hidden',timeout:3000})
  assert.equal(await trigger.locator('.dchat-agent-switch-label').textContent(),name)
}
