import assert from 'node:assert/strict'
import { join } from 'node:path'
import type { Page } from 'playwright'

export async function checkSessionDelete(page: Page, address: string, home: string, openSettings: (page: Page,address: string)=>Promise<void>) {
  page.setDefaultTimeout(6500)
  await page.addInitScript(()=>Object.defineProperty(navigator,'onLine',{get:()=>true}))
  const row={id:'fixture-delete',title:'Delete fixture',engine:'claude',cwd:home,updatedAt:Date.now(),archiveMode:'local',actions:{delete:true,rename:false}}
  let archived=false, removed=false
  const attempts: unknown[]=[]
  const release=Promise.withResolvers<void>()
  await page.route(/\/api\/direct-chat\/(sidebar\/refresh|sessions)$/,route=>route.fulfill({json:{sessions:removed?[]:[{...row,archived}]}}))
  await page.route(`**/api/direct-chat/sessions/${row.id}`,async route=>{
    assert.equal(route.request().method(),'DELETE')
    attempts.push(route.request().postDataJSON())
    if (attempts.length===1) {
      await release.promise
      return route.fulfill({status:409,json:{error:'fixture-busy'}})
    }
    removed=true
    await route.fulfill({json:{deletedIds:[row.id]}})
  })
  const dialog=page.getByRole('dialog',{name:'删除会话？',exact:true})
  const confirm=dialog.getByRole('button',{name:'永久删除'})
  const verify=async(width:number)=>{
    await confirm.waitFor()
    await page.setViewportSize({width,height:800})
    const box=await dialog.boundingBox()
    assert.ok(box && box.x>=0 && box.x+box.width<=width)
    assert.ok(await dialog.getByRole('button',{name:'取消'}).evaluate(el=>el===document.activeElement))
    if(process.env.THEME_SCREENSHOT_DIR) await page.screenshot({animations:'disabled',path:join(process.env.THEME_SCREENSHOT_DIR,`delete-${width}.png`)})
    return dialog.innerText()
  }
  await page.goto(address)
  const intro=page.getByRole('dialog').getByRole('button',{name:'继续',exact:true})
  await page.addLocatorHandler(intro,()=>intro.click(),{times:1})
  const ungrouped=page.locator('[data-row-key="workspace:"]')
  if (await ungrouped.getAttribute('aria-expanded')==='false') await ungrouped.click()
  await page.locator('[data-direct-row]').filter({hasText:row.title}).click({button:'right'})
  await page.getByText('删除会话',{exact:true}).click()
  const sidebar=await verify(1280)
  assert.match(sidebar,/Delete fixture.*本机 CLI.*子代理.*无法撤销/)
  await page.keyboard.press('Escape')
  await dialog.waitFor({state:'hidden'})
  archived=true
  await openSettings(page,address)
  await page.getByRole('tab',{name:'会话归档'}).click()
  await page.getByRole('button',{name:`删除 ${row.title}`}).click()
  assert.equal(await verify(390),sidebar)
  assert.equal(attempts.length,0)
  await confirm.click()
  try {
    await dialog.getByRole('status').waitFor()
    await page.keyboard.press('Escape')
    assert.ok(await confirm.isDisabled())
  } finally { release.resolve() }
  await dialog.getByRole('alert').waitFor()
  await confirm.click()
  await dialog.waitFor({state:'hidden'})
  await page.getByText('暂无已归档的 CLI 会话。',{exact:true}).waitFor()
  assert.deepEqual(attempts,[{confirmId:row.id},{confirmId:row.id}])
  console.log('Session deletion: matching desktop and mobile prompts, cancel, pending guard, retry and removal passed.')
}
