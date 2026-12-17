import type { MountModel } from '../composer-controls.ts'

const marker = 'data-dsh-claude-style'
type Selection = { provider: string; model: string; reasoningEffort?: string }
type Registry = {
  has(name: 'model-picker'): boolean
  mount(name: 'model-picker', props: {
    slot: HTMLElement; disabled: boolean
    directory: { store: { getSnapshot(): unknown }; load(): Promise<void>; select(selection: Selection): Promise<void> }
  }): () => void
}

const mountModel: MountModel = (slot, view, actions) => {
  const controls = (window as Window & { __DSH_CLAUDE_STYLE_CONTROLS__?: Registry }).__DSH_CLAUDE_STYLE_CONTROLS__
  if (!controls?.has('model-picker')) return
  const reasoning = view.effort === undefined ? undefined : {
    efforts: view.efforts.map(({value: id, name}) => ({id, name})), defaultEffort: view.effort,
  }
  const groups = view.groups.map(({name, choices}, index) => ({
    id: `group-${index}`, name,
    models: choices.map(({value: id, name}) => ({id, name, reasoning: id === view.model ? reasoning : undefined})),
  }))
  const group = groups.find(g => g.models.some(m => m.id === view.model))
  if (!group) return
  const current = {provider: group.id, model: view.model, reasoningEffort: view.effort}
  const snapshot = {status: 'ready', groups, current}
  const directory = {
    store: { getSnapshot: () => snapshot },
    load: actions.refresh,
    async select({provider, model, reasoningEffort}: Selection) {
      if (reasoningEffort !== undefined) {
        if (provider === group.id && model === view.model) await actions.select('effort', reasoningEffort)
      } else if (groups.some(g => g.id === provider && g.models.some(m => m.id === model))) {
        await actions.select('model', model)
      }
    },
  }
  return controls.mount('model-picker', {slot, disabled: view.disabled, directory})
}

export const claudeStyle = {
  getSnapshot: () => document.body.hasAttribute(marker) ? mountModel : null,
  subscribe(listener: () => void) {
    const observer = new MutationObserver(listener)
    observer.observe(document.body, {attributes: true, attributeFilter: [marker]})
    return () => observer.disconnect()
  },
}
