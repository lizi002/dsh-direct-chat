import { useRef, useState } from 'react'
import {
  Button, DisclosureRow, IconStopFillRegular, IconTerminalOutlineRegular, Modal, StateDot, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { CommandDetails, describeTool } from './TranscriptActivity.tsx'
import type { RuntimeSummary } from './chat-panel.ts'
import { ownedJobSummary, runningJobStatus, stopForRunningJob } from './running-jobs.mts'
import css from './running-jobs.module.css'

type Translate = Parameters<typeof describeTool>[1]

const dots = { running: 'ongoing', stopped: 'idle', failed: 'error', completed: 'done' } as const
const statuses = { running: 'in_progress', stopped: 'activity.stopped', failed: 'failed', completed: 'completed' } as const

export function RunningJobsAction({ sessionId, summary, t }: {
  sessionId?: string | null; summary?: RuntimeSummary | null; t: Translate
}) {
  const owned = ownedJobSummary(sessionId, summary)
  return owned ? <OwnedJobsAction key={owned.id} summary={owned} t={t} /> : null
}

function OwnedJobsAction({ summary, t }: { summary: RuntimeSummary; t: Translate }) {
  const [open, setOpen] = useState(false)
  const [stopping, setStopping] = useState<string | null>(null)
  const [stopFailed, setStopFailed] = useState(false)
  const stopRequest = useRef(false)
  const title = t('activity.backgroundJobs')

  async function requestStop(key: string, stop: () => Promise<boolean>) {
    if (stopRequest.current) return
    stopRequest.current = true
    setStopping(key)
    setStopFailed(false)
    try {
      if (!(await stop())) setStopFailed(true)
    } catch {
      setStopFailed(true)
    } finally {
      stopRequest.current = false
      setStopping(null)
    }
  }

  return <>
    <Tooltip label={title} side="bottom" align="end" portal>
      <Button size="sm" aria-label={title} aria-haspopup="dialog" aria-expanded={open} onClick={() => {
        setStopFailed(false)
        setOpen(true)
      }}><IconTerminalOutlineRegular size={16} /></Button>
    </Tooltip>
    <Modal open={open} title={title} closeLabel={t('close')} onClose={() => setOpen(false)}
      className={css.dialog} contentClassName={css.content}>
      {open && <div className={css.rows}>
        {summary.tools.map((tool, index) => {
          const key = tool.toolCallId ? `job:${tool.toolCallId}` : `missing:${index}`
          const stop = stopForRunningJob(summary, tool)
          return <JobRow key={key} tool={tool} t={t}
            stop={stop && (() => void requestStop(key, stop))} stopping={stopping === key} stopDisabled={stopping !== null} />
        })}
        {stopFailed && <span role="alert">{t('request.failed')}</span>}
      </div>}
    </Modal>
  </>
}

export function JobRow({ tool, t, stop, stopping, stopDisabled }: {
  tool: RuntimeSummary['tools'][number]; t: Translate
  stop?: () => void; stopping: boolean; stopDisabled: boolean
}) {
  const [open, setOpen] = useState(false)
  const { execution, locations, title, command, detailedCommand, summary } = describeTool(tool, t)
  const status = runningJobStatus(tool)
  const running = status === 'running'
  const label = command || summary || title || t('permission.tool')
  const exitCode = execution?.exitCode
  const detail = running ? (locations[0]?.path ?? locations[0]?.uri)
    : typeof exitCode === 'number' && Number.isSafeInteger(exitCode) ? t('activity.exitCode', { code: exitCode }) : undefined
  const expandable = running || Boolean(execution) || detailedCommand
  const statusText = t(statuses[status])

  return <DisclosureRow icon={<StateDot state={dots[status]} size={12} />} title={label}
    titleClassName={css.label} open={open && expandable} expandable={expandable} expandOnRowClick
    onToggle={() => setOpen(value => !value)} keepContentWhenOpen
    collapsedContent={<>
      <span className={css.status}>{statusText}</span>
      {detail && <span className={css.detail} title={detail}>{detail}</span>}
    </>}
    headerAccessory={stop && <Tooltip label={t('stop.current')} portal>
      <Button size="sm" onClick={stop} aria-label={t('stop.current')} disabled={stopDisabled} aria-busy={stopping || undefined}>
        <IconStopFillRegular size={14} />
      </Button>
    </Tooltip>}>
    {open && expandable && <div className={css.output}>
      <CommandDetails execution={{ ...execution, command: label, input: undefined, inputTruncated: undefined }}
        exitCode={running ? undefined : exitCode} running={running} failed={status === 'failed'} stopped={status === 'stopped'} t={t} />
    </div>}
  </DisclosureRow>
}
