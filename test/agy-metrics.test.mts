import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { engine } from '../engines/agy/engine.mjs'
import { inspectContinuation } from '../server/native-continuation.mjs'
import { composeHandoffPrompt } from '../server/handoff.mjs'

function varint(value: number) {
  const bytes: number[] = []
  while (value >= 128) {
    bytes.push((value % 128) + 128)
    value = Math.floor(value / 128)
  }
  return Buffer.from([...bytes, value])
}

function message(fields: Record<number, number | Buffer>) {
  return Buffer.concat(Object.entries(fields).flatMap(([field, value]) => Buffer.isBuffer(value)
    ? [varint(Number(field) * 8 + 2), varint(value.length), value]
    : [varint(Number(field) * 8), varint(value)]))
}

test('AGY requires the exact stored step before accepting lossy prompt logs', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agy-prompt-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const remoteId = randomUUID(), file = join(directory, 'conversation_summaries.db')
  const transcript = join(directory, 'brain', remoteId, '.system_generated', 'logs', 'transcript_full.jsonl')
  await mkdir(dirname(transcript), { recursive: true })
  await mkdir(join(directory, 'conversations'))
  const citation = '\ue200cite\ue202turn1search2\ue202turn2view4\ue201'
  const handoffPrompt = `<conversation_handoff>${citation}</conversation_handoff>`
  const first = composeHandoffPrompt(handoffPrompt, 'Review')
  const forwarded = `Reference ${citation} and a zero\u200bwidth space`
  const web = [{ role:'user', text:'Review' }, { role:'assistant', text:'OK' },
    { role:'user', text:forwarded }, { role:'assistant', text:'Noted' }] as const
  const user = (step_index: number, text: string) => ({ step_index, type:'USER_INPUT', source:'USER_EXPLICIT', status:'DONE',
    content:`<USER_REQUEST>\n${text.replace(/[\ue200-\ue202\u200b]/g,'')}\n</USER_REQUEST>` })
  const log = [user(0, first), {type:'PLANNER_RESPONSE',content:'OK'}, user(6, forwarded),
    {type:'PLANNER_RESPONSE',content:'Noted'}, user(9,'Next')]
  const jsonl = log.map(row => JSON.stringify(row)).join('\n')
  await writeFile(transcript, jsonl)
  const read = () => engine.history.continuation({ remoteId, file })
  const check = async () => (await inspectContinuation(web, { switched:false, handoffPrompt }, read))?.result
  assert.equal((await check())?.status, 'conflict')
  const db = new DatabaseSync(join(directory, 'conversations', remoteId + '.db'))
  try {
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_format INTEGER, step_payload BLOB)')
    const set = db.prepare('INSERT OR REPLACE INTO steps VALUES (?,14,0,?)')
    const payload = (text:string) => message({19:message({2:Buffer.from(text)})})
    set.run(0,payload(first))
    set.run(5,payload(forwarded))
    for (const other of [payload(forwarded.replace('\u200b','')),payload(forwarded+'!'),Buffer.from([0xff])]) {
      set.run(6,other)
      assert.equal((await check())?.status,'conflict')
    }
    set.run(6,payload(forwarded))
    const result=await check()
    assert.ok(result?.status==='synced')
    assert.deepEqual(result.messages.slice(0,4),web)
    assert.equal(result.messages[4].text,'Next')
    await writeFile(transcript, jsonl.replace('Reference','Modified'))
    assert.equal((await check())?.status,'conflict')
  } finally { db.close() }
})

test('AGY reads the matching native context estimate and each completed planner request breakdown', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agy-metrics-'))
  let db: DatabaseSync
  t.after(() => {
    db?.close()
    return rm(directory, { recursive: true, force: true })
  })
  const remoteId = randomUUID()
  const file = join(directory, 'conversation_summaries.db')
  const transcript = join(directory, 'brain', remoteId, '.system_generated', 'logs', 'transcript.jsonl')
  const dbFile = join(directory, 'conversations', remoteId + '.db')
  await mkdir(dirname(transcript), { recursive: true })
  await mkdir(dirname(dbFile))
  const rows = [
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT' },
    { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', tool_calls: ['tool'], input_tokens: 12, cache_read_tokens: 1, output_tokens: 20 },
    { step_index: 2, type: 'GENERIC', source: 'MODEL' },
    { step_index: 3, type: 'PLANNER_RESPONSE', source: 'MODEL', content: 'Reply', input_tokens: 25, cache_read_tokens: 1, output_tokens: 35 },
  ]
  await writeFile(transcript, rows.map(row => JSON.stringify({ status: 'DONE', ...row })).join('\n') + '\n')

  db = new DatabaseSync(dbFile)
  db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB); CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)')
  const addStep = db.prepare('INSERT INTO steps VALUES (?, ?)')
  addStep.run(1, message({ 9: message({ 2: 12, 3: 20, 4: 7, 5: 1, 9: 5, 10: 15 }) }))
  addStep.run(3, message({ 9: message({ 2: 25, 3: 35, 5: 1, 10: 35 }) }))
  const addContext = db.prepare('INSERT OR REPLACE INTO gen_metadata VALUES (?, ?)')
  const stored = (steps: number[], context: Record<number, number>) =>
    message({ 1: message({ 9: message({ 10: message(context) }) }), 2: Buffer.from(steps) })
  addContext.run(0, stored([1, 2], { 1: 2000, 4: 100000 }))
  addContext.run(1, stored([3], { 1: 3500, 4: 100000 }))
  addContext.run(2, stored([4], { 1: 9000, 4: 200000 }))
  const metrics = () => engine.history.metrics({ file, remoteId })
  const counts = { inputTokens: 46, outputTokens: 55, cacheReadTokens: 2, cacheWriteTokens: 7, reasoningTokens: 5 }
  assert.deepEqual(await metrics(), { ...counts, contextUsed: 3500, contextSize: 100000, contextEstimated: true })
  addContext.run(1, stored([3], { 4: 100000 }))
  assert.deepEqual(await metrics(), { ...counts, contextSize: 100000 })
})
