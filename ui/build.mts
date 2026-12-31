import { createRequire } from 'node:module'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { patchWorkspaceBrowser, replaceExact } from './workspace-browser-build.mts'

const native = createRequire(import.meta.url)
const { engines, devDependencies } = native('../package.json')
const exactVersion = /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/
const rangeMatch = /^>=(\d+\.\d+\.\d+(?:-[\w.-]+)?) <=(\d+\.\d+\.\d+(?:-[\w.-]+)?)$/.exec(engines.dsh)
const buildHost = exactVersion.test(engines.dsh) ? engines.dsh : rangeMatch?.[2]
if (!buildHost) {
  throw new Error(`Invalid engines.dsh declaration: ${engines.dsh}`)
}
for (const [name, version] of Object.entries(devDependencies)) {
  if (!name.startsWith('@deepseek-ai/dsh-')) continue
  if (version !== buildHost || native(`${name}/package.json`).version !== buildHost) {
    throw new Error(`Expected ${name}@${buildHost}; align the DSH dependencies and run npm ci`)
  }
}
const forgePackage = '@deepseek-ai/dsh-experimental-client-ui-forge'

const nativePackages = ['dsh-experimental-client-ui-forge', 'dsh-client-ui-attachment', 'dsh-client-ui-chat', 'dsh-client-ui-conversation', 'dsh-client-ui-input-trigger', 'dsh-client-ui-session-panel', 'dsh-client-ui-sidebar-right', 'dsh-client-ui-workspace', 'dsh-client-ui-worktree', 'dsh-message-quotes', 'dsh-util-text-search']
  .map(name => '@deepseek-ai/' + name)

