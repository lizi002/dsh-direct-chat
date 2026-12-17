import { randomUUID } from 'node:crypto'
import type { ResetCreditRequest } from '../engines/types.mjs'
import { isObject } from './http.mjs'

function text(value: unknown, length = 120) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, length) || undefined : undefined
}

function identifier(value: unknown) {
  return typeof value === 'string' && value.length <= 1024 && value.trim() ? value : undefined
}

// Native identifiers never travel to the browser. Each reading replaces all
// previous actions; the same action ID is also the native idempotency key.
export function prepareResetCredits(value: unknown, engineId: string, profile: string, canConsume: boolean, now: number) {
  if (!isObject(value)) return
  const { availableCount, credits } = value
  if (typeof availableCount !== 'number' || !Number.isSafeInteger(availableCount) || availableCount < 0) return
  const accountKey = identifier(value.accountKey)
  const accountLabel = [profile, text(value.accountLabel)].filter(Boolean).join(' · ')
  const actions = new Map<string, Omit<ResetCreditRequest, 'assertCurrent'> & { expiresAt?: number }>()
  const issue = (creditId?: string, expiresAt?: number) => {
    if (!canConsume || !accountKey || !availableCount) return
    const idempotencyKey = randomUUID()
    actions.set(idempotencyKey, { idempotencyKey, accountKey, availableCount, creditId, expiresAt })
    return idempotencyKey
  }
  const seen = new Set<string>()
  const rows: unknown[] = Array.isArray(credits) ? credits : []
  const summary = credits === undefined ? { availableCount, accountLabel, actionId: issue() } : {
    availableCount, accountLabel, credits: rows.slice(0, 100).flatMap(row => {
      if (!isObject(row)) return []
      const id = identifier(row.id)
      const { expiresAt } = row
      if (!id || seen.has(id) || seen.size >= availableCount || (expiresAt !== undefined &&
        (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= now || expiresAt > 8.64e15))) return []
      seen.add(id)
      return [{ title: text(row.title), description: text(row.description, 500), expiresAt, actionId: issue(id, expiresAt) }]
    }),
  }
  const lockKey = accountKey && JSON.stringify([engineId, accountKey])
  return { summary, lockKey, actions }
}
