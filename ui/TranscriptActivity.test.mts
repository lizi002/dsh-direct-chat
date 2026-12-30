import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { compileFunction } from 'node:vm'
import { transform } from 'esbuild'

const source = await readFile(new URL('./TranscriptActivity.tsx', import.meta.url), 'utf8')
const { code } = await transform(source, { loader: 'tsx', jsx: 'automatic', format: 'cjs' })
const evaluate = compileFunction(code, ['module', 'exports', 'require'])
const globe = Symbol('globe')
const search = Symbol('search')
const disclosure = Symbol('disclosure')
type Element = { type: unknown; props: Record<string, unknown> }
const jsx = (type: unknown, props: Record<string, unknown>): Element => ({ type, props })
const modules = new Map<string, unknown>([
  ['@deepseek-ai/dsh-client-ui-primitives', { IconGlobeOutlineRegular: globe, IconSearchOutlineRegular: search, DisclosureRow: disclosure }],
  ['react', { useState: (value: unknown) => [value, () => {}], useMemo: (create: () => unknown) => create() }],
  ['react/jsx-runtime', { jsx, jsxs: jsx, Fragment: Symbol('fragment') }],
])
const module: { exports: unknown } = { exports: {} }
evaluate(module, module.exports, (name: string) => modules.get(name) ?? {})
const { describeTool, TranscriptActivity } = module.exports as Pick<typeof import('./TranscriptActivity.tsx'), 'describeTool' | 'TranscriptActivity'>
const t = (key: string) => key
const markdown = { labels: { code: { copyLabel: 'Copy', copiedLabel: 'Copied' }, footnotes: 'Footnotes' } }

