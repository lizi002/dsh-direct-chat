import { lstatSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { accountEmail, execCli, execSystemTool, parseSemver, type AdminOptions } from '../common/cli-admin-common.mjs'

type AgyStoredAuth = { authenticated: true; account: string }
type AgyAuthStatus = AgyStoredAuth | { authenticated: false; account?: never }
type AgyKeyringItem = { unique: true; path: string; marker: string } | { unique: false; marker?: never }
type FinishDefaultOAuthOptions = AdminOptions & { output?: unknown; previousMarker?: string }

function field(value: unknown, key: string): unknown {
  if (value !== null && typeof value === 'object') return Reflect.get(value, key)
}

function parseJson(text: string): unknown {
  return JSON.parse(text)
}

const agyTokenFile = 'antigravity-oauth-token'
const agyLegacyCredentialFiles = ['oauth_creds.json', 'credentials.json']
const isolatedAccountCache = new Map<string, { marker: string; account: string }>()

function isAgyOAuthMetadata(data: unknown, requireTokenWrapper: boolean): boolean {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return false
  if (Object.hasOwn(data, 'installed') || Object.hasOwn(data, 'web')) return false
  const token = field(data, 'token')
  const container = requireTokenWrapper ? token : (token ?? data)
  if (container === null || typeof container !== 'object' || Array.isArray(container)) return false
  // Check structural key presence and expiry metadata only; never read token secret values.
  const hasRefresh = Object.hasOwn(container, 'refresh_token')
  const hasAccess = Object.hasOwn(container, 'access_token')
  const method = field(data, 'auth_method')
  const hasAuthMethod = typeof method === 'string' && method.length > 0
  if (!hasRefresh && !hasAccess && !hasAuthMethod) return false
  const expires = field(container, 'expiry_date') ?? Date.parse(String(field(container, 'expiry')))
  if (!hasRefresh && typeof expires === 'number' && Number.isFinite(expires) && expires <= Date.now()) {
    return false
  }
  return true
}

function agyOAuthDirectory(env?: NodeJS.ProcessEnv) {
  const effective = { ...process.env, ...env }
  if (effective.ANTIGRAVITY_APP_DATA_DIR && isAbsolute(effective.ANTIGRAVITY_APP_DATA_DIR)) {
    return effective.ANTIGRAVITY_APP_DATA_DIR
  }
  return join(effective.ANTIGRAVITY_GEMINI_DIR || join(effective.HOME || homedir(), '.gemini'),
    effective.ANTIGRAVITY_APP_DATA_DIR || 'antigravity-cli')
}

function agyFileMarker(directory: string) {
  try {
    const info = lstatSync(join(directory, agyTokenFile), { bigint: true, throwIfNoEntry: false })
    if (info?.isFile() && info.size > 0n) {
      return `${info.ino}:${info.mtimeNs}:${info.size}`
    }
  } catch {}
}

function readAgyFileMetadata(directory: string, legacy = false): AgyStoredAuth | undefined {
  const files = [agyTokenFile, ...(legacy ? agyLegacyCredentialFiles : [])]
  for (const name of files) {
    try {
      const file = join(directory, name)
      const info = lstatSync(file, { throwIfNoEntry: false })
      if (!info?.isFile() || info.size <= 0) continue
      const data = parseJson(readFileSync(file, 'utf8'))
      if (isAgyOAuthMetadata(data, name === agyTokenFile)) {
        return { authenticated: true, account: accountEmail(field(data, 'id_token_email')) || 'Google OAuth' }
      }
    } catch {}
  }
}

function readAgyOAuthEmail(home?: string) {
  const directory = home ? join(home, '.gemini', 'antigravity-cli') : agyOAuthDirectory()
  const cached = isolatedAccountCache.get(directory)
  const marker = cached && agyFileMarker(directory)
  if (cached && marker && cached.marker === marker) return cached.account
  const account = readAgyFileMetadata(directory)?.account
  return accountEmail(account)
}

async function checkAgyCliAuthStatus({ signal, env }: AdminOptions): Promise<AgyAuthStatus | undefined> {
  let stdout = ''
  try {
    const result = await execCli('agy', ['login', '--status'], { signal, env, timeout: 5_000 })
    stdout = stripVTControlCharacters(result.stdout || '')
  } catch (error) {
    signal?.throwIfAborted()
    const out = stripVTControlCharacters(String(field(error, 'stdout') || ''))
    const err = stripVTControlCharacters(String(field(error, 'stderr') || ''))
    if (/\bnot\s+(?:signed|logged)\s+in\b/i.test(`${out}\n${err}`)) {
      return { authenticated: false }
    }
    return undefined
  }
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*(?:Signed|Logged)\s+in(?:\s+as\s+([^\s(]+))?/i.exec(line)
    if (match) {
      const email = match[1] ? accountEmail(match[1].replace(/[.,;]+$/, '')) : undefined
      return { authenticated: true, account: email || 'Google OAuth' }
    }
  }
  return undefined
}

const agyAuthStateFile = (directory: string) => join(directory, 'cache', 'acp-auth-state.json')

function agyNativeOAuthMarker(env?: NodeJS.ProcessEnv) {
  const file = agyAuthStateFile(agyOAuthDirectory(env))
  try {
    if (field(parseJson(readFileSync(file, 'utf8')), 'methodId') === 'oauth-personal') {
      const info = statSync(file, { bigint: true })
      return `${info.ino}:${info.mtimeNs}`
    }
  } catch {}
}

function agyReceiptFile() {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'direct-chat', 'agy-default-oauth.json')
}

