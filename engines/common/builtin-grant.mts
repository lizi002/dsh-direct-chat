import type { DirectChatService, RegisteredEngine } from '../registry-types.mjs'

const builtInDefinitions = new WeakSet<object>()

export function markBuiltInEngine<T extends object>(definition: T): T {
  builtInDefinitions.add(definition)
  return definition
}

export function isBuiltInEngine(definition: unknown): boolean {
  return definition !== null && (typeof definition === 'object' || typeof definition === 'function') && builtInDefinitions.has(definition)
}

export type BuiltInPluginContext = {
  directChat?: DirectChatService
  effect(register: () => () => void): void
}

export function applyBuiltInEngine(ctx: BuiltInPluginContext, engine: { readonly id: string }) {
  const service = ctx.directChat
  if (!service) return
  ctx.effect(() => {
    if (service.hasEngine(engine.id)) return () => {}
    return service.registerEngine(markBuiltInEngine(engine) as unknown as RegisteredEngine)
  })
}
