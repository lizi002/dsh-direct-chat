import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type ReactNode } from 'react'
import {
  Button, extractMarkdownPlainText, FileTypeIcon, IconChevronRightOutlineRegular, IconEditOutlineRegular,
  MarkdownDelegateProvider, MarkdownText, Modal, StateDot,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { NativeQuestionBoundary, planReviewActionsSlot, type NativeQuestionAnswer, type QuestionComposerSource, type QuestionTranslate } from './NativeQuestion.tsx'
import { normalizeMarkdownFileUrls } from './file-references.mts'
import { planReviewQuestion, type SubmittedPlanCard } from './plan-review.mts'

const noopSubscribe = () => () => {}
const noopSnapshot = () => undefined
const planCardSnapshot = (): { channel: 'waterfall' } => ({ channel: 'waterfall' })
const openedSidebarPlans = new Set<string>()
type Preview = Pick<ComponentProps<typeof MarkdownDelegateProvider>, 'openFile' | 'openExternalLink'> &
  Pick<ComponentProps<typeof MarkdownText>, 'labels' | 'fileMentions'>

export function DirectPlanReview({
  source, sessionId, requestKey, plan, disabled, submit, preview, openSidebar, autoOpen = false,
  headerExtra, headerTabs, requireFeedback = false, feedbackLabel, feedbackPlaceholder, sendFeedbackLabel, t,
}: {
  source?: QuestionComposerSource | null; sessionId?: string | null; requestKey: string
  plan: Parameters<typeof planReviewQuestion>[0]; disabled?: boolean; submit(decision: string, note?: string): unknown
  preview: Preview; openSidebar?(): void; autoOpen?: boolean
  headerExtra?: ReactNode; headerTabs?: ReactNode
  requireFeedback?: boolean; feedbackLabel?: string; feedbackPlaceholder?: string; sendFeedbackLabel?: string
  t: QuestionTranslate
}) {
  const Composer = useSyncExternalStore(source?.subscribe ?? noopSubscribe, source?.getPlanSnapshot ?? noopSnapshot, noopSnapshot)
  const [dialog, setDialog] = useState<'preview' | 'revise' | null>(null)
  const [feedback, setFeedback] = useState('')
  const [error, setError] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [presentation, setPresentation] = useState(0)
  const submission = useRef(false)
  const heading = plan.title || t('planReview.title')
  const reviseLabel = plan.supportsFeedback ? t('planReview.requestChanges') : plan.revise.label
  const approveLabel = plan.supportsFeedback ? t('planReview.approve') : plan.approve.label
  const blocked = disabled || submitting
  const key = [requestKey, presentation].join(':')
  const question = useMemo(() => planReviewQuestion(plan, heading), [plan, heading])

  const commit = async (decision: string, note?: string) => {
    if (disabled || submission.current) throw new Error(t('request.failed'))
    submission.current = true
    setSubmitting(true)
    setError('')
    try {
      await submit(decision, note)
    } catch (error) {
      submission.current = false
      setSubmitting(false)
      throw error
    }
  }
  const showError = (error: unknown) => {
    const message = typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string' ? error.message : undefined
    setError(message || t('request.failed'))
  }
  const requestChanges = async () => {
    if (!plan.supportsFeedback) return commit(plan.revise.value)
    setError('')
    setDialog('revise')
  }
  const closeDialog = () => {
    if (dialog === 'revise') {
      if (submission.current) return
      setPresentation(value => value + 1)
      setError('')
    }
    setDialog(null)
  }
  const sendFeedback = () => {
    if (requireFeedback && !feedback.trim()) return
    void commit(plan.revise.value, feedback).then(() => {
      setFeedback('')
      setDialog(null)
    }, showError)
  }
  const answerNative = async (response: NativeQuestionAnswer) => {
    const answer = response?.answers?.[0]
    if (answer?.id !== question.id || answer.selected?.length !== 1 || answer.selected[0] !== plan.approve.value) {
      throw new Error(t('request.failed'))
    }
    return commit(plan.approve.value)
  }
  useEffect(() => {
    if (!autoOpen || !openSidebar || !plan.markdown) return
    const identity = `${sessionId || ''}:${requestKey}`
    if (openedSidebarPlans.has(identity)) return
    openedSidebarPlans.add(identity)
    openSidebar()
  }, [autoOpen, openSidebar, plan.markdown, sessionId, requestKey])
  const previewButton = plan.markdown && (
    <button type="button" className="dchat-plan-review-link" onClick={() => openSidebar ? openSidebar() : setDialog('preview')}>
      {t('planReview.preview')}
      <IconChevronRightOutlineRegular size={14} />
    </button>
  )
  const actionsContent = (previewButton || headerExtra) ? <div className="dchat-plan-review-strip-actions">{previewButton}{headerExtra}</div> : null
  const fallback = () => {
    const summary = plan.markdown && extractMarkdownPlainText?.(plan.markdown, { mode: 'first-line' })
    const desc = plan.description && plan.description !== summary ? plan.description : ''
    return <div className="dchat-plan-review-frame" data-plan-review-key={key}>
      <section className="dchat-plan-review-card" aria-label={heading} aria-busy={submitting}>
        <div className="dchat-plan-review-strip">
          <StateDot state={submitting ? 'ongoing' : 'warning'} />
          <span>{t('planReview.title')}</span>
          {actionsContent}
        </div>
        <div className="dchat-plan-review-summary">
          <h3 className="dchat-plan-review-title">{summary || heading}</h3>
          {desc && <p className="dchat-plan-review-desc">{desc}</p>}
        </div>
        <div className="dchat-plan-review-footer">
          <div className="dchat-plan-review-feedback" role={error && dialog !== 'revise' ? 'alert' : 'status'}>
            {dialog !== 'revise' ? error : ''}
          </div>
          <div className="dchat-plan-review-actions">
            <Button size="sm" variant="outline" className="dchat-plan-review-discuss"
              icon={<IconEditOutlineRegular size={14} />} disabled={blocked}
              onClick={() => void requestChanges().catch(showError)}>
              {reviseLabel}
            </Button>
            <Button size="sm" variant="primary" disabled={blocked} onClick={() => void commit(plan.approve.value).catch(showError)}>
              {approveLabel}
            </Button>
          </div>
        </div>
      </section>
    </div>
  }

  return <>
    {headerTabs && <div className="dchat-plan-review-tabs">{headerTabs}</div>}
    {source && Composer && plan.markdown ? <NativeQuestionBoundary resetKey={key} composer={Composer} fallback={fallback}>
      <fieldset className="dchat-native-question dchat-plan-review-host" disabled={blocked}>
        <Composer key={key}
          matched={{
            key, kind: 'plan-review', questions: [question], snapshot: planCardSnapshot,
            answer: answerNative, cancel: requestChanges, dismiss: requestChanges,
          }}
          t={(name, params) => {
            if (name === 'plan.approve') return approveLabel
            if (name === 'plan.discuss') return reviseLabel
            return source.t(name, params)
          }}
          renderSlot={name => name === planReviewActionsSlot ? actionsContent : null} />
      </fieldset>
    </NativeQuestionBoundary> : fallback()}
    <Modal open={dialog === 'preview'} title={t('planReview.preview')} onClose={closeDialog} closeLabel={t('close')}
      className="dchat-plan-preview-dialog" contentClassName="dchat-command-dialog-content">
      <MarkdownDelegateProvider openFile={preview.openFile} openExternalLink={preview.openExternalLink}>
        <MarkdownText text={normalizeMarkdownFileUrls(plan.markdown)} labels={preview.labels} fileMentions={preview.fileMentions} />
      </MarkdownDelegateProvider>
    </Modal>
    <Modal open={dialog === 'revise'} title={t('planReview.requestChanges')} onClose={closeDialog} closeLabel={t('close')}
      className="dchat-command-dialog" contentClassName="dchat-command-dialog-content"
      footer={<>
        <Button variant="outline" disabled={submitting} onClick={closeDialog}>{t('cancel')}</Button>
        <Button variant="primary" disabled={blocked || (requireFeedback && !feedback.trim())} onClick={sendFeedback}>
          {sendFeedbackLabel || reviseLabel}
        </Button>
      </>}>
      <label className="dchat-review-argument">
        {feedbackLabel || t('planReview.feedback')}
        <textarea data-modal-autofocus="" rows={4} disabled={submitting} value={feedback}
          placeholder={feedbackPlaceholder}
          onChange={event => setFeedback(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
              event.preventDefault()
              sendFeedback()
            }
          }} />
      </label>
      {error && <p className="dchat-error" role="alert">{error}</p>}
    </Modal>
  </>
}

export function SubmittedPlanCards({ plans, onOpen, t }: {
  plans: readonly SubmittedPlanCard[]; onOpen(plan: SubmittedPlanCard): void; t: QuestionTranslate
}) {
  if (!plans.length) return null
  return <div className="dchat-agy-cards" data-plan-artifacts>
    {plans.map(plan => (
      <button key={plan.key} type="button" className="dchat-agy-card" data-plan-card={plan.key}
        aria-label={t('file.open', { path: plan.title })} onClick={() => onOpen(plan)}>
        <span className="dchat-agy-card-icon" aria-hidden="true">
          <FileTypeIcon kind="markdown" size={20} />
        </span>
        <span className="dchat-agy-card-details">
          <span className="dchat-agy-card-title">{plan.title}</span>
          <span className="dchat-agy-card-desc">{t('planReview.document')}</span>
        </span>
        <span className="dchat-agy-card-open">{t('planReview.open')}</span>
      </button>
    ))}
  </div>
}
