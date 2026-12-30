import {
  Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type RefObject,
} from 'react'
import { createPortal } from 'react-dom'
import {
  focusWithoutRing, IconCheckOutlineRegular, IconChevronDownOutlineRegular, IconChevronLeftOutlineRegular, IconChevronRightOutlineRegular,
  IconCloseFillRegular, IconDataOutlineRegular, Input, isMobileDevice, MenuGroup, MenuSurface, observeStickyMenuGroups,
  IconEllipsisOutlineRegular, IconRefreshOutlineRegular, StateDot, Tag, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { TextSearchIndex } from '@deepseek-ai/dsh-util-text-search'
import type { commandEntries } from './composer-commands.mts'
import { configGroups } from './composer-state.mts'
import { useModelControl, type ComposerControls, type ModelView } from './composer-controls.ts'
import { connectionOrder, orderedChoices } from './connection-menu.mts'
import type { SessionState } from './session-events.mts'
import type { Translate } from './SidebarActions.tsx'

type Option = Pick<NonNullable<SessionState['options']>[number], 'id' | 'currentValue' | 'options'>
type Choice = ReturnType<typeof configGroups>[number]['choices'][number]
type Pane = 'root' | 'model' | 'title' | 'effort' | 'speed'
type Props = {
  titleModel?: Option; engine?: string; dshProvider?: boolean; controls: ComposerControls; model?: Option; effort?: Option; speed?: Option
  dshRoutePolicy?: 'direct' | 'converted'; dshRouteBlocked?: boolean
  changeDshRoute?(policy: 'auto' | 'direct' | 'converted'): Promise<boolean>
  commands: readonly Pick<ReturnType<typeof commandEntries>[number], 'name' | 'description'>[]
  chooseCommand(name: string): void; change(id: string, value: string): Promise<boolean>
  refreshModels?(force: boolean): Promise<unknown>
  triggerRef?: RefObject<HTMLButtonElement | null>; disabled: boolean; t: Translate
}

export function ModelConfigMenu({ titleModel, engine, dshProvider, dshRoutePolicy, dshRouteBlocked, changeDshRoute, controls, model, effort, speed, commands, chooseCommand, change, refreshModels, triggerRef, disabled, t }: Props) {
  const [pane, setPane] = useState<Pane | null>(null)
  const [query, setQuery] = useState('')
  const [highlight, setHighlight] = useState<number | null>(null)
  const [selection, setSelection] = useState<{ id: string; value: string } | null>(null)
  const [changingRoute, setChangingRoute] = useState(false)
  const selecting = selection !== null
  const saving = useRef(false)
  const loading = useRef(false)
  const [refreshing, setRefreshing] = useState(false)
  const [refreshFailed, setRefreshFailed] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const setTriggerRef = (node: HTMLButtonElement | null) => {
    trigger.current = node
    if (triggerRef) triggerRef.current = node
  }
  const menu = useRef<HTMLDivElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const scroll = useRef<HTMLDivElement>(null)
  const returnTo = useRef<Pane | null>(null)
  const id = useId().replace(/[^a-z\d-]/gi, '')
  const anchor: CSSProperties & { '--dchat-model-anchor': string } = { '--dchat-model-anchor': `--dchat-model-${id}` }
  const modelGroups = useMemo(() => configGroups(model), [model])
  const effortGroups = useMemo(() => configGroups(effort), [effort])
  const speedGroups = useMemo(() => configGroups(speed), [speed])
  const models = useMemo(() => modelGroups.flatMap(group => group.choices), [modelGroups])
  const titleGroups = useMemo(() => configGroups(titleModel).map(group => ({...group,
    choices: group.choices.map(choice => choice.value === 'session' ? {...choice,name:t('model.titleDefault')} : choice),
  })), [titleModel,t])
  const selectedValue = (option?: Option) => dshProvider && selection && selection.id === option?.id ? selection.value : option?.currentValue
  const currentChoice = models.find(choice => choice.value === selectedValue(model))
  const currentModel = currentChoice?.name
  const routeLabel = currentChoice?.routeMode === 'converted' && t('model.route.converted')
  const routeHint = currentChoice?.routeMode && t('model.route.' + currentChoice.routeMode)
  const efforts = useMemo(() => effortGroups.flatMap(group => group.choices), [effortGroups])
  const effortChoice = efforts.find(choice => choice.value === selectedValue(effort))
  const currentEffort = effortChoice?.name
  const speeds = useMemo(() => speedGroups.flatMap(group => group.choices), [speedGroups])
  const speedValue = selectedValue(speed)
  const speedChoice = speeds.find(choice => choice.value === speedValue)
  const currentSpeed = speedChoice?.name
  const modelLabel = model && (currentModel ?? t('model.choose'))
  const effortLabel = effort && (currentEffort ?? t('model.effort'))
  const speedLabel = speed && (currentSpeed ?? t('model.speed'))
  const activeSpeedBadge = speed && speedValue && speedValue !== 'default' ? currentSpeed : undefined
  const label = currentModel && currentEffort ? t('model.currentEffort', { model: currentModel, effort: currentEffort })
    : currentModel ? t('model.current', { model: currentModel }) : modelLabel ?? effortLabel ?? speedLabel
  const titleChoice = titleGroups.flatMap(group => group.choices).find(choice => choice.value === selectedValue(titleModel))
  const canRefresh = pane === 'model' && Boolean(refreshModels)
  const showSearch = canRefresh || ((pane === 'model' || pane === 'title') && models.length > 4)
  const menuOrder = useRef<Record<'model' | 'title', ReturnType<typeof connectionOrder>> | null>(null)
  const indexed = useMemo(() => {
    if (pane !== 'model' && pane !== 'title') return []
    return (pane === 'title' ? titleGroups : modelGroups).map(group => {
      const choices = orderedChoices(group.choices, menuOrder.current?.[pane], 'value')
      return { group, choices, index: new TextSearchIndex(choices, choice => ({ fuzzy: [choice.name, choice.value] })) }
    })
  }, [pane, titleGroups, modelGroups])
  const groups = useMemo(() => {
    if (pane === 'effort') return effortGroups
    if (pane === 'speed') return speedGroups
    if (pane !== 'model' && pane !== 'title') return []
    return indexed.map(({ group, choices, index }) => ({ ...group, choices: showSearch && query.trim() ? index.search(query) : choices }))
      .filter(group => group.choices.length > 0)
  }, [pane, effortGroups, speedGroups, indexed, showSearch, query])
  const choices = useMemo(() => groups.flatMap(group => group.choices), [groups])
  const activeOption = pane === 'effort' ? effort : pane === 'speed' ? speed : pane === 'title' ? titleModel : model
  const selectedIndex = choices.findIndex(choice => choice.value === activeOption?.currentValue)
  const activeIndex = Math.min(highlight ?? Math.max(0, selectedIndex), choices.length - 1)
  const open = pane !== null
  const hasRoot = Boolean(currentModel) || Boolean(speed) || commands.length > 0

  const close = (restoreFocus = false) => {
    if (restoreFocus && trigger.current) focusWithoutRing(trigger.current, { preventScroll: true })
    setPane(null)
  }
  const refresh = async (force: boolean) => {
    if (!refreshModels || loading.current || disabled || saving.current) return
    loading.current = true
    setRefreshing(true)
    setRefreshFailed(false)
    try { await refreshModels(force) }
    catch { setRefreshFailed(force) }
    finally { loading.current = false; setRefreshing(false) }
  }
  const show = (next: Pane) => {
    if (!pane) menuOrder.current = dshProvider ? {
      model:connectionOrder(models,model?.currentValue,'value'),
      title:connectionOrder(titleGroups.flatMap(group => group.choices),titleModel?.currentValue,'value'),
    } : null
    setQuery('')
    setHighlight(null)
    returnTo.current = null
    setPane(next)
    if (next === 'model') void refresh(false)
  }
  const back = () => {
    if (!hasRoot || pane === 'root') {
      close(true)
    } else {
      returnTo.current = pane
      setPane('root')
    }
  }
  const applyRoute = async (policy: 'auto' | 'direct' | 'converted') => {
    if (disabled || selecting || changingRoute || !changeDshRoute) return
    setChangingRoute(true)
    try {
      await changeDshRoute(policy)
    } finally {
      setChangingRoute(false)
    }
  }
  const dshEngine = Boolean(dshProvider && ['claude', 'codex', 'agy'].includes(engine ?? ''))
  const showRouteNote = dshEngine && (currentChoice?.routeMode === 'converted' || dshRoutePolicy !== undefined || Boolean(dshRouteBlocked))
  const routeNoteText = dshRouteBlocked
    ? t('model.route.note.blocked')
    : currentChoice?.routeMode === 'converted'
      ? t('model.route.note.' + engine)
      : t('model.route.note.pinnedDirect')
  const openPane = hasRoot ? 'root' : model ? 'model' : effort ? 'effort' : 'speed'

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Node ? event.target : null
      if (!root.current?.contains(target) && !menu.current?.contains(target)) setPane(null)
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [open])
  useEffect(() => {
    if (disabled && !selecting) setPane(null)
  }, [disabled, selecting])
  useLayoutEffect(() => {
    if (!pane) return
    if (pane === 'root') {
      if (returnTo.current) menu.current?.querySelector<HTMLButtonElement>(`[data-pane="${returnTo.current}"]`)?.focus({ preventScroll: true })
      returnTo.current = null
    } else if (showSearch && !isMobileDevice()) {
      search.current?.focus({ preventScroll: true })
    } else {
      const checked = menu.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')
      const first = menu.current?.querySelector<HTMLButtonElement>('[role="menuitemradio"]')
      const initial = checked ?? first ?? trigger.current
      initial?.focus({ preventScroll: true })
    }
  }, [pane, showSearch])
  useEffect(() => {
    if (scroll.current && groups.some(group => group.name)) return observeStickyMenuGroups(scroll.current)
  }, [groups])
  useLayoutEffect(() => {
    if (showSearch && activeIndex >= 0) {
      scroll.current?.querySelector(`[data-choice="${activeIndex}"]`)?.scrollIntoView({ block: 'nearest' })
    }
  }, [showSearch, activeIndex, choices])

  const save = async (option: Option, choice: Choice) => {
    if (disabled || saving.current || choice.value === option.currentValue) return false
    saving.current = true
    setSelection({ id: option.id, value: choice.value })
    try {
      return await change(option.id, choice.value)
    } finally {
      saving.current = false
      setSelection(null)
    }
  }
  const choose = async (choice: Choice) => {
    if (disabled || saving.current || !activeOption) return
    if (choice.value === activeOption.currentValue) return close(true)
    if (trigger.current) focusWithoutRing(trigger.current, { preventScroll: true })
    if (dshProvider) close(true)
    const applied = await save(activeOption, choice)
    if (!dshProvider && applied) close(true)
  }
  const view = useMemo<ModelView | undefined>(() => {
    if (!controls.mountModel || !currentChoice || (effort && !effortChoice)) return
    const groups = modelGroups.map(group => ({
      name: group.name ?? t('model'),
      choices: group.choices.map(({value, name, routeMode}) => ({
        value, name: routeMode === 'converted' ? `${name} · ${t('model.route.converted')}` : name,
      })),
    }))
    return {
      groups, model: currentChoice.value, disabled: disabled || selecting,
      efforts: efforts.map(({name, value}) => ({name, value})), effort: effortChoice?.value,
    }
  }, [controls, currentChoice, effort, effortChoice, modelGroups, efforts, disabled, selecting, t])
  const {host, mounted} = useModelControl(controls.mountModel, view, {
    refresh: () => refresh(false),
    async select(kind, value) {
      const option = kind === 'model' ? model : effort
      const choice = (kind === 'model' ? models : efforts).find(item => item.value === value)
      if (choice && option) await save(option, choice)
    },
  })
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.ctrlKey || event.altKey || event.metaKey) return
    const { key, shiftKey, target } = event
    if (!open) {
      if (key === 'ArrowDown' && !disabled) {
        event.preventDefault()
        show(openPane)
      }
      return
    }
    if (key === 'Escape' || (key === 'Tab' && shiftKey)) {
      event.preventDefault()
      if (!event.repeat) back()
      return
    }
    const rows = Array.from(menu.current?.querySelectorAll<HTMLButtonElement>('button[role]:not(:disabled)') ?? [])
    const hasSearchFocus = showSearch && target === search.current
    if (key === 'Tab' || (key === 'Enter' && hasSearchFocus)) {
      if (hasSearchFocus && !choices[activeIndex]) return
      const row = rows.find(item => item === target)
      if (hasSearchFocus || row || target === trigger.current) {
        event.preventDefault()
        if (hasSearchFocus) choose(choices[activeIndex])
        else if (row) row.click()
        else (showSearch ? search.current : rows.find(item => item.getAttribute('aria-checked') === 'true') ?? rows[0])?.focus()
      }
      return
    }
    if (key !== 'ArrowDown' && key !== 'ArrowUp') return
    event.preventDefault()
    const step = key === 'ArrowDown' ? 1 : -1
    if (showSearch && choices.length > 0 && !disabled) {
      setHighlight((activeIndex + step + choices.length) % choices.length)
      search.current?.focus({ preventScroll: true })
    } else if (rows.length > 0) {
      const from = rows.findIndex(item => item === target)
      const next = from < 0 ? (step > 0 ? 0 : rows.length - 1) : (from + step + rows.length) % rows.length
      rows[next].focus()
    }
  }
  const changeQuery = (value: string) => {
    setQuery(value)
    setHighlight(0)
  }
  const menuLabel = model && (effort || speed) ? t('model.menu') : t(model ? 'model' : effort ? 'thought_level' : 'model.speed')
  let choiceIndex = 0
  return <>
  {controls.mountModel && <div className="dchat-model-control" ref={host} />}
  <div ref={root} data-slot={controls.nativeComposerHooks ? 'conversation.input.model' : undefined} className="dchat-model" onKeyDown={onKeyDown} onBlur={event => {
    if (event.relatedTarget && !root.current?.contains(event.relatedTarget) && !menu.current?.contains(event.relatedTarget)) close()
  }} onMouseDown={event => {
    if (event.target instanceof Element && event.target.closest('button')) event.preventDefault()
  }}>
    <button ref={setTriggerRef} className="dchat-model-trigger" style={anchor} type="button"
      disabled={disabled && !selecting} aria-disabled={selecting || undefined} aria-busy={selecting}
      aria-label={mounted ? menuLabel : [label, activeSpeedBadge, routeLabel].filter(Boolean).join(' · ')}
      title={mounted ? menuLabel : [modelLabel, effortLabel, activeSpeedBadge, routeHint].filter(Boolean).join(' · ')}
      aria-haspopup="menu" aria-expanded={open} aria-controls={open ? `dchat-model-menu-${id}` : undefined}
      onClick={() => {
        if (disabled || selecting) return
        trigger.current?.focus()
        if (open) close(true)
        else show(openPane)
      }}>
      {mounted ? <IconEllipsisOutlineRegular size={16} /> : <>
        <IconDataOutlineRegular className="dchat-model-icon" size={16} />
        {modelLabel && <span className="dchat-model-name">{modelLabel}</span>}
        {routeLabel && <Tag tone="neutral" className="dchat-route-mode">{routeLabel}</Tag>}
        {effortLabel && <span className="dchat-model-effort">{effortLabel}</span>}
        {activeSpeedBadge && <span className="dchat-model-speed">{activeSpeedBadge}</span>}
        {selecting && !dshProvider ? <StateDot state="ongoing" /> : <IconChevronDownOutlineRegular className="dchat-model-chevron" size={12} />}
      </>}
    </button>
    {open && createPortal(<Fragment>
      <div className="dchat-sheet-backdrop" aria-hidden="true" onClick={() => close(true)} />
      <MenuSurface ref={menu} className="dchat-model-menu" style={anchor}
      id={`dchat-model-menu-${id}`} role={showSearch ? 'group' : 'menu'} aria-label={menuLabel}
      aria-busy={selecting}>
      {pane === 'root' ? <>
        {model && <button className="dchat-model-cell" type="button" role="menuitem" data-pane="model" onClick={() => show('model')}>
          <span>{t('model')}</span><span>{[modelLabel, routeLabel].filter(Boolean).join(' · ')}</span><IconChevronRightOutlineRegular size={12} />
        </button>}
        {effort && <button className="dchat-model-cell" type="button" role="menuitem" data-pane="effort" onClick={() => show('effort')}>
          <span>{t('model.effort')}</span><span>{effortLabel}</span><IconChevronRightOutlineRegular size={12} />
        </button>}
        {speed && <button className="dchat-model-cell" type="button" role="menuitem" data-pane="speed" onClick={() => show('speed')}>
          <span>{t('model.speed')}</span><span>{speedLabel}</span><IconChevronRightOutlineRegular size={12} />
        </button>}
        {titleModel && <button className="dchat-model-cell" type="button" role="menuitem" data-pane="title" onClick={() => show('title')}>
          <span>{t('model.titleModel')}</span><span>{titleChoice?.name}</span><IconChevronRightOutlineRegular size={12} />
        </button>}
        {showRouteNote && <div className="dchat-route-note">
          <span>{routeNoteText}</span>
          {changeDshRoute && <div className="dchat-route-actions">
            {(dshRouteBlocked || dshRoutePolicy === 'converted' || (currentChoice?.routeMode === 'converted' && dshRoutePolicy === 'direct')) ? (
              <button type="button" role="menuitem" className="dchat-route-action-btn"
                disabled={disabled || selecting || changingRoute}
                onClick={() => void applyRoute('auto')}>
                {t('model.route.action.resetAuto')}
              </button>
            ) : currentChoice?.routeMode === 'converted' ? (
              <button type="button" role="menuitem" className="dchat-route-action-btn"
                disabled={disabled || selecting || changingRoute}
                onClick={() => void applyRoute('direct')}>
                {t('model.route.action.tryDirect')}
              </button>
            ) : dshRoutePolicy === 'direct' ? <>
              <button type="button" role="menuitem" className="dchat-route-action-btn"
                disabled={disabled || selecting || changingRoute}
                onClick={() => void applyRoute('auto')}>
                {t('model.route.action.resetAuto')}
              </button>
              <button type="button" role="menuitem" className="dchat-route-action-btn"
                disabled={disabled || selecting || changingRoute}
                onClick={() => void applyRoute('converted')}>
                {t('model.route.action.useConverted')}
              </button>
            </> : null}
          </div>}
        </div>}
        {commands.map(command => <button className="dchat-model-cell dchat-model-command" key={command.name}
          type="button" role="menuitem" title={command.description} onClick={() => {
            close()
            chooseCommand(command.name)
          }}>
          <span>{t(`model.${command.name}`)}</span>
          <span>
            {command.name === 'swarm' && <small>{t('model.swarmUsage')}</small>}
            <code>/{command.name}</code>
          </span>
        </button>)}
      </> : <>
        {hasRoot && <button type="button" className="dchat-model-back" onClick={back}>
          <IconChevronLeftOutlineRegular size={14} />
          <span>{pane === 'model' ? t('model') : pane === 'effort' ? t('model.effort') : pane === 'speed' ? t('model.speed') : t('model.titleModel')}</span>
        </button>}
        {showSearch && <div className="dchat-model-search" data-query={Boolean(query) || undefined} data-refresh={canRefresh || undefined}>
          <Input ref={search} type="text" role="searchbox" className="dchat-model-search-input" value={query}
            aria-label={t('model.search')} placeholder={t('model.search')} readOnly={disabled}
            aria-controls={`dchat-model-results-${id}`}
            aria-activedescendant={activeIndex < 0 ? undefined : `dchat-model-${id}-${activeIndex}`}
            onChange={event => changeQuery(event.target.value)} />
          {query && <button type="button" className="dchat-model-clear" aria-label={t('model.clearSearch')} disabled={disabled} onClick={() => {
            changeQuery('')
            search.current?.focus()
          }}><IconCloseFillRegular size={16} /></button>}
          {canRefresh && <Tooltip label={t('model.refresh')} side="top" portal>
            <button type="button" aria-label={t('model.refresh')} aria-busy={refreshing}
              disabled={disabled || selecting || refreshing} onClick={() => void refresh(true)}>
              {refreshing ? <StateDot state="ongoing" /> : <IconRefreshOutlineRegular size={16} />}
            </button>
          </Tooltip>}
        </div>}
        {canRefresh && refreshFailed && <span className="dchat-model-empty" role="status">{t('model.refreshFailed')}</span>}
        <div ref={scroll} id={`dchat-model-results-${id}`} className="dchat-model-choices scrollable"
          data-searchable={showSearch || undefined}
          role={showSearch ? 'menu' : undefined} aria-label={showSearch ? t('model') : undefined}>
          {groups.map(({ name, choices: groupChoices }, groupIndex) => {
            const rows = groupChoices.map(choice => {
              const index = choiceIndex++
              const selected = index === selectedIndex
              return <button key={choice.value} type="button" role="menuitemradio" aria-checked={selected}
                id={`dchat-model-${id}-${index}`} data-choice={index}
                data-highlighted={showSearch && index === activeIndex ? '' : undefined} className="dchat-model-option"
                disabled={disabled || selecting} tabIndex={showSearch ? -1 : 0}
                onMouseMove={showSearch ? () => setHighlight(index) : undefined} onClick={() => choose(choice)}>
                <span title={[choice.description || choice.name, choice.routeMode && t('model.route.' + choice.routeMode)].filter(Boolean).join(' · ')}>{choice.name}</span>
                {pane !== 'effort' && pane !== 'speed' && choice.routeMode === 'converted' && <Tag tone="neutral" className="dchat-route-mode">{t('model.route.' + choice.routeMode)}</Tag>}
                {selection?.value === choice.value ? <StateDot state="ongoing" /> : selected && <IconCheckOutlineRegular size={14} />}
              </button>
            })
            return name ? <MenuGroup key={groupIndex} label={name}>{rows}</MenuGroup> : rows
          })}
        </div>
        {showSearch && choices.length === 0 && <span className="dchat-model-empty" role="status">{t('model.noMatches')}</span>}
      </>}
    </MenuSurface></Fragment>, document.body)}
  </div>
  </>
}
