import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, cpSync, existsSync } from 'node:fs'
import { prepareUpgrade, patchIssues, applyProposal } from '../repair.js'
import { rehearse, rollback } from '../deploy.js'
import { stateRoot } from '../doctor.js'

const name = 'dsh-test-guard',
  target = '0.4.0-rc.2',
  current = '0.4.0-rc.1'
const fixed = '- insert:\n    - id: guard\n      name: dsh-test-guard\n'
const original = '- id: guard\n  name: dsh-test-guard\n'
const warning = 'dsh: [dsh-test-guard] patch: entry "guard" not found'
const proposal = JSON.stringify({ edits: [{ file: 'cordis.patch.yml', before: original, after: fixed }] })
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'ai-doctor-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const profileDir = join(home, 'profiles', 'web')
  const installed = join(profileDir, 'node_modules', name)
  mkdirSync(installed, { recursive: true })
  const pkg = { name, version: '1.1.0', dsh: { bundle: { patch: './cordis.patch.yml' } } }
  writeFileSync(join(installed, 'package.json'), JSON.stringify(pkg))
  writeFileSync(join(installed, 'cordis.patch.yml'), original)
  writeFileSync(join(installed, 'index.js'), 'export const value=1')
  const top = { dependencies: { [name]: 'github:sample/guard' }, dsh: { profile: { bundles: [name] } } }
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify(top))
  const opts = { profileDir, current, target, policy: { ai: true, fork: true }, runtime: 'fake' }
  const calls = []
  const deps = {
    diagnose: async () => warning,
    checkout: async ({ dir }) => {
      calls.push('checkout')
      cpSync(installed, dir, { recursive: true })
      return { base: 'a'.repeat(40) }
    },
    fork: async ({ dir }) => {
      calls.push('fork')
      cpSync(installed, dir, { recursive: true })
      return { branch: 'fix', repo: 'me/guard', base: 'a'.repeat(40) }
    },
    ask: async ({ workspaceRoot }) => {
      assert.equal(workspaceRoot, join(home, 'upgrade-doctor', 'web', 'workspaces'))
      calls.push('ask')
      return { sessionId: 'session-' + calls.length, text: proposal }
    },
    validate: async ({ dir }) => {
      calls.push('verify')
      assert.equal(readFileSync(join(dir, 'cordis.patch.yml'), 'utf8'), fixed)
    },
    publish: async () => {
      calls.push('push')
      return { url: 'https://github.com/me/guard/commit/example' }
    },
  }
  return { opts, deps, installed, calls, top }
}
test('attributes patch warnings only to the actual offending plugin', () => {
  const list = patchIssues(warning + '\n' + warning + '\nother warning')
  assert.equal(list.length, 1)
  assert.equal(list[0].name, name)
  assert.equal(list[0].entry, 'guard')
})
test('first session repairs only the isolated copy and a verified update can roll back', async (t) => {
  const { opts, deps, installed, calls } = fixture(t)
  const result = await prepareUpgrade(opts, deps)
  assert.deepEqual(calls, ['checkout', 'ask', 'verify'])
  assert.equal(result.repairs[0].status, 'ready')
  assert.equal(result.repairs[0].sessions.length, 1)
  const path = join(installed, 'cordis.patch.yml')
  assert.equal(readFileSync(path, 'utf8'), original)
  await prepareUpgrade(opts, deps)
  assert.equal(calls.length, 3)
  const dump = async (dir) => {
    assert.equal(readFileSync(join(dir, 'node_modules', name, 'cordis.patch.yml'), 'utf8'), fixed)
    return { warnings: 0 }
  }
  await rehearse({ ...opts, apply: true, current: target, dump })
  assert.equal(readFileSync(path, 'utf8'), fixed)
  await rollback(opts)
  assert.equal(readFileSync(path, 'utf8'), original)
})
test('first validation failure triggers a fresh fork session, published only after success', async (t) => {
  const { opts, deps, calls } = fixture(t)
  opts.policy.publish = true
  deps.validate = async () => {
    calls.push('verify')
    if (!calls.includes('fork')) throw Error('invalid')
  }
  const r = await prepareUpgrade(opts, deps)
  assert.deepEqual(calls, ['checkout', 'ask', 'verify', 'fork', 'ask', 'verify', 'push'])
  assert.equal(r.repairs[0].sessions.length, 2)
  assert.equal(r.repairs[0].repo, 'me/guard')
})
test('failed fork validation never publishes or becomes ready', async (t) => {
  const { opts, deps, calls } = fixture(t)
  opts.policy.publish = true
  deps.validate = async () => {
    throw Error('verification failure')
  }
  const r = await prepareUpgrade(opts, deps)
  assert.equal(r.status, 'blocked')
  assert.equal(r.repairs[0].status, 'failed')
  assert.equal(calls.includes('push'), false)
  await assert.rejects(rehearse({ ...opts, current: target, apply: true }))
})
test('private and linked sources never reach a model or fork, disabled policy is quiet', async (t) => {
  const { opts, deps, calls, top } = fixture(t)
  await prepareUpgrade({ ...opts, policy: { ai: false } }, deps)
  top.dependencies[name] = 'link:../private'
  writeFileSync(join(opts.profileDir, 'package.json'), JSON.stringify(top))
  const r = await prepareUpgrade(opts, deps)
  assert.equal(r.repairs[0].status, 'manual')
  assert.deepEqual(calls, [])
})
test('uses GitHub lock revision and caches an AI plan even with newly prepared official updates', async (t) => {
  const { opts, deps, installed, top, calls } = fixture(t)
  const sha = 'b'.repeat(40)
  const git = 'https://codeload.github.com/sample/guard/tar.gz/' + sha + '(peer@1.0.0)'
  writeFileSync(
    join(opts.profileDir, 'pnpm-lock.yaml'),
    JSON.stringify({ importers: { '.': { dependencies: { [name]: { version: git } } } } }),
  )
  const originalCheckout = deps.checkout
  deps.checkout = async (input) => {
    assert.equal(input.ref, sha)
    return originalCheckout(input)
  }
  const official = '@deepseek-ai/dsh-wecom'
  top.dependencies[official] = current
  writeFileSync(join(opts.profileDir, 'package.json'), JSON.stringify(top))
  const writePackage = (dir, version) => {
    const path = join(dir, 'node_modules', official)
    mkdirSync(path, { recursive: true })
    writeFileSync(
      join(path, 'package.json'),
      JSON.stringify({ name: official, version, engines: { dsh: version } }),
    )
  }
  writePackage(opts.profileDir, current)
  deps.install = (dir) => {
    calls.push('install')
    writePackage(dir, target)
  }
  const first = await prepareUpgrade(opts, deps)
  assert.equal(first.status, 'ready')
  assert.equal((await prepareUpgrade(opts, deps)).status, 'ready')
  assert.deepEqual(calls, ['install', 'checkout', 'ask', 'verify'])
})

test('deny traversal, edits outside shared snippets and bare compatibility bypasses', (t) => {
  const { installed } = fixture(t)
  for (const file of ['../package.json', '.github/workflows/run.yml', 'evil.js']) {
    assert.throws(() =>
      applyProposal(installed, {}, JSON.stringify({ edits: [{ file, before: 'a', after: 'b' }] }), target),
    )
  }
  const pkg = readFileSync(join(installed, 'package.json'), 'utf8')
  assert.throws(() =>
    applyProposal(
      installed,
      { 'package.json': pkg },
      JSON.stringify({ edits: [{ file: 'package.json', before: pkg, after: '{}' }] }),
      target,
    ),
  )
  assert.equal(existsSync(join(installed, 'evil.js')), false)
})

test('failed repair links to the session that actually started', async (t) => {
  const { opts, deps } = fixture(t)
  deps.ask = async () => {
    throw Object.assign(Error('private'), { sessionId: 'session-interrupted' })
  }
  const report = await prepareUpgrade(opts, deps)
  assert.equal(report.repairs[0].status, 'failed')
  assert.deepEqual(report.repairs[0].sessions, ['session-interrupted'])
  assert.doesNotMatch(JSON.stringify(report), /private/)
})