function readAgyReceipt(marker: string | undefined) {
  if (!marker) return
  try {
    const receipt = parseJson(readFileSync(agyReceiptFile(), 'utf8'))
    if (field(receipt, 'marker') !== marker) return
    const account = accountEmail(field(receipt, 'account'))
    if (account) return { account, item: field(receipt, 'item') }
  } catch {}
}

const agyKeyringAttributes = ['service', 'gemini', 'username', 'antigravity']
const agyKeyringOptions = ['--user', '--auto-start=no', '--json=short']
const agyKeyringDestination = 'org.freedesktop.secrets'
const agyKeyringPath = /^\/org\/freedesktop\/secrets\/collection\/(?:\w+\/)+\w+$/

function agyUsesNativeKeyring(env?: NodeJS.ProcessEnv) {
  const effective = { ...process.env, ...env }
  return process.platform === 'linux' && !effective.ANTIGRAVITY_CREDENTIAL_SCOPE && !effective.AGY_ACCOUNT && !effective.AGY_ADC_AUTH
}

const windowsAgyTarget = 'gemini:antigravity'
const windowsAgyMarker = 'win32-cmdkey'

async function windowsAgyCredential({ signal, env }: AdminOptions) {
  if (process.platform !== 'win32') return
  const effective = { ...process.env, ...env }
  // AGY uses file storage over SSH, including the isolated Windows profile.
  // Never let the machine's default credential authenticate a different home.
  if (effective.SSH_CONNECTION || effective.AGY_ACCOUNT || effective.AGY_ADC_AUTH) return
  const scope = effective.ANTIGRAVITY_CREDENTIAL_SCOPE
  if (env && !scope) return
  try {
    if (scope) {
      const { stdout } = await execCli('cmdkey', ['/list'], { signal, env, timeout: 1_500 })
      return stdout.includes(scope) ? scope : undefined
    }
    const { stdout } = await execCli('cmdkey', ['/list:' + windowsAgyTarget], { signal, env, timeout: 1_500 })
    // Locale-independent: the target name appears in the header AND on the target line when present.
    if (stdout.split(windowsAgyTarget).length > 2) return windowsAgyTarget
  } catch {}
}

function isAgyKeyringPathList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((path: unknown) => typeof path === 'string' && agyKeyringPath.test(path))
}

async function searchAgyKeyring({ signal, env }: AdminOptions) {
  const { stdout } = await execSystemTool('busctl', [...agyKeyringOptions, 'call', agyKeyringDestination, '/org/freedesktop/secrets',
    'org.freedesktop.Secret.Service', 'SearchItems', 'a{ss}', '2', ...agyKeyringAttributes], { signal, env, timeout: 1_500 })
  const data = field(parseJson(stdout), 'data')
  if (!Array.isArray(data)) throw new Error('Invalid AGY keyring search')
  const [unlocked, locked]: unknown[] = data
  if (!isAgyKeyringPathList(unlocked) || !isAgyKeyringPathList(locked)) throw new Error('Invalid AGY keyring search')
  return { unlocked, locked }
}

function agyKeyringValue(stdout: string): unknown {
  const data = field(parseJson(stdout), 'data')
  return Array.isArray(data) ? data[0] : data
}

