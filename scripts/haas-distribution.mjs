// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { descriptor, downloadPinned, hashFile, validateArtifacts } from './distribution.mjs'

const lockPath = 'runtimes/distributions/haas.lock.json'
export const haasPins = JSON.parse(await fs.readFile(new URL('../' + lockPath, import.meta.url), 'utf8'))
export const haasRelease = haasPins.release
const windowsPackage = 'speech-0.12.0-r1-win32-x64-vulkan.zip'
const cache = path.resolve('.cache/haas')
const dist = path.resolve('dist')
const python = (args) => execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['scripts/haas-zip.py', ...args], { stdio: 'inherit' })
const engine = (target) => target === 'win32-x64' ? windowsPackage : haasPins.targets[target].name
const releaseSources = [haasPins.vad, ...haasPins.licenses]

export function validateHaasArtifacts(artifacts) {
  validateArtifacts(artifacts)
  assert.equal(artifacts.length, Object.keys(haasPins.targets).length + releaseSources.length)
  for (const [target, pin] of Object.entries(haasPins.targets)) {
    const item = artifacts.find(asset => asset.name === engine(target))
    assert.ok(item, 'Missing Haas engine for ' + target)
    assert.equal(item.release, haasRelease)
    assert.equal(item.target, target)
    assert.equal(item.id, 'speech-cpp')
    assert.equal(item.backend, pin.backend)
    assert.equal(item.source, pin.url)
    assert.equal(item.upstreamCommit, haasPins.speechCommit)
    assert.equal(item.minimumMacOS, pin.minimumMacOS)
    if (target === 'win32-x64') {
      assert.deepEqual(item.files, haasPins.windowsFiles)
      assert.equal(item.loaderSource, haasPins.windowsLoader.url)
    } else {
      assert.equal(item.sha256, pin.sha256)
      assert.equal(item.bytes, pin.bytes)
    }
    assert.deepEqual(item.checks, { native: 'cpu-worker-and-vad', gpu: 'not-tested' })
  }
  for (const pin of releaseSources) {
    const item = artifacts.find(asset => asset.name === pin.name)
    assert.ok(item, 'Missing auxiliary Haas material ' + pin.name)
    assert.equal(item.release, haasRelease)
    assert.equal(item.target, 'portable')
    assert.equal(item.id, pin === haasPins.vad ? 'haas-vad' : 'license')
    assert.equal(item.source, pin.url)
    assert.equal(item.bytes, pin.bytes)
    assert.equal(item.sha256, pin.sha256)
  }
}

async function prepare() {
  await fs.mkdir(dist, { recursive: true })
  const all = [...Object.values(haasPins.targets), haasPins.windowsLoader, ...releaseSources]
  await Promise.all(all.map(input => downloadPinned(input, cache)))
  const artifacts = await Promise.all(Object.entries(haasPins.targets).map(async ([target, pin]) => {
    const output = path.join(dist, engine(target))
    const windows = target === 'win32-x64'
    if (windows) python(['package', cache, output, lockPath])
    else await fs.copyFile(path.join(cache, pin.name), output)
    return descriptor(output, {
      release: haasRelease, id: 'speech-cpp', target, backend: pin.backend, source: pin.url,
      upstreamCommit: haasPins.speechCommit, minimumMacOS: pin.minimumMacOS,
      ...(windows && { loaderSource: haasPins.windowsLoader.url, files: haasPins.windowsFiles }),
      checks: { native: 'cpu-worker-and-vad', gpu: 'not-tested' }
    })
  }))
  for (const pin of releaseSources) {
    const output = path.join(dist, pin.name)
    await fs.copyFile(path.join(cache, pin.name), output)
    artifacts.push(await descriptor(output, {
      release: haasRelease, id: pin === haasPins.vad ? 'haas-vad' : 'license', target: 'portable', source: pin.url
    }))
  }
  validateHaasArtifacts(artifacts)
  await fs.writeFile(path.join(dist, 'haas.json'), JSON.stringify(artifacts, null, 2) + '\n')
}

