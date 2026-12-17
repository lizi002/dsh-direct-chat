import { useState } from 'react'
import clsx from 'clsx'
import { IconBranchOutlineRegular, IconChevronDownOutlineRegular, Menu, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import { en as forgeEn, zh as forgeZh } from '@deepseek-ai/dsh-experimental-client-ui-forge/src/client/locales.ts'
import css from '@deepseek-ai/dsh-experimental-client-ui-forge/src/client/WorktreeToggle.module.css'

const worktreeKeys = [
  'worktree.label',
  'worktree.hint',
  'worktree.base',
  'worktree.baseHead',
  'worktree.baseMenu',
  'worktree.currentBranch',
  'worktree.currentBranchTip',
  'worktree.detachedTip',
  'checkout.detached',
] as const

type WorktreeKey = typeof worktreeKeys[number]
type GitBranchInfo = { current: string | null; commit: string | null; branches: readonly string[] }
type WorktreeToggleProps = {
  gitInfo: ({ isGit: true } & GitBranchInfo) | { isGit: false } | null
  enabled: boolean
  from?: string | null
  disabled: boolean
  onToggle: (checked: boolean, current: string | null) => void
  onSelectBase: (branch: string) => void
  onRefreshBranches?: () => Promise<void>
  t: (key: WorktreeKey, values?: Record<string, string>) => string
}

function pickKeys(source: Record<Exclude<WorktreeKey, 'worktree.baseMenu'> | 'diff.base.local', string>) {
  return Object.fromEntries(worktreeKeys.map(key => [key, source[key === 'worktree.baseMenu' ? 'diff.base.local' : key]]))
}

export const worktreeCopy = {
  en: pickKeys(forgeEn),
  zh: pickKeys(forgeZh),
}

type BaseMenuProps = Pick<GitBranchInfo, 'current' | 'branches'> & Pick<WorktreeToggleProps, 'disabled' | 't'> & {
  base: string | null
  onRefresh: WorktreeToggleProps['onRefreshBranches']
  onSelect: WorktreeToggleProps['onSelectBase']
}

function BaseMenu({ base, current, branches, disabled, onRefresh, onSelect, t }: BaseMenuProps) {
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)

  const toggle = async () => {
    if (disabled || loading) return
    if (open) {
      setOpen(false)
      return
    }
    if (onRefresh) {
      setLoading(true)
      try { await onRefresh() } catch { /* Keep the last known branches. */ }
      finally { setLoading(false) }
    }
    setOpen(true)
  }

  const items = [
    { type: 'label' as const, id: 'branch:heading', text: t('worktree.baseMenu') },
    ...branches.map(name => ({
      id: name,
      label: name === current
        ? <span className={css.option}><span className={css.optionName}>{name}</span><span className={css.tag}>{t('worktree.currentBranch')}</span></span>
        : <span className={css.optionName}>{name}</span>,
    })),
  ]

  return (
    <Menu
      open={open && !disabled}
      items={items}
      selectedId={base ?? undefined}
      onSelect={id => {
        setOpen(false)
        if (!disabled && id !== base && branches.includes(id)) onSelect(id)
      }}
      onClose={() => setOpen(false)}
      side="bottom"
      align="end"
      portal
      autoFocus
      anchor={
        <button type="button" className={css.base} data-forge-base-branch="" aria-haspopup="menu" aria-expanded={open && !disabled}
          disabled={loading || disabled} onClick={() => { void toggle() }}>
          <span className={css.baseLabel}>{base === null ? t('worktree.baseHead') : t('worktree.base', { branch: base })}</span>
          <IconChevronDownOutlineRegular size={12} className={clsx(css.chevron, open && css.chevronOpen)} />
        </button>
      }
    />
  )
}

export function WorktreeToggle({ gitInfo, enabled, from, disabled, onToggle, onSelectBase, onRefreshBranches, t }: WorktreeToggleProps) {
  if (!gitInfo?.isGit) return null

  const current = gitInfo.current ?? (gitInfo.commit === null ? t('checkout.detached') : t('worktree.detachedTip', { commit: gitInfo.commit }))
  const base = enabled ? (from !== undefined ? from : gitInfo.current) : gitInfo.current
  const branchText = enabled
    ? (base === null ? t('worktree.baseHead') : t('worktree.base', { branch: base }))
    : current
  const branchTip = enabled || gitInfo.current === null ? branchText : t('worktree.currentBranchTip', { branch: gitInfo.current })
  const usable = Boolean(gitInfo.commit) && (gitInfo.branches?.length ?? 0) > 0
  const checkboxDisabled = Boolean(disabled) || (!gitInfo.commit && !enabled)

  return (
    <span className={css.root} data-forge-worktree="">
      {enabled && usable ? (
        <BaseMenu
          base={base ?? null}
          current={gitInfo.current}
          branches={gitInfo.branches}
          disabled={Boolean(disabled)}
          onRefresh={onRefreshBranches}
          onSelect={onSelectBase}
          t={t}
        />
      ) : (
        <Tooltip label={branchTip} side="bottom" portal openOnClick>
          <button type="button" className={css.current} aria-label={branchTip}
            data-forge-current-branch={enabled ? undefined : ''} data-forge-base-branch={enabled ? '' : undefined}>
            <IconBranchOutlineRegular size={14} />
            <span className={css.baseLabel}>{branchText}</span>
          </button>
        </Tooltip>
      )}
      <Tooltip label={t('worktree.hint')} side="bottom" delayMs={500}>
        <label className={css.toggle} data-disabled={checkboxDisabled ? '' : undefined}>
          <input
            type="checkbox"
            className={css.checkbox}
            checked={enabled}
            disabled={checkboxDisabled}
            onChange={event => onToggle(event.currentTarget.checked, gitInfo.current)}
          />
          {t('worktree.label')}
        </label>
      </Tooltip>
    </span>
  )
}
