import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createEngineRegistry } from '../registry.mjs'
import { createAccountUsageCache } from '../server/account-usage-cache.mjs'
import { fixture, required } from './session-account-fixture.mts'

test('optional engine reset capabilities are independent and reject unsafe page URLs', () => {
  const registry = createEngineRegistry()
  assert.equal(registry.get('claude')?.resetUrl, 'https://claude.ai/settings/usage')
  assert.equal(registry.get('claude')?.consumeResetCredit, undefined)
  assert.equal(typeof registry.get('codex')?.consumeResetCredit, 'function')
  assert.equal(registry.get('agy')?.resetUrl, undefined)
  assert.equal(registry.get('agy')?.consumeResetCredit, undefined)
  for (const resetUrl of ['javascript:void(0)', 'https://user@example.org/', 'https://example.org/?token=fixture']) {
    assert.throws(() => registry.register({ id:'invalid', label:'Fixture', start(){ throw Error() }, resetUrl }), /static HTTPS/)
  }
})

test('HTTP redemption is bound to the account, consumes once and invalidates sibling session usage', async t => {
  const { call, dir, engine } = await fixture(t, { 'credit-test': {defaultProfileId:'one',list:[{id:'one',name:'Personal',kind:'env',env:{ACCOUNT:'one'}}]} })
  const create = async () => '/sessions/' + (await call('POST','/sessions',{cwd:dir,engine:'credit-test'})).data.id
  const first = await create(), second = await create()
  type Usage = {resetCredits?:{accountLabel:string;availableCount:number;credits:{title:string;actionId:string}[]}}
  const read = await call<Usage>('GET',first+'/usage?refresh=1')
  assert.equal(read.status,200)
  assert.doesNotMatch(JSON.stringify(read.data),/private-/)
  const summary = required(read.data.resetCredits)
  assert.match(summary.accountLabel,/Personal/)
  const actionId = required(summary.credits[0].actionId)
  const post = (profileId:string, id = actionId) => call('POST',first+'/usage-reset',{profileId,actionId:id})
  assert.equal((await post('two')).status,409)
  assert.equal((await post('one','private-id')).status,409)
  assert.deepEqual(engine.resets,[])
  assert.deepEqual((await post('one')).data,{outcome:'reset'})
  assert.equal((await post('one')).status,409)
  assert.deepEqual(engine.resets,[actionId])
  assert.equal((await call<Usage>('GET',second+'/usage?cached=1')).data.resetCredits,undefined)
  assert.equal((await call<Usage>('GET',second+'/usage')).data.resetCredits?.availableCount,0)
})

test('settings read a passive summary and redeem only for the selected enabled profile without opening a session', async t => {
  const {call,engine} = await fixture(t, {'credit-test': { defaultProfileId:'default', list:[
    {id:'one',kind:'env',name:'Personal',env:{ACCOUNT:'one'}},
    {id:'off',kind:'env',name:'Disabled',env:{ACCOUNT:'off'}},
  ],overrides:{off:{disabled:true}} }})
  const base = '/engines/credit-test'
  type Profiles = {profiles:{id:string;usage?:{availableCount?:number;limits:{label:string}[]}}[]}
  const profiles = async () => (await call<Profiles>('GET',base+'/profiles')).data.profiles
  const initial = await profiles()
  assert.deepEqual(initial.find(p=>p.id==='one')?.usage?.limits,[])
  assert.equal(initial.find(p=>p.id==='off')?.usage,undefined)
  assert.deepEqual(engine.usage,[])
  assert.equal((await call('GET',base+'/usage')).status,400)
  for (const id of ['off','missing']) assert.equal((await call('GET',base+'/usage?profileId='+id)).status,409)
  const report = await call<{resetCredits:{credits:{actionId:string}[]}}>('GET',base+'/usage?profileId=one&refresh=1')
  const actionId = required(report.data.resetCredits.credits[0].actionId)
  const cached = await profiles()
  assert.doesNotMatch(JSON.stringify(cached),/actionId|private-/)
  assert.equal(cached.find(p=>p.id==='one')?.usage?.availableCount,1)
  assert.equal(cached.find(p=>p.id==='one')?.usage?.limits[0].label,'one')
  assert.equal(engine.usage.length,1)
  const post = (profileId:string) => call('POST',base+'/usage-reset',{profileId,actionId})
  for (const id of ['default','off','missing']) assert.equal((await post(id)).status,409)
  assert.deepEqual(engine.resets,[])
  assert.deepEqual((await post('one')).data,{outcome:'reset'})
  assert.equal((await post('one')).status,409)
  assert.deepEqual(engine.resets,[actionId])
  assert.deepEqual(engine.starts,[])
  assert.deepEqual((await call('GET','/sessions')).data.sessions,[])
})

test('actions are retired after refresh, expiry, ambiguous responses and concurrent use across profiles', async () => {
  let time = 100_000
  const cache = createAccountUsageCache(() => time)
  const resetCredits = { availableCount:2, accountKey:'native-account' }
  const options = {engineId:'first',profileLabel:()=>'Name',canConsume:true,force:true,query:()=>({resetCredits})}
  const read = async (key:string) => required((await cache(key,options)).resetCredits?.actionId)
  const noop = () => {}
  const refused = (id:string,key='a') => assert.rejects(cache.consume(key,id,noop,()=>assert.fail('unexpected use')),{status:409})
  const expired = await read('a')
  time += 91_000
  await refused(expired)
  const old = await read('a'), current = await read('a'), alias = await read('b')
  const independent = required((await cache('other',{...options,engineId:'second'})).resetCredits?.actionId)
  await refused(old)
  const pending = Promise.withResolvers<'reset'>()
  const attempt = cache.consume('a',current,noop,()=>pending.promise)
  assert.equal((await cache('a',options)).resetCredits,undefined)
  await refused(current)
  await refused(alias,'b')
  assert.equal((await cache('other',{...options,engineId:'second',cachedOnly:true})).resetCredits?.actionId, independent)
  pending.resolve('reset')
  await attempt
  await refused(alias,'b')
  assert.deepEqual(await cache.consume('other',independent,noop,()=> 'reset'), {outcome:'reset'})
  const beforeFailure = await read('a')
  const failed = await cache('a',{...options,query:()=>{ throw Error('offline') }})
  assert.equal(failed.resetCredits,undefined)
  await refused(beforeFailure)
  const unknown = await read('a')
  await assert.rejects(cache.consume('a',unknown,noop,()=>{ throw Error('private-data') }),{status:502,message:/result unknown/})
  await refused(unknown)
  for (const value of [{availableCount:2},{...resetCredits,credits:[]},{...resetCredits,credits:[{id:'old',expiresAt:time}]}]) {
    const {resetCredits: report} = await cache('a',{...options,query:()=>({resetCredits:value})})
    assert.ok(report)
    assert.equal(report.actionId,undefined)
    assert.ok(!report.credits?.length)
  }
})
