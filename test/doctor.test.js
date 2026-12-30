import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { inspect, prepare, checkVersion, incompatibility, stateRoot } from '../doctor.js'

const current = '0.4.0-rc.1'
const target = '0.4.0-rc.2'
const official = '@deepseek-ai/dsh-subagent-codex'
const requirements = (v) => ({ peerDependencies: { '@deepseek-ai/dsh-error': v } })
function put(dir, name, json) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, name), JSON.stringify(json))
}
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'doctor-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const profileDir = join(home, 'profiles', 'desktop')
  const dependencies = { [official]: current, local: 'link:../local', other: '1.0.0', absent: '1.0.0' }
  const bundles = ['@deepseek-ai/dsh-base', official, 'other', 'local']
  put(profileDir, 'package.json', { dependencies, dsh: { profile: { bundles } } })
  for (const name of [official, 'other', 'local']) {
    put(join(profileDir, 'node_modules', name), 'package.json', {
      name,
      version: name === official ? current : '1.0.0',
      ...requirements(current),
      ...(name === 'other' ? { engines: { dsh: '>=0.3.0' } } : {}),
    })
  }
  return { profileDir, current, target }
}

test('launcher precedence and prereleases', () => {
  assert.equal(incompatibility({ ...requirements(current), engines: { dsh: '>=0.3.0' } }, target), null)
  assert.equal(incompatibility(requirements('workspace:^'), target), null)
  assert.equal(incompatibility(requirements('workspace:~'), target), null)
  assert.match(incompatibility(requirements('workspace:' + current), target), /dsh-error/)
  assert.match(incompatibility({ engines: { dsh: '' } }, target), /engines/)
  assert.equal(incompatibility({ peerDependencies: { react: '1.0.0' } }, target), null)
  for (const v of ['next', '0.4', '../rc', 'v' + target, '1.0.0/', '--offline', ''])
    assert.throws(() => checkVersion(v))
})

test('counts exact pins separately from bundled, missing and linked packages', (t) => {
  const opts = fixture(t)
  const r = inspect(opts)
  assert.deepEqual(
    r.issues.filter((i) => i.fixable).map((i) => i.name),
    [official],
  )
  assert.deepEqual(
    r.issues
      .filter((i) => !i.fixable)
      .map((i) => i.name)
      .sort(),
    ['absent', 'local'],
  )
  assert.deepEqual(r.builtins, ['@deepseek-ai/dsh-base'])
  assert.ok(!existsSync(stateRoot(opts.profileDir, target)))
  put(opts.profileDir, 'compatibility.json', { [official + '@' + current]: [target] })
  const e = inspect(opts)
  assert.equal(
    e.issues.some((x) => x.name === official),
    false,
  )
  assert.deepEqual(e.exempted, [official])
})

test('only exact allowlisted official packages are sent for staging, original is unchanged', async (t) => {
  const opts = fixture(t)
  const before = readFileSync(join(opts.profileDir, 'package.json'))
  const r = await prepare(opts, async (dir, specs) => {
    assert.deepEqual(specs, [official + '@' + target])
    assert.ok(!existsSync(join(dir, 'cordis.patch.yml')))
    put(join(dir, 'node_modules', official), 'package.json', {
      name: official,
      version: target,
      ...requirements(target),
    })
  })
  assert.equal(r.status, 'partial')
  assert.deepEqual(r.prepared, [{ name: official, from: current, to: target }])
  assert.deepEqual(readFileSync(join(opts.profileDir, 'package.json')), before)
  assert.equal(
    JSON.parse(readFileSync(join(opts.profileDir, 'node_modules', official, 'package.json'))).version,
    current,
  )
})

test('refuses stale downloads, downgrades and incompatible target releases', async (t) => {
  const opts = fixture(t)
  for (const v of [current, target]) {
    await assert.rejects(
      prepare(opts, async (dir) => {
        put(join(dir, 'node_modules', official), 'package.json', {
          name: official,
          version: v,
          ...requirements(current),
        })
      }),
      /verification/,
    )
  }
  await assert.rejects(prepare({ ...opts, target: '0.3.0' }), /older/)
})

test('do not rewrite non-registry official sources or upgrade third party packages', async (t) => {
  const opts = fixture(t)
  put(opts.profileDir, 'package.json', {
    dependencies: { [official]: 'github:example/test', local: current },
  })
  const r = await prepare(opts, () => assert.fail('unexpected network call'))
  assert.equal(r.status, 'blocked')
  assert.ok(r.issues.every((i) => !i.fixable))
})
