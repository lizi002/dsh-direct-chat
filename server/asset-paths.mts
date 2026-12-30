import { homedir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'
import type { AssetPathSpec, EngineAssets } from '../engines/types.mjs'

export type RegisteredAssetEngine = {
  readonly id: string
  readonly label: string
  readonly assets: EngineAssets
}

export function resolveAssetPath(spec: AssetPathSpec | undefined, home = homedir()): string | undefined {
  if (spec === undefined) return undefined
  let candidate: unknown
  try {
    candidate = typeof spec === 'function'
      ? spec(home)
      : /^~[/\\]/.test(spec)
        ? join(home, spec.slice(2))
        : spec
  } catch {
    return undefined
  }
  if (typeof candidate !== 'string' || !candidate.trim() || candidate.includes('\0') || !isAbsolute(candidate)) {
    return undefined
  }
  return resolve(candidate)
}

export function displayAssetPath(file: string, home = homedir()): string {
  const normalizedHome = resolve(home)
  return file.startsWith(normalizedHome + sep)
    ? '~/' + file.slice(normalizedHome.length + 1).replaceAll('\\', '/')
    : file
}
