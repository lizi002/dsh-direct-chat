import { useEffect, useId, useState } from 'react'
import {
  Button, Checkbox, IconCheckOutlineRegular, IconChevronDownOutlineRegular, IconEditOutlineRegular,
  IconPlusOutlineRegular, IconTrashOutlineRegular, Input, Modal, Tag,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { mcpEngines, type McpEngine } from '../shared/session-config-mcp.mjs'
import {
  configError, defaultMcpBinding, filterConfigOptions, isBinding, mcpBinding, mcpCopyTargets, mcpOwners,
  mcpPartialOwners, requestConfigs, SESSION_CONFIG_PREVIEW_LIMIT, SESSION_CONFIG_SKILL_SEARCH_THRESHOLD,
  showMcpBindingControl, sliceConfigPreview,
  type Binding, type Config, type ConfigChange, type ConfigSnapshot, type Draft,
} from './session-config-settings.mts'
import type { SessionConfigMenuControl } from './session-config-menus.tsx'
import type { createEngineCatalog } from './engine-catalog.mts'

const fields = ['skills', 'mcpServers'] as const
const engineShortLabel: Record<McpEngine, string> = { claude: 'Claude', codex: 'Codex', agy: 'AGY' }
const blankConfig: Draft = { name: '', skills: [], mcpServers: [], mcpBindings: {} }
type Props = {
  active?: boolean
  sessionConfig?: SessionConfigMenuControl
  onApplied?(): void
  engineSource: Pick<ReturnType<typeof createEngineCatalog>, 'getSnapshot' | 'refreshAfterChange'>
  t(key: string, params?: Record<string, string>): string
}
type Notice = { key: string; params?: Record<string, string>; error?: boolean; status?: number }

export function SessionConfigSettings({ active = true, sessionConfig, onApplied, engineSource, t }: Props) {
  const nameId = useId()
  const [snapshot, setSnapshot] = useState<ConfigSnapshot | null>(null)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [pendingDelete, setPendingDelete] = useState<Config | null>(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<Notice | null>(null)
  const [expandedFields, setExpandedFields] = useState<Record<string, boolean>>({})
  const [skillQuery, setSkillQuery] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    requestConfigs(undefined, controller.signal).then(next => {
      if (!controller.signal.aborted) setSnapshot(next)
    }, error => {
      if (!controller.signal.aborted) setNotice(configError(error, 'loadFailed'))
    })
    return () => controller.abort()
  }, [loadAttempt])

  const openDraft = (config: Config) => {
    if (config.readOnly) return
    setNotice(null)
    setSkillQuery('')
    setDraft({ ...config, mcpBindings: Object.fromEntries(config.mcpServers.map(name => [name, mcpBinding(config, name)])) })
  }

  const dismissDelete = () => {
    if (busy) return
    setPendingDelete(null)
    setNotice(null)
  }

  const toggle = (field: typeof fields[number], name: string, checked: boolean) => {
    setDraft(current => {
      if (!current || !snapshot) return current
      const next = { ...current, [field]: checked ? [...current[field], name] : current[field].filter(item => item !== name) }
      if (field === 'mcpServers' && checked && !Object.hasOwn(current.mcpBindings, name)) {
        next.mcpBindings = { ...current.mcpBindings, [name]: defaultMcpBinding() }
      }
      return next
    })
  }

  const setFieldSelection = (field: typeof fields[number], targetNames: readonly string[], selected: boolean) => {
    setDraft(current => {
      if (!current || !snapshot) return current
      if (selected) {
        const nextItems = [...new Set([...current[field], ...targetNames])]
        if (field !== 'mcpServers') return { ...current, [field]: nextItems }
        const nextBindings = { ...current.mcpBindings }
        for (const name of targetNames) {
          if (!Object.hasOwn(nextBindings, name)) nextBindings[name] = defaultMcpBinding()
        }
        return { ...current, [field]: nextItems, mcpBindings: nextBindings }
      }
      const drop = new Set(targetNames)
      return { ...current, [field]: current[field].filter(item => !drop.has(item)) }
    })
  }

  const mutate = async (payload: Exclude<ConfigChange, { action: 'copy-mcp' }>) => {
    if (busy || !snapshot || snapshot.configs.some(config => config.id === payload.id && config.readOnly)) return
    const saving = payload.action === 'save'
    setBusy(true)
    setNotice(null)
    try {
      const next = await requestConfigs(payload)
      setSnapshot(next)
      setSkillQuery('')
      setDraft(null)
      setPendingDelete(null)
      try {
        await engineSource.refreshAfterChange()
        if (engineSource.getSnapshot().status === 'error') throw new Error('Engine catalog refresh failed')
        setNotice({ key: saving ? 'saved' : 'deleted' })
      } catch {
        setNotice({ key: 'refreshFailed', error: true })
      }
    } catch (error) {
      setNotice(configError(error, saving ? 'saveFailed' : 'deleteFailed'))
    } finally {
      setBusy(false)
    }
  }

  const installMcp = async (name: string, from: McpEngine, to: McpEngine) => {
    if (busy || !snapshot) return
    setBusy(true)
    setNotice(null)
    try {
      const next = await requestConfigs({ action: 'copy-mcp', name, from, to })
      setSnapshot(next)
      try {
        await engineSource.refreshAfterChange()
        if (engineSource.getSnapshot().status === 'error') throw new Error('Engine catalog refresh failed')
        setNotice({ key: 'mcpCopied', params: { name, engine: engineShortLabel[to] } })
      } catch {
        setNotice({ key: 'refreshFailed', error: true })
      }
    } catch (error) {
      setNotice(configError(error, 'mcp_copy_failed'))
    } finally {
      setBusy(false)
    }
  }

  const save = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!draft) return
    const { id, name, skills, mcpServers } = draft
    const mcpBindings = Object.fromEntries(mcpServers.map(server => [server, mcpBinding(draft, server)]))
    if (name.trim()) void mutate({ action: 'save', ...(id === undefined ? {} : { id }), name: name.trim(), skills, mcpServers, mcpBindings })
  }

  const bindingLabel = (binding: Binding) => t(`sessionConfigs.mcpBinding.${binding}`)
  const feedback = notice && <p role={notice.error ? 'alert' : 'status'}
    className={notice.error ? 'dchat-settings-notice dchat-archive-error' : 'dchat-settings-notice'}
    data-tone={notice.error ? 'error' : 'info'}>
    {t(`sessionConfigs.${notice.key}`, notice.params)}{notice.status ? ` (HTTP ${notice.status})` : ''}
  </p>

  return <div className="dchat-settings-stack">
    {!pendingDelete && feedback}
    {!snapshot ? (notice ? <div className="dchat-editor-actions">
      <Button variant="outline" size="sm" onClick={() => { setNotice(null); setLoadAttempt(attempt => attempt + 1) }}>
        {t('archiveSettings.retry')}
      </Button>
    </div> : <p role="status">{t('sessionConfigs.loading')}</p>) : draft ? (
      <form className={sessionConfig ? 'dchat-config-editor dchat-config-editor--modal' : 'dchat-config-editor'} onSubmit={save} aria-busy={busy}>
        <div className="dchat-detail-topbar">
          <strong className="dchat-detail-title">{t(draft.id === undefined ? 'sessionConfigs.add' : 'sessionConfigs.editTitle')}</strong>
        </div>
        <div className="dchat-profile-field">
          <label htmlFor={nameId} className="dchat-profile-field-label">{t('sessionConfigs.name')}</label>
          <Input id={nameId} type="text" required autoFocus className="dchat-profile-input-wrap"
            value={draft.name} disabled={busy} onChange={event => setDraft({ ...draft, name: event.target.value })} />
        </div>
        {fields.map(field => {
          const available = snapshot[field]
          const options = [...new Set([...available, ...draft[field]])]
          const isMcp = field === 'mcpServers'
          const showSkillSearch = !isMcp && options.length > SESSION_CONFIG_SKILL_SEARCH_THRESHOLD
          const visibleOptions = isMcp ? options : filterConfigOptions(options, skillQuery)
          const allVisibleChecked = visibleOptions.length > 0 && visibleOptions.every(name => draft[field].includes(name))
          const anyVisibleChecked = visibleOptions.some(name => draft[field].includes(name))
          const showBulkActions = isMcp ? visibleOptions.length > 1 : visibleOptions.length > 0
          return <div key={field} className="dchat-profile-field" role="group" aria-label={t(`sessionConfigs.${field}`)}>
            <div className="dchat-config-field-head">
              <span className="dchat-config-field-title">
                <span className="dchat-profile-field-label">{t(`sessionConfigs.${field}`)}</span>
                {options.length > 0 && <span className="dchat-config-count">{draft[field].length}/{options.length}</span>}
              </span>
              {showBulkActions && (
                <span className="dchat-config-field-actions">
                  <button
                    type="button"
                    className="dchat-config-text-btn"
                    disabled={busy || allVisibleChecked}
                    onClick={() => setFieldSelection(field, visibleOptions, true)}
                  >
                    {t('sessionConfigs.selectAll')}
                  </button>
                  <button
                    type="button"
                    className="dchat-config-text-btn"
                    disabled={busy || !anyVisibleChecked}
                    onClick={() => setFieldSelection(field, visibleOptions, false)}
                  >
                    {t('sessionConfigs.clearSelection')}
                  </button>
                </span>
              )}
            </div>
            {showSkillSearch && (
              <Input
                type="search"
                className="dchat-config-search"
                value={skillQuery}
                disabled={busy}
                placeholder={t('sessionConfigs.filterSkills')}
                aria-label={t('sessionConfigs.filterSkills')}
                onChange={event => setSkillQuery(event.target.value)}
              />
            )}
            {options.length ? (isMcp ? (
              <div className="dchat-config-mcp-list">
                {options.map(name => {
                  const checked = draft[field].includes(name)
                  const owners = mcpOwners(snapshot, name)
                  const partial = mcpPartialOwners(snapshot, name)
                  const copyTargets = mcpCopyTargets(snapshot, name)
                  const binding = mcpBinding(draft, name)
                  const showBindingSelect = showMcpBindingControl(binding, owners)
                  const ownersTitle = owners.length > 0
                    ? t('sessionConfigs.mcpInstalledIn', { engines: owners.map(e => engineShortLabel[e]).join(' · ') })
                    : undefined
                  return <div key={name} className="dchat-mcp-check-item dchat-config-mcp-row" data-checked={checked || undefined}>
                    <div className="dchat-config-mcp-main" title={ownersTitle}>
                      <Checkbox disabled={busy} checked={checked}
                        label={available.includes(name) ? name : t('sessionConfigs.unavailable', { name })}
                        className="dchat-archive-engine" onChange={selected => toggle(field, name, selected)} />
                      {partial.length > 0 && (
                        <span className="dchat-config-mcp-scope-pill" aria-label={ownersTitle}>
                          {t('sessionConfigs.mcpOnlyIn', { engines: partial.map(e => engineShortLabel[e]).join('/') })}
                        </span>
                      )}
                    </div>
                    {(copyTargets.length > 0 || (checked && showBindingSelect)) && <div className="dchat-config-mcp-actions">
                      {copyTargets.map(({ to, from }) => <Button key={to} type="button" size="sm" variant="outline"
                        className="dchat-config-install-btn" disabled={busy}
                        title={t('sessionConfigs.mcpInstallTitle', { name, from: engineShortLabel[from], to: engineShortLabel[to] })}
                        onClick={() => void installMcp(name, from, to)}>
                        +{engineShortLabel[to]}
                      </Button>)}
                      {checked && showBindingSelect && <span className="dchat-select-wrap dchat-config-mcp-select">
                        <select
                          aria-label={t('sessionConfigs.mcpBindingLabel', { name })} value={binding} disabled={busy}
                          onChange={event => {
                            const value = event.target.value
                            if (isBinding(value)) setDraft(current => current && ({ ...current, mcpBindings: { ...current.mcpBindings, [name]: value } }))
                          }}>
                          {mcpEngines.filter(origin => owners.includes(origin) || origin === binding).map(origin =>
                            <option key={origin} value={origin} disabled={!owners.includes(origin)}>
                              {owners.includes(origin) ? bindingLabel(origin) : t('sessionConfigs.unavailable', { name: bindingLabel(origin) })}
                            </option>)}
                          <option value="engine">{bindingLabel('engine')}</option>
                        </select>
                        <IconChevronDownOutlineRegular size={12} className="dchat-select-chevron" aria-hidden="true" />
                      </span>}
                    </div>}
                  </div>
                })}
              </div>
            ) : (
              <div className="dchat-config-skill-box">
                {visibleOptions.length > 0 ? (
                  <div className="dchat-config-skill-grid">
                    {visibleOptions.map(name => (
                      <Checkbox
                        key={name}
                        disabled={busy}
                        checked={draft[field].includes(name)}
                        label={available.includes(name) ? name : t('sessionConfigs.unavailable', { name })}
                        className="dchat-archive-engine dchat-config-skill-check"
                        onChange={selected => toggle(field, name, selected)}
                      />
                    ))}
                  </div>
                ) : (
                  <p className="dchat-config-filter-empty">{t('sessionConfigs.noMatchingSkills')}</p>
                )}
              </div>
            )) : <p>{t('sessionConfigs.none')}</p>}
          </div>
        })}
        <div className="dchat-editor-actions">
          <Button type="submit" variant="primary" size="sm" disabled={busy || !draft.name.trim()}>
            {t(busy ? 'sharedAssets.saving' : 'sharedAssets.saveBtn')}
          </Button>
          <Button variant="outline" size="sm" disabled={busy} onClick={() => { setSkillQuery(''); setDraft(null); setNotice(null) }}>{t('cancel')}</Button>
        </div>
      </form>
    ) : <>
      <div className="dchat-config-topbar">
        <p className="dchat-config-subtitle">{t('sessionConfigs.intro')}</p>
        <Button variant="primary" size="sm" disabled={busy} onClick={() => { setNotice(null); setSkillQuery(''); setDraft(blankConfig) }}>
          <IconPlusOutlineRegular size={14} aria-hidden="true" />
          <span>{t('sessionConfigs.add')}</span>
        </Button>
      </div>
      {sessionConfig?.blockedReason && sessionConfig.blockedReason !== 'empty' && (
        <p role="status" className="dchat-config-session-hint">
          {t(`sessionConfigs.sessionBlocked.${sessionConfig.blockedReason}`)}
        </p>
      )}
      <ul className="dchat-config-list">
        {(() => {
          const isDefaultActive = sessionConfig?.selectedId === 'default'
          return (
            <li className="dchat-config-card dchat-config-card--default" data-config-card="default" data-selected={isDefaultActive ? '' : undefined}>
              <div className="dchat-config-card-head">
                <div className="dchat-config-card-title-group">
                  <strong className="dchat-config-card-title">{t('composer.sessionConfigDefault')}</strong>
                  <Tag tone="neutral">{t('sessionConfigs.builtin')}</Tag>
                  {isDefaultActive && (
                    <span className="dchat-config-active-pill">
                      <IconCheckOutlineRegular size={12} aria-hidden="true" />
                      {t('sessionConfigs.current')}
                    </span>
                  )}
                </div>
                {sessionConfig && !isDefaultActive && (
                  <div className="dchat-config-card-actions">
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={busy || sessionConfig.disabled}
                      onClick={() => {
                        sessionConfig.change('default')
                        onApplied?.()
                      }}
                    >
                      {t('sessionConfigs.use')}
                    </Button>
                  </div>
                )}
              </div>
              <p className="dchat-config-default-desc">{t('sessionConfigs.defaultDesc')}</p>
            </li>
          )
        })()}
        {snapshot.configs.map(config => {
          const sessionChoice = sessionConfig?.choices.find(choice => choice.id === config.id)
          const isCurrent = sessionConfig?.selectedId === config.id
          const missingList = sessionChoice?.missingMcpServers?.length ? sessionChoice.missingMcpServers.join(', ') : ''
          const nonEmptyFields = fields.filter(field => config[field].length > 0)
          return (
            <li className="dchat-config-card" key={config.id} data-config-card={config.id} data-selected={isCurrent ? '' : undefined}>
              <div className="dchat-config-card-head">
                <div className="dchat-config-card-title-group">
                  <strong className="dchat-config-card-title" title={config.name}>{config.name}</strong>
                  {isCurrent && (
                    <span className="dchat-config-active-pill">
                      <IconCheckOutlineRegular size={12} aria-hidden="true" />
                      {t('sessionConfigs.current')}
                    </span>
                  )}
                  {config.readOnly && <Tag tone="neutral">{t('sessionConfigs.readOnly')}</Tag>}
                  {sessionChoice?.unavailable && (
                    <Tag tone="neutral">
                      {missingList
                        ? t('composer.sessionConfigMissingTag', { missing: missingList })
                        : t('sessionConfigs.unavailable', { name: config.name })}
                    </Tag>
                  )}
                  {!sessionChoice?.unavailable && missingList && (
                    <Tag tone="neutral">{t('composer.sessionConfigMissingTag', { missing: missingList })}</Tag>
                  )}
                </div>
                <div className="dchat-config-card-actions">
                  {sessionConfig && !isCurrent && (
                    <Button
                      variant="outline"
                      size="sm"
                      className="dchat-config-use-btn"
                      disabled={busy || sessionConfig.disabled || !sessionChoice?.selectable}
                      title={!sessionChoice ? t('composer.sessionConfigUnsupportedSource') : undefined}
                      onClick={() => {
                        sessionConfig.change(config.id)
                        onApplied?.()
                      }}
                    >
                      {t('sessionConfigs.use')}
                    </Button>
                  )}
                  <button
                    type="button"
                    className="dchat-config-icon-btn"
                    aria-label={t('sessionConfigs.edit')}
                    title={t('sessionConfigs.edit')}
                    disabled={busy || config.readOnly}
                    onClick={() => openDraft(config)}
                  >
                    <IconEditOutlineRegular size={14} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="dchat-config-icon-btn dchat-config-icon-btn--danger"
                    aria-label={t('archiveSettings.delete')}
                    title={t('archiveSettings.delete')}
                    disabled={busy || config.readOnly}
                    onClick={() => { setNotice(null); setPendingDelete(config) }}
                  >
                    <IconTrashOutlineRegular size={14} aria-hidden="true" />
                  </button>
                </div>
              </div>
              {nonEmptyFields.length > 0 ? (
                <div className="dchat-config-meta-list">
                  {nonEmptyFields.map(field => {
                    const entries = config[field]
                    const expandKey = `${config.id}:${field}`
                    const expanded = Boolean(expandedFields[expandKey])
                    const { visible, hiddenCount } = sliceConfigPreview(entries, expanded)
                    const fieldLabel = field === 'mcpServers' ? t('sessionConfigs.mcpShort') : t('sessionConfigs.skills')
                    return (
                      <div key={field} className="dchat-config-meta-row" data-config-field={field}>
                        <span className="dchat-config-meta-label">{fieldLabel}</span>
                        <div className="dchat-config-tags">
                          {visible.map(name => {
                            if (field !== 'mcpServers') {
                              return <Tag key={name} tone="neutral" className="dchat-config-item-tag">{name}</Tag>
                            }
                            const owners = mcpOwners(snapshot, name)
                            const partial = mcpPartialOwners(snapshot, name)
                            const binding = mcpBinding(config, name)
                            const showBinding = showMcpBindingControl(binding, owners)
                            const primary = showBinding
                              ? t('sessionConfigs.mcpBindingSummary', { name, binding: bindingLabel(binding) })
                              : name
                            const title = owners.length > 0
                              ? `${primary} — ${t('sessionConfigs.mcpInstalledIn', { engines: owners.map(e => engineShortLabel[e]).join(' · ') })}`
                              : primary
                            return (
                              <Tag key={name} tone="neutral" className="dchat-config-item-tag" data-config-mcp={name}>
                                <span className="dchat-config-mcp-tag-inner" title={title}>
                                  <span>{primary}</span>
                                  {partial.length > 0 && (
                                    <span className="dchat-config-mcp-scope">
                                      {t('sessionConfigs.mcpOnlyIn', { engines: partial.map(e => engineShortLabel[e]).join('/') })}
                                    </span>
                                  )}
                                </span>
                              </Tag>
                            )
                          })}
                          {hiddenCount > 0 ? (
                            <button
                              type="button"
                              className="dchat-config-more-btn"
                              aria-label={t('sessionConfigs.showMoreAria', { count: String(hiddenCount) })}
                              onClick={() => setExpandedFields(prev => ({ ...prev, [expandKey]: true }))}
                            >
                              {t('sessionConfigs.showMore', { count: String(hiddenCount) })}
                            </button>
                          ) : entries.length > SESSION_CONFIG_PREVIEW_LIMIT && expanded ? (
                            <button
                              type="button"
                              className="dchat-config-more-btn"
                              onClick={() => setExpandedFields(prev => ({ ...prev, [expandKey]: false }))}
                            >
                              {t('sessionConfigs.showLess')}
                            </button>
                          ) : null}
                        </div>
                      </div>
                    )
                  })}
                </div>
              ) : (
                <p className="dchat-config-empty-preset">{t('sessionConfigs.emptyPreset')}</p>
              )}
            </li>
          )
        })}
      </ul>
      {snapshot.configs.length === 0 && (
        <p className="dchat-config-empty-hint">{t('sessionConfigs.emptyHint')}</p>
      )}
    </>}
    {active && pendingDelete && <Modal open
      title={t('sessionConfigs.deleteTitle')}
      description={t('sessionConfigs.deletePrompt', { name: pendingDelete.name })}
      className="dchat-sidebar-delete-dialog"
      contentClassName="dchat-sidebar-delete-content"
      closeLabel={t('close')}
      onClose={dismissDelete}
      footer={<div className="dchat-sidebar-delete-actions">
        <Button variant="outline" data-modal-autofocus disabled={busy} onClick={dismissDelete}>{t('cancel')}</Button>
        <Button variant="outline" className="dchat-sidebar-delete-action" disabled={busy}
          onClick={() => void mutate({ action: 'delete', id: pendingDelete.id })}>
          {t(busy ? 'sessionConfigs.deleting' : 'sessionConfigs.confirmDelete')}
        </Button>
      </div>}>
      {feedback}
    </Modal>}
  </div>
}
