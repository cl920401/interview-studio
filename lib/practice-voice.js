/** One short, in-memory practice clip. Never uses the configured upload or cloud recognizer. */
import { buildWav, BYTES_PER_SECOND } from './audio.js'
import { OpError } from './util.js'

const MAX_BYTES = 20 * BYTES_PER_SECOND
const RECORDABLE = new Set(['ready', 'standby', 'waking'])

function decodeClip(pcm) {
  if (typeof pcm !== 'string' || !pcm || pcm.length > 4 * Math.ceil(MAX_BYTES / 3)) {
    throw new OpError('invalid-argument', '请传入不超过 20 秒的语音片段')
  }
  const bytes = Buffer.from(pcm, 'base64')
  // Buffer.from silently ignores invalid characters and accepts truncated Base64.
  if (!bytes.length || bytes.length % 2 || bytes.length > MAX_BYTES || bytes.toString('base64') !== pcm) {
    throw new OpError('invalid-argument', '语音片段需要 16 kHz 单声道 PCM16LE 的 Base64 数据')
  }
  return bytes
}

function unavailable() {
  return new OpError('speech-unavailable', '本机语音识别不可用，请在 DSH 设置中启用本机识别，或直接口述后自评。')
}

async function recognize(getSpeech, pcm, signal) {
  const speech = getSpeech?.()
  const providers = speech?.snapshot()?.providers?.filter(p => p.location === 'host-local' && p.id)
  const provider = providers?.find(p => RECORDABLE.has(p.preparation?.phase))
    ?? providers?.find(p => !['unavailable', 'cancelled'].includes(p.preparation?.phase))
  const phase = provider?.preparation?.phase
  if (!phase) throw unavailable()
  if (!RECORDABLE.has(phase)) {
    if (phase === 'unprepared' || phase === 'failed') await speech.prepare(provider.id)
    throw new OpError('speech-preparing', '本机语音模型正在准备，请稍后重试。')
  }

  const spec = speech.resolve({ audio: buildWav(pcm), providerId: provider.id, language: 'auto' })
  // DSH pins a provider registration in the resolved request. Reject a changed route.
  const info = spec?.provider?.info
  if (info?.location !== 'host-local' || info.id !== provider.id) throw unavailable()
  const result = await speech.transcribe(spec, signal)
  return { text: (result.text ?? '').trim() }
}

export function createPracticeVoice(getSpeech, timeoutMs = 30000) {
  let active
  let disposed = false

  async function transcribe(input, callerSignal) {
    if (disposed) throw unavailable()
    if (active) throw new OpError('speech-busy', '上一段语音仍在识别，请稍后重试。')
    const pcm = decodeClip(input?.pcm)
    const controller = new AbortController()
    const signal = callerSignal ? AbortSignal.any([controller.signal, callerSignal]) : controller.signal
    active = controller
    const timer = setTimeout(() => controller.abort('timeout'), timeoutMs)
    let onAbort
    try {
      signal.throwIfAborted()
      // Bound RPC latency even if a recognizer takes time to honor cancellation.
      const cancelled = new Promise((_, reject) => {
        onAbort = () => reject(signal.reason)
        signal.addEventListener('abort', onAbort, { once: true })
      })
      return await Promise.race([recognize(getSpeech, pcm, signal), cancelled])
    } catch (error) {
      if (signal.aborted) {
        if (signal.reason === 'timeout') throw new OpError('speech-timeout', '本机语音识别超时，请稍后重试。')
        throw new OpError('speech-cancelled', '语音识别已取消。')
      }
      if (error instanceof OpError) throw error
      throw new OpError('speech-failed', '本机语音识别失败，请稍后重试，或直接口述后自评。')
    } finally {
      clearTimeout(timer)
      if (onAbort) signal.removeEventListener('abort', onAbort)
      active = null
    }
  }

  return {
    transcribe,
    dispose() {
      disposed = true
      active?.abort()
    },
  }
}
