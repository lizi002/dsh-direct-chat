import { useLayoutEffect, useMemo, useRef, type ComponentProps } from 'react'
import {
  Button, HoverCardGroup, IconChevronRightOutlineRegular, IconCloseOutlineRegular, IconPaperclipOutlineRegular,
  IconSendOutlineRegular, MarkdownText, QuotePreview, Tag,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { AttachmentRail } from '@deepseek-ai/dsh-client-ui-attachment/src/AttachmentRail.tsx'
import { splitUserMessageQuotes } from './selection-quote.mts'
import type { MessageQueue } from './MessageQueue.tsx'
import { longReplyLength, type Message } from './session-events.mts'
import type { Translate } from './SidebarActions.tsx'
import { questionReply } from './codex-transcript.mts'
import { normalizeMarkdownFileUrls } from './file-references.mts'

type QueueProps = Pick<ComponentProps<typeof MessageQueue>, 'queue' | 'canSteer'> & {
  disabled: boolean; busy?: boolean; paused?: boolean; activeSteerIds?: readonly string[]
  change(action: 'resume' | 'steer' | 'remove', queuedId?: string): Promise<boolean>
  t: Translate
}

export function QueuedMessages({ queue, paused, busy, canSteer, disabled, activeSteerIds, change, t }: QueueProps) {
  const lockedIds = activeSteerIds?.length ? new Set(activeSteerIds) : null
  return <section className="dchat-queue" aria-label={t('queue.title')}>
    <div className="dchat-queue-heading">
      <span>{t('queue.count', { count: queue.length })}</span>
      {paused && <Button size="sm" disabled={disabled || busy} onClick={() => void change('resume')}>{t('queue.resume')}</Button>}
    </div>
    <ol className="dchat-queue-list">
      {queue.map(item => {
        const text = [item.text, ...(item.attachments ?? []).map(file => file.name)].filter(Boolean).join(' · ')
        const steerable = canSteer && !item.attachments?.length && item.text?.trim() && !item.text.trimStart().startsWith('/')
        const sending = lockedIds?.has(item.id)
        return <li key={item.id}>
          <span className="dchat-queue-text" title={text}>{text}</span>
          {steerable && <Button size="sm" disabled={disabled} title={t('send.steer')} aria-label={t('send.steer')}
            onClick={() => void change('steer', item.id)}><IconSendOutlineRegular size={14} /></Button>}
          <Button size="sm" disabled={disabled || sending} title={t('queue.remove')} aria-label={t('queue.remove')}
            onClick={() => void change('remove', item.id)}><IconCloseOutlineRegular size={14} /></Button>
        </li>
      })}
    </ol>
  </section>
}

type Attachment = NonNullable<Message['attachments']>[number]
type AttachmentProps = { t: Translate; disabled?: boolean } & (
  | { items: readonly Attachment[]; open?: (item: Attachment) => void; remove?: undefined }
  | { items: readonly (Attachment & { id: number })[]; remove(id: number): void; open?: undefined }
)

export function Attachments({ items, open, remove, disabled, t }: AttachmentProps) {
  const rail = remove
    ? items.map(item => ({ id: String(item.id), item, onRemove: () => remove(item.id) }))
    : items.map((item, index) => ({ id: String(index), item, onRemove: undefined }))
  return <div className="dchat-attachments">
    <AttachmentRail<typeof rail[number]> items={rail}
      labels={{ group: t('attachments'), scrollLeft: t('attachment.scrollLeft'), scrollRight: t('attachment.scrollRight') }}
      renderItem={({ item, onRemove }) => <div className="dchat-attachment">
        <IconPaperclipOutlineRegular size={14} />
        {open && item.previewId ? <button type="button" className="dchat-attachment-preview"
          title={item.name} aria-label={t('file.open', { path: item.name })} onClick={() => open(item)}>{item.name}</button>
          : <span title={item.name}>{item.name}</span>}
        {onRemove && <Button type="button" size="sm" aria-label={t('attachment.remove', { name: item.name })}
          disabled={disabled} onClick={onRemove}><IconCloseOutlineRegular size={12} /></Button>}
      </div>} />
  </div>
}

export function MessageRouteDetails({ routes, t }: { routes: NonNullable<Message['dshRoutes']>; t: Translate }) {
  const error = routes.findLast(route => route.lastHttpError)?.lastHttpError
  const converted = routes.some(route => route.routeMode === 'converted')
  if (!error && !converted) return null
  return <details className="dchat-message-route" data-tone={error ? 'danger' : 'neutral'}>
    <summary title={t('model.route.used')}>
      <Tag tone={error ? 'danger' : 'neutral'} className="dchat-message-route-tag">
        <span>{error ? t('model.route.httpError', { status: error }) : t('model.route.converted')}</span>
        <IconChevronRightOutlineRegular size={11} className="dchat-message-route-chevron" />
      </Tag>
    </summary>
    <div className="dchat-message-route-list">
      {routes.map((route, index) => <div className="dchat-message-route-item" key={index}>
        {[route.provider, route.model, t('model.route.' + route.routeMode),
          route.lastHttpError && t('model.route.httpError', { status: route.lastHttpError })].filter(Boolean).join(' · ')}
      </div>)}
    </div>
  </details>
}

export function UserMessage({ text, structuredReply }: { text?: string; structuredReply?: boolean }) {
  const replies = structuredReply && questionReply(text)
  if (replies) return <dl className="dchat-question-reply">
    {replies.map(({question,answer},i)=><div key={i}><dt>{question}</dt><dd>{answer}</dd></div>)}
  </dl>
  if (!text) return null
  const segments = splitUserMessageQuotes(text)
  if (!segments.some(segment => segment.kind === 'quote')) return <p>{text}</p>
  return (
    <div className="dchat-user-quoted">
      <HoverCardGroup>
        {segments.map((segment, index) => segment.kind === 'quote'
          ? <QuotePreview key={index} text={segment.text} />
          : <span key={index}>{segment.text}</span>)}
      </HoverCardGroup>
    </div>
  )
}

type AssistantProps = Omit<ComponentProps<typeof MarkdownText>, 'text'> & {
  message: Pick<Message, 'text'>
}

function PlainParagraph({ text }: { text: string }) {
  const paragraph = useRef<HTMLParagraphElement>(null)
  useLayoutEffect(() => {
    // Keep the existing text node during streaming so the browser can reuse laid-out lines.
    const node = paragraph.current!
    const current = node.firstChild
    if (current instanceof Text && text.startsWith(current.data)) {
      if (text.length > current.length) current.appendData(text.slice(current.length))
    } else node.textContent = text
  }, [text])
  return <p ref={paragraph} className="dchat-plain-paragraph" />
}

export function AssistantMessage({ message, ...props }: AssistantProps) {
  const text = message.text ?? ''
  const normalized = useMemo(() => normalizeMarkdownFileUrls(text), [text])
  // A single long prose paragraph has no block boundary for the host parser to cache.
  // Exclude indentation, ordered lists and GFM autolinks even within the narrow alphabet.
  const plain = useMemo(() => normalized.length >= longReplyLength &&
    !/^(?: |\d{1,9}\. )|www\.|[^\p{L}\p{M}\p{N} ,.!?;'"，。！？、；：“”‘’（）]/iu.test(normalized), [normalized])
  return normalized ? <div className="dchat-response" data-chat-group-part="response">
    {plain && props.variant !== 'compact'
      ? <PlainParagraph text={normalized} />
      : <MarkdownText text={normalized} {...props} />}
  </div> : null
}
