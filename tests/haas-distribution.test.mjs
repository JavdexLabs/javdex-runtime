// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { haasPins, haasRelease, validateHaasArtifacts } from '../scripts/haas-distribution.mjs'

test('Haas publication accepts only the three supported native targets and the pinned VAD and licenses', () => {
  assert.deepEqual(Object.keys(haasPins.targets).sort(), ['darwin-arm64', 'linux-x64', 'win32-x64'])
  assert.equal(haasPins.targets['darwin-arm64'].minimumMacOS, '15.0')
  const engines = Object.entries(haasPins.targets).map(([target, pin]) => ({
    ...pin, target, release: haasRelease, id: 'speech-cpp', source: pin.url, upstreamCommit: haasPins.speechCommit,
    checks: { native: 'cpu-worker-and-vad', gpu: 'not-tested' },
    ...(target === 'win32-x64' && {
      name: 'speech-0.12.0-r1-win32-x64-vulkan.zip', loaderSource: haasPins.windowsLoader.url, files: structuredClone(haasPins.windowsFiles)
    })
  }))
  const materials = [haasPins.vad, ...haasPins.licenses].map(pin => ({
    ...pin, release: haasRelease, id: pin === haasPins.vad ? 'haas-vad' : 'license', target: 'portable', source: pin.url
  }))
  const artifacts = [...engines, ...materials]
  assert.doesNotThrow(() => validateHaasArtifacts(artifacts))
  assert.throws(() => validateHaasArtifacts(artifacts.slice(1)))
  const changed = structuredClone(artifacts)
  changed[0].files['vulkan-1.dll'] = '0'.repeat(64)
  assert.throws(() => validateHaasArtifacts(changed))
  changed[0].files = haasPins.windowsFiles
  changed[1].checks.gpu = 'passed'
  assert.throws(() => validateHaasArtifacts(changed))
})
