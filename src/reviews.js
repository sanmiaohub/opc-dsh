export function settingsFor(record) {
  const { provider = '', model = '', limit = 20 } = record?.review ?? {}
  return { provider, model, limit, auto: !!model }
}

export function checkSettings(record, args) {
  const expected = args?.expectedSettings
  if ((expected && Object.entries(settingsFor(record)).some(([k, v]) => expected[k] !== v)) ||
      (args?.expectedArchives !== undefined && args.expectedArchives !== !!record.reviewArchives) ||
      (args?.expectedDaily !== undefined && args.expectedDaily !== !!record.daily)) {
    throw Error('复盘模型、策略或日程已变更，请刷新并核对后再试')
  }
}

export async function models(llm) {
  const routes = await Promise.all((llm?.listProviders?.() ?? []).map(async ({ id }) => {
    try {
      return (await llm.listModels(id)).filter(m => m.id).map(m => ({ provider: id, model: m.id }))
    } catch { return [] } // One offline adapter must not hide other routes.
  }))
  return { models: routes.flat() }
}

export async function validateSettings(llm, args) {
  const settings = settingsFor({ review: args })
  const { provider, model, limit } = settings
  if (!args || typeof provider !== 'string' || typeof model !== 'string' || !!model !== !!provider ||
      !Number.isInteger(limit) || limit < 1 || limit > 300 ||
      (args.reviewArchives !== undefined && typeof args.reviewArchives !== 'boolean') ||
      (args.allowEvidence !== undefined && typeof args.allowEvidence !== 'boolean')) {
    throw Error('请检查复盘模型与每日调用上限（1–300）')
  }
  if (model && !(await models(llm)).models.some(m => m.provider === provider && m.model === model)) {
    throw Error('所选模型不在 DSH 当前模型列表，请刷新后重试')
  }
  return settings
}
