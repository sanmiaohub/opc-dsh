const count = n => Number.isSafeInteger(n) && n >= 0 ? n : 0

// Minimize before sending. Drop sensitive lines rather than trying to guess value boundaries.
export const sensitive = /密码|口令|密钥|令牌|身份证|手机号|密码串|authorization|bearer\s|(?:pass(?:word|wd)?|secret|token|api[-_ ]?key|access[-_ ]?key|cookie|private[-_ ]?key|credential)["'\s]*[:=]|password|secret|api[-_ ]?key|private[-_ ]?key|token\b|\bsk-[\w-]+|[\w+/=-]{32,}|\d{7,}|[\w.+-]+@[\w.-]+|(?:https?|mysql|redis|postgres(?:ql)?):\/\/|\/Users\/|\/home\/|\b(?:\d{1,3}\.){3}\d{1,3}\b|\b(?:select|insert|update|delete)\b.+\b(?:from|into|set)\b/iu
export function clean(value, size = 400) {
  if (typeof value !== 'string') return ''
  if (value.includes('-----BEGIN') || value.includes('-----END')) return ''
  return value.split(/\r?\n/u).filter(s => s.length < 3000 && !sensitive.test(s))
    .join(' ').replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/gu, ' ').trim().slice(0, size)
}

// Cancellation must release the host even if a provider never settles its promise.
export async function abortable(promise, signal) {
  let abort
  const cancelled = new Promise((_, reject) => {
    abort = () => reject(signal.reason)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
  })
  try { return await Promise.race([promise, cancelled]) }
  finally { signal.removeEventListener('abort', abort) }
}

export async function streamReview(llm, settings, payload, signal, usage, instruction) {
  signal.throwIfAborted()
  let raw = '', completed = false, streamed = false
  const idle = new AbortController()
  signal = AbortSignal.any([signal, idle.signal])
  let stream, timer, ended = false
  try {
    const data = { provider: settings.provider, model: settings.model, signal, system: instruction, maxTokens: 3200,
      messages: [{ role: 'user', content: [{ type: 'text', text: JSON.stringify(payload) }] }] }
    stream = llm.stream(data)[Symbol.asyncIterator]()
    while (true) {
      timer = setTimeout(() => idle.abort(Error('复盘模型等待超时，请稍后重试')), 60000)
      const { done, value: chunk } = await abortable(stream.next(), signal)
      clearTimeout(timer)
      signal.throwIfAborted()
      if (done) { ended = true; break }
      if (chunk.type === 'text-delta') { raw += chunk.text; streamed = true }
      if (chunk.type === 'block-end' && chunk.block?.type === 'text' && !streamed) raw += chunk.block.text
      if (chunk.type === 'usage') {
        usage.inputTokens = count(chunk.usage?.inputTokens)
        usage.outputTokens = count(chunk.usage?.outputTokens)
      }
      if (chunk.type === 'tool-call-delta' || chunk.block?.type === 'tool-call' || raw.length > 48000) throw Error()
      if (chunk.type === 'finish') completed = chunk.reason?.kind === 'stop'
    }
  } catch {
    signal.throwIfAborted()
    throw Error('复盘模型调用异常，请检查 DSH 模型配置或稍后重试')
  } finally {
    clearTimeout(timer)
    if (!ended) {
      idle.abort()
      Promise.resolve().then(() => stream?.return?.()).catch(() => {})
    }
  }
  signal.throwIfAborted()
  if (!completed) throw Error('模型未正常结束，未应用复盘结果')
  return raw
}
