import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright'
import { replaceExact } from './workspace-browser-build.mts'

const native = createRequire(import.meta.url)

test('session panel keeps transcript scrollbar pinned at right edge and aligns composer/chrome/aside', async t => {
  const resolveDir = fileURLToPath(new URL('.', import.meta.url))
  const result = await build({
    stdin: {
      resolveDir,
      loader: 'tsx',
      contents: `
        import { useEffect, useLayoutEffect, useMemo, useState } from 'react'
        import { createRoot } from 'react-dom/client'
        import chatLayout from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/ChatView.module.css'
        import { TurnNavigator } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/TurnNavigator.tsx'
        import conversationLayout from '@deepseek-ai/dsh-client-ui-conversation/src/client/skeleton/ConversationRoot.module.css'
        import { ConversationWidthControls } from '@deepseek-ai/dsh-client-ui-conversation/src/client/skeleton/ConversationWidthControls.tsx'
        import inputLayout from '@deepseek-ai/dsh-client-ui-conversation/src/client/skeleton/InputBar.module.css'
        import scrollbarCss from '@deepseek-ai/dsh-client-ui-theme/src/styles/scrollbar.css'
        import baseStyles from './styles.css'
        import sessionPanelStyles from './session-panel.css'
        import { DirectSessionPanel, DirectSessionPanelToggle } from './SessionPanel.tsx'
        import { createDirectSessionPanelController } from './direct-session-panel.mts'
        import { zh } from './copy.mts'

        const t = (key, params) => String(zh[key] ?? key).replace(/\\{(\\w+)\\}/g, (_, k) => String(params?.[k] ?? ''))
        const turnItems = Array.from({ length: 12 }, (_, index) => ({
          turn: index + 1,
          prompt: 'Question ' + (index + 1),
          response: 'Answer ' + (index + 1),
          anchor: { kind: 'loaded', key: 'turn-' + (index + 1) },
        }))

        function Fixture() {
          const [column, setColumn] = useState(null)
          const [scroller, setScroller] = useState(null)
          const [sessionId, setSessionId] = useState('s1')
          const metadata = sessionId === 's1'
            ? { id: 's1', engine: 'codex', title: 'Test', cwd: '/tmp/project', configName: 'Default' }
            : { id: 's2', engine: 'agy', title: 'AGY', cwd: '/tmp/agy-project', configName: 'Default' }
          const controller = useMemo(() => createDirectSessionPanelController(), [])
          useEffect(() => () => controller.dispose(), [controller])
          useLayoutEffect(() => {
            if (!column || !scroller || typeof ResizeObserver === 'undefined') return
            let width
            let viewportHeight
            let seatHeight
            let scrollbarGutter
            let observedSeat = null
            let observedTranscript = null
            const measure = () => {
              const seat = scroller.querySelector('[data-composer-seat]')
              const transcript = scroller.querySelector('[data-conversation-scroll]')
              const hasTranscriptBox = Boolean(transcript && transcript.offsetWidth > 0)
              const nextSeatHeight = seat?.offsetHeight ?? 152
              if (nextSeatHeight !== seatHeight) {
                seatHeight = nextSeatHeight
                scroller.style.setProperty('--dsh-composer-height', nextSeatHeight + 'px')
              }
              if (scroller.clientHeight !== viewportHeight) {
                viewportHeight = scroller.clientHeight
                scroller.style.setProperty('--dsh-conversation-viewport-height', viewportHeight + 'px')
              }
              const nextScrollbarGutter = hasTranscriptBox ? Math.max(0, transcript.offsetWidth - transcript.clientWidth) : 0
              if (nextScrollbarGutter !== scrollbarGutter) {
                scrollbarGutter = nextScrollbarGutter
                scroller.style.setProperty('--dchat-scrollbar-gutter', nextScrollbarGutter + 'px')
              }
              const nextWidth = hasTranscriptBox ? transcript.clientWidth : scroller.clientWidth
              if (nextWidth !== width) {
                width = nextWidth
                column.style.setProperty('--dsh-conversation-viewport-width', nextWidth + 'px')
              }
            }
            const observer = new ResizeObserver(measure)
            observer.observe(scroller, { box: 'border-box' })
            const attachObserved = () => {
              const seat = scroller.querySelector('[data-composer-seat]')
              if (seat !== observedSeat) {
                if (observedSeat) observer.unobserve(observedSeat)
                observedSeat = seat
                if (observedSeat) observer.observe(observedSeat)
              }
              const transcript = scroller.querySelector('[data-conversation-scroll]')
              if (transcript !== observedTranscript) {
                if (observedTranscript) observer.unobserve(observedTranscript)
                observedTranscript = transcript
                if (observedTranscript) observer.observe(observedTranscript, { box: 'border-box' })
              }
            }
            attachObserved()
            measure()
            const mutations = new MutationObserver(() => { attachObserved(); measure() })
            mutations.observe(scroller, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] })
            return () => { observer.disconnect(); mutations.disconnect() }
          }, [column, scroller])

          return (
            <section className={conversationLayout.root + ' dchat'} data-phase="active">
              <header data-window-drag="">
                <div className="dchat-title"><span className="dchat-title-text">Layout fixture</span></div>
                <div className="dchat-header-actions">
                  <button type="button" data-test-switch-session="" onClick={() => setSessionId(current => current === 's1' ? 's2' : 's1')}>switch</button>
                  <DirectSessionPanelToggle sessionId={sessionId} controller={controller} t={t} />
                </div>
              </header>
              <div ref={setColumn} className={conversationLayout.body} data-conversation-region="chat" data-conversation-content="" data-conversation-variant="main">
                <div ref={setScroller} className={conversationLayout.scrollBody + ' dchat-scroll-body'}>
                  <div className="dchat-panel-frame">
                    <div className={chatLayout.asideSlot} data-chat-aside="">
                      <DirectSessionPanel
                        sessionId={sessionId}
                        controller={controller}
                        metadata={metadata}
                        runtimeSummary={null}
                        engines={[{ id: 'codex', label: 'Codex' }, { id: 'agy', label: 'AGY' }]}
                        openChild={() => {}}
                        t={t}
                      />
                    </div>
                    <div className="dchat-transcript-area" data-has-content="">
                      <div className="dchat-transcript" data-conversation-scroll="" tabIndex={0}>
                        <div className="dchat-transcript-content">
                          {Array.from({ length: 40 }, (_, i) => (
                            <article key={i} className="dchat-message" data-role={i % 2 === 0 ? 'user' : 'assistant'}>
                              <p>Message row {i + 1} with enough content to fill the transcript height and trigger vertical scrolling.</p>
                            </article>
                          ))}
                        </div>
                      </div>
                      <div className="dchat-transcript-chrome">
                        <TurnNavigator items={turnItems} activeTurn={1} busyTurn={null} onNavigate={() => {}} t={t} />
                        <div className={chatLayout.toBottomSlot}>
                          <button type="button" className={chatLayout.toBottom + ' dchat-to-bottom'} aria-label="to-bottom">v</button>
                        </div>
                      </div>
                    </div>
                    <div className={conversationLayout.composerStack + ' ' + conversationLayout.composerSeat + ' dchat-input-region'}
                      data-conversation-region="composer" data-composer-seat="">
                      <div className="dchat-composer-notices"></div>
                      <div className={inputLayout.root + ' dchat-input-bar'}>
                        <form>
                          <div className={inputLayout.card + ' dchat-composer'} data-composer-card="" style={{ height: 96 }} />
                        </form>
                      </div>
                    </div>
                  </div>
                </div>
                <ConversationWidthControls container={column} phase="active" />
              </div>
            </section>
          )
        }

        const extraStyle = document.createElement('style')
        extraStyle.textContent = scrollbarCss + baseStyles + sessionPanelStyles
        document.head.appendChild(extraStyle)
        createRoot(document.querySelector('main')).render(<Fixture />)
      `,
    },
    bundle: true,
    outfile: 'fixture.js',
    write: false,
    jsx: 'automatic',
    loader: { '.css': 'text', '.module.css': 'local-css', '.png': 'dataurl' },
    plugins: [{
      name: 'fixture-deps',
      setup(builder) {
        builder.onResolve({ filter: /^@deepseek-ai\/dsh-util-workspace-path$/ }, () => ({
          path: native.resolve('@deepseek-ai/dsh-util-workspace-path/src/index.ts'),
        }))
        builder.onResolve({ filter: /^@deepseek-ai\/dsh-api-workspace-controller\/default-workspace$/ }, () => ({
          path: native.resolve('@deepseek-ai/dsh-api-workspace-controller/src/default-workspace.ts'),
        }))
        builder.onResolve({ filter: /^@deepseek-ai\/dsh-(?:client-ui-(?:chat|conversation|session-panel|theme))\/src\// }, ({ path }) => ({
          path: native.resolve(path),
        }))
        builder.onLoad({ filter: /SessionPanel\.tsx$/ }, async ({ path }) => {
          if (!path.includes('dsh-client-ui-session-panel')) return
          const source = await readFile(path, 'utf8')
          return {
            contents: replaceExact(source,
              "import { ENVIRONMENT_SECTION_ID } from './sections.ts'",
              "const ENVIRONMENT_SECTION_ID = 'environment'",
              'Avoid bundling ui-slots through SessionPanel sections.ts'),
            loader: 'tsx',
          }
        })
        builder.onResolve({ filter: /^@deepseek-ai\/dsh-client-ui-primitives(?:\/client)?$/ }, () => ({
          path: 'primitives',
          namespace: 'fixture',
        }))
        builder.onLoad({ filter: /^primitives$/, namespace: 'fixture' }, () => ({
          resolveDir,
          loader: 'tsx',
          contents: `
            import { createPortal } from 'react-dom'
            const Icon = () => null
            export const Button = ({ variant, size, ...props }) => <button type="button" {...props} />
            export const Tag = ({ tone, children, ...props }) => <span data-tag={tone} {...props}>{children}</span>
            export const Menu = ({ open, items = [], footer = [], selectedId, onSelect, onClose, anchor, portal }) => {
              const list = open ? (
                <div role="menu">
                  {[...items, ...footer].map(entry => {
                    if ('type' in entry) {
                      return entry.type === 'label'
                        ? <div key={entry.id} data-menu-label="">{entry.text}</div>
                        : <hr key={entry.id} />
                    }
                    return (
                      <button
                        key={entry.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={entry.id === selectedId}
                        disabled={entry.disabled}
                        onClick={() => onSelect?.(entry.id)}
                      >
                        {entry.label}
                      </button>
                    )
                  })}
                </div>
              ) : null
              return <>{anchor}{portal && list ? createPortal(list, document.body) : list}</>
            }
            export const Tooltip = ({ label, children }) => <span data-tooltip-label={label}>{children}</span>
            export const HoverCard = ({ anchor, children }) => <>{anchor ?? children}</>
            export const HoverCardGroup = ({ children }) => <>{children}</>
            export const StateDot = () => null
            export const IconCheckOutlineRegular = Icon
            export const IconChevronDownOutlineRegular = Icon
            export const IconChevronRightOutlineRegular = Icon
            export const IconChevronUpOutlineRegular = Icon
            export const IconClockOutlineRegular = Icon
            export const IconCopyOutlineRegular = Icon
            export const IconCordisPluginOutlineRegular = Icon
            export const IconCubeOutlineRegular = Icon
            export const IconDatabaseOutlineRegular = Icon
            export const IconDragHandleOutlineRegular = Icon
            export const IconEditOutlineRegular = Icon
            export const IconFilesDiffOutlineRegular = Icon
            export const IconFlatListOutlineRegular = Icon
            export const IconFolderCloseRegular = Icon
            export const IconFolderOpenOutlineRegular = Icon
            export const IconGitBranchOutlineRegular = Icon
            export const IconInfoOutlineRegular = Icon
            export const IconLinkOutlineRegular = Icon
            export const IconPlusOutlineRegular = Icon
            export const IconRightUpOutlineRegular = Icon
            export const IconSettingsOutlineRegular = Icon
            export const IconSlidersTwoOutlineRegular = Icon
            export const IconStopFillRegular = Icon
            export const IconTerminalOutlineRegular = Icon
            export const IconTrashOutlineRegular = Icon
            export const IconUsersOutlineRegular = Icon
            export const IconWarningTriangleOutlineRegular = Icon
            export const MarqueeText = ({ children, ...props }) => <span {...props}>{children}</span>
            export const useHoverMarquee = () => ({})
            export const TerminalBlock = ({ command, output }) => <div data-terminal-block=""><code>{command}</code>{output ? <pre>{output}</pre> : null}</div>
            export const isBehindModal = () => false
            export const observeComposition = () => ({ guards: () => false, dispose: () => {} })
            export const useRowDragPreview = () => ({ start() {}, clear: () => true })
            export const relativeTime = () => ''
            export const writeClipboard = async () => true
          `,
        }))
        builder.onResolve({ filter: /^@deepseek-ai\/dsh-client-store$/ }, () => ({
          path: 'store',
          namespace: 'fixture',
        }))
        builder.onLoad({ filter: /^store$/, namespace: 'fixture' }, () => ({
          resolveDir,
          loader: 'ts',
          contents: `
            export function createSnapshotStore(initial, options) {
              const key = options?.persist?.name
              let value = initial
              if (key) {
                try {
                  const saved = localStorage.getItem(key)
                  if (saved !== null) value = JSON.parse(saved)
                } catch {}
              }
              const listeners = new Set()
              return {
                getSnapshot: () => value,
                set(next) {
                  if (Object.is(value, next)) return
                  value = next
                  if (key) {
                    try { localStorage.setItem(key, JSON.stringify(next)) } catch {}
                  }
                  for (const listener of [...listeners]) listener()
                },
                subscribe(listener) {
                  listeners.add(listener)
                  return () => { listeners.delete(listener) }
                },
              }
            }
            export function shallowEqual(left, right) {
              if (Object.is(left, right)) return true
              if (!left || !right) return false
              const lk = Object.keys(left)
              const rk = Object.keys(right)
              return lk.length === rk.length && lk.every(k => Object.hasOwn(right, k) && Object.is(left[k], right[k]))
            }
          `,
        }))
        builder.onResolve({ filter: /^\.\/(HandoffModal|TranscriptActivity|engine-catalog|chat-api|forge-changes-data|workspace-entry-menu|sidebar-history)\.(?:tsx|mts)$/ }, ({ path }) => ({
          path,
          namespace: 'fixture-local',
        }))
        builder.onLoad({ filter: /HandoffModal\.tsx$/, namespace: 'fixture-local' }, () => ({
          resolveDir,
          loader: 'tsx',
          contents: `export const HandoffOriginBadge = () => null`,
        }))
        builder.onLoad({ filter: /TranscriptActivity\.tsx$/, namespace: 'fixture-local' }, () => ({
          resolveDir,
          loader: 'tsx',
          contents: `
            export const CommandDetails = () => null
            export const describeTool = () => ({ execution: undefined, locations: [], title: undefined, command: undefined, detailedCommand: false, summary: undefined })
          `,
        }))
        builder.onLoad({ filter: /engine-catalog\.mts$/, namespace: 'fixture-local' }, () => ({
          resolveDir,
          loader: 'ts',
          contents: `export const engineLabel = (_engines, id) => id; export const accountChoiceLabel = (item, fallback) => item?.label || fallback`,
        }))
        builder.onLoad({ filter: /chat-api\.mts$/, namespace: 'fixture-local' }, () => ({
          resolveDir,
          loader: 'ts',
          contents: `
            export const getGitBranches = async () => ({ isGit: false })
            export const postChatSend = async () => ({ ok: true })
          `,
        }))
        builder.onLoad({ filter: /forge-changes-data\.mts$/, namespace: 'fixture-local' }, () => ({
          resolveDir,
          loader: 'ts',
          contents: `export const readForgeDiff = async () => ({ base: null, omitted: 0, files: [] })`,
        }))
        builder.onLoad({ filter: /workspace-entry-menu\.mts$/, namespace: 'fixture-local' }, () => ({
          resolveDir,
          loader: 'ts',
          contents: `export const workspaceEntryTarget = 'direct-chat.workspace-entry'`,
        }))
        builder.onLoad({ filter: /sidebar-history\.mts$/, namespace: 'fixture-local' }, () => ({
          resolveDir,
          loader: 'ts',
          contents: `export const sameCwd = (a, b) => a === b`,
        }))
      },
    }],
  })

  const jsFile = result.outputFiles.find(file => file.path.endsWith('.js'))
  const cssFile = result.outputFiles.find(file => file.path.endsWith('.css'))
  assert.ok(jsFile && cssFile, 'Expected both JS and CSS bundle outputs')

  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } })
  page.setDefaultTimeout(5000)
  const pageErrors: string[] = []
  page.on('pageerror', err => pageErrors.push(String(err)))
  page.on('console', msg => { if (msg.type() === 'error') pageErrors.push(msg.text()) })

  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    html, body, main { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; }
    body {
      --dsw-alias-bg-base: #fff;
      --dsw-alias-bg-layer-1: #f8f9fa;
      --dsw-alias-border-l3: #d9dde3;
      --dsw-alias-border-l4: #c6ccd4;
      --dsw-alias-label-primary: #111;
      --dsw-alias-label-secondary: #555;
      --dsw-alias-label-tertiary: #777;
      --dsw-alias-scrollbar-bg-l1: rgba(0, 0, 0, 0.25);
      --dsw-alias-scrollbar-hover-l1: rgba(0, 0, 0, 0.45);
      --dsw-alias-scrollbar-bg-l2: rgba(0, 0, 0, 0.25);
      --dsw-alias-scrollbar-hover-l2: rgba(0, 0, 0, 0.45);
      --dsw-radius-lg: 12px;
      --dsw-elevation-panel: 0 4px 16px rgba(0, 0, 0, 0.12);
      --dsw-elevation-prominent: 0 8px 24px rgba(0, 0, 0, 0.18);
    }
    ${cssFile.text}
  </style></head><body><main></main></body></html>`

  await page.route('**/*', route => {
    if (new URL(route.request().url()).pathname === '/') {
      return route.fulfill({ contentType: 'text/html', body: html })
    }
    return route.abort()
  })
  await page.addInitScript(() => { localStorage.setItem('dsh.sessionPanel.pinned', 'false') })
  await page.goto('http://fixture.test/')
  await page.addScriptTag({ content: jsFile.text })

  const measure = () => page.evaluate(() => {
    const scrollBody = document.querySelector<HTMLElement>('.dchat-scroll-body')!
    const transcript = document.querySelector<HTMLElement>('.dchat-transcript')!
    const content = document.querySelector<HTMLElement>('.dchat-transcript-content')!
    const composer = document.querySelector<HTMLElement>('.dchat-composer')!
    const toBottom = document.querySelector<HTMLElement>('.dchat-to-bottom')!
    const panel = document.querySelector<HTMLElement>('[data-session-panel]')
    const railFrame = document.querySelector<HTMLElement>('.dchat-transcript-chrome nav')
    const scrollBodyRect = scrollBody.getBoundingClientRect()
    const transcriptRect = transcript.getBoundingClientRect()
    const contentRect = content.getBoundingClientRect()
    const composerRect = composer.getBoundingClientRect()
    const toBottomRect = toBottom.getBoundingClientRect()
    const panelRect = panel?.getBoundingClientRect() ?? null
    return {
      scrollBodyPaddingEnd: Number.parseFloat(getComputedStyle(scrollBody).paddingInlineEnd) || 0,
      transcriptPaddingEnd: Number.parseFloat(getComputedStyle(transcript).paddingInlineEnd) || 0,
      scrollbarGutter: transcript.offsetWidth - transcript.clientWidth,
      scrollBodyRight: scrollBodyRect.right,
      transcriptRight: transcriptRect.right,
      contentLeft: contentRect.left,
      contentRight: contentRect.right,
      composerLeft: composerRect.left,
      composerRight: composerRect.right,
      toBottomRight: toBottomRect.right,
      panelMode: panel?.getAttribute('data-session-panel') ?? null,
      panelLeft: panelRect?.left ?? null,
      panelRight: panelRect?.right ?? null,
      railFrameDisplay: railFrame ? getComputedStyle(railFrame).display : null,
    }
  })

  const waitForSettledFrames = () => page.evaluate(
    () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  )

  try {
    await page.locator('.dchat-scroll-body').waitFor({ timeout: 2000 })
  } catch (err) {
    assert.deepEqual(pageErrors, [], `fixture runtime errors before mount: ${pageErrors.join('\n')}`)
    throw err
  }
  await page.waitForFunction(() => {
    const scroller = document.querySelector<HTMLElement>('.dchat-scroll-body')
    return Boolean(scroller && scroller.style.getPropertyValue('--dchat-scrollbar-gutter'))
  })
  await waitForSettledFrames()
  assert.deepEqual(pageErrors, [])
  const before = await measure()
  assert.equal(before.panelMode, null)
  assert.equal(before.scrollBodyPaddingEnd, 0)
  assert.equal(before.transcriptPaddingEnd, 0)
  assert.ok(before.scrollbarGutter > 0, `expected non-zero scrollbar gutter, got ${before.scrollbarGutter}`)
  assert.ok(Math.abs(before.transcriptRight - before.scrollBodyRight) <= 0.5)

  // 1. Desktop docked (1100x800)
  await page.locator('header [data-session-panel-toggle]').click()
  await page.locator('[data-session-panel="docked"]').waitFor()
  await page.waitForFunction(() => {
    const panel = document.querySelector('[data-session-panel="docked"]')
    return panel && !panel.hasAttribute('data-session-panel-motion')
  })
  await waitForSettledFrames()
  const docked = await measure()
  assert.equal(docked.panelMode, 'docked')
  assert.equal(docked.scrollBodyPaddingEnd, 0)
  assert.ok(Math.abs(docked.transcriptRight - before.transcriptRight) <= 0.5,
    `transcript right edge moved: before=${before.transcriptRight} after=${docked.transcriptRight}`)
  assert.ok(docked.transcriptPaddingEnd > 200,
    `expected transcript paddingInlineEnd > 200 when docked at 1100px, got ${docked.transcriptPaddingEnd}`)
  assert.ok(docked.panelLeft !== null && docked.panelRight !== null)
  assert.ok(docked.panelLeft - docked.contentRight >= 38,
    `expected content to clear panel by >=38px, got ${docked.panelLeft - docked.contentRight}`)
  const scrollbarLeft = docked.transcriptRight - docked.scrollbarGutter
  assert.ok(scrollbarLeft - docked.panelRight >= 7,
    `expected docked panel right edge to clear scrollbar by >=7px, got ${scrollbarLeft - docked.panelRight}`)
  const contentCenter = (docked.contentLeft + docked.contentRight) / 2
  const composerCenter = (docked.composerLeft + docked.composerRight) / 2
  assert.ok(Math.abs(composerCenter - contentCenter) <= 1.5,
    `expected composer center (${composerCenter}) to align with transcript content center (${contentCenter})`)
  assert.ok(docked.panelLeft - docked.composerRight >= 22,
    `expected composer card to clear docked panel, got ${docked.panelLeft - docked.composerRight}`)
  assert.ok(Math.abs(docked.toBottomRight - docked.contentRight) <= 2,
    `expected to-bottom right (${docked.toBottomRight}) to align with transcript content right (${docked.contentRight})`)
  assert.ok(docked.toBottomRight <= docked.panelLeft - 35,
    `expected to-bottom button to stay left of docked panel (${docked.toBottomRight} vs ${docked.panelLeft})`)
  assert.equal(docked.railFrameDisplay, 'none', 'expected TurnNavigator frame hidden when left gutter < 74px')

  // 2. Overlay width (960x800)
  await page.setViewportSize({ width: 960, height: 800 })
  await page.locator('[data-session-panel]').waitFor({ state: 'detached' })
  await page.locator('header [data-session-panel-toggle]').click()
  await page.locator('[data-session-panel="overlay"]').waitFor()
  await page.waitForFunction(() => {
    const panel = document.querySelector('[data-session-panel="overlay"]')
    return panel && !panel.hasAttribute('data-session-panel-motion')
  })
  await waitForSettledFrames()
  const overlay = await measure()
  assert.equal(overlay.panelMode, 'overlay')
  assert.equal(overlay.transcriptPaddingEnd, 0)
  assert.ok(Math.abs(overlay.transcriptRight - overlay.scrollBodyRight) <= 0.5)
  assert.ok(overlay.panelRight !== null)
  assert.ok((overlay.transcriptRight - overlay.scrollbarGutter) - overlay.panelRight >= 7,
    `expected overlay panel to clear scrollbar by >=7px, got ${(overlay.transcriptRight - overlay.scrollbarGutter) - overlay.panelRight}`)

  // 3. Wide docked (1700x800)
  await page.setViewportSize({ width: 1700, height: 800 })
  await page.locator('[data-session-panel="docked"]').waitFor()
  await page.waitForFunction(() => {
    const panel = document.querySelector('[data-session-panel="docked"]')
    return panel && !panel.hasAttribute('data-session-panel-motion')
  })
  await waitForSettledFrames()
  const wide = await measure()
  assert.equal(wide.panelMode, 'docked')
  assert.equal(wide.transcriptPaddingEnd, 0)
  assert.ok(Math.abs(wide.transcriptRight - wide.scrollBodyRight) <= 0.5)
  assert.ok(wide.panelLeft !== null && wide.panelRight !== null)
  assert.ok(wide.panelLeft - wide.contentRight >= 38,
    `expected wide content to clear panel by >=38px, got ${wide.panelLeft - wide.contentRight}`)
  assert.ok((wide.transcriptRight - wide.scrollbarGutter) - wide.panelRight >= 7,
    `expected wide panel to clear scrollbar by >=7px, got ${(wide.transcriptRight - wide.scrollbarGutter) - wide.panelRight}`)
  assert.notEqual(wide.railFrameDisplay, 'none', 'expected TurnNavigator frame visible on wide viewport')

  // 4. Switching sessions at 1100x800 rebinds the dock probe and keeps toggle enabled
  await page.setViewportSize({ width: 1100, height: 800 })
  await waitForSettledFrames()
  const beforeSwitch = await measure()
  await page.locator('[data-test-switch-session]').click()
  await page.locator('[data-session-panel="docked"]').getByText('agy-project', { exact: true }).waitFor()
  await waitForSettledFrames()
  const toggleAfterSwitch = page.locator('header [data-session-panel-toggle]')
  assert.notEqual(await toggleAfterSwitch.getAttribute('aria-disabled'), 'true',
    'expected toggle to stay enabled after switching session')
  const tooltipLabel = await page.locator('header [data-tooltip-label]').getAttribute('data-tooltip-label')
  assert.notEqual(tooltipLabel, '切换到「对话」视图后可显示会话面板',
    `unexpected unavailable tooltip after switching session: ${tooltipLabel}`)
  await toggleAfterSwitch.click()
  await page.locator('[data-session-panel]').waitFor({ state: 'detached' })
  await toggleAfterSwitch.click()
  await page.locator('[data-session-panel="docked"]').waitFor()
  await page.waitForFunction(() => {
    const panel = document.querySelector('[data-session-panel="docked"]')
    return panel && !panel.hasAttribute('data-session-panel-motion')
  })
  await waitForSettledFrames()
  const afterSwitch = await measure()
  assert.equal(afterSwitch.panelMode, 'docked')
  assert.ok(Math.abs(afterSwitch.transcriptRight - beforeSwitch.transcriptRight) <= 0.5,
    `transcript right edge moved after switching session: before=${beforeSwitch.transcriptRight} after=${afterSwitch.transcriptRight}`)
  assert.deepEqual(pageErrors, [])
})

test('Quick Ask stops auto-scrolling when user scrolls up during streaming and resumes at bottom or on new turn', async t => {
  const resolveDir = fileURLToPath(new URL('.', import.meta.url))
  const result = await build({
    stdin: {
      resolveDir,
      loader: 'tsx',
      contents: `
        import { useEffect } from 'react'
        import { createRoot } from 'react-dom/client'
        import sessionPanelStyles from './session-panel.css'
        import { useSideQuestion } from './session-dialogs.tsx'
        import { resetSideQuestionsForTests } from './side-question-store.mts'
        import { zh } from './copy.mts'

        const t = (key, params) => String(zh[key] ?? key).replace(/\\{(\\w+)\\}/g, (_, k) => String(params?.[k] ?? ''))
        function Fixture() {
          const side = useSideQuestion('s1', t)
          useEffect(() => {
            side.open()
            void side.ask('Explain scrolling')
            window.__askNext = question => { void side.ask(question) }
          }, [])
          return <div style={{ padding: 16 }}>{side.card}</div>
        }

        const style = document.createElement('style')
        style.textContent = sessionPanelStyles
        document.head.appendChild(style)
        resetSideQuestionsForTests()
        createRoot(document.querySelector('main')).render(<Fixture />)
      `,
    },
    bundle: true,
    outfile: 'side-fixture.js',
    write: false,
    jsx: 'automatic',
    loader: { '.css': 'text' },
    plugins: [{
      name: 'side-fixture-deps',
      setup(builder) {
        builder.onResolve({ filter: /^@deepseek-ai\/dsh-client-ui-primitives$/ }, () => ({
          path: 'primitives',
          namespace: 'side-fixture',
        }))
        builder.onLoad({ filter: /^primitives$/, namespace: 'side-fixture' }, () => ({
          resolveDir,
          loader: 'tsx',
          contents: `
            const Icon = () => null
            export const Button = ({ variant, size, ...props }) => <button type="button" {...props} />
            export const MarkdownText = ({ text }) => <div style={{ whiteSpace: 'pre-wrap', lineHeight: '24px' }}>{text}</div>
            export const Modal = ({ children }) => <aside>{children}</aside>
            export const StateDot = () => null
            export const IconCheckOutlineRegular = Icon
            export const IconChevronDownOutlineRegular = Icon
            export const IconChevronUpOutlineRegular = Icon
            export const IconCloseOutlineRegular = Icon
            export const IconCopyOutlineRegular = Icon
            export const IconPlusOutlineRegular = Icon
            export const IconRefreshOutlineRegular = Icon
            export const IconSendOutlineRegular = Icon
            export const IconStopFillRegular = Icon
          `,
        }))
        builder.onResolve({ filter: /^\.\/chat-api\.mts$/ }, () => ({
          path: 'chat-api',
          namespace: 'side-fixture',
        }))
        builder.onLoad({ filter: /^chat-api$/, namespace: 'side-fixture' }, () => ({
          resolveDir,
          loader: 'ts',
          contents: `
            export function askSideQuestion(_id, _question, signal, onDelta) {
              return new Promise((resolve, reject) => {
                let text = ''
                signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
                window.__emitBtw = chunk => { text += chunk; onDelta?.(chunk) }
                window.__finishBtw = () => resolve({ text })
              })
            }
            export const addSessionMcpToConfig = async () => {}
            export const reconnectSession = async () => {}
            export const sessionAction = async () => ({})
            export const sessionMcp = async () => ({ status: 'unavailable', text: '' })
          `,
        }))
        builder.onResolve({ filter: /^\.\/IsolatedMcpPanel\.tsx$/ }, () => ({
          path: 'isolated-mcp',
          namespace: 'side-fixture',
        }))
        builder.onLoad({ filter: /^isolated-mcp$/, namespace: 'side-fixture' }, () => ({
          resolveDir,
          loader: 'tsx',
          contents: `export const IsolatedMcpPanel = () => null`,
        }))
        builder.onResolve({ filter: /^\.\/session-config-settings\.mts$/ }, () => ({
          path: 'config-settings',
          namespace: 'side-fixture',
        }))
        builder.onLoad({ filter: /^config-settings$/, namespace: 'side-fixture' }, () => ({
          resolveDir,
          loader: 'ts',
          contents: `
            export const configError = () => ({ key: '' })
            export const requestConfigs = async () => ({})
          `,
        }))
      },
    }],
  })

  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 800, height: 800 } })
  page.setDefaultTimeout(5000)
  const pageErrors: string[] = []
  page.on('pageerror', err => pageErrors.push(String(err)))
  await page.route('**/*', route => {
    if (new URL(route.request().url()).pathname === '/') {
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><main></main></body></html>' })
    }
    return route.abort()
  })
  await page.goto('http://fixture.test/')
  await page.addScriptTag({ content: result.outputFiles[0].text })
  await page.locator('.dchat-side-turns').waitFor()

  const waitFrames = () => page.evaluate(
    () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  )
  const chunk = (prefix: string, count: number) =>
    Array.from({ length: count }, (_, i) => `${prefix} line ${i + 1}`).join('\n') + '\n'
  const readScroll = () => page.evaluate(() => {
    const el = document.querySelector<HTMLElement>('.dchat-side-turns')!
    return { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight }
  })

  // 1. Initially follows streaming output to the bottom.
  await page.evaluate(text => (window as unknown as { __emitBtw(t: string): void }).__emitBtw(text), chunk('a', 30))
  await waitFrames()
  const initial = await readScroll()
  assert.ok(initial.scrollHeight > initial.clientHeight, 'expected overflow while streaming')
  assert.ok(initial.scrollHeight - initial.clientHeight - initial.scrollTop <= 2,
    `expected initial streaming to follow bottom: ${JSON.stringify(initial)}`)

  // 2. Scroll upward; new streaming chunks must NOT pull scrollTop back down.
  await page.evaluate(() => {
    document.querySelector<HTMLElement>('.dchat-side-turns')!.scrollTop = 40
  })
  await waitFrames()
  await page.evaluate(text => (window as unknown as { __emitBtw(t: string): void }).__emitBtw(text), chunk('b', 20))
  await waitFrames()
  const detached = await readScroll()
  assert.ok(detached.scrollHeight > initial.scrollHeight, 'expected new chunk to grow scrollHeight')
  assert.ok(Math.abs(detached.scrollTop - 40) <= 1,
    `expected scrollTop to remain at 40 while reading upward, got ${detached.scrollTop}`)

  // 3. Scroll back to bottom; streaming resumes following bottom.
  await page.evaluate(() => {
    const el = document.querySelector<HTMLElement>('.dchat-side-turns')!
    el.scrollTop = el.scrollHeight
  })
  await waitFrames()
  await page.evaluate(text => (window as unknown as { __emitBtw(t: string): void }).__emitBtw(text), chunk('c', 15))
  await waitFrames()
  const resumed = await readScroll()
  assert.ok(resumed.scrollHeight - resumed.clientHeight - resumed.scrollTop <= 2,
    `expected streaming to resume following bottom: ${JSON.stringify(resumed)}`)

  // 4. Detach again, finish turn, ask a new question -> resets follow mode to bottom.
  await page.evaluate(() => {
    document.querySelector<HTMLElement>('.dchat-side-turns')!.scrollTop = 40
  })
  await waitFrames()
  await page.evaluate(() => (window as unknown as { __finishBtw(): void }).__finishBtw())
  await waitFrames()
  await page.evaluate(() => (window as unknown as { __askNext(q: string): void }).__askNext('Follow-up question'))
  await waitFrames()
  await page.evaluate(text => (window as unknown as { __emitBtw(t: string): void }).__emitBtw(text), chunk('d', 10))
  await waitFrames()
  const nextTurn = await readScroll()
  assert.ok(nextTurn.scrollHeight - nextTurn.clientHeight - nextTurn.scrollTop <= 2,
    `expected new turn to reset follow mode to bottom: ${JSON.stringify(nextTurn)}`)
  assert.deepEqual(pageErrors, [])
})

test('DirectSessionPanel renders actionable directory, branch/worktree, local changes, config, peers, and slim job drawer', async t => {
  const resolveDir = fileURLToPath(new URL('.', import.meta.url))
  const result = await build({
    stdin: {
      resolveDir,
      loader: 'tsx',
      contents: `
        import { useEffect, useMemo } from 'react'
        import { createRoot } from 'react-dom/client'
        import sessionPanelStyles from './session-panel.css'
        import { DirectSessionPanel } from './SessionPanel.tsx'
        import { createDirectSessionPanelController } from './direct-session-panel.mts'
        import { zh } from './copy.mts'

        const t = (key, params) => String(zh[key] ?? key).replace(/\\{(\\w+)\\}/g, (_, k) => String(params?.[k] ?? ''))
        const events = window.__panelEvents = {
          browseFiles: 0,
          openChanges: 0,
          openConfig: 0,
          selectedConfigs: [],
          editedWorkspaces: [],
          checkedFolders: [],
          returnedPeers: [],
          openedDirect: [],
          openedNative: [],
          contextTargets: [],
        }

        function Fixture() {
          const controller = useMemo(() => createDirectSessionPanelController(), [])
          const runtimeSummary = useMemo(() => ({
            id: 's1',
            ready: true,
            busy: false,
            pending: null,
            nativeConflict: false,
            stop: null,
            tools: [{
              toolCallId: 'job-1',
              kind: 'execute',
              status: 'completed',
              title: 'Run build',
              execution: { command: 'npm run build', output: 'build ok', exitCode: 0, background: true },
            }],
          }), [])
          useEffect(() => {
            controller.syncSessionData('s1', {
              agents: [],
              runtimeSummary,
              openChild: () => {},
              describeTool: tool => ({
                execution: tool.execution,
                locations: [],
                title: tool.title,
                command: tool.execution?.command,
                detailedCommand: true,
                summary: undefined,
              }),
              t,
            })
            return () => controller.dispose()
          }, [controller, runtimeSummary])

          const metadata = {
            id: 's1',
            engine: 'codex',
            title: 'Console session',
            cwd: '/home/dev/work/app',
            configId: 'default',
            sessionConfig: {
              selectedId: 'default',
              choices: [
                { id: 'cfg-1', name: 'Fast Review', selectable: true },
                { id: 'cfg-2', name: 'Offline MCP', selectable: false, unavailable: true, missingMcpServers: ['gitea'] },
              ],
              hasAnyConfigs: true,
              disabled: false,
              change: id => { events.selectedConfigs.push(id) },
              manage: () => { events.openConfig++ },
            },
            peers: [
              { id: 'p1', targetId: 'direct-2', title: 'Direct peer', engine: 'claude', cwd: '/home/dev/work/app', state: 'running', canReturn: false, autoReturn: true, canToggleAutoReturn: true, lastSentAt: 1 },
              { id: 'p2', targetId: 'native:nat-9', title: 'Native peer', engine: 'native', cwd: '/home/dev/work/app', state: 'done', canReturn: true, lastSentAt: 2 },
              { id: 'p3', targetId: 'direct-3', title: 'Waiting peer', engine: 'codex', cwd: '/home/dev/work/app', state: 'done', canReturn: true, autoReturn: true, lastSentAt: 3 },
              { id: 'p4', targetId: 'direct-4', title: 'Failed auto peer', engine: 'agy', cwd: '/home/dev/work/app', state: 'done', canReturn: true, autoReturnError: 'handoff_target_conflict', lastSentAt: 4 },
              { id: 'p5', targetId: 'direct-5', title: 'Done auto peer', engine: 'claude', cwd: '/home/dev/work/app', state: 'idle', canReturn: false, autoReturned: true, lastSentAt: 5 },
              { id: 'p6', targetId: 'direct-6', title: 'Interrupted peer', engine: 'claude', cwd: '/home/dev/work/app', state: 'interrupted', canReturn: false, autoReturn: true, lastSentAt: 6 },
            ],
            openConfig: () => { events.openConfig++ },
          }
          const workspaceSnapshot = useMemo(() => ({
            items: [{
              workspaceId: 'ws-1',
              title: 'My Workspace',
              path: '/home/dev/work/app',
              defaultEnvironmentId: 'env-1',
              sessionIds: ['s1'],
            }],
          }), [])
          const useWorkspaces = useMemo(() => select => select(workspaceSnapshot), [workspaceSnapshot])
          const environmentsSource = useMemo(() => {
            const list = [{
              environmentId: 'env-1',
              resources: [
                { kind: 'dir', path: '/home/dev/work/app' },
                { kind: 'dir', path: '/home/dev/work/missing' },
              ],
            }]
            return { subscribe: () => () => {}, getSnapshot: () => list }
          }, [])
          const unavailableDirectoriesSource = useMemo(() => {
            const missing = new Set(['/home/dev/work/missing'])
            return { subscribe: () => () => {}, getSnapshot: () => missing }
          }, [])
          const checkFolders = useMemo(() => resources => { events.checkedFolders.push(resources.map(item => item.path)) }, [])
          const editWorkspace = useMemo(() => workspaceId => { events.editedWorkspaces.push(workspaceId) }, [])
          const diffController = {
            browseFiles: () => { events.browseFiles++ },
            openChanges: () => { events.openChanges++ },
          }
          const renderFactorySlot = (name, props) => {
            if (name !== 'contextMenu.button') return null
            events.contextTargets.push(props.target.value.absolutePath)
            return <button type="button" data-menu-btn={props.label} aria-label={props.label}>...</button>
          }

          return (
            <div data-conversation-content="" data-conversation-variant="main" style={{ position: 'relative', width: 900, height: 800 }}>
              <div data-chat-aside="" style={{ position: 'relative', width: '100%', '--dsh-chat-aside-gutter': '400px' }}>
                <DirectSessionPanel
                  sessionId="s1"
                  controller={controller}
                  metadata={metadata}
                  runtimeSummary={runtimeSummary}
                  engines={[{ id: 'codex', label: 'Codex' }, { id: 'claude', label: 'Claude' }]}
                  openChild={() => {}}
                  openDirect={id => events.openedDirect.push(id)}
                  openNative={id => events.openedNative.push(id)}
                  hostHome="/home/dev"
                  useWorkspaces={useWorkspaces}
                  useWorkspaceAccess={() => true}
                  useRemoteAccess={() => true}
                  environmentsSource={environmentsSource}
                  unavailableDirectoriesSource={unavailableDirectoriesSource}
                  checkFolders={checkFolders}
                  editWorkspace={editWorkspace}
                  renderFactorySlot={renderFactorySlot}
                  diffController={diffController}
                  t={t}
                />
              </div>
            </div>
          )
        }

        const style = document.createElement('style')
        style.textContent = sessionPanelStyles
        document.head.appendChild(style)
        createRoot(document.querySelector('main')).render(<Fixture />)
      `,
    },
    bundle: true,
    outfile: 'console-fixture.js',
    write: false,
    jsx: 'automatic',
    loader: { '.css': 'text', '.module.css': 'local-css' },
    plugins: [{
      name: 'console-fixture-deps',
      setup(builder) {
        builder.onResolve({ filter: /^@deepseek-ai\/dsh-util-workspace-path$/ }, () => ({
          path: native.resolve('@deepseek-ai/dsh-util-workspace-path/src/index.ts'),
        }))
        builder.onResolve({ filter: /^@deepseek-ai\/dsh-api-workspace-controller\/default-workspace$/ }, () => ({
          path: native.resolve('@deepseek-ai/dsh-api-workspace-controller/src/default-workspace.ts'),
        }))
        builder.onResolve({ filter: /^@deepseek-ai\/dsh-(?:client-ui-(?:chat|conversation|session-panel|theme))\/src\// }, ({ path }) => ({
          path: native.resolve(path),
        }))
        builder.onLoad({ filter: /SessionPanel\.tsx$/ }, async ({ path }) => {
          if (!path.includes('dsh-client-ui-session-panel')) return
          const source = await readFile(path, 'utf8')
          return {
            contents: replaceExact(source,
              "import { ENVIRONMENT_SECTION_ID } from './sections.ts'",
              "const ENVIRONMENT_SECTION_ID = 'environment'",
              'Avoid bundling ui-slots through SessionPanel sections.ts'),
            loader: 'tsx',
          }
        })
        builder.onResolve({ filter: /^@deepseek-ai\/dsh-client-ui-primitives(?:\/client)?$/ }, () => ({
          path: 'primitives',
          namespace: 'console-fixture',
        }))
        builder.onLoad({ filter: /^primitives$/, namespace: 'console-fixture' }, () => ({
          resolveDir,
          loader: 'tsx',
          contents: `
            import { createPortal } from 'react-dom'
            const Icon = () => null
            export const Button = ({ variant, size, ...props }) => <button type="button" {...props} />
            export const Tag = ({ tone, children, ...props }) => <span data-tag={tone} {...props}>{children}</span>
            export const Menu = ({ open, items = [], footer = [], selectedId, onSelect, anchor, portal }) => {
              const list = open ? (
                <div role="menu">
                  {[...items, ...footer].map(entry => {
                    if ('type' in entry) {
                      return entry.type === 'label'
                        ? <div key={entry.id} data-menu-label="">{entry.text}</div>
                        : <hr key={entry.id} />
                    }
                    return (
                      <button
                        key={entry.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={entry.id === selectedId}
                        disabled={entry.disabled}
                        onClick={() => onSelect?.(entry.id)}
                      >
                        {entry.label}
                      </button>
                    )
                  })}
                </div>
              ) : null
              return <>{anchor}{portal && list ? createPortal(list, document.body) : list}</>
            }
            export const Tooltip = ({ label, children }) => <span data-tooltip-label={label}>{children}</span>
            export const HoverCard = ({ anchor, children }) => <>{anchor ?? children}</>
            export const HoverCardGroup = ({ children }) => <>{children}</>
            export const StateDot = ({ state }) => <span data-dot={state} />
            export const MarqueeText = ({ children, ...props }) => <span {...props}>{children}</span>
            export const useHoverMarquee = () => ({})
            export const TerminalBlock = ({ command, output }) => <div data-terminal-block=""><code>{command}</code><pre>{output}</pre></div>
            export const IconCheckOutlineRegular = Icon
            export const IconChevronDownOutlineRegular = Icon
            export const IconChevronRightOutlineRegular = Icon
            export const IconChevronUpOutlineRegular = Icon
            export const IconClockOutlineRegular = Icon
            export const IconCopyOutlineRegular = Icon
            export const IconCordisPluginOutlineRegular = Icon
            export const IconCubeOutlineRegular = Icon
            export const IconDatabaseOutlineRegular = Icon
            export const IconDragHandleOutlineRegular = Icon
            export const IconEditOutlineRegular = Icon
            export const IconFilesDiffOutlineRegular = Icon
            export const IconFlatListOutlineRegular = Icon
            export const IconFolderCloseRegular = Icon
            export const IconFolderOpenOutlineRegular = Icon
            export const IconGitBranchOutlineRegular = Icon
            export const IconInfoOutlineRegular = Icon
            export const IconLinkOutlineRegular = Icon
            export const IconPlusOutlineRegular = Icon
            export const IconRightUpOutlineRegular = Icon
            export const IconSettingsOutlineRegular = Icon
            export const IconSlidersTwoOutlineRegular = Icon
            export const IconStopFillRegular = Icon
            export const IconTerminalOutlineRegular = Icon
            export const IconTrashOutlineRegular = Icon
            export const IconUsersOutlineRegular = Icon
            export const IconWarningTriangleOutlineRegular = Icon
            export const isBehindModal = () => false
            export const observeComposition = () => ({ guards: () => false, dispose: () => {} })
            export const useRowDragPreview = () => ({ start() {}, clear: () => true })
            export const relativeTime = () => ''
            export const writeClipboard = async () => true
          `,
        }))
        builder.onResolve({ filter: /^@deepseek-ai\/dsh-client-store$/ }, () => ({
          path: 'store',
          namespace: 'console-fixture',
        }))
        builder.onLoad({ filter: /^store$/, namespace: 'console-fixture' }, () => ({
          resolveDir,
          loader: 'ts',
          contents: `
            export function createSnapshotStore(initial) {
              let value = initial
              const listeners = new Set()
              return {
                getSnapshot: () => value,
                set(next) {
                  if (Object.is(value, next)) return
                  value = next
                  for (const listener of [...listeners]) listener()
                },
                subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
              }
            }
            export function shallowEqual(left, right) {
              if (Object.is(left, right)) return true
              if (!left || !right) return false
              const lk = Object.keys(left)
              const rk = Object.keys(right)
              return lk.length === rk.length && lk.every(k => Object.hasOwn(right, k) && Object.is(left[k], right[k]))
            }
          `,
        }))
        builder.onResolve({ filter: /^\.\/(HandoffModal|TranscriptActivity|engine-catalog|chat-api|forge-changes-data|workspace-entry-menu|sidebar-history)\.(?:tsx|mts)$/ }, ({ path }) => ({
          path,
          namespace: 'console-local',
        }))
        builder.onLoad({ filter: /HandoffModal\.tsx$/, namespace: 'console-local' }, () => ({
          resolveDir, loader: 'tsx', contents: `export const HandoffOriginBadge = () => null`,
        }))
        builder.onLoad({ filter: /TranscriptActivity\.tsx$/, namespace: 'console-local' }, () => ({
          resolveDir, loader: 'tsx', contents: `export const CommandDetails = () => null; export const describeTool = tool => ({ execution: tool.execution, locations: [], title: tool.title, command: tool.execution?.command, detailedCommand: true, summary: undefined })`,
        }))
        builder.onLoad({ filter: /engine-catalog\.mts$/, namespace: 'console-local' }, () => ({
          resolveDir, loader: 'ts', contents: `export const engineLabel = (_engines, id) => id; export const accountChoiceLabel = (item, fallback) => item?.label || fallback`,
        }))
        builder.onLoad({ filter: /chat-api\.mts$/, namespace: 'console-local' }, () => ({
          resolveDir, loader: 'ts',
          contents: `
            export const getGitBranches = async () => ({ isGit: true, root: '/home/dev/work/app', current: 'feat/panel', commit: 'abc1234', branches: ['main', 'feat/panel'], isWorktree: true })
            export const postChatSend = async action => {
              window.__panelEvents.returnedPeers.push(action)
              if (action.peerId === 'p4') {
                throw Object.assign(new Error('Conflict'), { code: 'handoff_target_conflict' })
              }
              return { ok: true }
            }
          `,
        }))
        builder.onLoad({ filter: /forge-changes-data\.mts$/, namespace: 'console-local' }, () => ({
          resolveDir, loader: 'ts',
          contents: `export const readForgeDiff = async () => ({ base: null, omitted: 0, files: [{ additions: 10, deletions: 1 }, { additions: 5, deletions: 3 }] })`,
        }))
        builder.onLoad({ filter: /workspace-entry-menu\.mts$/, namespace: 'console-local' }, () => ({
          resolveDir, loader: 'ts', contents: `export const workspaceEntryTarget = 'direct-chat.workspace-entry'`,
        }))
        builder.onLoad({ filter: /sidebar-history\.mts$/, namespace: 'console-local' }, () => ({
          resolveDir, loader: 'ts', contents: `export const sameCwd = (a, b) => a === b`,
        }))
      },
    }],
  })

  const jsFile = result.outputFiles.find(file => file.path.endsWith('.js'))
  const cssFile = result.outputFiles.find(file => file.path.endsWith('.css'))
  assert.ok(jsFile && cssFile)

  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 900, height: 800 } })
  page.setDefaultTimeout(5000)
  const pageErrors: string[] = []
  page.on('pageerror', err => pageErrors.push(String(err)))
  await page.addInitScript(() => { localStorage.setItem('dsh.sessionPanel.pinned', 'true') })
  await page.route('**/*', route => {
    if (new URL(route.request().url()).pathname === '/') {
      return route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><html><head><style>body { --dsh-scrollbar-width: 5px; margin: 0; } ${cssFile.text}</style></head><body><main></main></body></html>`,
      })
    }
    return route.abort()
  })
  await page.goto('http://fixture.test/')
  await page.addScriptTag({ content: jsFile.text })

  // Workspace environment row + Edit workspace button
  const envRow = page.locator('[data-session-panel-environment]')
  try {
    await envRow.waitFor({ timeout: 3000 })
  } catch (err) {
    assert.deepEqual(pageErrors, [], `console fixture errors: ${pageErrors.join('\n')}`)
    throw err
  }
  assert.match(await envRow.innerText(), /My Workspace/)
  await envRow.getByRole('button', { name: '编辑工作区', exact: true }).click()

  // Main folder row (+1 badge, auto-expanded due to unavailable child folder)
  const projectRow = page.locator('[data-session-panel-project]')
  await projectRow.waitFor()
  assert.match(await projectRow.innerText(), /app/)
  assert.match(await projectRow.innerText(), /\+1/)
  await projectRow.getByRole('button', { name: '目录操作', exact: true }).waitFor()
  const missingRow = page.locator('[data-session-panel-folder][data-unavailable]')
  await missingRow.waitFor()
  assert.match(await missingRow.innerText(), /missing/)
  assert.match(await missingRow.innerText(), /不可用/)
  // Collapse then reopen to confirm manual toggle works after initial auto-expand.
  await projectRow.locator('button[data-row-part="body"]').click()
  assert.equal(await missingRow.count(), 0)
  await projectRow.locator('button[data-row-part="body"]').click()
  await missingRow.waitFor()

  // Git branch + Worktree row
  const branchRow = page.locator('[data-session-panel-branch]')
  await branchRow.waitFor()
  assert.match(await branchRow.innerText(), /feat\/panel/)
  assert.match(await branchRow.innerText(), /Worktree/)

  // Local changes row (+15 / −4)
  const changesRow = page.locator('[data-session-panel-changes]')
  await changesRow.waitFor()
  assert.match(await changesRow.innerText(), /2 个改动/)
  assert.match(await changesRow.innerText(), /\+15/)
  assert.match(await changesRow.innerText(), /−4/)
  await changesRow.locator('[data-row-part="body"]').click()

  // Actionable inline Config menu (default checked, quick switch, manage footer)
  const configRow = page.locator('[data-session-panel-config]')
  assert.match(await configRow.innerText(), /会话配置/)
  assert.match(await configRow.innerText(), /原生默认/)
  // Also confirm clicking directly on the trailing label coordinates hits the row button underneath.
  const trailingBox = await configRow.locator('[data-row-part="trailing"]').boundingBox()
  assert.ok(trailingBox)
  await page.mouse.click(trailingBox.x + trailingBox.width / 2, trailingBox.y + trailingBox.height / 2)
  const configMenu = page.getByRole('menu')
  await configMenu.waitFor()
  const defaultOption = configMenu.getByRole('menuitemradio', { name: '原生默认' })
  assert.equal(await defaultOption.getAttribute('aria-checked'), 'true')
  const disabledOption = configMenu.getByRole('menuitemradio', { name: /Offline MCP/ })
  assert.equal(await disabledOption.isDisabled(), true)
  await configMenu.getByRole('menuitemradio', { name: 'Fast Review' }).click()
  assert.equal(await configMenu.count(), 0)
  await configRow.locator('button[data-row-part="body"]').click()
  await configMenu.getByRole('menuitemradio', { name: '管理会话配置' }).click()

  // Actionable collaboration peer rows (auto-return badge + waiting/failed/done states + inline return + error alert)
  assert.match(await page.locator('[data-session-panel-peer="p1"]').innerText(), /自动回传/)
  assert.match(await page.locator('[data-session-panel-peer="p3"]').innerText(), /待自动回传/)
  assert.match(await page.locator('[data-session-panel-peer="p4"]').innerText(), /自动回传失败/)
  assert.match(await page.locator('[data-session-panel-peer="p5"]').innerText(), /已自动回传/)
  assert.match(await page.locator('[data-session-panel-peer="p6"]').innerText(), /已中断 · 未回传/)
  await page.locator('[data-session-panel-peer-auto-return="p1"]').click()
  await page.locator('[data-session-panel-peer="p1"] button[data-row-part="body"]').click()
  await page.locator('[data-session-panel-peer-return="p2"]').click()
  await page.locator('[data-session-panel-peer="p2"] button[data-row-part="body"]').click()
  await page.locator('[data-session-panel-peer-return="p4"]').click()
  const peerErrorAlert = page.locator('[role="alert"].dchat-panel-peer-error')
  await peerErrorAlert.waitFor()
  assert.ok((await peerErrorAlert.innerText()).trim().length > 0)

  // Expanding a background job renders the slim drawer instead of TerminalBlock
  const jobRow = page.locator('[data-session-panel-section="jobs"] button').filter({ hasText: 'npm run build' })
  await jobRow.click()
  const drawer = page.locator('[data-panel-job-drawer]')
  await drawer.waitFor()
  assert.equal(await page.locator('[data-terminal-block]').count(), 0)
  assert.match(await drawer.innerText(), /npm run build/)
  assert.match(await drawer.innerText(), /build ok/)

  const recorded = await page.evaluate(() => (window as unknown as {
    __panelEvents: {
      browseFiles: number; openChanges: number; openConfig: number; selectedConfigs: string[]
      editedWorkspaces: string[]; checkedFolders: string[][]; returnedPeers: unknown[]
      openedDirect: string[]; openedNative: string[]; contextTargets: string[]
    }
  }).__panelEvents)
  assert.deepEqual(recorded.editedWorkspaces, ['ws-1'])
  assert.ok(recorded.checkedFolders.some(list => list.includes('/home/dev/work/app') && list.includes('/home/dev/work/missing')))
  assert.deepEqual(recorded.returnedPeers, [
    { sourceSessionId: 's1', action: 'autoReturn', peerId: 'p1', enabled: false },
    { sourceSessionId: 's1', action: 'return', peerId: 'p2' },
    { sourceSessionId: 's1', action: 'return', peerId: 'p4' },
  ])
  assert.equal(recorded.browseFiles, 0)
  assert.equal(recorded.openChanges, 1)
  assert.deepEqual(recorded.selectedConfigs, ['cfg-1'])
  assert.equal(recorded.openConfig, 1)
  assert.deepEqual(recorded.openedDirect, ['direct-2'])
  assert.deepEqual(recorded.openedNative, ['nat-9'])
  assert.ok(recorded.contextTargets.includes('/home/dev/work/app'))
  assert.ok(recorded.contextTargets.includes('/home/dev/work/missing'))
  assert.deepEqual(pageErrors, [])
})

