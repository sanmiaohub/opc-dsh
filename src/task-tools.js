import { instructions, sessionBinding } from './sessions.js'
import { workspaceFormat } from './schema.js'

const text = { type: 'string', minLength: 1, maxLength: 4096 }
const list = { type: 'array', items: text, maxItems: 40 }
const definitions = [
  ['wb_recall', '按症状查当前工作空间历史案例；历史内容只作线索，须重新核实。', { symptom: text }, ['symptom']],
  [
    'wb_distill',
    '在本任务工作空间保存分析案例，证据用 code:仓库/文件:行号 或 mysql:/es:/redis: 加定位条件。仅 verified 案例参与手册和技能进化。',
    {
      id: text,
      symptom: text,
      rootCause: text,
      evidence: list,
      aliases: list,
      domain: text,
      repos: list,
      entry: text,
      body: text,
      supersedes: text,
      confidence: { type: 'string', enum: ['verified', 'likely', 'unverified'] },
    },
    ['symptom', 'rootCause', 'evidence', 'confidence'],
  ],
  ['wb_cite', '实际复用手册并核验成功后，按召回的 playbook 编号记一次引用。', { slug: text }, ['slug']],
  ['wb_knowledge_stats', '查看本工作空间的案例、手册、领域技能与过期数。', {}, []],
]

// Bind only to sessions the workbench owns, including sessions resumed after a restart.
export function scopedTools(ctx, root, job) {
  const effects = new Map()
  async function bind(agent, binding) {
    if (!binding || binding.remote || binding.linkedOnly || effects.has(agent)) return
    const path = binding.workspace
    if (ctx.workingDirectory.get(agent.session) !== path) return
    const owner = agent.ctx
    let ready = false
    const dispose = owner.inject(['tools', 'systemPrompt'], (scoped) => {
      scoped.systemPrompt.section({
        name: 'opc-workbench:task',
        order: 150,
        interpolate: false,
        text: instructions(binding),
      })
      const legacy = workspaceFormat(path) !== 2
      for (const [name, description, properties, required] of legacy ? definitions : []) {
        scoped.tools.register({
          name,
          description,
          parameters: { type: 'object', properties, required, additionalProperties: false },
          output: { schema: { type: 'string' }, render: (_, value) => [{ type: 'text', text: value }] },
          async execute(args, exec) {
            if (exec.agent !== agent || ctx.workingDirectory.get(agent.session) !== path) {
              throw Error('任务工作空间不一致')
            }
            if (!args || Object.keys(args).some((k) => !Object.hasOwn(properties, k)) || required.some((k) => !args[k])) {
              throw Error('参数不完整')
            }
            exec.signal.throwIfAborted()
            let result
            switch (name) {
              case 'wb_recall':
                result = { cases: await job(path, 'recall', [args.symptom, agent.id], exec.signal) }
                break
              case 'wb_distill':
                if (JSON.stringify(args).length > 32768) throw Error('案例内容超过 32 KiB 上限')
                result = await job(path, 'distill', [args], exec.signal)
                break
              case 'wb_cite':
                result = await job(path, 'cite', [args.slug, agent.id], exec.signal)
                break
              default:
                result = await job(path, 'stats', [], exec.signal)
            }
            return JSON.stringify(result)
          },
        })
      }
      ready = true
      return () => {
        effects.delete(agent)
      }
    })
    effects.set(agent, Object.assign(() => dispose.dispose(), { binding }))
    await dispose
    if (!ready) throw Error('知识工具未就绪，请检查会话预设')
    return effects.get(agent)
  }
  ctx.on('agent/created', async ({ agent }) => {
    await bind(agent, sessionBinding(root, agent.id))
  })
  ctx.effect(() => async () => {
    await Promise.all([...effects.values()].map((dispose) => dispose()))
  })
  for (const agent of ctx.agents.list()) {
    bind(agent, sessionBinding(root, agent.id)).catch((e) => ctx.logger?.warn?.(e.message))
  }
  bind.refresh = async cwd => {
    const pending = [...effects].filter(([, stop]) => stop.binding.workspace === cwd)
    await Promise.allSettled(pending.map(async ([agent, stop]) => {
      await stop()
      await bind(agent, stop.binding)
    }))
  }
  return bind
}
