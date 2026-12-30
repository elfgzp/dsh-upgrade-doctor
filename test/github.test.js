import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { githubSource, forkSource, publishFix, publicSource, validateManifest } from '../github.js'

const target = '0.4.0-rc.2'
const name = 'example-plugin'
const version = '1.0.0'
const pkg = { name, version, repository: { url: 'git+https://github.com/author/example.git' } }
const metadata = (login) => ({
  full_name: login + '/example',
  name: 'example',
  owner: { login, type: 'User' },
  private: false,
  visibility: 'public',
  default_branch: 'main',
  permissions: { push: true },
  fork: login === 'tester',
  ...(login === 'tester' ? { parent: { full_name: 'author/example' } } : {}),
})

test('only explicit GitHub or registry specs with a GitHub repository qualify', () => {
  for (const spec of [
    '1.0.0',
    '^1.0.0',
    'github:author/example#v1.0.0',
    'git@github.com:author/example.git',
    'git+ssh://git@github.com/author/example.git',
    'https://github.com/author/example.git',
  ]) {
    assert.equal(githubSource(spec, pkg), 'author/example')
  }
  for (const spec of [
    'git+ssh://git@git.example.org/author/example.git',
    'link:../example',
    'file:example',
    'github:author/example/extra',
    'github:../example',
    'github:author/..',
    'https://github.com.evil/author/example',
    'https://github.com/author/example/tarball/v1',
    'https://user@github.com/author/example',
    'https://example.com/x.tgz',
    '',
    '*',
    undefined,
  ])
    assert.equal(githubSource(spec, pkg), null)
  assert.equal(githubSource('1.0.0', { ...pkg, private: true }), null)
  assert.equal(githubSource('1.0.0', { repository: 'https://private.invalid/o/repo' }), null)
})

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'doctor-git-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const upstream = join(root, 'upstream'),
    remote = join(root, 'mine.git'),
    dir = join(root, 'candidate')
  const git = (cwd, ...args) => {
    const env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_ALLOW_PROTOCOL: 'file',
    }
    delete env.GIT_CONFIG_COUNT
    return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  }
  git(root, 'init', '--template=', '-b', 'main', upstream)
  writeFileSync(join(upstream, 'package.json'), JSON.stringify(pkg))
  writeFileSync(join(upstream, 'index.js'), 'export const works=false\n')
  writeFileSync(join(upstream, 'other.js'), 'export default 0\n')
  mkdirSync(join(upstream, '.github'))
  writeFileSync(join(upstream, '.github', 'danger.js'), 'export default 1\n')
  symlinkSync('other.js', join(upstream, 'link.js'))
  git(upstream, 'add', '.')
  const commit = () =>
    git(upstream, '-c', 'user.name=Author', '-c', 'user.email=a@example.org', 'commit', '-am', 'fixture')
  commit()
  const tag = git(upstream, 'rev-parse', 'HEAD')
  git(upstream, 'tag', 'v1.0.0')
  writeFileSync(join(upstream, 'other.js'), 'export default 2\n')
  commit()
  const head = git(upstream, 'rev-parse', 'HEAD')
  git(root, 'clone', '--bare', upstream, remote)
  const state = {
    user: { login: 'tester', type: 'User', id: 123 },
    source: metadata('author'),
    mine: null,
    created: 0,
    pushed: 0,
  }
  const run = async (cmd, args, { cwd } = {}) => {
    if (cmd === 'git') {
      const redirected = args.map((arg) =>
        arg === 'https://github.com/author/example.git'
          ? upstream
          : arg === 'https://github.com/tester/example.git'
            ? remote
            : arg,
      )
      if (args.includes('push')) {
        assert.ok(redirected.includes(remote))
        assert.ok(!args.some((x) => x.startsWith('--force') || x.startsWith('+')))
        state.pushed++
      }
      return git(cwd, ...redirected)
    }
    assert.equal(cmd, 'gh')
    if (args[0] === 'repo' && args[1] === 'fork') {
      assert.ok(args.includes('--clone=false') && args.includes('--remote=false'))
      state.created++
      state.mine = metadata('tester')
      return ''
    }
    assert.equal(args[0], 'api')
    const path = args[1].replace(/^\//, '')
    if (path === 'user') return JSON.stringify(state.user)
    if (path === 'repos/author/example') return JSON.stringify(state.source)
    if (path === 'repos/tester/example' && state.mine) return JSON.stringify(state.mine)
    if (path.startsWith('repos/tester/example/git/ref/heads/') && state.pushed) {
      return JSON.stringify({ object: { sha: git(remote, 'rev-parse', path.split('/git/ref/')[1]) } })
    }
    if (!path.startsWith('repos/tester/example')) throw Error('Unexpected GitHub route')
    throw Object.assign(Error('Not Found (HTTP 404)'), { stderr: 'gh: Not Found (HTTP 404)' })
  }
  return { opts: { repo: 'author/example', target, dir, name, version }, run, state, git, remote, tag, head }
}

