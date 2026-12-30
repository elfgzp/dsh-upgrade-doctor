import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renameSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { prepare, json, manifest, stateRoot } from '../doctor.js'
import { rehearse, rollback, checkDump } from '../deploy.js'

const current = '0.4.0-rc.1',
  target = '0.4.0-rc.2'
const name = '@deepseek-ai/dsh-wecom'
function write(dir, file, value) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, file), JSON.stringify(value))
}
function pkg(dir, version) {
  write(join(dir, 'node_modules', name), 'package.json', { name, version, engines: { dsh: version } })
  const root = json(join(dir, 'package.json'))
  write(dir, 'package.json', { ...root, dependencies: { ...root.dependencies, [name]: version } })
  write(dir, 'pnpm-lock.yaml', { packages: { [name + '@' + version]: {} } })
}
async function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'rehearse-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const profileDir = join(home, 'profiles', 'desktop')
  write(profileDir, 'package.json', {
    name: 'test',
    dependencies: { local: 'link:external' },
    dsh: { profile: { bundles: [name] } },
  })
  write(join(profileDir, 'node_modules/local'), 'package.json', { name: 'local', version: '1.0.0' })
  write(profileDir, 'pnpm-workspace.yaml', { packages: ['.'] })
  write(profileDir, 'cordis.patch.yml', [])
  pkg(profileDir, current)
  const opts = { profileDir, current, target }
  await prepare(opts, (dir) => pkg(dir, target))
  return {
    ...opts,
    install: (dir) => pkg(dir, target),
    dump: async (dir) => {
      assert.notEqual(dir, profileDir)
      assert.equal(json(manifest(dir, name)).version, target)
      return { warnings: 0 }
    },
  }
}

test('dry run, activation, backup and rollback never overwrite unrelated files', async (t) => {
  const opts = await fixture(t),
    dir = opts.profileDir
  const read = () => json(manifest(dir, name)).version
  await rehearse(opts)
  assert.equal(read(), current)
  await assert.rejects(rehearse({ ...opts, apply: true }), /runtime/)
  await rehearse({ ...opts, current: target, apply: true })
  assert.equal(read(), target)
  assert.equal(json(join(dir, 'package.json')).dependencies.local, 'link:external')
  assert.ok(json(join(dir, 'pnpm-lock.yaml')).packages[name + '@' + target])
  await rollback(opts)
  assert.equal(read(), current)
  assert.ok(json(join(dir, 'pnpm-lock.yaml')).packages[name + '@' + current])
  assert.equal(readFileSync(join(dir, 'cordis.patch.yml'), 'utf8'), '[]')
  await assert.rejects(rollback(opts))
})

test('changed source, unexpected dependency churn and launcher refusal block activation', async (t) => {
  const opts = { ...(await fixture(t)), current: target, apply: true }
  await assert.rejects(
    rehearse({
      ...opts,
      install: (dir) => {
        pkg(dir, target)
        write(join(dir, 'node_modules/local'), 'package.json', { name: 'local', version: '2.0.0' })
      },
    }),
    /unrelated/,
  )
  await assert.rejects(
    rehearse({
      ...opts,
      dump: async () => {
        throw Error('skipped')
      },
    }),
    /skipped/,
  )
  write(opts.profileDir, 'cordis.patch.yml', ['edit'])
  await assert.rejects(rehearse(opts), /changed/)
  assert.equal(json(manifest(opts.profileDir, name)).version, current)
})

test('rollback refuses later edits and recovery does not remove new work', async (t) => {
  const opts = { ...(await fixture(t)), current: target, apply: true }
  await rehearse(opts)
  const edited = join(opts.profileDir, 'node_modules', name, 'local-edit')
  writeFileSync(edited, 'saved')
  await assert.rejects(rollback(opts), /changed/)
  assert.ok(existsSync(edited))
})

test('empty hoisting directories are harmless, modified files are not', async (t) => {
  const opts = await fixture(t)
  await rehearse({
    ...opts,
    install: (dir) => {
      pkg(dir, target)
      mkdirSync(join(dir, 'node_modules', name, 'node_modules', '@deepseek-ai'), { recursive: true })
    },
  })
  await assert.rejects(
    rehearse({
      ...opts,
      install: (dir) => {
        pkg(dir, target)
        write(join(dir, 'node_modules', name, 'node_modules'), 'unexpected.js', 1)
      },
    }),
    /unverified/,
  )
})

test('rechecking reuses the candidate, and local code changes invalidate the plan', async (t) => {
  const opts = await fixture(t)
  await prepare(opts, () => assert.fail('unexpected reinstallation'))
  write(join(opts.profileDir, 'node_modules', name), 'patch.js', 'do not discard')
  await assert.rejects(rehearse({ ...opts, current: target, apply: true }), /changed/)
  assert.equal(json(manifest(opts.profileDir, name)).version, current)
})

test('a crash partway through exchange leaves a recoverable journal', async (t) => {
  const opts = { ...(await fixture(t)), current: target, apply: true }
  await rehearse(opts)
  const backup = join(stateRoot(opts.profileDir, target), 'backup')
  unlinkSync(join(opts.profileDir, 'package.json'))
  unlinkSync(join(opts.profileDir, 'pnpm-lock.yaml'))
  renameSync(join(backup, 'pnpm-lock.yaml'), join(opts.profileDir, 'pnpm-lock.yaml'))
  write(join(opts.profileDir, '../../upgrade-doctor'), '.applying', { pid: 2147483646 })
  await rollback(opts)
  assert.equal(json(manifest(opts.profileDir, name)).version, current)
  assert.equal(json(join(opts.profileDir, 'package.json')).dependencies[name], current)
})

test('unrelated lockfile resolution changes prevent activation', async (t) => {
  const opts = await fixture(t)
  await assert.rejects(
    rehearse({
      ...opts,
      install: (dir) => {
        pkg(dir, target)
        write(dir, 'pnpm-lock.yaml', { packages: { 'unrelated@9.0.0': {} } })
      },
    }),
    /unrelated/,
  )
})

test('dump exit zero can still mean a lost plugin', () => {
  const bundle = '@deepseek-ai/dsh-wecom'
  assert.throws(() =>
    checkDump({ stdout: 'some config', stderr: 'dsh: skipping profile bundle "' + bundle + '"' }, [bundle]),
  )
  assert.throws(() => checkDump({ stdout: 'some config', stderr: '' }, [bundle]))
  assert.deepEqual(
    checkDump({ stdout: "  name: '" + bundle + "'\n", stderr: 'one nonfatal warning\n' }, [bundle]),
    { warnings: 1 },
  )
})

test('pnpm 12 keeps the same pending skill approvals across a verified version bump', async (t) => {
  const opts = await fixture(t)
  function metadata(dir, version, others = ['local@1.0.0']) {
    write(join(dir, 'node_modules'), '.modules.yaml', { pendingSkills: [name + '@' + version, ...others] })
  }
  metadata(opts.profileDir, current)
  await rehearse({
    ...opts,
    install(dir) {
      pkg(dir, target)
      metadata(dir, target)
    },
  })
  for (const changes of [[], ['other@1.0.0'], ['local@1.0.0', 'new@1.0.0']]) {
    await assert.rejects(
      rehearse({
        ...opts,
        install(dir) {
          pkg(dir, target)
          metadata(dir, target, changes)
        },
      }),
      /unrelated lock/,
    )
  }
})
