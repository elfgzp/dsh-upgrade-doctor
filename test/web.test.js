import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { createChecker } from '../index.js'

const profileDir = '/sandbox/profiles/web'
const current = '0.4.0-rc.1'
const target = '0.4.0-rc.2'
const owner = { peer: { principal: { kind: 'owner' } } }

test('current compatibility check is uncached, owner-only, and never stages or starts AI', async () => {
  const calls = []
  const run = createChecker({
    current,
    profileDir,
    inspect: (opts) => {
      calls.push(opts)
      return {
        ...opts,
        checked: 4,
        undeclared: ['local'],
        exempted: ['pinned'],
        issues: [{ name: 'demo', reason: 'unsupported', fixable: false, path: '/private' }],
      }
    },
    prepare: () => assert.fail('must not prepare'),
    pending: () => assert.fail('must not fetch existing plans'),
  })
  assert.equal(await run({ peer: { principal: { kind: 'guest' } } }, 'current', false), null)
  assert.equal(await run(owner, 'current', true), null)
  const report = await run(owner, 'current', false)
  assert.deepEqual(report, {
    current,
    target: current,
    checked: 4,
    undeclaredCount: 1,
    exemptedCount: 1,
    status: 'blocked',
    issues: [{ name: 'demo', reason: 'unsupported', fixable: false }],
    prepared: [],
  })
  await run(owner, 'current', false)
  assert.deepEqual(calls, Array(2).fill({ profileDir, current, target: current }))
})

async function browser(allowed) {
  let plugin,
    page,
    revoke,
    draft = ''
  const calls = []
  const window = {
    __ModuleLoader__: {
      load(module) {
        plugin = module.factory(() => ({
          createElement: (tag, props, ...children) => ({ tag, props, children }),
          useSyncExternalStore: (_, read) => read(),
          useEffect() {},
          useRef: (value) => ({ current: value }),
          useState(initial) {
            return typeof initial === 'string'
              ? [
                  draft,
                  (value) => {
                    draft = value
                  },
                ]
              : [initial, () => {}]
          },
        }))
      },
    },
  }
  runInNewContext(readFileSync(new URL('../client.js', import.meta.url), 'utf8'), { window })
  const ctx = {
    remoteAccess: {
      whenAccess(name, install) {
        assert.equal(name, 'upgradeDoctor/check')
        if (allowed) revoke = install()
        return () => revoke?.()
      },
    },
    slots: {
      inject: (_, install) => install(),
      register(def, view) {
        assert.equal(def.name, 'settings.section')
        page = view
        return () => {
          page = undefined
        }
      },
    },
    effect: (fn) => fn(),
    locale: { register() {} },
    remote: {
      async $mount() {
        return () => {}
      },
      upgradeDoctor: {
        async check(version, refresh) {
          calls.push([version, refresh])
          if (version === 'current')
            return {
              ok: true,
              value: {
                current,
                target: current,
                status: 'clean',
                checked: 2,
                issues: [],
                prepared: [],
                exemptedCount: 1,
              },
            }
          if (version !== target) throw Error('private details')
          return {
            ok: true,
            value: {
              current,
              target,
              status: 'ready',
              issues: [],
              prepared: [],
              repairs: [{ name: 'test', status: 'ready', sessions: ['session-example'] }],
            },
          }
        },
      },
    },
  }
  await plugin.apply(ctx)
  function elements(tag) {
    const found = []
    function visit(node) {
      if (node?.tag === tag) found.push(node)
      node?.children?.forEach(visit)
    }
    visit(page?.())
    return found
  }
  return {
    calls,
    view: () => JSON.stringify(page?.()),
    revoke: () => revoke?.(),
    type: (value) => elements('input')[0].props.onChange({ target: { value } }),
    click: (text) =>
      elements('button')
        .find((b) => b.children.includes(text))
        .props.onClick(),
  }
}

test('Web exposes no settings for a peer without permission', async () => {
  const web = await browser(false)
  assert.equal(web.view(), undefined)
  assert.deepEqual(web.calls, [])
})

test('Web owner can choose read-only check or preparation without Desktop instructions', async () => {
  const web = await browser(true)
  assert.match(web.view(), /升级前检查/)
  assert.deepEqual(web.calls, [])
  await web.click('检查当前版本')
  assert.match(web.view(), /0\.4\.0-rc\.1/)
  assert.match(web.view(), /运行状态/)
  assert.match(web.view(), /豁免/)
  web.type('pending')
  await web.click('准备升级')
  assert.deepEqual(web.calls, [['current', false]])
  web.type(target)
  await web.click('准备升级')
  assert.deepEqual(web.calls[1], [target, true])
  assert.match(web.view(), /打开修复对话/)
  assert.doesNotMatch(web.view(), /desktop|桌面端/)
  web.type('0.5.0')
  await web.click('准备升级')
  assert.doesNotMatch(web.view(), /private details/)
  web.revoke()
  assert.equal(web.view(), undefined)
})

test('current checks retain only valid historical dialogue links after the profile changes', async (t) => {
  const { mkdirSync, mkdtempSync, writeFileSync, rmSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const root = mkdtempSync(join(tmpdir(), 'doctor-history-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, 'upgrade-doctor', 'web', target)
  mkdirSync(dir, { recursive: true })
  const write = (version) =>
    writeFileSync(
      join(dir, 'plan.json'),
      JSON.stringify({
        target: version,
        source: 'before-update',
        repairs: [
          { name: 'demo', status: 'ready', sessions: ['session-actual', 'bad id'], folder: 'private' },
          { name: 'invalid', sessions: [] },
        ],
      }),
    )
  const check = createChecker({
    profileDir: join(root, 'profiles', 'web'),
    current: target,
    inspect: () => ({ issues: [], checked: 1, undeclared: [], exempted: [] }),
    prepare: () => assert.fail(),
  })
  write(target)
  assert.equal(await check(undefined, 'current', false), null)
  const result = await check(owner, 'current', false)
  assert.deepEqual(result.history, [{ name: 'demo', sessions: ['session-actual'] }])
  assert.equal(result.status, 'clean')
  write(current)
  assert.equal((await check(owner, 'current', false)).history, undefined)
})
