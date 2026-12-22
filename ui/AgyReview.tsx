import { useEffect, useId, useState, type ComponentProps } from 'react'
import {
  Button, FileTypeIcon, IconCloseOutlineRegular, SegmentedTabs, StateDot,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { artifactDisplay, formatAgyReviewQuote } from './agy-review.mts'
import type { QuestionComposerSource, QuestionTranslate } from './NativeQuestion.tsx'
import { DirectPlanReview } from './PlanReview.tsx'

type Translate = Parameters<typeof artifactDisplay>[1]
type ReviewArtifact = Parameters<typeof artifactDisplay>[0] & {
  path: string; name: string; updatedAt?: number; pending?: boolean
}
type ReviewActions<Artifact> = {
  approve(artifact: Artifact): unknown
  sendFeedback(artifact: Artifact, feedback: string): unknown
}

function errorMessage(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string' ? error.message : undefined
}

export function AgyArtifactCards<Artifact extends ReviewArtifact>({ artifacts, onOpen, t }: {
  artifacts?: readonly Artifact[] | null; onOpen(artifact: Artifact): void; t: Translate
}) {
  if (!Array.isArray(artifacts) || !artifacts.length) return null
  const rows: readonly Artifact[] = artifacts
  return (
    <div className="dchat-agy-cards" data-agy-artifacts>
      {rows.map(artifact => {
        const info = artifactDisplay(artifact, t)
        return (
          <button
            key={artifact.path}
            type="button"
            className="dchat-agy-card"
            aria-label={t('file.open', { path: info.title })}
            onClick={() => onOpen(artifact)}
          >
            <span className="dchat-agy-card-icon" aria-hidden="true">
              <FileTypeIcon kind="markdown" size={20} />
            </span>
            <span className="dchat-agy-card-details">
              <span className="dchat-agy-card-title">{info.title}</span>
              <span className="dchat-agy-card-desc">{info.summary || info.subtitle}</span>
            </span>
            <span className="dchat-agy-card-open">{t('agy.reviewOpen')}</span>
          </button>
        )
      })}
    </div>
  )
}

export function AgyPendingReviewCard<Artifact extends ReviewArtifact>({
  artifacts, source, preview, sessionId, onOpen, autoOpen = false, onApprove, onSubmitFeedback, onDismiss, disabled, t,
}: {
  artifacts: readonly Artifact[]; source?: QuestionComposerSource | null
  preview: ComponentProps<typeof DirectPlanReview>['preview']
  sessionId?: string | null; onOpen?(artifact: Artifact): void; autoOpen?: boolean
  onApprove(artifact: Artifact): unknown; onSubmitFeedback(artifact: Artifact, feedback: string): unknown
  onDismiss(artifact: Artifact): void; disabled?: boolean; t: Translate
}) {
  const tabsId = useId()
  const [selectedPath, setSelectedPath] = useState('')
  const active = artifacts.find(item => item.path === selectedPath) ?? artifacts[0]
  if (!active) return null
  const info = artifactDisplay(active, t)
  const description = info.summary || info.subtitle
  const [firstTab, ...otherTabs] = artifacts.length > 1 ? artifacts.map((item, index) => ({
    value: item.path, label: item.name, id: tabsId + '-tab-' + index, panelId: tabsId + '-panel',
  })) : []
  const requestKey = `agy-review:${active.path}:${active.updatedAt ?? 0}`
  const headerTabs = firstTab ? (
    <SegmentedTabs label={t('agy.reviewDocuments')} value={active.path} onChange={setSelectedPath}
      items={[firstTab, ...otherTabs]} />
  ) : undefined
  const headerExtra = (
    <button
      type="button"
      className="dchat-agy-review-dismiss"
      aria-label={t('agy.reviewDismiss')}
      title={t('agy.reviewDismiss')}
      disabled={disabled}
      onClick={() => onDismiss(active)}
    >
      <IconCloseOutlineRegular size={14} />
    </button>
  )
  return (
    <DirectPlanReview
      key={requestKey}
      source={source}
      sessionId={sessionId}
      requestKey={requestKey}
      plan={{
        title: info.title,
        description,
        markdown: `# ${info.title}\n\n${description}`,
        approve: { value: 'approve', label: t('agy.reviewProceed'), description: undefined },
        revise: { value: 'revise', label: t('planReview.requestChanges'), description: undefined },
        supportsFeedback: true,
      }}
      disabled={disabled}
      preview={preview}
      openSidebar={onOpen ? () => onOpen(active) : undefined}
      autoOpen={autoOpen}
      headerTabs={headerTabs}
      headerExtra={headerExtra}
      requireFeedback
      feedbackLabel={active.name}
      feedbackPlaceholder={t('agy.reviewFeedbackPlaceholder')}
      sendFeedbackLabel={t('agy.reviewSendFeedback')}
      submit={(decision, note) => decision === 'approve' ? onApprove(active) : onSubmitFeedback(active, note ?? '')}
      t={t as QuestionTranslate}
    />
  )
}

export function AgySidebarReviewBar<Artifact extends ReviewArtifact>({
  artifact, reviewControl, getSelectedText, onAfterAction, t,
}: {
  artifact?: Artifact | null
  reviewControl?: (ReviewActions<Artifact> & { canAct: boolean; busy: boolean; readOnly: boolean }) | null
  getSelectedText?(): string | null | undefined; onAfterAction?(): void; t: Translate
}) {
  const [feedback, setFeedback] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  useEffect(() => {
    setError('')
    setNotice('')
  }, [artifact?.path])

  if (!artifact || !reviewControl) return null
  const { canAct, busy, readOnly, approve, sendFeedback } = reviewControl
  const blocked = !canAct || submitting

  const handleQuote = () => {
    const selected = getSelectedText?.()
    const quoted = formatAgyReviewQuote(artifact, selected)
    if (!quoted) {
      setNotice(t('agy.reviewQuoteEmpty'))
      return
    }
    setNotice('')
    setError('')
    setFeedback(current => {
      const separator = !current || current.endsWith('\n\n') ? '' : current.endsWith('\n') ? '\n' : '\n\n'
      return current + separator + quoted
    })
  }

  const handleApprove = async () => {
    if (blocked) return
    setSubmitting(true)
    setError('')
    setNotice('')
    try {
      const ok = await approve(artifact)
      if (ok) onAfterAction?.()
    } catch (err) {
      setError(errorMessage(err) || t('request.failed'))
    } finally {
      setSubmitting(false)
    }
  }

  const handleSubmitFeedback = async () => {
    const trimmed = feedback.trim()
    if (blocked || !trimmed) return
    setSubmitting(true)
    setError('')
    setNotice('')
    try {
      const ok = await sendFeedback(artifact, trimmed)
      if (ok) {
        setFeedback('')
        onAfterAction?.()
      }
    } catch (err) {
      setError(errorMessage(err) || t('request.failed'))
    } finally {
      setSubmitting(false)
    }
  }

  const statusText = error
    || notice
    || (!canAct && busy ? t('agy.reviewBusy') : readOnly ? t('session.readOnly') : '')

  return (
    <section className="dchat-agy-sidebar-review" aria-label={t('agy.reviewDocuments')} aria-busy={submitting || undefined}>
      <div className="dchat-agy-sidebar-review-head">
        <span className="dchat-agy-sidebar-review-status">
          <StateDot state={submitting ? 'ongoing' : artifact.pending ? 'warning' : 'done'} />
          <span>{artifact.pending ? t('agy.reviewPending') : t('agy.reviewReviewed')}</span>
        </span>
        <button
          type="button"
          className="dchat-agy-sidebar-quote"
          onClick={handleQuote}
          disabled={submitting}
        >
          {t('agy.reviewQuoteSelection')}
        </button>
      </div>
      <textarea
        className="dchat-agy-sidebar-input"
        rows={2}
        disabled={readOnly || submitting}
        placeholder={t('agy.reviewFeedbackPlaceholder')}
        value={feedback}
        onChange={event => { setNotice(''); setError(''); setFeedback(event.target.value) }}
        onKeyDown={event => {
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
            event.preventDefault()
            void handleSubmitFeedback()
          }
        }}
      />
      <div className="dchat-agy-sidebar-review-foot">
        <span className="dchat-agy-sidebar-note" role={error ? 'alert' : 'status'}>{statusText}</span>
        <div className="dchat-agy-sidebar-actions">
          <Button
            size="sm"
            variant="outline"
            disabled={blocked || !feedback.trim()}
            onClick={() => void handleSubmitFeedback()}
          >
            {t('agy.reviewSendFeedback')}
          </Button>
          <Button
            size="sm"
            variant="primary"
            disabled={blocked}
            onClick={() => void handleApprove()}
          >
            {t('agy.reviewProceed')}
          </Button>
        </div>
      </div>
    </section>
  )
}
