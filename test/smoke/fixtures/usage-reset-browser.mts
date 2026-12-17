import assert from 'node:assert/strict'
import { join } from 'node:path'
import type { BrowserContext, Page } from 'playwright'

const resetUrl = 'https://claude.ai/settings/usage'
const timeout = 5000

export async function checkProfileUsage(page: Page, address: string, openSettings: (page: Page, address: string) => Promise<void>) {
  const personal = {id:'default', name:'Personal', kind:'default', authenticated:true,
    usage:{limits:[{label:'5h',usedPercent:44}],availableCount:1,observedAt:Date.now()}}
  const work = {id:'work', name:'Work', kind:'isolated', authenticated:true,usage:{limits:[]}}
  const profiles = [personal, work, {id:'api',name:'API key',kind:'env'}]
  const engines = [{id:'codex',label:'Codex',profiles}, {id:'claude',label:'Claude Code',profiles:[personal]}]
  const reads: string[] = [], writes: unknown[] = []
  await page.route('**/api/direct-chat/engines',route=>route.fulfill({json:{engines}}))
  await page.route('**/api/direct-chat/engines/*/profiles',route=>route.fulfill({json:{
    profiles:route.request().url().includes('/codex/') ? profiles : [personal],
  }}))
  await page.route('**/api/direct-chat/engines/*/usage*', async route => {
    const request = route.request(), url = new URL(request.url())
    if (request.method() === 'POST') {
      writes.push([url.pathname, request.postDataJSON()])
      return route.fulfill({json:{outcome:'reset'}})
    }
    const id = url.searchParams.get('profileId')!
    reads.push(id)
    const spent = id === 'default' && writes.length !== 0
    return route.fulfill({json:{status:'available',observedAt:Date.now(),limits:[{label:'5h',usedPercent:spent ? 0 : 44}],
      ...(url.pathname.includes('/claude/') ? {resetUrl} : spent ? {} : {resetCredits:{availableCount:1,
        accountLabel:id === 'work' ? 'Work' : 'Personal', credits:[{title:'Test credit',actionId:`test-${id}`}]}}),
    }})
  })
  await openSettings(page,address)
  await page.getByRole('tab',{name:'引擎与账号'}).click()
  const engine = (name:string) => page.locator('.dchat-engine-row').filter({hasText:name})
  const codex = engine('Codex')
  await codex.getByRole('button',{name:/连接源（/}).click({timeout})
  const row = (name:string) => codex.locator('.dchat-profile-row').filter({hasText:name})
  const usage = (name:string) => row(name).getByRole('button',{name:'用量',exact:true})
  const use = codex.getByRole('button',{name:'使用重置卡',exact:true})
  const confirm = codex.getByRole('button',{name:'确认使用',exact:true})
  await row('Personal').getByText('5h 剩余 56%',{exact:true}).waitFor({timeout})
  await row('Personal').getByText('1 张可用重置卡',{exact:true}).waitFor({timeout})
  assert.equal(await usage('API key').count(),0)
  assert.deepEqual(reads,[])
  await usage('Personal').press('Enter',{timeout})
  await use.click({timeout})
  await confirm.waitFor({timeout})
  assert.deepEqual(reads,['default'])
  assert.deepEqual(writes,[])
  await usage('Work').click({timeout})
  await row('Work').getByText('账号：Work',{exact:true}).waitFor({timeout})
  assert.equal(await confirm.count(),0)
  await usage('Personal').click({timeout})
  await row('Personal').getByText('账号：Personal',{exact:true}).waitFor({timeout})
  assert.equal(await confirm.count(),0)
  await use.click({timeout})
  for (const width of [1280,390]) {
    await page.setViewportSize({width,height:800})
    await confirm.scrollIntoViewIfNeeded({timeout})
    const box = await confirm.boundingBox()
    assert.ok(box && box.x>=0 && box.x+box.width<=width && box.y>=0 && box.y+box.height<=801)
    assert.equal(await row('Personal').evaluate(node=>node.scrollWidth>node.clientWidth+1),false)
    if (process.env.THEME_SCREENSHOT_DIR) await page.screenshot({animations:'disabled',
      path:join(process.env.THEME_SCREENSHOT_DIR,`profile-usage-${width}.png`)})
  }
  assert.deepEqual(writes,[])
  await confirm.click({timeout})
  await codex.getByText('剩余 100%',{exact:true}).waitFor({timeout})
  await usage('Personal').click({timeout})
  await row('Personal').getByText('5h 剩余 100%',{exact:true}).waitFor({timeout})
  const claude = engine('Claude Code')
  await claude.getByRole('button',{name:/连接源（/}).click({timeout})
  await claude.getByRole('button',{name:'用量',exact:true}).click({timeout})
  const official = claude.getByRole('link',{name:'前往官方用量页'})
  assert.equal(await official.getAttribute('href',{timeout}),resetUrl)
  assert.equal(await claude.getByRole('button',{name:'使用重置卡'}).count(),0)
  assert.deepEqual(writes,[['/api/direct-chat/engines/codex/usage-reset',{profileId:'default',actionId:'test-default'}]])
  console.log('Settings usage: passive summaries, account switch, explicit confirmation, refresh and official link passed.')
}

