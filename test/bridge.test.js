import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { setImmediate as tick } from 'node:timers/promises'
import { createChecker } from '../index.js'

const current = '0.4.0-rc.1'
const target = '0.4.0-rc.2'
const profileDir = '/sandbox/profiles/desktop'
const result = { current, target, issues: [], prepared: [], status: 'clean' }
const owner = { peer: { principal: { kind: 'owner' } } }

test('Host only accepts a newer release from the owner, coalesces checks and redacts errors', async () => {
  const calls = []
  const check = createChecker({
    profileDir,
    current,
    prepare: async (options) => {
      calls.push(options)
      if (options.target !== target) throw new Error('private message')
      return { ...result, privateData: 'private' }
    },
  })
  for (const value of [current, '../foo', {}, null, '1.2.3 && foo', '0.3.2']) {
    assert.equal(await check(owner, value, false), null)
  }
  assert.equal(await check(undefined, target, false), null)
  assert.equal(await check({ peer: { principal: { kind: 'guest' } } }, target, false), null)
  assert.equal(await check(owner, target, '/path'), null)
  assert.deepEqual(await Promise.all([check(owner, target, false), check(owner, target, true)]), [
    result,
    result,
  ])
  assert.deepEqual(await check(owner, target, false), result)
  assert.deepEqual(calls, [{ profileDir, current, target }])
  assert.deepEqual(await check(owner, target, true), result)
  assert.equal(calls.length, 2)
  assert.equal(await check(owner, '0.5.0', false), null)
})

test('only the owner may retrieve a pending plan after an update', async () => {
  let count = 0
  const check = createChecker({
    profileDir,
    current: target,
    prepare: () => assert.fail(),
    pending: () => {
      count++
      return { ...result, status: 'ready', source: 'private', folder: 'hidden' }
    },
  })
  assert.equal(await check(undefined, 'pending', false), null)
  assert.equal(await check(owner, 'pending', true), null)
  assert.deepEqual(await check(owner, 'pending', false), { ...result, status: 'ready' })
  assert.equal(count, 1)
})

test('Browser-only clients leave the update bridge dormant', async () => {
  let plugin
  const window = {
    __ModuleLoader__: {
      load(module) {
        plugin = module.factory(() => ({}))
      },
    },
  }
  runInNewContext(readFileSync(new URL('../client.js', import.meta.url), 'utf8'), { window })
  await plugin.apply({})
})

test('Desktop deduplicates download events, ignores stale initial status and disposes cleanly', async () => {
  let update,
    resolve,
    plugin,
    section,
    page,
    stopped = false
  const disposers = [],
    calls = []
  const updates = {
    subscribe(fn) {
      update = fn
      return () => {
        stopped = true
      }
    },
    status() {
      return new Promise((done) => {
        resolve = done
      })
    },
  }
  const window = {
    dshDesktop: { protocolVersion: 1, updates },
    __ModuleLoader__: {
      load(module) {
        plugin = module.factory(() => ({
          createElement: (tag, props, ...children) => ({ tag, props, children }),
          useSyncExternalStore: (_, read) => read(),
          useEffect() {},
          useState: (initial) => [initial, () => {}],
          useRef: (initial) => ({ current: initial }),
        }))
      },
    },
  }
  runInNewContext(readFileSync(new URL('../client.js', import.meta.url), 'utf8'), { window })
  const ctx = {
    slots: {
      inject(_, fn) {
        return fn()
      },
      register(def, view) {
        section = def
        page = view
      },
    },
    locale: { register() {} },
    effect(fn) {
      disposers.push(fn())
    },
    remote: {
      async $mount(spec) {
        assert.equal(spec.descriptors[0].method, 'check')
        return () => {}
      },
      upgradeDoctor: {
        async check(...args) {
          calls.push(args)
          if (args[1])
            return {
              ok: true,
              value: {
                ...result,
                status: 'ready',
                repairs: [
                  {
                    status: 'ready',
                    name: 'dsh-example',
                    sessions: ['session-one', 'session-two'],
                    repo: 'me/example',
                    branch: 'dsh-fix/testing',
                  },
                ],
                issues: [{ name: 'dsh-example' }],
              },
            }
          return { ok: true, value: { ...result, target: args[0] } }
        },
      },
    },
  }
  await plugin.apply(ctx)
  await tick()
  assert.equal(section.name, 'settings.section')
  update({ phase: 'available', version: target })
  resolve({ phase: 'available', version: '9.9.9' })
  for (const phase of ['downloading', 'downloading', 'ready', 'installing'])
    update({ phase, version: target })
  await tick()
  assert.deepEqual(calls, [[target, false]])
  assert.match(JSON.stringify(page()), /未发现已知冲突/)
  await page()
    .children.find((child) => child?.tag === 'button')
    .props.onClick()
  assert.deepEqual(calls[1], [target, true])
  assert.match(JSON.stringify(page()), /AI 修复/)
  assert.match(JSON.stringify(page()), /session-two/)
  assert.match(JSON.stringify(page()), /me\/example/)
  assert.doesNotMatch(JSON.stringify(page()), /需人工处理/)
  update({ phase: 'available', version: '0.4.1' })
  await tick()
  assert.deepEqual(calls[2], ['0.4.1', false])
  for (const fn of disposers.reverse()) await fn?.()
  assert.equal(stopped, true)
  update({ phase: 'available', version: '0.4.2' })
  assert.equal(calls.length, 3)
})