const rightbarSource = native.resolve('@deepseek-ai/dsh-client-ui-sidebar-right/src/client/shell/SidebarRight.tsx')
const viewedFilesSource = native.resolve(`${forgePackage}/src/client/viewed-files.ts`)
const { outputFiles } = await build({
  absWorkingDir: fileURLToPath(new URL('.', import.meta.url)),
  entryPoints: ['index.tsx'],
  outfile: 'client.js',
  write: false,
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  jsx: 'automatic',
  loader: { '.css': 'text', '.module.css': 'local-css', '.png': 'dataurl' },
  external: ['react', 'react/jsx-runtime', 'react-dom', 'zod', '@deepseek-ai/dsh-client-store', '@deepseek-ai/dsh-client-ui-dockkit', '@deepseek-ai/dsh-client-ui-primitives'],
  plugins: [{
    name: 'native-dsh-ui',
    setup(build) {
      build.onResolve({ filter: /^@deepseek-ai\/dsh-util-workspace-path$/ }, () => ({
        path: native.resolve('@deepseek-ai/dsh-util-workspace-path/src/index.ts'),
      }))
      build.onResolve({ filter: /^@deepseek-ai\/dsh-api-workspace-controller\/default-workspace$/ }, () => ({
        path: native.resolve('@deepseek-ai/dsh-api-workspace-controller/src/default-workspace.ts'),
      }))
      build.onResolve({ filter: /^@deepseek-ai\/dsh-(?:experimental-client-ui-forge|message-quotes|client-ui-(?:attachment|chat|conversation|input-trigger|session-panel|sidebar-right|workspace|worktree))\/src\// }, ({ path }) => ({
        path: native.resolve(path),
      }))
      build.onLoad({ filter: /tree\.ts$/ }, async ({ path }) => {
        if (!path.includes('dsh-client-ui-workspace')) return
        const source = await readFile(path, 'utf8')
        const contents = replaceExact(source, 'sessionCount: g.sessions.length,',
          'sessionCount: g.sessions.length,\n      foldedMembers: expanded ? undefined : sectionMembers(g.sessions, pinned, archived).map(session => sessionNode(session, list, statuses, pinned, archived)),\n      latestSessionUpdate: g.sessions.reduce((latest, session) => session.blank ? latest : Math.max(latest, session.updatedAt || 0), 0),',
          'Workspace group activity before folding')
        return { contents, loader: 'ts' }
      })
      build.onLoad({ filter: /WorkspaceBrowser\.tsx$/ }, async ({ path }) => {
        if (!path.includes('dsh-client-ui-workspace')) return
        return { contents: patchWorkspaceBrowser(await readFile(path, 'utf8')), loader: 'tsx' }
      })
      build.onLoad({ filter: /Rows\.tsx$/ }, async ({ path }) => {
        if (!path.includes('dsh-client-ui-workspace')) return
        let source = await readFile(path, 'utf8')
        source = replaceExact(source, '  const subagents: SessionStatus | undefined =',
          "  if ((node as any).failureLabel) return [{ state: 'error', label: (node as any).failureLabel }]\n  const subagents: SessionStatus | undefined =", 'Native failure status dot')
        source = replaceExact(source, 'aria-expanded={row.expanded}',
          'aria-expanded={row.expanded} data-dchat-row-state={(group as any).liveState}', 'Workspace row state')
        source = replaceExact(source, 'ref={rowRef}\n      data-row-key=',
          'ref={rowRef} data-dchat-row-state={(node as any).liveState}\n      data-row-key=', 'Session row state')
        source = "import { FishLogo as DirectChatFishLogo } from '@deepseek-ai/dsh-client-ui-primitives'\n" + replaceExact(source,
          "      <span className={css.slot}>\n        {!row.archived && !row.blank && (showStatus\n          ? <SessionStatusDots statuses={statuses} />\n          : renderSlot('sidebar.session.row.leading', { sessionId: node.id }))}\n      </span>",
          `      <span className={css.slot}>
        {!row.archived && !row.blank && (primaryStatus.state === 'ongoing'
          ? <>
              <span className="dchat-sidebar-native-logo" aria-hidden="true"><DirectChatFishLogo size={14} /></span>
              {statuses.map(status => <span className={css.visuallyHidden} key={status.label}>{status.label}</span>)}
            </>
          : showStatus
            ? <SessionStatusDots statuses={statuses} />
            : renderSlot('sidebar.session.row.leading', { sessionId: node.id }))}
      </span>`,
          'Keep native session logo visible while running')
        source = replaceExact(source,
          'function timeLabel(',
          'export function timeLabel(',
          'Rows export timeLabel')
        source = replaceExact(source,
          'function hoverTimeLabel(',
          "const directChatClock = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'long' })\nfunction directChatFormatTime(at: number) { return Number.isFinite(at) && at > 0 && at <= 8.64e15 ? directChatClock.format(at) : undefined }\nfunction hoverTimeLabel(",
          'Rows directChatFormatTime')
        source = replaceExact(source,
          'type ProjectRowItemProps = {',
          'type ProjectRowItemProps = {\n  directGroupAction?: ReactNode',
          'Rows ProjectRowItemProps')
        source = replaceExact(source,
          'function ProjectRow({\n  group, containsCurrentDescendant = false, onToggle, drag: offeredDrag, home, newShortcut, t, actions,',
          'function ProjectRow({\n  group, containsCurrentDescendant = false, onToggle, drag: offeredDrag, home, newShortcut, t, actions, directGroupAction,',
          'Rows ProjectRow params')
        source = replaceExact(source,
          '      data-row-key={`workspace:${group.key}`}',
          '      tabIndex={directGroupAction ? 0 : undefined}\n      data-row-key={`workspace:${group.key}`}',
          'Rows ProjectRow row-key')
        source = replaceExact(source,
          'value: { ...workspaceMenuTarget, displayTitle: label } }, undefined, menuOpener)}',
          `value: { ...workspaceMenuTarget, displayTitle: label } }, { onKeyDown: event => {
        if (!directGroupAction || event.currentTarget !== event.target || !['Enter', ' '].includes(event.key)) return
        event.preventDefault(); onToggle()
      } }, menuOpener)}`,
          'Rows keyboard workspace toggle')
        source = replaceExact(source,
          '      <span className={css.rowActions}>\n        {workspaceMenuTarget !== undefined && (',
          '      <span className={css.rowActions} data-dchat-workspace-actions={directGroupAction ? "" : undefined}>\n        {directGroupAction}\n        {workspaceMenuTarget !== undefined && (',
          'Rows ProjectRow group action')
        source = replaceExact(source,
          '{!node.blank && <div className={css.hoverTime}>{hoverTimeLabel(node.updatedAt, now, t)}</div>}',
          '{!node.blank && <div className={css.hoverTime}>{directChatFormatTime(node.updatedAt) ?? hoverTimeLabel(node.updatedAt, now, t)}</div>}',
          'Rows hoverTime')
        source = replaceExact(source,
          '          <span\n            className={clsx(css.time, primaryStatus.trailingLabel === undefined && css.timestamp)}\n            aria-hidden={primaryStatus.trailingLabel === undefined ? undefined : true}\n          >',
          '          <span\n            className={clsx(css.time, primaryStatus.trailingLabel === undefined && css.timestamp)}\n            title={directChatFormatTime(row.updatedAt)}\n            aria-hidden={primaryStatus.trailingLabel === undefined ? undefined : true}\n          >',
          'Rows time title')
        return { contents: source, loader: 'tsx' }
      })
      // The dock kit is public, but the two panel buttons remain local to this module.
      build.onLoad({ filter: /SidebarRight\.tsx$/ }, async ({ path }) => {
        if (path !== rightbarSource) return
        const source = await readFile(path, 'utf8')
        return { contents: source + '\nexport { PanelChrome }\n', loader: 'tsx' }
      })
      build.onLoad({ filter: /SessionPanel\.tsx$/ }, async ({ path }) => {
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
      build.onLoad({ filter: /viewed-files\.ts$/ }, async ({ path }) => {
        if (path !== viewedFilesSource) return
        const contents = await readFile(path, 'utf8')
        const prefix = "const PREFIX = 'dsh.forge-viewed.v1'"
        if (!contents.includes(prefix)) throw new Error('The installed Forge viewed storage layout has changed')
        // Isolate direct sessions from the native package's shared retention index.
        return { contents: contents.replace(prefix, "const PREFIX = 'dsh-direct-chat.forge-viewed.v1'"), loader: 'ts' }
      })
    },
  }],
})
const js = outputFiles.find(file => file.path.endsWith('.js'))
const css = outputFiles.find(file => file.path.endsWith('.css'))
if (!js || !css) throw new Error('Expected both JavaScript and CSS from the UI build')
const license = await readFile(join(dirname(native.resolve(`${forgePackage}/package.json`)), 'LICENSE'), 'utf8')
await writeFile(js.path, '// Built from ui/index.tsx by npm run build:ui.\n'
  + `/*! ${nativePackages.join(", ")}\n${license.trimEnd()}\n*/\n`
  + 'window.__ModuleLoader__.load({ id: "dsh-direct-chat", factory(require) {\n'
  + 'const module = { exports: {} };\n'
  + `const compiledNativeStyles = ${JSON.stringify(css.text)};\n`
  + js.text + 'return module.exports;\n} });\n')
