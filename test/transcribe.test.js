import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { buildWav, BYTES_PER_SECOND } from '../lib/audio.js'
import { createOperations } from '../lib/operations.js'

const local = { id: 'local', location: 'host-local', languages: ['auto', 'zh', 'en'], preparation: { phase: 'ready' } }
const cloud = { ...local, id: 'remote', location: 'cloud' }

async function fixture(t, { providers = [local], speechProvider, seconds = 1 } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'interview-transcribe-'))
  const calls = []
  const speech = {
    snapshot: () => ({ providers }),
    resolve(spec) {
      calls.push(spec.providerId)
      return spec
    },
    async transcribe({ providerId, audio, language }) {
      return { text: [providerId, audio[44], language].join('-') }
    },
  }
  const config = { dataDir: dir, speechProvider, chunkSeconds: 4, maxChunkSeconds: 4 }
  const ops = createOperations({ config, getSpeech: () => speech })
  t.after(async () => {
    ops.dispose()
    await fs.rm(dir, { recursive: true, force: true })
  })
  const file = path.join(dir, 'recording.wav')
  const sample = n => fs.writeFile(file, buildWav(Buffer.alloc(seconds * BYTES_PER_SECOND, n)))
  await sample(1)
  const { item } = await ops.importAudio({ path: file })
  const run = async (language = 'zh') => {
    calls.length = 0
    const { job } = await ops.startTranscription({ id: item.id, language })
    for (let i = 0; i < 500; i++) {
      const status = await ops.jobStatus({ jobId: job.id })
      if (!status.active) return status
      await wait(10)
    }
    assert.fail('Transcription did not settle')
  }
  const raw = async () => (await ops.get({ id: item.id, doc: 'raw' })).text
  return { ops, item, calls, config, sample, speech, run, raw }
}

test('a matching recording resumes, but changing the language, audio content or provider triggers recognition', async t => {
  const { run, calls, sample, raw, config } = await fixture(t, { providers: [cloud, local] })
  assert.equal((await run()).phase, 'done')
  assert.deepEqual(calls, ['local'])
  await run()
  assert.deepEqual(calls, [])
  await run('en')
  assert.match(await raw(), /local-1-en/)
  await sample(2)
  await run('en')
  assert.match(await raw(), /local-2-en/)
  config.speechProvider = 'remote'
  await run('en')
  assert.match(await raw(), /remote-2-en/)
})

test('legacy, corrupt or absent manifests cannot validate cached chunks', async t => {
  const { ops, item, run, calls } = await fixture(t)
  const file = path.join(ops.store.dirOf(item), 'manifest.json')
  await run()
  const manifest = JSON.parse(await fs.readFile(file, 'utf8'))
  for (const data of [JSON.stringify({ ...manifest, schema: 1 }), '{', null]) {
    if (data === null) await fs.rm(file)
    else await fs.writeFile(file, data)
    assert.equal((await run()).phase, 'done')
    assert.deepEqual(calls, ['local'])
  }
})

test('cloud recognition requires explicit provider selection before passing any audio', async t => {
  const { run, calls, config } = await fixture(t, { providers: [cloud] })
  const job = await run()
  assert.deepEqual(calls, [])
  assert.equal(job.phase, 'failed')
  assert.match(job.error, /speechProvider/)
  config.speechProvider = cloud.id
  assert.equal((await run()).phase, 'done')
  assert.deepEqual(calls, [cloud.id])
})

for (const mode of ['failed', 'empty']) {
  test(`all ${mode} chunks fail the job without losing previous analysis, and can be retried`, async t => {
    const { ops, item, run, speech } = await fixture(t)
    await ops.saveDocument({ id: item.id, doc: 'analysis', text: '已有复盘' })
    let attempts = 0
    speech.transcribe = async () => {
      attempts++
      if (mode === 'failed') throw new Error('识别服务不可用')
      return { text: '  ' }
    }
    const job = await run()
    assert.equal(attempts, mode === 'failed' ? 3 : 1)
    assert.equal(job.phase, 'failed')
    assert.equal(job.stats.textChunks, 0)
    assert.equal(job.stats[mode + 'Chunks'], 1)
    assert.match(job.error, /失败|空文字/)
    const saved = await ops.requireItem(item.id)
    assert.equal(saved.status, 'analyzed')
    assert.equal(saved.stats.textChunks, 0)
    assert.equal((await ops.get({ id: item.id, doc: 'analysis' })).text, '已有复盘')
    speech.transcribe = async () => ({ text: '重试成功' })
    assert.equal((await run()).phase, 'done')
    assert.equal((await ops.requireItem(item.id)).status, 'transcribed')
  })
}

test('partial recognition exposes counts and retries only unusable chunks', async t => {
  const { run, speech, calls, raw } = await fixture(t, { seconds: 5 })
  speech.transcribe = async () => {
    if (calls.length === 1) return { text: '成功片段' }
    throw new Error('失败片段')
  }
  const partial = await run()
  assert.equal(partial.phase, 'done')
  assert.deepEqual(partial.stats, { chunks: 2, textChunks: 1, failedChunks: 1, emptyChunks: 0 })
  assert.match(partial.message, /1 段失败/)
  speech.transcribe = async () => ({ text: '补齐片段' })
  const complete = await run()
  assert.equal(calls.length, 1)
  assert.equal(complete.stats.textChunks, 2)
  assert.match(await raw(), /成功片段[\s\S]+补齐片段/)
})

test('completing a job keeps documents added while the recognizer was running', async t => {
  const { ops, item, speech, run } = await fixture(t)
  speech.transcribe = async () => {
    await ops.saveDocument({ id: item.id, doc: 'transcript', text: '手动校订的内容' })
    return { text: '识别结果' }
  }
  assert.equal((await run()).phase, 'done')
  assert.equal((await ops.get({ id: item.id, doc: 'transcript' })).text, '手动校订的内容')
})
