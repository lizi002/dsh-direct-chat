import { useEffect, useRef, useState, type RefObject } from 'react'
import {
  Button, IconCheckOutlineRegular, IconChevronDownOutlineRegular, IconLinkOutlineRegular, IconPlusOutlineRegular,
  IconSettingsOutlineRegular, Menu, Tag, type MenuEntry,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { accountChoiceLabel, type Account } from './engine-catalog.mts'
import {
  describeSessionConfigOptions, sessionConfigButtonLabel,
  type SessionConfigBlockedReason, type SessionConfigChoiceItem,
} from './session-config-settings.mts'
import { connectionGroup, connectionOrder, orderedChoices } from './connection-menu.mts'
import { configGroups } from './composer-state.mts'
import type { SessionState } from './session-events.mts'
import type { Translate } from './SidebarActions.tsx'

export type SessionConfigChoice = SessionConfigChoiceItem
export type { SessionConfigBlockedReason }
export type SessionConfigMenuControl = {
  selectedId: string
  choices: readonly SessionConfigChoice[]
  hasAnyConfigs: boolean
  disabled: boolean
  blockedReason?: SessionConfigBlockedReason
  change(id: string): void
  manage?(): void
}

function configRowLabel(text: string, active: boolean, missingTag?: string) {
  return <span className="dchat-menu-item-row">
    <span className="dchat-menu-item-name">{text}</span>
    {missingTag && <Tag tone="neutral" className="dchat-route-tag">{missingTag}</Tag>}
    {active && <IconCheckOutlineRegular size={12} aria-hidden="true" />}
  </span>
}

function blockedHintText(reason: SessionConfigBlockedReason, t: Translate): string {
  switch (reason) {
    case 'unsupported': return t('composer.sessionConfigUnsupportedSource')
    case 'empty': return t('sessionPanel.configEmptyHint')
    case 'busy': return t('sessionPanel.configBlockedBusy')
    case 'readOnly': return t('sessionPanel.configBlockedReadOnly')
    case 'history': return t('sessionPanel.configBlockedHistory')
  }
}

export function buildSessionConfigMenuEntries(
  sessionConfig: SessionConfigMenuControl,
  { canManage = true, includeCheck = false, t }: { canManage?: boolean; includeCheck?: boolean; t: Translate },
): { items: MenuEntry[]; footer?: MenuEntry[]; selectedMenuId?: string } {
  const options = describeSessionConfigOptions({
    selectedId: sessionConfig.selectedId,
    choices: sessionConfig.choices,
    disabled: sessionConfig.disabled,
  })
  const items: MenuEntry[] = options.map(item => {
    if (item.kind === 'missing-selected') {
      return {
        id: item.id,
        label: configRowLabel(t('composer.sessionConfigUnavailable', { name: item.name }), includeCheck && item.active),
        disabled: true,
      }
    }
    if (item.kind === 'default') {
      return {
        id: item.id,
        label: configRowLabel(t('composer.sessionConfigDefault'), includeCheck && item.active),
        disabled: item.disabled,
      }
    }
    const missingList = item.missingMcpServers?.length ? item.missingMcpServers.join(', ') : ''
    const text = item.unavailable
      ? (missingList
        ? t('composer.sessionConfigMissing', { name: item.name, missing: missingList })
        : t('composer.sessionConfigUnavailable', { name: item.name }))
      : item.name
    const missingTag = !item.unavailable && missingList
      ? t('composer.sessionConfigMissingTag', { missing: missingList })
      : undefined
    return {
      id: item.id,
      label: configRowLabel(text, includeCheck && item.active, missingTag),
      disabled: item.disabled,
    }
  })
  if (sessionConfig.blockedReason) {
    items.push({
      type: 'label',
      id: '__cfg_hint__',
      text: blockedHintText(sessionConfig.blockedReason, t),
    })
  }
  const footer: MenuEntry[] | undefined = canManage && sessionConfig.manage
    ? [{ id: '__manage_configs__', label: t('composer.manageSessionConfigs'), icon: <IconSettingsOutlineRegular size={14} /> }]
    : undefined
  return { items, footer, selectedMenuId: '__cfg__:' + sessionConfig.selectedId }
}
type AccountProps = {
  engine?: string; account: Account & { switchBlockedReason?: string }; disabled: boolean
  change(id: string): void; manage?(): void
  sessionConfig?: SessionConfigMenuControl
  open?: boolean; onOpenChange?(open: boolean): void
  triggerRef?: RefObject<HTMLButtonElement | null>
  t: Translate
}
type AccountChoice = Parameters<typeof accountChoiceLabel>[0]

export function SessionAccount({
  engine, account, disabled, change, manage, sessionConfig, open: controlledOpen, onOpenChange, triggerRef, t,
}: AccountProps) {
  const [innerOpen, setInnerOpen] = useState(false)
  const isOpen = controlledOpen ?? innerOpen
  const setMenuOpen = (next: boolean) => {
    setInnerOpen(next)
    onOpenChange?.(next)
  }
  const canSwitch = account.canSwitch && !disabled && account.choices?.some(choice => choice.id !== account.id)
  const blocked = account.switchBlockedReason
  const canManage = Boolean(manage) && !disabled && blocked !== 'busy' && blocked !== 'readOnly'
  const hasConfigSection = Boolean(sessionConfig && (sessionConfig.choices.length > 0 || sessionConfig.selectedId !== 'default' || sessionConfig.hasAnyConfigs))
  const canManageConfigs = Boolean(sessionConfig?.manage) && !disabled && blocked !== 'busy' && blocked !== 'readOnly'
  const selectable = canSwitch || canManage || hasConfigSection || canManageConfigs
  useEffect(() => { if (!selectable) setMenuOpen(false) }, [selectable]) // eslint-disable-line react-hooks/exhaustive-deps
  const baseLabel = (item: AccountChoice) => accountChoiceLabel(item, t('engine.defaultAccount'))
  const profileLabel = (item: AccountChoice) => {
    const label = baseLabel(item)
    if (engine !== 'agy' || !account.choices?.some(other => other.id !== item.id && baseLabel(other) === label)) return label
    if (item.id === 'default') return label + ' · ' + t('engineSettings.agyNative')
    const suffix = account.choices.filter(other => other.id !== 'default' && baseLabel(other) === label).length > 1 ? ' ' + item.id : ''
    return label + ' · ' + t('engineSettings.agyIsolated') + suffix
  }
  const label = profileLabel(account)
  const activeConfigName = sessionConfig && sessionConfig.selectedId !== 'default'
    ? (sessionConfig.choices.find(choice => choice.id === sessionConfig.selectedId)?.name ?? sessionConfig.selectedId)
    : undefined
  const buttonLabel = sessionConfigButtonLabel(label, sessionConfig?.selectedId, sessionConfig?.choices)
  const reason = blocked && ['busy', 'history', 'readOnly', 'unavailable'].includes(blocked) ? t('engine.switch.' + blocked) : ''
  const title = [
    t('engine.profileLabel') + ' · ' + label,
    activeConfigName ? `${t('composer.sessionConfig')}: ${activeConfigName}` : '',
    reason,
  ].filter(Boolean).join(' — ')
  const choices = account.choices?.length ? account.choices : [account]
  const order = useRef<ReturnType<typeof connectionOrder> | undefined>(undefined)
  const items: MenuEntry[] = []
  for (const group of ['dsh','native','isolated','env']) {
    const rows = orderedChoices(choices.filter(choice => connectionGroup(choice) === group),order.current)
    if (!rows.length) continue
    items.push({type:'label',id:'group-' + group,text:t('engine.sources.' + group)}, ...rows.map(choice => ({
      id: choice.id,
      label: <span className="dchat-menu-item-row" title={choice.routeMode === 'converted' ? t('model.route.note.' + engine) : undefined}>
        <span className="dchat-menu-item-name">{profileLabel(choice)}</span>
        {choice.routeMode === 'converted' && <Tag tone="neutral" className="dchat-route-tag">{t('model.route.converted')}</Tag>}
      </span>,
      disabled: !canSwitch && choice.id !== account.id,
    })))
  }
  const footer: MenuEntry[] = []
  if (hasConfigSection && sessionConfig) {
    const built = buildSessionConfigMenuEntries(sessionConfig, { canManage: canManageConfigs, includeCheck: true, t })
    const configEntries: MenuEntry[] = [
      ...built.items,
      ...(built.footer?.length ? [{ type: 'separator' as const, id: 'cfg-manage-sep' }, ...built.footer] : []),
    ]
    const activeConfigLabel = activeConfigName ?? t('composer.sessionConfigDefault')
    footer.push({
      id: '__cfg_submenu__',
      label: <span className="dchat-menu-item-row">
        <span className="dchat-menu-item-name">{t('composer.sessionConfig')}</span>
        <span className="dchat-menu-item-meta">{activeConfigLabel}</span>
      </span>,
      submenu: configEntries,
    })
  } else if (canManageConfigs) {
    footer.push({ id: '__manage_configs__', label: t('composer.manageSessionConfigs'), icon: <IconPlusOutlineRegular size={14} /> })
  }
  if (canManage) {
    footer.push({ id: '__manage__', label: t('engine.manageAccounts'), icon: <IconPlusOutlineRegular size={14} /> })
  }
  return <Menu open={selectable && isOpen} portal side="top" align="start" dense onClose={() => setMenuOpen(false)}
    listClassName="dchat-account-menu" maxVisibleRows={9}
    selectedId={account.id} items={items} footer={footer.length ? footer : undefined} onSelect={id => {
      setMenuOpen(false)
      if (id === '__manage__') {
        manage?.()
        return
      }
      if (id === '__manage_configs__') {
        sessionConfig?.manage?.()
        return
      }
      if (id.startsWith('__cfg__:')) {
        const next = id.slice('__cfg__:'.length)
        if (sessionConfig && !sessionConfig.disabled && next !== sessionConfig.selectedId) {
          sessionConfig.change(next)
        }
        return
      }
      if (canSwitch && id !== account.id) void change(id)
    }} anchor={<Button ref={triggerRef} type="button" size="sm" className="dchat-session-account" disabled={!selectable}
      title={title} aria-label={title} aria-haspopup={selectable ? 'menu' : undefined}
      aria-expanded={selectable ? isOpen : undefined} onClick={() => {
        if (!isOpen) order.current = connectionOrder(choices,account.id)
        setMenuOpen(!isOpen)
      }}>
      <IconLinkOutlineRegular size={14} /><span>{buttonLabel}</span><IconChevronDownOutlineRegular size={12} />
    </Button>} />
}

type ConfigMenuProps = {
  nativeComposerHooks: boolean; option: NonNullable<SessionState['options']>[number]; disabled: boolean
  change(id: string, value: string): void; open?: boolean; onOpenChange?(open: boolean): void; t: Translate
}

export function ConfigMenu({ nativeComposerHooks, option, change, open: controlledOpen, onOpenChange, disabled, t }: ConfigMenuProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const open = controlledOpen ?? uncontrolledOpen
  const setOpen = onOpenChange ?? setUncontrolledOpen
  const label = option.category && ['model', 'thought_level', 'mode'].includes(option.category) ? t(option.category) : option.name
  const groups = configGroups(option)
  const selected = groups.flatMap(group => group.choices).find(choice => choice.value === option.currentValue)
  const rows = groups.flatMap<MenuEntry>(({ name, choices }, index) => [
    ...(name ? [{ type: 'label', id: `group:${index}`, text: name } satisfies MenuEntry] : []),
    ...choices.map(choice => ({ id: choice.value, label: <span title={choice.description}>{choice.name}</span> })),
  ])
  const menu = <Menu open={open} portal autoFocus side="top" align="end" dense onClose={() => setOpen(false)}
    listClassName="dchat-config-menu" className="dchat-config-anchor" items={rows} selectedId={selected?.value}
    onSelect={value => {
      setOpen(false)
      if (value !== option.currentValue) change(option.id, value)
    }}
    anchor={<Button size="sm" className="dchat-option-trigger" disabled={disabled}
      aria-label={label} title={selected?.name ?? label} aria-haspopup="menu" aria-expanded={open}
      onClick={() => setOpen(!open)}>
      <span className="dchat-option-selection">{selected?.name ?? label}</span>
      <IconChevronDownOutlineRegular size={12} />
    </Button>} />
  return option.category === 'mode'
    ? <span data-slot={nativeComposerHooks ? 'conversation.input.permission' : undefined}>{menu}</span>
    : menu
}
