import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createOperations } from '../lib/operations.js'
import { createPracticeVoice } from '../lib/practice-voice.js'
import { registerRpc } from '../lib/rpc.js'

const local = { id: 'sensevoice-local', location: 'host-local', preparation: { phase: 'ready' } }
const cloud = { id: 'network', location: 'remote', preparation: { phase: 'ready' } }
const clip = { pcm: Buffer.alloc(32000).toString('base64') }

function service(providers = [cloud, local]) {
  return {
    snapshot: () => ({ providers }),
    resolve({ providerId, ...spec }) {
      return { ...spec, provider: { info: providers.find(p => p.id === providerId) } }
    },
    async transcribe() { return { text: '  示例回答  ' } },
  }
}

test('practice transcription is owner-only, local even with a cloud preference, and leaves no files', async t => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'interview-practice-voice-'))
  const speech = service()
  const calls = []
  speech.transcribe = async (spec, signal) => {
    calls.push({ ...spec, signal })
    return { text: '  我的回答  ' }
  }
  const ops = createOperations({ config: { dataDir, speechProvider: cloud.id }, getSpeech: () => speech })
  t.after(async () => {
    ops.dispose()
    await fs.rm(dataDir, { recursive: true, force: true })
  })
  let call
  const ctx = {
    inject: (_, fn) => fn(ctx), effect: fn => fn(),
    connection: { rpc: { handle: (_, fn) => { call = fn; return () => {} } } },
  }
  registerRpc(ctx, ops)
  const invoke = (kind, input, signal) => call('practice.transcribe', input, signal, { principal: { kind } })
  assert.equal((await invoke('guest', clip)).error.code, 'interview-workbench/forbidden')
  const cancelled = new AbortController()
  cancelled.abort()
  assert.equal((await invoke('owner', clip, cancelled.signal)).error.code, 'speech-cancelled')
  assert.equal(calls.length, 0)
  const pcm = Buffer.alloc(20 * 32000)
  pcm.writeInt16LE(-271, 0)
  pcm.writeInt16LE(716, pcm.length - 2)
  const answer = await invoke('owner', { pcm: pcm.toString('base64'), providerId: cloud.id })
  assert.deepEqual(answer, { ok: true, value: { text: '我的回答' } })
  assert.equal(calls.length, 1)
  const { provider, audio, language, signal } = calls[0]
  assert.equal(provider.info.id, local.id)
  assert.equal(language, 'auto')
  assert.equal(signal.aborted, false)
  assert.equal(audio.toString('ascii', 0, 4), 'RIFF')
  assert.equal(audio.toString('ascii', 8, 12), 'WAVE')
  assert.equal(audio.readUInt16LE(22), 1)
  assert.equal(audio.readUInt32LE(24), 16000)
  assert.equal(audio.readUInt16LE(34), 16)
  assert.deepEqual(audio.subarray(44), pcm)
  assert.deepEqual((await fs.readdir(dataDir, { recursive: true })).filter(name => name !== '.uploads'), [])
})

test('malformed, oversized or non-PCM16 input never reaches the speech registry', async () => {
  let lookups = 0
  const voice = createPracticeVoice(() => { lookups++; return service() })
  for (const pcm of [undefined, null, 123, '', 'AA==', 'YWI', 'AA A=', '!!!!', 'YWI=!!!', Buffer.alloc(640002).toString('base64')]) {
    await assert.rejects(voice.transcribe({ pcm }), { code: 'invalid-argument' })
  }
  assert.equal(lookups, 0)
})

test('missing local provider or a changed resolution fails closed before transcription', async () => {
  let calls = 0
  for (const providers of [[], [cloud], [{ ...local, preparation: { phase: 'unavailable' } }], [local]]) {
    const speech = service(providers)
    speech.resolve = () => ({ provider: { info: { ...cloud, id: local.id } } })
    speech.transcribe = () => { calls++; return { text: '' } }
    await assert.rejects(createPracticeVoice(() => speech).transcribe(clip), { code: 'speech-unavailable' })
  }
  await assert.rejects(createPracticeVoice(() => null).transcribe(clip), { code: 'speech-unavailable' })
  assert.equal(calls, 0)
})

test('a cold local model prepares without receiving audio, and silence after retry is valid', async () => {
  const provider = { ...local, preparation: { phase: 'unprepared' } }
  const speech = service([cloud, provider])
  const prepare = []
  speech.prepare = id => { prepare.push(id) }
  speech.transcribe = async () => ({ text: '  ' })
  const voice = createPracticeVoice(() => speech)
  await assert.rejects(voice.transcribe(clip), { code: 'speech-preparing' })
  provider.preparation.phase = 'downloading'
  await assert.rejects(voice.transcribe(clip), { code: 'speech-preparing' })
  assert.deepEqual(prepare, [local.id])
  provider.preparation.phase = 'standby'
  assert.deepEqual(await voice.transcribe(clip), { text: '' })
  speech.transcribe = async () => { throw new Error('sensitive provider detail') }
  await assert.rejects(voice.transcribe(clip), e => e.code === 'speech-failed' && !e.message.includes('sensitive'))
})

test('one in-flight clip per instance, timeout, caller cancellation and plugin disposal stop recognition', async () => {
  const speech = service()
  const pending = []
  speech.transcribe = (_, signal) => {
    pending.push(signal)
    return new Promise(() => {}) // Deliberately ignore abort to test the RPC deadline.
  }
  const voice = createPracticeVoice(() => speech, 30)
  const first = voice.transcribe(clip)
  await assert.rejects(voice.transcribe(clip), { code: 'speech-busy' })
  await assert.rejects(first, { code: 'speech-timeout' })
  const caller = new AbortController()
  const second = voice.transcribe(clip, caller.signal)
  caller.abort()
  await assert.rejects(second, { code: 'speech-cancelled' })
  const third = voice.transcribe(clip)
  voice.dispose()
  await assert.rejects(third, { code: 'speech-cancelled' })
  await assert.rejects(voice.transcribe(clip), { code: 'speech-unavailable' })
  assert.equal(pending.length, 3)
  assert.ok(pending.every(signal => signal.aborted))
})
