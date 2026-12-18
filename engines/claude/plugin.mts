import { applyBuiltInEngine, type BuiltInPluginContext } from '../common/builtin-grant.mjs'
import { engine } from './engine.mjs'

export const name = 'direct-chat-claude'
export const inject = ['directChat'] as const

export function apply(ctx: BuiltInPluginContext) {
  applyBuiltInEngine(ctx, engine)
}