test('read-only source lookup never needs account information or a fork', async (t) => {
  const { opts, run, tag, state } = fixture(t)
  const guarded = async (cmd, args, options) => {
    if (cmd === 'gh') assert.deepEqual(args, ['api', 'repos/author/example'])
    return run(cmd, args, options)
  }
  assert.deepEqual(await publicSource(opts, guarded), { base: tag, source: opts.repo })
  assert.equal(state.created, 0)
  assert.equal(state.pushed, 0)
  const latest = await publicSource({ ...opts, version: '3.0.0', dir: opts.dir + '-head' }, guarded)
  assert.notEqual(latest.base, tag)
  await assert.rejects(
    publicSource({ ...opts, name: 'wrong', dir: opts.dir + '-other' }, guarded),
    /does not match/,
  )
})

test('manifest fixes are restricted to declared DSH requirements', () => {
  const old = JSON.stringify({ ...pkg, engines: { dsh: '0.4.0-rc.1' } })
  validateManifest(old, JSON.stringify({ ...pkg, engines: { dsh: target } }), target)
  for (const dsh of ['*', 'not-a-version', '0.3.0']) {
    assert.throws(() => validateManifest(old, JSON.stringify({ ...pkg, engines: { dsh } }), target))
  }
  assert.throws(() =>
    validateManifest(
      old,
      JSON.stringify({ ...pkg, engines: { dsh: target }, scripts: { test: 'example' } }),
      target,
    ),
  )
})

test('fork, pin tagged source, commit listed changes only and confirm the new remote ref', async (t) => {
  const { opts, run, state, remote, git, tag, head } = fixture(t)
  const fork = await forkSource(opts, run)
  assert.equal(fork.base, tag)
  assert.equal(fork.created, true)
  assert.equal(state.created, 1)
  assert.equal(fork.repo, 'tester/example')
  writeFileSync(join(opts.dir, 'index.js'), 'export const works=true\n')
  writeFileSync(join(opts.dir, 'other.js'), 'not part of the fix')
  git(opts.dir, 'add', 'other.js')
  const out = await publishFix({ dir: opts.dir, fork, files: ['index.js'], target }, run)
  assert.equal(out.spec, 'github:tester/example#' + out.commit)
  assert.equal(git(remote, 'rev-parse', fork.branch), out.commit)
  assert.equal(git(remote, 'rev-parse', 'main'), head)
  assert.equal(git(remote, 'show', fork.branch + ':other.js'), 'export default 0')
  assert.equal(git(remote, 'show', fork.branch + ':index.js'), 'export const works=true')
  assert.equal(state.pushed, 1)
})

test('respects explicit commit and reuses existing fork or an owned repository', async (t) => {
  for (const owned of [false, true]) {
    const { opts, run, state, head } = fixture(t)
    if (owned) state.user.login = 'author'
    else state.mine = metadata('tester')
    const fork = await forkSource({ ...opts, ref: head }, run)
    assert.equal(fork.created, false)
    assert.equal(fork.base, head)
    assert.equal(state.created, 0)
  }
})

test('refuses wrong source, nonpublic repositories and conflicting destinations', async (t) => {
  const { opts, run, state } = fixture(t)
  await assert.rejects(forkSource({ ...opts, ref: 'main' }, run))
  await assert.rejects(forkSource({ ...opts, name: 'wrong' }, run))
  opts.dir += '-private'
  state.source.private = true
  await assert.rejects(forkSource(opts, run))
  opts.dir += '-different-fork'
  state.source.private = false
  state.mine = { ...metadata('tester'), parent: { full_name: 'someone/other' } }
  await assert.rejects(forkSource(opts, run))
  assert.equal(state.created, 0)
})

test('never publishes to a private or organization destination, or an existing branch', async (t) => {
  const { opts, run, state } = fixture(t)
  state.mine = metadata('tester')
  const fork = await forkSource(opts, run)
  const publish = (runner = run) => publishFix({ dir: opts.dir, fork, files: ['index.js'], target }, runner)
  writeFileSync(join(opts.dir, 'index.js'), 'export const works=true\n')
  state.mine.private = true
  await assert.rejects(publish(), /public/)
  state.mine = metadata('tester')
  state.mine.owner.type = 'Organization'
  await assert.rejects(publish(), /personal/)
  state.mine = metadata('tester')
  await assert.rejects(
    publish(async (cmd, args, options) => {
      if (cmd === 'gh' && args[1].includes('/git/ref/')) return JSON.stringify({ object: { sha: fork.base } })
      return run(cmd, args, options)
    }),
    /fresh/,
  )
  assert.equal(state.pushed, 0)
})

test('rejects untracked, hidden, linked, sensitive or non-source changes and forged destination', async (t) => {
  const { opts, run, state } = fixture(t)
  state.mine = metadata('tester')
  const fork = await forkSource(opts, run)
  const publish = (file, info = fork) => publishFix({ dir: opts.dir, fork: info, files: [file], target }, run)
  writeFileSync(join(opts.dir, 'new.js'), 'export default 1')
  writeFileSync(join(opts.dir, 'index.js'), 'const password = "fixture-secret"')
  writeFileSync(join(opts.dir, 'package.json'), JSON.stringify({ ...pkg, scripts: { install: 'example' } }))
  for (const file of [
    'new.js',
    'link.js',
    '.github/danger.js',
    '../outside.js',
    'package.json',
    'index.js',
  ]) {
    await assert.rejects(publish(file))
  }
  writeFileSync(join(opts.dir, 'index.js'), 'export default 1')
  await assert.rejects(publish('index.js', { ...fork, repo: 'author/example' }))
  await assert.rejects(publish('index.js', { ...fork, branch: 'main' }))
  assert.equal(state.pushed, 0)
})