async function agyKeyringItem({ signal, env }: AdminOptions): Promise<AgyKeyringItem | undefined> {
  if (!agyUsesNativeKeyring(env)) return
  const matches = await searchAgyKeyring({ signal, env }).catch(() => undefined)
  if (!matches?.unlocked.length) return
  const { unlocked, locked } = matches
  if (unlocked.length !== 1 || locked.length) return { unique: false }
  const [item] = unlocked
  try {
    const times = await Promise.all(['Created', 'Modified'].map(field => execSystemTool('busctl', [...agyKeyringOptions, 'get-property',
      agyKeyringDestination, item, 'org.freedesktop.Secret.Item', field], { signal, env, timeout: 1_500 })))
    const [created, modified] = times.map(({ stdout }) => agyKeyringValue(stdout))
    if (Number.isSafeInteger(created) && Number.isSafeInteger(modified)) {
      return { path: item, marker: `${item}:${created}:${modified}`, unique: true }
    }
  } catch {}
  return { unique: false }
}

const agyLogoutError = (message: string, code: string) => Object.assign(new Error(message), { status: 409, code })
const agyNativeLogoutError = () => agyLogoutError(
  'Open AGY in a terminal and run /logout to sign out of the native login.', 'agy_native_logout_manual')

async function clearAgyNativeKeyring(signal?: AbortSignal) {
  if (!agyUsesNativeKeyring()) throw agyNativeLogoutError()
  let matches
  try {
    matches = await searchAgyKeyring({ signal })
  } catch (error) {
    signal?.throwIfAborted()
    if (/Failed to connect to bus: (?:No medium found|No such file or directory|Connection refused)|Call failed: (?:The name is not activatable|The name .+ was not provided by any .service files|Name has no owner)/i
      .test(String(field(error, 'stderr')))) return
    throw agyNativeLogoutError()
  }
  const { unlocked, locked } = matches
  if (locked.length || unlocked.length > 1) throw agyNativeLogoutError()
  if (!unlocked.length) return
  try {
    const { stdout } = await execSystemTool('busctl', [...agyKeyringOptions, 'call', agyKeyringDestination, unlocked[0],
      'org.freedesktop.Secret.Item', 'Delete'], { signal, timeout: 1_500 })
    if (agyKeyringValue(stdout) !== '/') throw agyNativeLogoutError()
  } catch {
    signal?.throwIfAborted()
    throw agyNativeLogoutError()
  }
}