export async function checkUsageReset(context: BrowserContext, address: string, id: string, profileId: string) {
  const path = `/api/direct-chat/sessions/${encodeURIComponent(id)}/usage`
  for (const width of [1280, 390]) {
    const mobile = width === 390
    const actionId = mobile ? 'fixture-detailed-credit' : 'fixture-summary-credit'
    const resetCredits = {
      availableCount: mobile ? 2 : 1,
      accountLabel: 'Fixture account',
      ...(mobile ? { credits: [
        { title: 'First credit', actionId: 'unused', expiresAt: Date.now() + 86_400_000 },
        { title: 'Second credit', actionId, expiresAt: Date.now() + 172_800_000 },
      ] } : {actionId}),
    }
    const resets: unknown[] = []
    let refreshed = 0
    const page = await context.newPage()
    try {
      await page.route(`**/sessions/${encodeURIComponent(id)}/usage*`, async route => {
        const request = route.request()
        const {pathname} = new URL(request.url())
        if (pathname === `${path}-reset` && request.method() === 'POST') {
          resets.push(request.postDataJSON())
          await route.fulfill({json: {outcome: 'reset'}})
        } else if (pathname === path && request.method() === 'GET') {
          const spent = resets.length > 0
          if (spent) refreshed++
          await route.fulfill({json: {
            limits: [{label: '5h', usedPercent: spent ? 25 : 99}],
            status: 'available',
            observedAt: Date.now(),
            ...(mobile ? {} : {resetUrl}),
            ...(spent ? {} : {resetCredits}),
          }})
        } else {
          await route.abort()
        }
      })
      await page.addInitScript(sessionId => {
        localStorage.setItem('dsh-direct-chat.active-session', sessionId)
        localStorage.setItem('dsh-direct-chat.active-panel', '1')
      }, id)
      const intro = page.getByRole('dialog').getByRole('button', {name: '继续', exact: true})
      await page.addLocatorHandler(intro, () => intro.click())
      await page.setViewportSize({width, height: 800})
      await page.goto(address)

      const desktop = page.locator('[data-dchat-stat="account"] button')
      const summary = page.locator('.dchat-mobile-stat-summary')
      const panel = mobile ? page.getByRole('dialog', {name: '性能与用量', exact: true})
        : page.locator('[data-stat-panel="account"]')
      const use = panel.getByRole('button', {name: '使用重置卡', exact: true})
      const confirm = page.getByRole('button', {name: '确认使用', exact: true})
      const official = panel.getByRole('link', {name: '前往官方用量页', exact: true})
      const checkOfficialLink = async () => {
        if (mobile) assert.equal(await official.count(), 0)
        else {
          assert.equal(await official.getAttribute('href', {timeout}), resetUrl)
          assert.equal(await official.getAttribute('target'), '_blank')
          assert.match(await official.getAttribute('rel') ?? '', /\bnoopener\b/)
        }
      }
      const screenshot = async (stage: string) => {
        if (process.env.THEME_SCREENSHOT_DIR) await page.screenshot({animations: 'disabled',
          path: join(process.env.THEME_SCREENSHOT_DIR, `usage-reset-${width}-${stage}.png`)})
      }

      await (mobile ? summary : desktop).click({timeout})
      assert.equal(await (mobile ? desktop : summary).isVisible(), false)
      await panel.getByText('剩余 1%', {exact: true}).waitFor({timeout})
      await use.scrollIntoViewIfNeeded({timeout})
      const box = await panel.boundingBox()
      assert.ok(box && box.x >= -1 && box.x + box.width <= width + 1 && box.y >= -1 && box.y + box.height <= 801,
        `Usage panel must fit the ${width}px viewport: ${JSON.stringify(box)}`)
      await checkOfficialLink()
      await screenshot('available')

      await use.click({timeout})
      await confirm.scrollIntoViewIfNeeded({timeout})
      assert.equal(await confirm.isDisabled(), mobile)
      if (mobile) assert.equal(await panel.locator('fieldset time').count(), 2)
      assert.deepEqual(resets, [], 'Opening confirmation must not use a credit')
      await screenshot('confirm')
      await page.getByRole('button', {name: '取消', exact: true}).click({timeout})
      await confirm.waitFor({state: 'hidden', timeout})
      assert.deepEqual(resets, [], 'Cancelling confirmation must not use a credit')

      await use.click({timeout})
      if (mobile) await panel.getByRole('radio', {name:/Second credit/}).check({timeout})
      await confirm.click({timeout})
      await panel.getByText('剩余 75%', {exact: true}).waitFor({timeout})
      assert.deepEqual(resets, [{profileId, actionId}], 'Confirmation must post exactly the selected synthetic credit')
      assert.ok(refreshed > 0, 'Using a credit must fetch fresh usage')
      await confirm.waitFor({state: 'hidden', timeout})
      assert.equal(await use.count(), 0, 'Usage without reset capability must not show the reset action')
      await checkOfficialLink()
      await screenshot('refreshed')
    } finally {
      await page.close()
    }
  }
  console.log('Usage reset: desktop and mobile quota, cancel, confirmed refresh and optional official link passed.')
}
