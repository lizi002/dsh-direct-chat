import type { AuxiliaryModel, AuxiliarySlot } from '@deepseek-ai/dsh-auxiliary-model'

export type AuxiliaryRoute = { provider: string; model: string; reasoningEffort?: string }
type PrimaryRoute = { provider?: string; model?: string }
type AuxiliaryTask = Parameters<typeof AuxiliaryModel.bindSlot>[1]
type AuxiliaryHost = {
  auxiliaryModel?: AuxiliaryModel
  inject?(deps: readonly string[], callback: (child: AuxiliaryChild) => void): void
}
type AuxiliaryChild = {
  auxiliaryModel?: AuxiliaryModel
  effect(start: () => (() => void | Promise<void>)): void
}
type BindSlotFn = typeof AuxiliaryModel.bindSlot

function validPrimary(primary: PrimaryRoute | undefined): { provider: string; model: string } | undefined {
  return primary?.provider && primary?.model ? { provider: primary.provider, model: primary.model } : undefined
}

export async function resolveSummaryRoute(
  slot: Pick<AuxiliarySlot, 'resolve'> | undefined,
  preferred: PrimaryRoute | undefined,
  signal?: AbortSignal,
): Promise<AuxiliaryRoute | undefined> {
  const primary = validPrimary(preferred)
  if (!slot) return primary
  try {
    const resolved = await slot.resolve(primary, signal)
    const route = resolved?.route
    if (!route?.provider || !route?.model) return primary
    return {
      provider: route.provider,
      model: route.model,
      ...(resolved.requestedEffort ? { reasoningEffort: resolved.requestedEffort } : {}),
    }
  } catch (error) {
    if (signal?.aborted) throw error
    if (error && typeof error === 'object' && 'code' in error && error.code === 'AUXILIARY_MODEL_UNAVAILABLE') {
      return primary
    }
    return primary
  }
}

export function createAuxiliaryModelResolver(ctx: AuxiliaryHost, task: AuxiliaryTask) {
  let activeSlot: AuxiliarySlot | undefined
  ctx.inject?.(['auxiliaryModel'], child => {
    const service = child.auxiliaryModel
    if (!service) return
    const ctor = (service as { constructor?: { bindSlot?: BindSlotFn } }).constructor
    if (typeof ctor?.bindSlot !== 'function') return
    if (typeof service.registerPreference === 'function') {
      child.effect(() => service.registerPreference(task.id, () => ({})))
    }
    const slot = ctor.bindSlot(child as never, task, 'builtin')
    child.effect(() => {
      activeSlot = slot
      return () => {
        if (activeSlot === slot) activeSlot = undefined
      }
    })
  })
  return {
    resolve(primary?: PrimaryRoute, signal?: AbortSignal) {
      return resolveSummaryRoute(activeSlot, primary, signal)
    },
  }
}