function probeAudio() {
  const samples = 8000
  const wav = Buffer.alloc(44 + samples * 2)
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34)
  wav.write('data', 36); wav.writeUInt32LE(samples * 2, 40)
  for (let sample = 0; sample < samples; sample++) wav.writeInt16LE(Math.round(200 * Math.sin(sample * Math.PI / 40)), 44 + sample * 2)
  return wav
}

async function smokeWorker(executable, model, wav, cwd, env) {
  const child = spawn(executable, ['worker', model, '--device', 'CPU', '--threads', '2', '--no-warmup'], {
    cwd, env, signal: AbortSignal.timeout(120000), stdio: ['pipe', 'pipe', 'inherit']
  })
  const exit = once(child, 'close')
  void exit.catch(() => {})
  const lines = createInterface({ input: child.stdout })
  let ready = false, completed = false
  try {
    for await (const line of lines) {
      const message = JSON.parse(line)
      if (!ready) {
        assert.equal(message.type, 'ready', line)
        assert.equal(message.protocol, 4); assert.equal(message.version, '0.12.0')
        assert.equal(message.model?.name, 'Haas-ja-v1.0'); assert.equal(message.model?.device, 'CPU')
        ready = true
        for (const request of [
          { type: 'chunk', id: 'cpu-smoke', seq: 0, pcm: wav.subarray(44).toString('base64') },
          { type: 'transcribe', id: 'cpu-smoke', sample_rate: 16000, timestamps: true }
        ]) child.stdin.write(JSON.stringify(request) + '\n')
      } else if (message.type !== 'progress') {
        assert.equal(message.type, 'end', line); assert.equal(message.stop, 'complete')
        assert.equal(message.id, 'cpu-smoke'); assert.ok(Array.isArray(message.segments))
        completed = true
        child.stdin.end()
      }
    }
    assert.ok(completed, 'Haas did not complete the CPU inference')
    assert.equal((await exit)[0], 0)
  } finally {
    lines.close()
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await exit.catch(() => {})
  }
}

async function smoke(target) {
  assert.equal(target, `${process.platform}-${process.arch}`)
  assert.ok(haasPins.targets[target], 'Unsupported Haas target')
  const artifacts = JSON.parse(await fs.readFile(path.join(dist, 'haas.json'), 'utf8'))
  validateHaasArtifacts(artifacts)
  const artifact = artifacts.find(item => item.name === engine(target))
  const archive = path.join(dist, artifact.name)
  const vad = path.join(dist, haasPins.vad.name)
  assert.equal(await hashFile(archive), artifact.sha256)
  assert.equal(await hashFile(vad), haasPins.vad.sha256)
  const model = await downloadPinned(haasPins.smokeModel, cache)
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'javdex-haas-'))
  try {
    const windows = target === 'win32-x64'
    python(['extract', archive, cwd, ...(windows ? ['--windows'] : [])])
    const executable = path.join(cwd, windows ? 'speech.exe' : 'speech')
    const env = { ...process.env }
    for (const key of Object.keys(env)) if (/^(PATH$|GGML_|LD_|DYLD_)/i.test(key)) delete env[key]
    env.PATH = windows ? path.join(process.env.SystemRoot, 'System32') : '/usr/bin:/bin'
    const wav = probeAudio(), input = path.join(cwd, 'probe.wav')
    await fs.writeFile(input, wav)
    const result = execFileSync(executable, ['vad', vad, '--format', 'json', '--device', 'CPU', '--threads', '1', input], {
      cwd, env, encoding: 'utf8', timeout: 45000
    })
    assert.ok(Array.isArray(JSON.parse(result).regions))
    await smokeWorker(executable, model, wav, cwd, env)
    console.log(`Haas CPU worker and VAD verified on ${target}`)
  } finally { await fs.rm(cwd, { recursive: true, force: true }) }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const [command, target] = process.argv.slice(2)
  if (command === 'prepare') await prepare()
  else if (command === 'smoke') await smoke(target)
  else throw new Error('Expected prepare or smoke <target>')
}