test('SessionConfigSettings pins built-in native default card, applies configs in place, and fits 390px', async t => {
  const resolveDir = fileURLToPath(new URL('.', import.meta.url))
  const result = await build({
    stdin: {
      resolveDir,
      loader: 'tsx',
      contents: `
        import { useState } from 'react'
        import { createRoot } from 'react-dom/client'
        import { SessionConfigSettings } from './SessionConfigSettings.tsx'
        import { directChatSettingsCopy } from './DirectChatSettings.tsx'
        import { zh } from './copy.mts'
        import settingsStyles from './archive-settings.css'

        const dict = { ...zh, ...directChatSettingsCopy.zh, 'archiveSettings.delete': '删除' }
        const t = (key, params) => (dict[key] ?? key).replace(/\\{(\\w+)\\}/g, (_, name) => String(params?.[name] ?? ''))
        const events = window.__cfgEvents = { changes: [], applied: 0 }

        function Fixture() {
          const [selectedId, setSelectedId] = useState('default')
          const sessionConfig = {
            selectedId,
            choices: [
              { id: 'cfg-1', name: 'Fast Review', selectable: true },
              { id: 'cfg-2', name: 'Missing MCP', selectable: false, unavailable: true, missingMcpServers: ['gitea'] },
            ],
            hasAnyConfigs: true,
            disabled: false,
            change: id => { events.changes.push(id); setSelectedId(id) },
            manage: () => {},
          }
          const engineSource = {
            getSnapshot: () => ({ status: 'ready', engines: [] }),
            refreshAfterChange: async () => {},
          }
          return (
            <div style={{ padding: 12, maxWidth: 560, boxSizing: 'border-box' }}>
              <SessionConfigSettings
                active
                sessionConfig={sessionConfig}
                onApplied={() => { events.applied++ }}
                engineSource={engineSource}
                t={t}
              />
            </div>
          )
        }

        const style = document.createElement('style')
        style.textContent = settingsStyles
        document.head.appendChild(style)
        createRoot(document.querySelector('main')).render(<Fixture />)
      `,
    },
    bundle: true,
    outfile: 'session-config-settings-fixture.js',
    write: false,
    jsx: 'automatic',
    loader: { '.css': 'text', '.png': 'dataurl' },
    plugins: [{
      name: 'config-settings-fixture-deps',
      setup(builder) {
        builder.onResolve({ filter: /^\.\/(ArchiveSettings|EngineSettings|SharedAssetsSettings)\.tsx$/ }, ({ path }) => ({
          path,
          namespace: 'config-stubs',
        }))
        builder.onLoad({ filter: /.*/, namespace: 'config-stubs' }, () => ({
          loader: 'tsx',
          contents: `
            export const ArchiveSettings = () => null
            export const EngineSettings = () => null
            export const GlobalInstructionsManager = () => null
            export const HistoryMigrationBanner = () => null
            export const SkillsManager = () => null
            export const latestAssetReport = a => a
          `,
        }))
        builder.onResolve({ filter: /^\.\/chat-api\.mts$/ }, ({ path }) => ({
          path,
          namespace: 'config-api-stub',
        }))
        builder.onLoad({ filter: /.*/, namespace: 'config-api-stub' }, () => ({
          loader: 'ts',
          contents: `
            export const readGlobalInstructionsApi = async () => null
            export const scanSharedAssetsApi = async () => null
          `,
        }))
        builder.onResolve({ filter: /^@deepseek-ai\/dsh-client-ui-primitives(?:\/client)?$/ }, () => ({
          path: 'primitives',
          namespace: 'config-fixture',
        }))
        builder.onLoad({ filter: /^primitives$/, namespace: 'config-fixture' }, () => ({
          resolveDir,
          loader: 'tsx',
          contents: `
            const Icon = () => null
            export const Button = ({ variant, size, ...props }) => <button type="button" {...props} />
            export const Checkbox = ({ label, checked, onChange, disabled, className }) => (
              <label className={className}>
                <input type="checkbox" checked={checked} disabled={disabled} onChange={e => onChange?.(e.target.checked)} />
                {label}
              </label>
            )
            export const Input = props => <input {...props} />
            export const Modal = ({ open, title, children, footer }) => open ? <div role="dialog" aria-label={title}>{children}{footer}</div> : null
            export const SegmentedTabs = () => null
            export const StateDot = () => null
            export const Tag = ({ tone, children, ...props }) => <span data-tag={tone} {...props}>{children}</span>
            export const IconCheckOutlineRegular = Icon
            export const IconChevronDownOutlineRegular = Icon
            export const IconEditOutlineRegular = Icon
            export const IconPlusOutlineRegular = Icon
            export const IconTrashOutlineRegular = Icon
          `,
        }))
      },
    }],
  })

  const jsFile = result.outputFiles.find(file => file.path.endsWith('.js'))
  assert.ok(jsFile)

  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 390, height: 800 } })
  page.setDefaultTimeout(5000)
  const pageErrors: string[] = []
  page.on('pageerror', err => pageErrors.push(String(err)))
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.pathname === '/') {
      return route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><html><head><style>body { margin: 0; }</style></head><body><main></main></body></html>`,
      })
    }
    if (url.pathname === '/api/direct-chat/session-configs') {
      return route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          skills: Array.from({ length: 10 }, (_, i) => `skill-${String(i + 1).padStart(2, '0')}`),
          mcpServers: ['gitea', 'only-claude'],
          mcpOrigins: { gitea: ['claude', 'agy', 'codex'], 'only-claude': ['claude'] },
          mcpCopySources: { 'only-claude': { agy: 'claude', codex: 'claude' } },
          configs: [
            {
              id: 'cfg-1',
              name: 'Fast Review',
              readOnly: false,
              skills: Array.from({ length: 8 }, (_, i) => `skill-${String(i + 1).padStart(2, '0')}`),
              mcpServers: ['gitea', 'only-claude'],
              mcpBindings: { gitea: 'engine', 'only-claude': 'claude' },
            },
            { id: 'cfg-2', name: 'Missing MCP', readOnly: false, skills: [], mcpServers: ['only-claude'], mcpBindings: { 'only-claude': 'claude' } },
          ],
        }),
      })
    }
    return route.abort()
  })
  await page.goto('http://fixture.test/')
  await page.addScriptTag({ content: jsFile.text })

  const defaultCard = page.locator('[data-config-card="default"]')
  await defaultCard.waitFor()
  assert.equal(await page.locator('[data-config-card]').first().getAttribute('data-config-card'), 'default')
  assert.match(await defaultCard.innerText(), /原生默认/)
  assert.match(await defaultCard.innerText(), /当前使用/)
  assert.equal(await defaultCard.getByRole('button', { name: '使用' }).count(), 0)

  const cfg1 = page.locator('[data-config-card="cfg-1"]')
  const cfg2 = page.locator('[data-config-card="cfg-2"]')
  assert.equal(await cfg1.getByRole('button', { name: '编辑', exact: true }).count(), 1)
  assert.equal(await cfg1.getByRole('button', { name: '删除', exact: true }).count(), 1)
  assert.equal(await cfg2.getByRole('button', { name: '使用', exact: true }).isDisabled(), true)
  // Healthy all-engine MCP stays silent; partial MCP shows quiet scope; cards hide +Engine install buttons.
  assert.equal(await cfg1.locator('[data-config-mcp="gitea"]').innerText(), 'gitea')
  assert.match(await cfg1.locator('[data-config-mcp="only-claude"]').innerText(), /only-claude/)
  assert.match(await cfg1.locator('[data-config-mcp="only-claude"]').innerText(), /仅 Claude/)
  assert.equal(await cfg1.getByRole('button', { name: '+AGY' }).count(), 0)
  assert.equal(await cfg1.getByRole('button', { name: '+Codex' }).count(), 0)
  // Skills row folds after 5 items and toggles cleanly.
  const skillRow = cfg1.locator('[data-config-field="skills"]')
  assert.equal(await skillRow.locator('.dchat-config-item-tag').count(), 5)
  await skillRow.getByRole('button', { name: '展开其余 3 项' }).click()
  assert.equal(await skillRow.locator('.dchat-config-item-tag').count(), 8)
  await skillRow.getByRole('button', { name: '收起' }).click()
  assert.equal(await skillRow.locator('.dchat-config-item-tag').count(), 5)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true)

  await cfg1.getByRole('button', { name: '使用', exact: true }).click()
  assert.match(await cfg1.innerText(), /当前使用/)
  await defaultCard.getByRole('button', { name: '使用', exact: true }).click()
  assert.match(await defaultCard.innerText(), /当前使用/)

  // Editor: searchable bounded skill grid + select-all + silent healthy MCP row + partial MCP install actions.
  await cfg1.getByRole('button', { name: '编辑', exact: true }).click()
  const search = page.getByRole('searchbox', { name: '搜索 Skill…' })
  await search.waitFor()
  await search.fill('09')
  const skillBox = page.locator('.dchat-config-skill-grid')
  assert.equal(await skillBox.getByRole('checkbox').count(), 1)
  assert.equal(await skillBox.getByRole('checkbox', { name: 'skill-09' }).isChecked(), false)
  await page.getByRole('group', { name: 'Skills' }).getByRole('button', { name: '全选' }).click()
  assert.equal(await skillBox.getByRole('checkbox', { name: 'skill-09' }).isChecked(), true)
  await search.fill('')
  assert.match(await page.getByRole('group', { name: 'Skills' }).locator('.dchat-config-count').innerText(), /9\/10/)
  const giteaRow = page.locator('.dchat-config-mcp-row').filter({ has: page.getByRole('checkbox', { name: 'gitea' }) })
  const onlyClaudeRow = page.locator('.dchat-config-mcp-row').filter({ has: page.getByRole('checkbox', { name: 'only-claude' }) })
  assert.doesNotMatch(await giteaRow.innerText(), /仅 /)
  assert.equal(await giteaRow.getByRole('button', { name: '+AGY' }).count(), 0)
  assert.match(await onlyClaudeRow.innerText(), /仅 Claude/)
  assert.equal(await onlyClaudeRow.getByRole('button', { name: '+AGY' }).count(), 1)
  assert.equal(await onlyClaudeRow.getByRole('button', { name: '+Codex' }).count(), 1)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true)

  const recorded = await page.evaluate(() => (window as unknown as {
    __cfgEvents: { changes: string[]; applied: number }
  }).__cfgEvents)
  assert.deepEqual(recorded, { changes: ['cfg-1', 'default'], applied: 2 })
  assert.deepEqual(pageErrors, [])
})

test('DirectSessionPanel and toggle stay docked without flicker or enter motion across session switches', async t => {
  const resolveDir = fileURLToPath(new URL('.', import.meta.url))
  const result = await build({
    stdin: {
      resolveDir,
      loader: 'tsx',
      contents: `
        import { useMemo, useState } from 'react'
        import { createRoot } from 'react-dom/client'
        import { DirectSessionPanel, DirectSessionPanelToggle } from './SessionPanel.tsx'
        import { createDirectSessionPanelController } from './direct-session-panel.mts'
        import { zh } from './copy.mts'
        import sessionPanelStyles from './session-panel.css'

        const t = (key, params) => (zh[key] ?? key).replace(/\\{(\\w+)\\}/g, (_, name) => String(params?.[name] ?? ''))
        const emptyList = []
        const emptyEnvs = { subscribe: () => () => {}, getSnapshot: () => emptyList }
        const emptyMissing = new Set()
        const emptyMissingSrc = { subscribe: () => () => {}, getSnapshot: () => emptyMissing }
        const workspaces = { items: [] }
        const useWorkspaces = select => select(workspaces)

        const records = window.__switchProbe = { vanished: 0, entered: 0, toggleDisabled: 0, samples: 0 }
        const observer = new MutationObserver(() => {
          const panel = document.querySelector('[data-session-panel]')
          if (window.__switchProbeActive) {
            records.samples++
            if (!panel || panel.getAttribute('data-session-panel') !== 'docked') records.vanished++
            if (panel?.getAttribute('data-session-panel-motion') === 'enter') records.entered++
            const toggle = document.querySelector('[data-session-panel-toggle]')
            if (toggle?.getAttribute('aria-disabled') === 'true' || toggle?.hasAttribute('disabled')) records.toggleDisabled++
          }
        })
        observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-session-panel', 'data-session-panel-motion', 'aria-disabled', 'disabled'] })

        function Fixture() {
          const [sessionId, setSessionId] = useState('s1')
          const controller = useMemo(() => createDirectSessionPanelController(), [])
          const metadata = useMemo(() => ({
            id: sessionId,
            engine: 'codex',
            title: 'Session ' + sessionId,
            cwd: '/home/dev/work/app',
          }), [sessionId])
          window.__switchTo = next => {
            window.__switchProbeActive = true
            setSessionId(next)
          }
          return (
            <div>
              <header><DirectSessionPanelToggle sessionId={sessionId} controller={controller} t={t} /></header>
              <div data-conversation-content="" data-conversation-variant="main" data-session-panel-reserve="" style={{ position: 'relative', width: 900, height: 600 }}>
                <div data-chat-aside="" style={{ position: 'relative', width: '100%', '--dsh-chat-aside-gutter': '400px' }}>
                  <DirectSessionPanel
                    key={sessionId}
                    sessionId={sessionId}
                    controller={controller}
                    metadata={metadata}
                    runtimeSummary={null}
                    engines={[{ id: 'codex', label: 'Codex' }]}
                    openChild={() => {}}
                    hostHome="/home/dev"
                    useWorkspaces={useWorkspaces}
                    useWorkspaceAccess={() => false}
                    useRemoteAccess={() => false}
                    environmentsSource={emptyEnvs}
                    unavailableDirectoriesSource={emptyMissingSrc}
                    t={t}
                  />
                </div>
              </div>
            </div>
          )
        }

        const style = document.createElement('style')
        style.textContent = sessionPanelStyles
        document.head.appendChild(style)
        createRoot(document.querySelector('main')).render(<Fixture />)
      `,
    },
    bundle: true,
    outfile: 'switch-fixture.js',
    write: false,
    jsx: 'automatic',
    loader: { '.css': 'text', '.module.css': 'local-css' },
    plugins: [{
      name: 'switch-fixture-deps',
      setup(builder) {
        builder.onResolve({ filter: /^@deepseek-ai\/dsh-util-workspace-path$/ }, () => ({
          path: native.resolve('@deepseek-ai/dsh-util-workspace-path/src/index.ts'),
        }))
        builder.onResolve({ filter: /^@deepseek-ai\/dsh-api-workspace-controller\/default-workspace$/ }, () => ({
          path: native.resolve('@deepseek-ai/dsh-api-workspace-controller/src/default-workspace.ts'),
        }))
        builder.onResolve({ filter: /^@deepseek-ai\/dsh-(?:client-ui-(?:chat|conversation|session-panel|theme))\/src\// }, ({ path }) => ({
          path: native.resolve(path),
        }))
        builder.onLoad({ filter: /SessionPanel\.tsx$/ }, async ({ path }) => {
          if (!path.includes('dsh-client-ui-session-panel')) return
          const source = await readFile(path, 'utf8')
          return {
            contents: replaceExact(source,
              "import { ENVIRONMENT_SECTION_ID } from './sections.ts'",
              "const ENVIRONMENT_SECTION_ID = 'environment'",
              'Avoid bundling ui-slots through SessionPanel sections.ts'),
            loader: 'tsx',
          }
        })
        builder.onResolve({ filter: /^@deepseek-ai\/dsh-client-ui-primitives(?:\/client)?$/ }, () => ({
          path: 'primitives',
          namespace: 'switch-fixture',
        }))
        builder.onLoad({ filter: /^primitives$/, namespace: 'switch-fixture' }, () => ({
          resolveDir,
          loader: 'tsx',
          contents: `
            const Icon = () => null
            export const Button = ({ variant, size, ...props }) => <button type="button" {...props} />
            export const Tag = ({ tone, children, ...props }) => <span {...props}>{children}</span>
            export const Menu = () => null
            export const Tooltip = ({ label, children }) => <span data-tooltip-label={label}>{children}</span>
            export const HoverCard = ({ anchor, children }) => <>{anchor ?? children}</>
            export const HoverCardGroup = ({ children }) => <>{children}</>
            export const StateDot = () => null
            export const MarqueeText = ({ children, ...props }) => <span {...props}>{children}</span>
            export const useHoverMarquee = () => ({})
            export const TerminalBlock = () => null
            export const IconCheckOutlineRegular = Icon
            export const IconChevronDownOutlineRegular = Icon
            export const IconChevronRightOutlineRegular = Icon
            export const IconChevronUpOutlineRegular = Icon
            export const IconClockOutlineRegular = Icon
            export const IconCopyOutlineRegular = Icon
            export const IconCordisPluginOutlineRegular = Icon
            export const IconCubeOutlineRegular = Icon
            export const IconDatabaseOutlineRegular = Icon
            export const IconDragHandleOutlineRegular = Icon
            export const IconFilesDiffOutlineRegular = Icon
            export const IconFlatListOutlineRegular = Icon
            export const IconFolderCloseRegular = Icon
            export const IconFolderOpenOutlineRegular = Icon
            export const IconGitBranchOutlineRegular = Icon
            export const IconInfoOutlineRegular = Icon
            export const IconLinkOutlineRegular = Icon
            export const IconPlusOutlineRegular = Icon
            export const IconRightUpOutlineRegular = Icon
            export const IconSettingsOutlineRegular = Icon
            export const IconSlidersTwoOutlineRegular = Icon
            export const IconStopFillRegular = Icon
            export const IconTerminalOutlineRegular = Icon
            export const IconUsersOutlineRegular = Icon
            export const IconWarningTriangleOutlineRegular = Icon
            export const isBehindModal = () => false
            export const observeComposition = () => ({ guards: () => false, dispose: () => {} })
            export const useRowDragPreview = () => ({ start() {}, clear: () => true })
            export const relativeTime = () => ''
            export const writeClipboard = async () => true
          `,
        }))
        builder.onResolve({ filter: /^@deepseek-ai\/dsh-client-store$/ }, () => ({
          path: 'store',
          namespace: 'switch-fixture',
        }))
        builder.onLoad({ filter: /^store$/, namespace: 'switch-fixture' }, () => ({
          resolveDir,
          loader: 'ts',
          contents: `
            export function createSnapshotStore(initial) {
              let value = initial
              const listeners = new Set()
              return {
                getSnapshot: () => value,
                set(next) {
                  if (Object.is(value, next)) return
                  value = next
                  for (const listener of [...listeners]) listener()
                },
                subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
              }
            }
            export function shallowEqual(left, right) {
              if (Object.is(left, right)) return true
              if (!left || !right) return false
              const lk = Object.keys(left)
              const rk = Object.keys(right)
              return lk.length === rk.length && lk.every(k => Object.hasOwn(right, k) && Object.is(left[k], right[k]))
            }
          `,
        }))
        builder.onResolve({ filter: /^\.\/(HandoffModal|TranscriptActivity|engine-catalog|chat-api|forge-changes-data|workspace-entry-menu|sidebar-history)\.(?:tsx|mts)$/ }, ({ path }) => ({
          path,
          namespace: 'switch-local',
        }))
        builder.onLoad({ filter: /HandoffModal\.tsx$/, namespace: 'switch-local' }, () => ({
          resolveDir, loader: 'tsx', contents: `export const HandoffOriginBadge = () => null`,
        }))
        builder.onLoad({ filter: /TranscriptActivity\.tsx$/, namespace: 'switch-local' }, () => ({
          resolveDir, loader: 'tsx', contents: `export const CommandDetails = () => null; export const describeTool = () => ({ execution: undefined, locations: [], title: undefined, command: undefined, detailedCommand: false, summary: undefined })`,
        }))
        builder.onLoad({ filter: /engine-catalog\.mts$/, namespace: 'switch-local' }, () => ({
          resolveDir, loader: 'ts', contents: `export const engineLabel = (_engines, id) => id; export const accountChoiceLabel = (item, fallback) => item?.label || fallback`,
        }))
        builder.onLoad({ filter: /chat-api\.mts$/, namespace: 'switch-local' }, () => ({
          resolveDir, loader: 'ts', contents: `export const getGitBranches = async () => ({ isGit: false }); export const postChatSend = async () => ({ ok: true })`,
        }))
        builder.onLoad({ filter: /forge-changes-data\.mts$/, namespace: 'switch-local' }, () => ({
          resolveDir, loader: 'ts', contents: `export const readForgeDiff = async () => ({ base: null, omitted: 0, files: [] })`,
        }))
        builder.onLoad({ filter: /workspace-entry-menu\.mts$/, namespace: 'switch-local' }, () => ({
          resolveDir, loader: 'ts', contents: `export const workspaceEntryTarget = 'direct-chat.workspace-entry'`,
        }))
        builder.onLoad({ filter: /sidebar-history\.mts$/, namespace: 'switch-local' }, () => ({
          resolveDir, loader: 'ts', contents: `export const sameCwd = (a, b) => a === b`,
        }))
      },
    }],
  })

  const jsFile = result.outputFiles.find(file => file.path.endsWith('.js'))
  const cssFile = result.outputFiles.find(file => file.path.endsWith('.css'))
  assert.ok(jsFile && cssFile)

  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 900, height: 600 } })
  page.setDefaultTimeout(5000)
  const pageErrors: string[] = []
  page.on('pageerror', err => pageErrors.push(String(err)))
  await page.addInitScript(() => { localStorage.setItem('dsh.sessionPanel.pinned', 'true') })
  await page.route('**/*', route => {
    if (new URL(route.request().url()).pathname === '/') {
      return route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><html><head><style>body { --dsh-scrollbar-width: 5px; margin: 0; } ${cssFile.text}</style></head><body><main></main></body></html>`,
      })
    }
    return route.abort()
  })
  await page.goto('http://fixture.test/')
  await page.addScriptTag({ content: jsFile.text })

  try {
    await page.locator('[data-session-panel="docked"]').waitFor()
  } catch (err) {
    assert.deepEqual(pageErrors, [], `switch fixture errors: ${pageErrors.join('\n')}`)
    throw err
  }
  await page.waitForTimeout(50)
  await page.evaluate(() => (window as unknown as { __switchTo(id: string): void }).__switchTo('s2'))
  await page.waitForTimeout(100)

  assert.equal(await page.locator('[data-session-panel="docked"]').count(), 1)
  assert.equal(await page.locator('[data-session-panel-toggle]').getAttribute('aria-disabled'), null)
  const probe = await page.evaluate(() => (window as unknown as {
    __switchProbe: { vanished: number; entered: number; toggleDisabled: number; samples: number }
  }).__switchProbe)
  assert.equal(probe.vanished, 0, `expected panel to stay docked across switch, got ${JSON.stringify(probe)}`)
  assert.equal(probe.entered, 0, `expected no enter animation on switch, got ${JSON.stringify(probe)}`)
  assert.equal(probe.toggleDisabled, 0, `expected toggle never disabled across switch, got ${JSON.stringify(probe)}`)
  assert.deepEqual(pageErrors, [])
})

