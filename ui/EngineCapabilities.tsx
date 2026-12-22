import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react'
import {
  Button, IconCheckOutlineRegular, IconClockOutlineRegular, IconCloseOutlineRegular,
  IconLoadingOutlineRegular, IconWarningOutlineRegular, Modal, Tag,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { EngineLogo } from './EngineHero.tsx'
import { mutateEngineProfile } from './chat-api.mts'
import {
  dismissExternalEngineNotice, engineFeatureItems, getExternalNoticeDismissalsSnapshot,
  isExternalEngine, subscribeExternalNoticeDismissals,
  type CatalogEngine, type createEngineCatalog,
} from './engine-catalog.mts'
import { createEngineLoadTracker } from './engine-load-tracker.mts'
import type { createDirectStatusStore } from './direct-status-store.mts'

type Translate = (key: string, params?: Record<string, string | number | undefined>) => string
type CatalogSource = Pick<ReturnType<typeof createEngineCatalog>, 'subscribe' | 'getSnapshot' | 'refreshAfterChange'>
type StatusSource = Pick<ReturnType<typeof createDirectStatusStore>, 'subscribe' | 'getSnapshot'>

function prefersReducedMotion() {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function errorText(error: unknown, t: Translate) {
  if (typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string' && error.message) {
    return error.message
  }
  return t('request.failed')
}

export function EngineCapabilityChecklist({
  engine,
  compact = false,
  animate = false,
  t,
}: {
  engine: Pick<CatalogEngine, 'features' | 'dshGrantable' | 'dshGranted'>
  compact?: boolean
  animate?: boolean
  t: Translate
}) {
  const items = engineFeatureItems(engine)
  if (!items.length) return null
  return (
    <ul
      className="dchat-cap-grid"
      data-compact={compact || undefined}
      data-animate={animate || undefined}
    >
      {items.map((item, index) => {
        const state = item.supported ? 'true' : item.pending ? 'pending' : 'false'
        const label = t(item.labelKey)
        const stateText = t(item.supported ? 'engineSettings.capabilitiesAdapted' : 'engineSettings.capabilitiesNotAdapted')
        return (
          <li
            key={item.id}
            className="dchat-cap-row"
            data-supported={state}
            aria-label={`${label}: ${stateText}`}
            style={animate ? ({ '--dchat-cap-index': index } as CSSProperties) : undefined}
          >
            <span className="dchat-cap-mark" aria-hidden="true">
              {item.supported
                ? <IconCheckOutlineRegular size={11} />
                : item.pending
                  ? <IconClockOutlineRegular size={11} />
                  : <span>—</span>}
            </span>
            <span className="dchat-cap-label">{label}</span>
          </li>
        )
      })}
    </ul>
  )
}

export function EngineCapabilitiesModal({
  engine,
  engineSource,
  grantingDsh = false,
  onGrantDsh,
  onClose,
  t,
}: {
  engine: CatalogEngine
  engineSource?: Pick<ReturnType<typeof createEngineCatalog>, 'refreshAfterChange'>
  grantingDsh?: boolean
  onGrantDsh?: () => Promise<void> | void
  onClose: () => void
  t: Translate
}) {
  const [localGranting, setLocalGranting] = useState(false)
  const [grantError, setGrantError] = useState<string | null>(null)
  const items = engineFeatureItems(engine)
  const adaptedCount = items.filter(item => item.supported).length
  const external = isExternalEngine(engine)
  const canGrant = Boolean(engine.dshGrantable && !engine.dshGranted && (onGrantDsh || engineSource))
  const busy = grantingDsh || localGranting

  const handleGrant = async () => {
    setGrantError(null)
    if (onGrantDsh) {
      await onGrantDsh()
      return
    }
    if (!engineSource) return
    setLocalGranting(true)
    try {
      await mutateEngineProfile(engine.id, { action: 'setDshAccess', enabled: true })
      await engineSource.refreshAfterChange()
    } catch (error) {
      setGrantError(errorText(error, t))
    } finally {
      setLocalGranting(false)
    }
  }

  return (
    <Modal
      open
      title={t('engineSettings.capabilitiesModalTitle', { engine: engine.label })}
      closeLabel={t('close')}
      className="dchat-cap-modal"
      onClose={onClose}
      footer={<Button variant="outline" size="sm" onClick={onClose}>{t('close')}</Button>}
    >
      <div className="dchat-cap-modal-head">
        <div className="dchat-cap-modal-identity">
          <EngineLogo engine={engine.id} label={engine.label} icon={engine.meta?.icon} size={20} />
          <strong>{engine.label}</strong>
          {external && <Tag tone="neutral">{t('engineSettings.externalPlugin')}</Tag>}
        </div>
        <span className="dchat-cap-count">
          {t('engineSettings.capabilitiesSummary', { supported: adaptedCount, total: items.length })}
        </span>
      </div>
      {external && <p className="dchat-cap-note">{t('engineSettings.externalPluginNote')}</p>}
      <EngineCapabilityChecklist engine={engine} t={t} />
      {canGrant && (
        <div className="dchat-cap-grant-row">
          <span>{t('engineSettings.dshAccessInlineHint', { engine: engine.label })}</span>
          <Button variant="primary" size="sm" disabled={busy} onClick={() => void handleGrant()}>
            {t('engineSettings.dshAccessGrant')}
          </Button>
        </div>
      )}
      {grantError && <p className="dchat-archive-error dchat-cap-error" role="alert">{grantError}</p>}
    </Modal>
  )
}

export function EnginePluginOverlay({
  engineSource,
  statusStore,
  t,
}: {
  engineSource: CatalogSource
  statusStore: StatusSource
  t: Translate
}) {
  const trackerRef = useRef<ReturnType<typeof createEngineLoadTracker> | null>(null)
  if (!trackerRef.current) {
    trackerRef.current = createEngineLoadTracker({ minLoadingMs: prefersReducedMotion() ? 0 : 350 })
  }
  const tracker = trackerRef.current
  const [grantingId, setGrantingId] = useState<string | null>(null)
  const [grantErrors, setGrantErrors] = useState<Readonly<Record<string, string>>>({})
  const [inspectEngineId, setInspectEngineId] = useState<string | null>(null)

  const statusSnapshot = useSyncExternalStore(statusStore.subscribe, statusStore.getSnapshot, statusStore.getSnapshot)
  const catalogSnapshot = useSyncExternalStore(engineSource.subscribe, engineSource.getSnapshot, engineSource.getSnapshot)
  const persistedDismissed = useSyncExternalStore(
    subscribeExternalNoticeDismissals,
    getExternalNoticeDismissalsSnapshot,
    getExternalNoticeDismissalsSnapshot,
  )
  const cards = useSyncExternalStore(tracker.subscribe, tracker.getSnapshot, tracker.getSnapshot)

  useEffect(() => () => tracker.dispose(), [tracker])

  useEffect(() => {
    tracker.syncStatus(statusSnapshot.engines)
  }, [tracker, statusSnapshot.engines])

  useEffect(() => {
    tracker.syncCatalog(catalogSnapshot, persistedDismissed)
  }, [tracker, catalogSnapshot, persistedDismissed])

  const inspectEngine = inspectEngineId ? catalogSnapshot.engines.find(item => item.id === inspectEngineId) ?? null : null
  if (!cards.length && !inspectEngine) return null

  const handleGrant = async (engineId: string) => {
    setGrantingId(engineId)
    setGrantErrors(prev => {
      if (!(engineId in prev)) return prev
      const next = { ...prev }
      delete next[engineId]
      return next
    })
    try {
      await mutateEngineProfile(engineId, { action: 'setDshAccess', enabled: true })
      await engineSource.refreshAfterChange()
    } catch (error) {
      setGrantErrors(prev => ({ ...prev, [engineId]: errorText(error, t) }))
    } finally {
      setGrantingId(cur => cur === engineId ? null : cur)
    }
  }

  return (
    <>
      {cards.length > 0 && (
        <div className="dchat-plugin-overlay-stack" aria-live="polite">
          {cards.map(card => {
            const dismiss = () => {
              dismissExternalEngineNotice(card.engineId)
              tracker.dismiss(card.engineId)
            }

            if (card.phase === 'loading') {
              return (
                <div key={card.engineId} className="dchat-plugin-card" data-phase="loading" role="status">
                  <div className="dchat-plugin-card-head">
                    <div className="dchat-plugin-card-title">
                      <IconLoadingOutlineRegular size={16} className="dchat-plugin-spinner" aria-hidden="true" />
                      <strong>{t('engineSettings.loadingPluginTitle')}</strong>
                    </div>
                    <button type="button" className="dchat-plugin-close" aria-label={t('close')} onClick={() => tracker.dismiss(card.engineId)}>
                      <IconCloseOutlineRegular size={13} aria-hidden="true" />
                    </button>
                  </div>
                  <p className="dchat-cap-note">{t('engineSettings.loadingPluginBody', { engine: card.engineId })}</p>
                </div>
              )
            }

            if (card.phase === 'error' || !card.engine) {
              return (
                <div key={card.engineId} className="dchat-plugin-card" data-phase="error" role="status">
                  <div className="dchat-plugin-card-head">
                    <div className="dchat-plugin-card-title">
                      <IconWarningOutlineRegular size={16} className="dchat-plugin-error-icon" aria-hidden="true" />
                      <strong>{t('engineSettings.loadPluginFailedTitle', { engine: card.engineId })}</strong>
                    </div>
                    <button type="button" className="dchat-plugin-close" aria-label={t('close')} onClick={dismiss}>
                      <IconCloseOutlineRegular size={13} aria-hidden="true" />
                    </button>
                  </div>
                  <p className="dchat-cap-note">{t('engineSettings.loadPluginFailedBody')}</p>
                  <div className="dchat-plugin-card-footer">
                    <Button variant="outline" size="sm" onClick={() => {
                      tracker.retry(card.engineId)
                      void engineSource.refreshAfterChange()
                    }}>
                      {t('engine.retry')}
                    </Button>
                    <Button variant="ghost" size="sm" onClick={dismiss}>
                      {t('engineSettings.externalNoticeDismiss')}
                    </Button>
                  </div>
                </div>
              )
            }

            const eng = card.engine
            const canGrant = Boolean(eng.dshGrantable && !eng.dshGranted)
            const grantError = grantErrors[eng.id]

            return (
              <div key={card.engineId} className="dchat-plugin-card" data-phase="ready" role="status">
                <div className="dchat-plugin-card-head">
                  <div className="dchat-plugin-card-title">
                    <EngineLogo engine={eng.id} label={eng.label} icon={eng.meta?.icon} size={18} />
                    <strong>{t('engineSettings.loadedPluginTitle', { engine: eng.label })}</strong>
                  </div>
                  <button type="button" className="dchat-plugin-close" aria-label={t('close')} onClick={dismiss}>
                    <IconCloseOutlineRegular size={13} aria-hidden="true" />
                  </button>
                </div>
                {canGrant
                  ? <p className="dchat-cap-note">{t('engineSettings.dshAccessInlineHint', { engine: eng.label })}</p>
                  : isExternalEngine(eng) && <p className="dchat-cap-note">{t('engineSettings.externalPluginNote')}</p>}
                {grantError && <p className="dchat-archive-error dchat-cap-error" role="alert">{grantError}</p>}
                <div className="dchat-plugin-card-footer">
                  <div className="dchat-plugin-card-actions">
                    {canGrant && (
                      <Button variant="primary" size="sm" disabled={grantingId === eng.id} onClick={() => void handleGrant(eng.id)}>
                        {t('engineSettings.dshAccessGrant')}
                      </Button>
                    )}
                    {eng.features && (
                      <Button variant="ghost" size="sm" onClick={() => setInspectEngineId(eng.id)}>
                        {t('engineSettings.externalNoticeInspect')}
                      </Button>
                    )}
                  </div>
                  <Button variant="ghost" size="sm" onClick={dismiss}>
                    {t('engineSettings.externalNoticeDismiss')}
                  </Button>
                </div>
              </div>
            )
          })}
        </div>
      )}
      {inspectEngine && (
        <EngineCapabilitiesModal
          engine={inspectEngine}
          engineSource={engineSource}
          onClose={() => setInspectEngineId(null)}
          t={t}
        />
      )}
    </>
  )
}
