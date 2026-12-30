import { useEffect, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import { profileMcp, type IsolatedMcp, type McpChange } from './chat-api.mts'
import { mcpCounts, mcpToggle } from './isolated-mcp.mts'
import type { Translate } from './SidebarActions.tsx'

type Props = {engineId:string;profileId:string;initial?:IsolatedMcp;compact?:boolean;t:Translate;onChanged():void}

export function IsolatedMcpPanel({engineId,profileId,initial,compact=false,t,onChanged}:Props) {
  const [info,setInfo]=useState(initial)
  const [failed,setFailed]=useState(false)
  const [busy,setBusy]=useState(false)
  useEffect(()=>{
    if (initial) return
    const controller=new AbortController()
    profileMcp(engineId,profileId,undefined,controller.signal).then(
      data=>{if (!controller.signal.aborted) setInfo(data)},
      ()=>{if (!controller.signal.aborted) setFailed(true)})
    return ()=>controller.abort()
  },[engineId,profileId,initial])
  async function update(change?:McpChange) {
    setBusy(true)
    try {
      setInfo(await profileMcp(engineId,profileId,change))
      setFailed(false)
      if (change) onChanged()
    } catch { setFailed(true) }
    finally { setBusy(false) }
  }
  if (!failed && !info?.items.length) return null
  const counts=info ? mcpCounts(info.items) : {total:0,enabled:0}
  const pending=info ? info.items.filter(item=>item.status==='available' || item.status==='outdated').length : 0
  const body=<>
    {failed && <div role="alert">{t('isolatedMcp.error')} <Button size="sm" variant="outline" disabled={busy}
      onClick={()=>void update()}>{t('isolatedMcp.retry')}</Button></div>}
    {info && <>
      {!compact && <div className="dchat-isolated-mcp-head">
        <div className="dchat-isolated-mcp-head-text">
          {initial && <strong>{t('isolatedMcp.title',{name:info.profileName})}</strong>}
          <span>{t('isolatedMcp.counts',counts)}</span>
        </div>
        {pending>1 && <Button size="sm" variant="outline" disabled={busy || failed}
          onClick={()=>void update({action:'sync-all'})}>{t('isolatedMcp.syncAll')}</Button>}
      </div>}
      <p className="dchat-profile-field-hint">{t('isolatedMcp.notice')}</p>
      {info.hasActiveAdapter && <span role="status">{t('isolatedMcp.reconnect')}</span>}
      {info.items.map(({name,status,transport})=>{
        const action=mcpToggle(status)
        return <div className="dchat-isolated-mcp-row" key={name}>
          <label><input type="checkbox" checked={status!=='available'} disabled={!action || busy || failed}
            onChange={()=>action && void update({name,action})}/>{name}</label>
          <span className="dchat-profile-field-hint">{transport} · {t('isolatedMcp.'+status)}</span>
          {status==='outdated' && <Button size="sm" variant="outline" disabled={busy || failed}
            onClick={()=>void update({name,action:'sync'})}>{t('isolatedMcp.sync')}</Button>}
        </div>
      })}
    </>}
  </>
  if (compact && info && !failed) {
    return <details className="dchat-isolated-mcp dchat-isolated-mcp--compact" aria-busy={busy}>
      <summary className="dchat-isolated-mcp-summary">
        <span>{pending>0 ? t('isolatedMcp.compactPending',{...counts,pending}) : t('isolatedMcp.compactSummary',counts)}</span>
        {pending>0 && <Button size="sm" variant="outline" disabled={busy}
          onClick={event=>{event.preventDefault();event.stopPropagation();void update({action:'sync-all'})}}>
          {t('isolatedMcp.syncAll')}
        </Button>}
      </summary>
      <div className="dchat-isolated-mcp-body">{body}</div>
    </details>
  }
  return <section className="dchat-isolated-mcp" aria-busy={busy}>{body}</section>
}