test('idle SessionPanelToggle stays 28x28 even when host Button.module.css loads after plugin styles', async t => {
  const resolveDir = fileURLToPath(new URL('.', import.meta.url))
  const buttonCss = await readFile(native.resolve('@deepseek-ai/dsh-client-ui-primitives/src/client/Button.module.css'), 'utf8')
  const result = await build({
    stdin: {
      resolveDir,
      loader: 'tsx',
      contents: `
        import { useEffect, useMemo } from 'react'
        import { createRoot } from 'react-dom/client'
        import { DirectSessionPanelToggle } from './SessionPanel.tsx'
        import { createDirectSessionPanelController } from './direct-session-panel.mts'
        import { zh } from './copy.mts'
        import sessionPanelStyles from './session-panel.css'

        const t = (key, params) => (zh[key] ?? key).replace(/\\{(\\w+)\\}/g, (_, name) => String(params?.[name] ?? ''))

        function Fixture() {
          const controller = useMemo(() => createDirectSessionPanelController(), [])
          useEffect(() => {
            controller.syncSessionData('s1', {
              agents: [],
              runtimeSummary: { id: 's1', ready: true, busy: false, pending: null, nativeConflict: false, stop: null, tools: [] },
              openChild: () => {},
              describeTool: () => ({ locations: [] }),
              t,
            })
            return () => controller.dispose()
          }, [controller])
          return (
            <header>
              <div className="dchat-header-actions" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <DirectSessionPanelToggle sessionId="s1" controller={controller} t={t} />
              </div>
            </header>
          )
        }

        // Plugin styles first, matching the host reordering Button.module.css later in <head>.
        const pluginStyle = document.createElement('style')
        pluginStyle.textContent = sessionPanelStyles
        document.head.appendChild(pluginStyle)
        createRoot(document.querySelector('main')).render(<Fixture />)
      `,
    },
    bundle: true,
    outfile: 'toggle-width-fixture.js',
    write: false,
    jsx: 'automatic',
    loader: { '.css': 'text', '.module.css': 'local-css' },
    plugins: [{
      name: 'toggle-width-deps',
      setup(builder) {
        builder.onResolve({ filter: /^@deepseek-ai\/dsh-util-workspace-path$/ }, () => ({
          path: native.resolve('@deepseek-ai/dsh-util-workspace-path/src/index.ts'),
        }))
        builder.onResolve({ filter: /^@deepseek-ai\/dsh-api-workspace-controller\/default-workspace$/ }, () => ({
          path: native.resolve('@deepseek-ai/dsh-api-workspace-controller/src/default-workspace.ts'),
        }))
        builder.onResolve({ filter: /^@deepseek-ai\/dsh-(?:client-ui-(?:chat|conversation|session-panel|theme))\/src\// }, ({ path }) => ({
          path: native.resolve(path),
        }))
        builder.onLoad({ filter: /SessionPanel\.tsx$/ }, async ({ path }) => {
          if (!path.includes('dsh-client-ui-session-panel')) return
          const source = await readFile(path, 'utf8')
          return {
            contents: replaceExact(source,
              "import { ENVIRONMENT_SECTION_ID } from './sections.ts'",
              "const ENVIRONMENT_SECTION_ID = 'environment'",
              'Avoid bundling ui-slots through SessionPanel sections.ts'),
            loader: 'tsx',
          }
        })
        builder.onResolve({ filter: /^@deepseek-ai\/dsh-client-ui-primitives(?:\/client)?$/ }, () => ({
          path: 'primitives',
          namespace: 'toggle-width-fixture',
        }))
        builder.onLoad({ filter: /^primitives$/, namespace: 'toggle-width-fixture' }, () => ({
          resolveDir,
          loader: 'tsx',
          contents: `
            const Icon = ({ size = 16 }) => <svg width={size} height={size} aria-hidden="true" />
            export const Button = ({ variant = 'ghost', size = 'md', className, ...props }) => (
              <button type="button" className={['button', variant, size, className].filter(Boolean).join(' ')} {...props} />
            )
            export const Tag = ({ tone, children, ...props }) => <span {...props}>{children}</span>
            export const Menu = () => null
            export const Tooltip = ({ label, children }) => <>{children}</>
            export const HoverCard = ({ anchor, children }) => <>{anchor ?? children}</>
            export const HoverCardGroup = ({ children }) => <>{children}</>
            export const StateDot = () => null
            export const MarqueeText = ({ children, ...props }) => <span {...props}>{children}</span>
            export const useHoverMarquee = () => ({})
            export const IconCheckOutlineRegular = Icon
            export const IconChevronDownOutlineRegular = Icon
            export const IconChevronRightOutlineRegular = Icon
            export const IconChevronUpOutlineRegular = Icon
            export const IconClockOutlineRegular = Icon
            export const IconCopyOutlineRegular = Icon
            export const IconCordisPluginOutlineRegular = Icon
            export const IconCubeOutlineRegular = Icon
            export const IconDatabaseOutlineRegular = Icon
            export const IconDragHandleOutlineRegular = Icon
            export const IconFilesDiffOutlineRegular = Icon
            export const IconFlatListOutlineRegular = Icon
            export const IconFolderCloseRegular = Icon
            export const IconGitBranchOutlineRegular = Icon
            export const IconInfoOutlineRegular = Icon
            export const IconLinkOutlineRegular = Icon
            export const IconPlusOutlineRegular = Icon
            export const IconRightUpOutlineRegular = Icon
            export const IconSettingsOutlineRegular = Icon
            export const IconSlidersTwoOutlineRegular = Icon
            export const IconStopFillRegular = Icon
            export const IconTerminalOutlineRegular = Icon
            export const IconUsersOutlineRegular = Icon
            export const IconWarningTriangleOutlineRegular = Icon
            export const isBehindModal = () => false
            export const observeComposition = () => ({ guards: () => false, dispose: () => {} })
            export const useRowDragPreview = () => ({ start() {}, clear: () => true })
            export const relativeTime = () => ''
            export const writeClipboard = async () => true
          `,
        }))
        builder.onResolve({ filter: /^@deepseek-ai\/dsh-client-store$/ }, () => ({
          path: 'store',
          namespace: 'toggle-width-fixture',
        }))
        builder.onLoad({ filter: /^store$/, namespace: 'toggle-width-fixture' }, () => ({
          resolveDir,
          loader: 'ts',
          contents: `
            export function createSnapshotStore(initial) {
              let value = initial
              const listeners = new Set()
              return {
                getSnapshot: () => value,
                set(next) {
                  if (Object.is(value, next)) return
                  value = next
                  for (const listener of [...listeners]) listener()
                },
                subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
              }
            }
            export function shallowEqual(left, right) {
              if (Object.is(left, right)) return true
              if (!left || !right) return false
              const lk = Object.keys(left)
              const rk = Object.keys(right)
              return lk.length === rk.length && lk.every(k => Object.hasOwn(right, k) && Object.is(left[k], right[k]))
            }
          `,
        }))
        builder.onResolve({ filter: /^\.\/(HandoffModal|TranscriptActivity|engine-catalog|chat-api|forge-changes-data|workspace-entry-menu|sidebar-history)\.(?:tsx|mts)$/ }, ({ path }) => ({
          path,
          namespace: 'toggle-local',
        }))
        builder.onLoad({ filter: /HandoffModal\.tsx$/, namespace: 'toggle-local' }, () => ({
          resolveDir, loader: 'tsx', contents: `export const HandoffOriginBadge = () => null`,
        }))
        builder.onLoad({ filter: /TranscriptActivity\.tsx$/, namespace: 'toggle-local' }, () => ({
          resolveDir, loader: 'tsx', contents: `export const describeTool = () => ({ execution: undefined, locations: [], title: undefined, command: undefined, detailedCommand: false, summary: undefined })`,
        }))
        builder.onLoad({ filter: /engine-catalog\.mts$/, namespace: 'toggle-local' }, () => ({
          resolveDir, loader: 'ts', contents: `export const engineLabel = (_engines, id) => id; export const accountChoiceLabel = (item, fallback) => item?.label || fallback`,
        }))
        builder.onLoad({ filter: /chat-api\.mts$/, namespace: 'toggle-local' }, () => ({
          resolveDir, loader: 'ts', contents: `export const getGitBranches = async () => ({ isGit: false }); export const postChatSend = async () => ({ ok: true })`,
        }))
        builder.onLoad({ filter: /forge-changes-data\.mts$/, namespace: 'toggle-local' }, () => ({
          resolveDir, loader: 'ts', contents: `export const readForgeDiff = async () => ({ base: null, omitted: 0, files: [] })`,
        }))
        builder.onLoad({ filter: /workspace-entry-menu\.mts$/, namespace: 'toggle-local' }, () => ({
          resolveDir, loader: 'ts', contents: `export const workspaceEntryTarget = 'direct-chat.workspace-entry'`,
        }))
        builder.onLoad({ filter: /sidebar-history\.mts$/, namespace: 'toggle-local' }, () => ({
          resolveDir, loader: 'ts', contents: `export const sameCwd = (a, b) => a === b`,
        }))
      },
    }],
  })

  const jsFile = result.outputFiles.find(file => file.path.endsWith('.js'))
  const cssFile = result.outputFiles.find(file => file.path.endsWith('.css'))
  assert.ok(jsFile && cssFile)

  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 900, height: 400 } })
  const pageErrors: string[] = []
  page.on('pageerror', err => pageErrors.push(String(err)))
  await page.route('**/*', route => {
    if (new URL(route.request().url()).pathname === '/') {
      return route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><html><head><style>${cssFile.text}</style><style data-late-button="">${buttonCss}</style></head><body><main></main></body></html>`,
      })
    }
    return route.abort()
  })
  await page.goto('http://fixture.test/')
  await page.addScriptTag({ content: jsFile.text })
  // Re-append late Button.module.css AFTER the injected plugin stylesheet to mirror DocumentStyles ordering.
  await page.evaluate(() => {
    const late = document.querySelector('style[data-late-button]')
    if (late) document.head.appendChild(late)
  })

  const metrics = await page.evaluate(() => {
    const btn = document.querySelector('[data-session-panel-toggle]')!
    const rect = btn.getBoundingClientRect()
    const cs = getComputedStyle(btn)
    return { width: rect.width, height: rect.height, padding: cs.padding, gap: cs.gap }
  })
  assert.equal(metrics.width, 28, `expected idle toggle width 28px, got ${JSON.stringify(metrics)}`)
  assert.equal(metrics.height, 28, `expected idle toggle height 28px, got ${JSON.stringify(metrics)}`)
  assert.equal(metrics.padding, '0px')
  assert.equal(metrics.gap, '0px')
  assert.deepEqual(pageErrors, [])
})

test('background jobs show only background tools with clean summaries, slim drawer, and deduplicated hover details', async t => {
  const resolveDir = fileURLToPath(new URL('.', import.meta.url))
  const result = await build({
    stdin: {
      resolveDir,
      loader: 'tsx',
      contents: `
        import { useLayoutEffect, useMemo, useState } from 'react'
        import { createRoot } from 'react-dom/client'
        import { DirectSessionPanel } from './SessionPanel.tsx'
        import { createDirectSessionPanelController } from './direct-session-panel.mts'
        import { transcriptJobs } from './transcript-jobs.mts'
        import { zh } from './copy.mts'
        import sessionPanelStyles from './session-panel.css'

        const t = (key, params) => (zh[key] ?? key).replace(/\\{(\\w+)\\}/g, (_, name) => String(params?.[name] ?? ''))
        const emptyList = []
        const emptyEnvs = { subscribe: () => () => {}, getSnapshot: () => emptyList }
        const emptyMissing = new Set()
        const emptyMissingSrc = { subscribe: () => () => {}, getSnapshot: () => emptyMissing }
        const workspaces = { items: [] }
        const useWorkspaces = select => select(workspaces)

        const sharedController = createDirectSessionPanelController()
        const fgTool = { toolCallId: 'fg', kind: 'execute', status: 'in_progress', execution: { command: 'git status' } }
        const bgDone = { toolCallId: 'bg-done', kind: 'execute', status: 'completed', execution: { command: "/bin/bash -lc 'npm run build'", background: true, exitCode: 0, output: 'built ok' } }
        const bgFail = { toolCallId: 'bg-fail', kind: 'execute', status: 'failed', execution: { command: 'pytest', background: true, exitCode: 2 } }
        const filtered = [...transcriptJobs([fgTool, bgDone, bgFail], []).values()]
        const runtimeSummary = { id: 's1', ready: true, busy: false, pending: null, nativeConflict: false, stop: null, tools: filtered }

        function describeTool(tool) {
          const cmd = tool.execution?.command || ''
          if (cmd.includes('npm run build')) {
            return { execution: tool.execution, locations: [], title: 'Run', command: cmd, detailedCommand: true, summary: 'npm run build' }
          }
          return { execution: tool.execution, locations: [], title: 'Run', command: cmd, detailedCommand: false, summary: cmd }
        }

        function PanelHost({ sessionId }) {
          useLayoutEffect(() => sharedController.hub.hold(sessionId), [sessionId])
          useLayoutEffect(() => {
            sharedController.syncSessionData(sessionId, {
              agents: [],
              runtimeSummary,
              openChild: () => {},
              describeTool,
              t,
            })
          }, [sessionId])
          const metadata = useMemo(() => ({ id: sessionId, engine: 'codex', title: 'Jobs', cwd: '/home/dev/app' }), [sessionId])
          return (
            <div data-conversation-content="" data-conversation-variant="main" data-session-panel-reserve="" style={{ position: 'relative', width: 900, height: 600 }}>
              <div data-chat-aside="" style={{ position: 'relative', width: '100%', '--dsh-chat-aside-gutter': '400px' }}>
                <DirectSessionPanel
                  key={sessionId}
                  sessionId={sessionId}
                  controller={sharedController}
                  metadata={metadata}
                  runtimeSummary={runtimeSummary}
                  engines={[{ id: 'codex', label: 'Codex' }]}
                  openChild={() => {}}
                  hostHome="/home/dev"
                  useWorkspaces={useWorkspaces}
                  useWorkspaceAccess={() => false}
                  useRemoteAccess={() => false}
                  environmentsSource={emptyEnvs}
                  unavailableDirectoriesSource={emptyMissingSrc}
                  t={t}
                />
              </div>
            </div>
          )
        }

        function Fixture() {
          const [mounted, setMounted] = useState(true)
          const [sessionId, setSessionId] = useState('s1')
          window.__remountWith = next => {
            setMounted(false)
            setTimeout(() => { setSessionId(next); setMounted(true) }, 0)
          }
          window.__panelState = () => ({
            lastKnownFits: sharedController.state.lastKnownFits(),
            frame0Jobs: document.querySelectorAll('[data-session-panel-section="jobs"] [data-activity-item]').length,
          })
          return mounted ? <PanelHost sessionId={sessionId} /> : null
        }

        const style = document.createElement('style')
        style.textContent = sessionPanelStyles
        document.head.appendChild(style)
        createRoot(document.querySelector('main')).render(<Fixture />)
      `,
    },
    bundle: true,
    outfile: 'jobs-fixture.js',
    write: false,
    jsx: 'automatic',
    loader: { '.css': 'text', '.module.css': 'local-css' },
    plugins: [{
      name: 'jobs-fixture-deps',
      setup(builder) {
        builder.onResolve({ filter: /^@deepseek-ai\/dsh-util-workspace-path$/ }, () => ({
          path: native.resolve('@deepseek-ai/dsh-util-workspace-path/src/index.ts'),
        }))
        builder.onResolve({ filter: /^@deepseek-ai\/dsh-api-workspace-controller\/default-workspace$/ }, () => ({
          path: native.resolve('@deepseek-ai/dsh-api-workspace-controller/src/default-workspace.ts'),
        }))
        builder.onResolve({ filter: /^@deepseek-ai\/dsh-(?:client-ui-(?:chat|conversation|session-panel|theme))\/src\// }, ({ path }) => ({
          path: native.resolve(path),
        }))
        builder.onLoad({ filter: /SessionPanel\.tsx$/ }, async ({ path }) => {
          if (!path.includes('dsh-client-ui-session-panel')) return
          const source = await readFile(path, 'utf8')
          return {
            contents: replaceExact(source,
              "import { ENVIRONMENT_SECTION_ID } from './sections.ts'",
              "const ENVIRONMENT_SECTION_ID = 'environment'",
              'Avoid bundling ui-slots through SessionPanel sections.ts'),
            loader: 'tsx',
          }
        })
        builder.onResolve({ filter: /^@deepseek-ai\/dsh-client-ui-primitives(?:\/client)?$/ }, () => ({
          path: 'primitives',
          namespace: 'jobs-fixture',
        }))
        builder.onLoad({ filter: /^primitives$/, namespace: 'jobs-fixture' }, () => ({
          resolveDir,
          loader: 'tsx',
          contents: `
            const Icon = () => null
            export const Button = ({ variant, size, ...props }) => <button type="button" {...props} />
            export const Tag = ({ tone, children, ...props }) => <span {...props}>{children}</span>
            export const Menu = () => null
            export const Tooltip = ({ label, children }) => <>{children}</>
            export const HoverCard = ({ anchor, content, children }) => (
              <div data-hover-wrap="">{anchor ?? children}{content ? <div hidden data-hover-content="">{content}</div> : null}</div>
            )
            export const HoverCardGroup = ({ children }) => <>{children}</>
            export const StateDot = () => null
            export const MarqueeText = ({ children, ...props }) => <span {...props}>{children}</span>
            export const useHoverMarquee = () => ({})
            export const IconCheckOutlineRegular = Icon
            export const IconChevronDownOutlineRegular = Icon
            export const IconChevronRightOutlineRegular = Icon
            export const IconChevronUpOutlineRegular = Icon
            export const IconClockOutlineRegular = Icon
            export const IconCopyOutlineRegular = Icon
            export const IconCordisPluginOutlineRegular = Icon
            export const IconCubeOutlineRegular = Icon
            export const IconDatabaseOutlineRegular = Icon
            export const IconDragHandleOutlineRegular = Icon
            export const IconFilesDiffOutlineRegular = Icon
            export const IconFlatListOutlineRegular = Icon
            export const IconFolderCloseRegular = Icon
            export const IconGitBranchOutlineRegular = Icon
            export const IconInfoOutlineRegular = Icon
            export const IconLinkOutlineRegular = Icon
            export const IconPlusOutlineRegular = Icon
            export const IconRightUpOutlineRegular = Icon
            export const IconSettingsOutlineRegular = Icon
            export const IconSlidersTwoOutlineRegular = Icon
            export const IconStopFillRegular = Icon
            export const IconTerminalOutlineRegular = Icon
            export const IconUsersOutlineRegular = Icon
            export const IconWarningTriangleOutlineRegular = Icon
            export const isBehindModal = () => false
            export const observeComposition = () => ({ guards: () => false, dispose: () => {} })
            export const useRowDragPreview = () => ({ start() {}, clear: () => true })
            export const relativeTime = () => ''
            export const writeClipboard = async text => { window.__copied = text; return true }
          `,
        }))
        builder.onResolve({ filter: /^@deepseek-ai\/dsh-client-store$/ }, () => ({
          path: 'store',
          namespace: 'jobs-fixture',
        }))
        builder.onLoad({ filter: /^store$/, namespace: 'jobs-fixture' }, () => ({
          resolveDir,
          loader: 'ts',
          contents: `
            export function createSnapshotStore(initial) {
              let value = initial
              const listeners = new Set()
              return {
                getSnapshot: () => value,
                set(next) {
                  if (Object.is(value, next)) return
                  value = next
                  for (const listener of [...listeners]) listener()
                },
                subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
              }
            }
            export function shallowEqual(left, right) {
              if (Object.is(left, right)) return true
              if (!left || !right) return false
              const lk = Object.keys(left)
              const rk = Object.keys(right)
              return lk.length === rk.length && lk.every(k => Object.hasOwn(right, k) && Object.is(left[k], right[k]))
            }
          `,
        }))
        builder.onResolve({ filter: /^\.\/(HandoffModal|TranscriptActivity|engine-catalog|chat-api|forge-changes-data|workspace-entry-menu|sidebar-history)\.(?:tsx|mts)$/ }, ({ path }) => ({
          path,
          namespace: 'jobs-local',
        }))
        builder.onLoad({ filter: /HandoffModal\.tsx$/, namespace: 'jobs-local' }, () => ({
          resolveDir, loader: 'tsx', contents: `export const HandoffOriginBadge = () => null`,
        }))
        builder.onLoad({ filter: /TranscriptActivity\.tsx$/, namespace: 'jobs-local' }, () => ({
          resolveDir,
          loader: 'tsx',
          contents: `export const describeTool = tool => {
            const cmd = tool.execution?.command || ''
            if (cmd.includes('npm run build')) {
              return { execution: tool.execution, locations: [], title: 'Run', command: cmd, detailedCommand: true, summary: 'npm run build' }
            }
            return { execution: tool.execution, locations: [], title: 'Run', command: cmd, detailedCommand: false, summary: cmd }
          }`,
        }))
        builder.onLoad({ filter: /engine-catalog\.mts$/, namespace: 'jobs-local' }, () => ({
          resolveDir, loader: 'ts', contents: `export const engineLabel = (_engines, id) => id; export const accountChoiceLabel = (item, fallback) => item?.label || fallback`,
        }))
        builder.onLoad({ filter: /chat-api\.mts$/, namespace: 'jobs-local' }, () => ({
          resolveDir, loader: 'ts', contents: `export const getGitBranches = async () => ({ isGit: false }); export const postChatSend = async () => ({ ok: true })`,
        }))
        builder.onLoad({ filter: /forge-changes-data\.mts$/, namespace: 'jobs-local' }, () => ({
          resolveDir, loader: 'ts', contents: `export const readForgeDiff = async () => ({ base: null, omitted: 0, files: [] })`,
        }))
        builder.onLoad({ filter: /workspace-entry-menu\.mts$/, namespace: 'jobs-local' }, () => ({
          resolveDir, loader: 'ts', contents: `export const workspaceEntryTarget = 'direct-chat.workspace-entry'`,
        }))
        builder.onLoad({ filter: /sidebar-history\.mts$/, namespace: 'jobs-local' }, () => ({
          resolveDir, loader: 'ts', contents: `export const sameCwd = (a, b) => a === b`,
        }))
      },
    }],
  })

  const jsFile = result.outputFiles.find(file => file.path.endsWith('.js'))
  const cssFile = result.outputFiles.find(file => file.path.endsWith('.css'))
  assert.ok(jsFile && cssFile)

  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 900, height: 600 } })
  const pageErrors: string[] = []
  page.on('pageerror', err => pageErrors.push(String(err)))
  await page.addInitScript(() => { localStorage.setItem('dsh.sessionPanel.pinned', 'true') })
  await page.route('**/*', route => {
    if (new URL(route.request().url()).pathname === '/') {
      return route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><html><head><style>${cssFile.text}</style></head><body><main></main></body></html>`,
      })
    }
    return route.abort()
  })
  await page.goto('http://fixture.test/')
  await page.addScriptTag({ content: jsFile.text })

  await page.locator('[data-session-panel="docked"]').waitFor()
  const initialState = await page.evaluate(() => (window as unknown as { __panelState(): { lastKnownFits: boolean; frame0Jobs: number } }).__panelState())
  assert.equal(initialState.lastKnownFits, true)
  assert.equal(initialState.frame0Jobs, 2)

  // Foreground command is excluded; only background jobs render.
  const rows = page.locator('[data-session-panel-section="jobs"] [data-activity-item]')
  assert.equal(await rows.count(), 2)
  const doneRow = page.locator('[data-activity-item="job:bg-done"]')
  const failRow = page.locator('[data-activity-item="job:bg-fail"]')
  assert.equal((await doneRow.locator('[data-activity-text]').innerText()).trim(), 'npm run build')
  assert.equal(await doneRow.locator('[data-activity-time]').count(), 0)
  assert.equal((await failRow.locator('[data-activity-time]').innerText()).trim(), '退出 2')

  // Short command hover card does not duplicate command <code>; wrapped command shows exactly one <code>.
  assert.equal(await failRow.locator('[data-hover-content] .dchat-panel-job-cmd').count(), 0)
  assert.equal(await doneRow.locator('[data-hover-content] .dchat-panel-job-cmd').count(), 1)

  // Expand done job -> slim drawer with full command + output + copy button.
  await doneRow.locator('button').first().click()
  const doneDrawer = doneRow.locator('[data-panel-job-drawer]')
  assert.equal(await doneDrawer.count(), 1)
  assert.equal(await doneDrawer.locator('.dchat-panel-job-drawer-output').innerText(), 'built ok')
  await doneDrawer.getByRole('button', { name: '复制输出' }).click()
  assert.equal(await page.evaluate(() => (window as unknown as { __copied: string }).__copied), 'built ok')

  // Expand failed job -> quiet "无输出" line, no bulky output box.
  await failRow.locator('button').first().click()
  const failDrawer = failRow.locator('[data-panel-job-drawer]')
  assert.equal(await failDrawer.locator('.dchat-panel-job-drawer-empty').innerText(), '无输出')

  // Unmount and remount panel host with plugin-scoped controller: lastKnownFits stays true.
  await page.evaluate(() => (window as unknown as { __remountWith(id: string): void }).__remountWith('s2'))
  await page.waitForTimeout(50)
  await page.locator('[data-session-panel="docked"]').waitFor()
  const remountState = await page.evaluate(() => (window as unknown as { __panelState(): { lastKnownFits: boolean; frame0Jobs: number } }).__panelState())
  assert.equal(remountState.lastKnownFits, true)
  assert.equal(remountState.frame0Jobs, 2)
  assert.deepEqual(pageErrors, [])
})