test('web search detail keeps the localized globe row and stays out of workspace file locations', () => {
  for (const summary of ['fixture manual; fixture setup', 'https://example.test/manual', "'setup' in https://example.test/manual"]) {
    const tool = { kind: 'search', title: `Web search: ${summary}` }
    const step = { kind: 'tool', tool } as const
    const root = TranscriptActivity({ activity: { plan: [], tools: [tool], steps: [step] },
      t, openFile: () => assert.fail('Web search details are not workspace file locations'), markdown }) as unknown as Element
    const [[row]] = root.props.children as [Element[]]
    assert.ok(typeof row.type === 'function')
    const view: Element = row.type(row.props)
    assert.equal(view.type, disclosure)
    assert.equal(view.props.title, 'activity.webSearch')
    assert.equal((view.props.icon as Element).type, globe)
    const [content] = (view.props.collapsedContent as Element).props.children as Element[]
    assert.deepEqual(content, jsx('span', { className: 'dchat-flow-summary', title: summary, children: summary }))
  }
  for (const title of ['Web search', 'WebSearch']) {
    const row = describeTool({ kind: 'search', title }, t)
    assert.deepEqual([row.title, row.Icon, row.summary], ['activity.webSearch', globe, ''])
  }
  const local = describeTool({ kind: 'search', title: 'Grep: fixture' }, t)
  assert.deepEqual([local.title, local.Icon, local.summary], ['activity.search', search, 'fixture'])

  // Generic ACP search/fetch titles without colons still surface their query or URL detail.
  assert.equal(describeTool({ kind: 'search', title: 'grep "createAcpEngine"' }, t).summary, '"createAcpEngine"')
  assert.equal(describeTool({ kind: 'search', title: 'grep' }, t).summary, '')
  assert.equal(describeTool({ kind: 'fetch', title: 'webfetch https://example.test/a' }, t).summary, 'https://example.test/a')
  assert.equal(describeTool({ kind: 'fetch', title: 'https://example.test/b' }, t).summary, 'https://example.test/b')
  assert.equal(describeTool({ kind: 'fetch', title: 'fetch' }, t).summary, '')

  // ACP execute tool calls often include cwd in locations and the command in title;
  // collapsed rows must display the command summary rather than the cwd directory.
  const execTool = {
    kind: 'execute',
    title: 'ls -la /repo',
    status: 'completed',
    locations: [{ path: '/repo' }],
    execution: { output: 'README.md\n' },
  }
  const execDesc = describeTool(execTool, t)
  assert.equal(execDesc.command, 'ls -la /repo')
  assert.equal(execDesc.summary, 'ls -la /repo')
  const execRoot = TranscriptActivity({
    activity: { plan: [], tools: [execTool], steps: [{ kind: 'tool', tool: execTool }] },
    t,
    openFile: () => assert.fail('Execute command row should show command, not click cwd location'),
    markdown,
  }) as unknown as Element
  const [[execRow]] = execRoot.props.children as [Element[]]
  assert.ok(typeof execRow.type === 'function')
  const execView: Element = execRow.type(execRow.props)
  const [execSummary] = (execView.props.collapsedContent as Element).props.children as Element[]
  assert.deepEqual(execSummary, jsx('span', { className: 'dchat-flow-summary', title: 'ls -la /repo', children: 'ls -la /repo' }))

  // Generic execute placeholders (Bash/execute/shell) do not masquerade as command strings.
  const genericExec = describeTool({ kind: 'execute', title: 'Bash' }, t)
  assert.equal(genericExec.command, '')
  assert.equal(genericExec.summary, '')

  // Case-insensitive web_search / search_web, multiline prefixed titles, and read_url_content stripping.
  assert.equal(describeTool({ kind: 'search', title: 'web_search: acp spec' }, t).Icon, globe)
  assert.equal(describeTool({ kind: 'search', title: 'web_search: acp spec' }, t).summary, 'acp spec')
  assert.equal(describeTool({ kind: 'search', title: 'Grep: line1\nline2' }, t).summary, 'line1\nline2')
  assert.equal(describeTool({ kind: 'fetch', title: 'read_url_content https://example.test/r' }, t).summary, 'https://example.test/r')

  // Custom tool slot content makes an otherwise non-expandable tool row expandable.
  const plainTool = { kind: 'read', title: 'Read', status: 'completed', locations: [{ path: '/repo/a.ts' }] }
  const slotRoot = TranscriptActivity({
    activity: { plan: [], tools: [plainTool], steps: [{ kind: 'tool', tool: plainTool }] },
    t,
    openFile() {},
    markdown,
    renderToolSlot: () => 'custom-slot',
  }) as unknown as Element
  const [[slotRow]] = slotRoot.props.children as [Element[]]
  assert.ok(typeof slotRow.type === 'function')
  const slotView: Element = slotRow.type(slotRow.props)
  assert.equal(slotView.props.expandable, true)

  // Generic tool output makes an otherwise non-expandable tool row expandable.
  const outputTool = { kind: 'other', title: 'gitee/get_pull_detail: acme/app#2', status: 'completed', output: '{"state":"open"}' }
  const outputRoot = TranscriptActivity({
    activity: { plan: [], tools: [outputTool], steps: [{ kind: 'tool', tool: outputTool }] },
    t,
    openFile() {},
    markdown,
  }) as unknown as Element
  const [[outputRow]] = outputRoot.props.children as [Element[]]
  assert.ok(typeof outputRow.type === 'function')
  const outputView: Element = outputRow.type(outputRow.props)
  assert.equal(outputView.props.expandable, true)
  assert.deepEqual(describeTool(outputTool, t).summary, 'acme/app#2')

  // Bare fetch title falls back to read.label, and failed fetch preserves URL alongside error.
  const bareFetch = describeTool({ kind: 'fetch', title: 'webfetch', read: { label: 'https://example.test/page', lines: [], totalLines: 1 } }, t)
  assert.equal(bareFetch.summary, 'https://example.test/page')
  const failedFetch = { kind: 'fetch', title: 'Fetch: https://example.test/fail', status: 'failed', error: 'HTTP 403 Forbidden' }
  const failedRoot = TranscriptActivity({
    activity: { plan: [], tools: [failedFetch], steps: [{ kind: 'tool', tool: failedFetch }] },
    t,
    openFile() {},
    markdown,
  }) as unknown as Element
  const [[failedRow]] = failedRoot.props.children as [Element[]]
  assert.ok(typeof failedRow.type === 'function')
  const failedView: Element = failedRow.type(failedRow.props)
  const [failedSummary] = (failedView.props.collapsedContent as Element).props.children as Element[]
  assert.deepEqual(failedSummary, jsx('span', {
    className: 'dchat-flow-summary dchat-flow-error-summary',
    title: 'https://example.test/fail · HTTP 403 Forbidden',
    children: 'https://example.test/fail · HTTP 403 Forbidden',
  }))

  // Unknown/other and switch_mode tools with "Name: detail" split into label + muted summary.
  const skillDesc = describeTool({ kind: 'other', title: 'Skill: code-review' }, t)
  assert.equal(skillDesc.title, 'Skill')
  assert.equal(skillDesc.summary, 'code-review')
  const exitPlanDesc = describeTool({ kind: 'switch_mode', title: 'exit_plan_mode: Fix search' }, t)
  assert.equal(exitPlanDesc.title, 'exit_plan_mode')
  assert.equal(exitPlanDesc.summary, 'Fix search')
  const bareSkill = describeTool({ kind: 'other', title: 'Skill' }, t)
  assert.equal(bareSkill.title, 'Skill')
  assert.equal(bareSkill.summary, 'Skill')
})
