import type { IsolatedMcp } from './chat-api.mts'

export function mcpCounts(items:IsolatedMcp['items']) {
  const local=items.filter(item=>item.status!=='account-only')
  return {total:local.length,enabled:local.filter(item=>item.status!=='available').length}
}
export function mcpToggle(status:IsolatedMcp['items'][number]['status']) {
  return status==='account-only'?undefined:status==='available'?'enable':'disable'
}
