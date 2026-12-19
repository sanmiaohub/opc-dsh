import { instructions, sessionBinding } from './sessions.js'

// Only the task prompt belongs here. Knowledge is read through registerRecall;
// neither a task binding nor a legacy disk format grants direct write access.
export function scopedTools(ctx, root) {
  const effects = new Map()
  async function bind(agent, binding) {
    if (!binding || binding.remote || binding.linkedOnly || effects.has(agent)) return
    if (ctx.workingDirectory.get(agent.session) !== binding.workspace) return
    let ready = false
    const effect = agent.ctx.inject(['systemPrompt'], scoped => {
      scoped.systemPrompt.section({
        name: 'opc-workbench:task', order: 150, interpolate: false, text: instructions(binding),
      })
      ready = true
      return () => { effects.delete(agent) }
    })
    effects.set(agent, () => effect.dispose())
    await effect
    if (!ready) throw Error('任务提示未就绪，请检查会话预设')
    return effects.get(agent)
  }
  ctx.on('agent/created', async ({ agent }) => {
    await bind(agent, sessionBinding(root, agent.id))
  })
  ctx.effect(() => async () => {
    await Promise.all([...effects.values()].map(dispose => dispose()))
  })
  for (const agent of ctx.agents.list()) {
    bind(agent, sessionBinding(root, agent.id)).catch(e => ctx.logger?.warn?.(e.message))
  }
  return bind
}