function clearAgyFileCredentials(directory: string, home?: string) {
  if (home) {
    for (const folder of [home, join(home, '.gemini'), directory, join(directory, 'cache')]) {
      const stat = lstatSync(folder, { throwIfNoEntry: false })
      if (stat && !stat.isDirectory()) throw new Error('Unexpected AGY profile directory')
    }
  }
  const files = [join(directory, agyTokenFile)]
  if (!home || process.platform === 'win32') {
    for (const name of agyLegacyCredentialFiles) {
      const file = join(directory, name)
      try {
        const data = parseJson(readFileSync(file, 'utf8'))
        if (data !== null && typeof data === 'object' && !Array.isArray(data) &&
            !Object.hasOwn(data, 'installed') && !Object.hasOwn(data, 'web')) {
          const token = field(data, 'token') || data
          if (token !== null && typeof token === 'object' && !Array.isArray(token) &&
              (Object.hasOwn(token, 'access_token') || Object.hasOwn(token, 'refresh_token'))) files.push(file)
        }
      } catch (error) {
        if (field(error, 'code') !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
      }
    }
  }
  const state = agyAuthStateFile(directory)
  try {
    if (field(parseJson(readFileSync(state, 'utf8')), 'methodId') === 'oauth-personal') files.push(state)
  } catch (error) {
    if (field(error, 'code') !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
  }
  for (const file of files) rmSync(file, { force: true })
}

export const agyCliAdmin = {
  loginCommand: 'agy acp --login',
  loginSpec: { bin: 'agy', args: ['acp', '--login'], needsCode: true, multiOAuth: true },
  readOAuthAccount: readAgyOAuthEmail,
  nativeOAuthMarker: agyNativeOAuthMarker,
  async finishDefaultOAuth({ output, previousMarker, signal, env }: FinishDefaultOAuthOptions): Promise<AgyAuthStatus> {
    const lines = String(output || '').trimEnd().split(/\r?\n/).map(line => line.trim())
    const emailMatch = lines.map(line => accountEmail(/^Logged in as (.+)\.$/.exec(line)?.[1])).findLast(Boolean)
    const hasLoggedInLine = lines.some(line => /^Logged in\.?$/i.test(line))
    const marker = agyNativeOAuthMarker(env)
    if (marker && marker === previousMarker) return { authenticated: false }
    // cmdkey reports presence, not whether this attempt refreshed the credential.
    if (!emailMatch && !hasLoggedInLine) return { authenticated: false }
    const winItem = await windowsAgyCredential({ signal, env })
    if (!marker && !winItem) return { authenticated: false }
    const account = emailMatch || 'Google OAuth'
    const fileAuth = readAgyFileMetadata(agyOAuthDirectory(env))
    const item = fileAuth?.account !== account ? await agyKeyringItem({ signal, env }) : undefined
    const credential = item?.marker || winItem
    if (credential && accountEmail(account)) {
      const file = agyReceiptFile()
      writeFileSync(file + '.tmp', JSON.stringify({ marker: marker || windowsAgyMarker, item: credential, account }), { mode: 0o600 })
      renameSync(file + '.tmp', file)
    }
    return { authenticated: true, account }
  },
  async cliInfo({ signal, env }: AdminOptions = {}) {
    const { stdout } = await execCli('agy', ['--version'], { signal, env })
    return { version: parseSemver(stdout) }
  },
  async checkUpdate({ signal, env }: AdminOptions = {}) {
    const { stdout } = await execCli('agy', ['--version'], { signal, env })
    return { version: parseSemver(stdout) }
  },
  async updateCli({ signal, env }: AdminOptions = {}) {
    const { stdout, stderr } = await execCli('agy', ['update'], { signal, timeout: 300_000, env })
    const { stdout: verOut } = await execCli('agy', ['--version'], { signal, env }).catch(() => ({ stdout: '' }))
    const text = [stdout, stderr].filter(Boolean).join('\n').trim()
    return {
      version: parseSemver(verOut),
      output: text.slice(0, 1000),
      restartSuggested: /restart|\u91cd\u542f/i.test(text),
    }
  },
  async logoutCli({ signal, env }: AdminOptions = {}): Promise<{ authenticated: false }> {
    // AGY only exposes its /logout command in the interactive CLI.
    signal?.throwIfAborted()
    if (!env) await clearAgyNativeKeyring(signal)
    try {
      const home = env?.HOME
      if (env && !home) throw new Error('Missing AGY profile directory')
      const directory = home ? join(home, '.gemini', 'antigravity-cli') : agyOAuthDirectory()
      clearAgyFileCredentials(directory, home)
      isolatedAccountCache.delete(directory)
      if (!env) rmSync(agyReceiptFile(), { force: true })
    } catch {
      throw agyLogoutError('AGY could not clear the selected profile\u2019s local credentials.', 'agy_logout_storage')
    }
    if ((await agyCliAdmin.authStatus({ signal, env })).authenticated) {
      throw agyLogoutError('AGY still reports this account as signed in.', 'agy_logout_storage')
    }
    return { authenticated: false }
  },
  async authStatus({ signal, env }: AdminOptions = {}): Promise<AgyAuthStatus> {
    const cliAuth = await checkAgyCliAuthStatus({ signal, env })
    if (cliAuth !== undefined) {
      if (env) {
        const directory = agyOAuthDirectory(env)
        if (cliAuth.authenticated) {
          const email = accountEmail(cliAuth.account)
          const marker = email ? agyFileMarker(directory) : undefined
          if (email && marker) isolatedAccountCache.set(directory, { marker, account: email })
        } else {
          isolatedAccountCache.delete(directory)
        }
      }
      return cliAuth
    }
    if (!env) {
      const receipt = readAgyReceipt(agyNativeOAuthMarker())
      const item = await agyKeyringItem({ signal })
      if (item) {
        if (item.unique && receipt?.item === item.marker) return { authenticated: true, account: receipt.account }
        return { authenticated: true, account: 'Google OAuth' }
      }
    }
    const fileAuth = readAgyFileMetadata(agyOAuthDirectory(env), !env || Boolean(env?.SSH_CONNECTION))
    if (fileAuth) return fileAuth
    const winItem = await windowsAgyCredential({ signal, env })
    if (winItem) {
      const receipt = !env ? readAgyReceipt(agyNativeOAuthMarker() || windowsAgyMarker) : undefined
      return { authenticated: true, account: receipt?.item === winItem ? receipt.account : 'Google OAuth' }
    }
    return { authenticated: false }
  },
}
