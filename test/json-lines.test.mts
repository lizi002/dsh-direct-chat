import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { transcriptLines } from '../server/native-history.mjs'

test('native transcript reads preserve Unicode separators and observe exact source bytes', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'dc-json-lines-'))
  t.after(() => rm(cwd, {recursive:true,force:true}))
  const prefix = Buffer.from('{"skip":true}\n')
  const rows = [{text:'first\u2028line\u2029last'}, {text:'tail \ud83d\ude42'}]
  const body = Buffer.from(rows.map(row => JSON.stringify(row)).join('\r\ninvalid-record\n'))
  for (const compressed of [false, true]) {
    const file = join(cwd, compressed ? 'fixture.jsonl.zst' : 'fixture.jsonl')
    const raw = compressed ? zstdCompressSync(body) : Buffer.concat([prefix,body])
    const observed: Buffer[] = []
    const start = compressed ? 0 : prefix.length
    await writeFile(file, raw)
    const decoded = []
    for await (const row of transcriptLines(file, start, chunk => observed.push(chunk))) decoded.push(row)
    assert.deepEqual(decoded, rows)
    assert.deepEqual(Buffer.concat(observed), raw.subarray(start))
  }
})
