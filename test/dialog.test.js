import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { setImmediate as tick } from 'node:timers/promises'

const code = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const ids = ['session-first', 'session-second']
const target = '0.4.0-rc.2'

async function render({
  archived = [],
  sessions = ids,
  missing = false,
  pending = false,
  fail,
  wait,
  refresh,
  deadline,
} = {}) {
  let plugin,
    page,
    cleanup,
    selected,
    known = [],
    state,
    ref
  const calls = []
  const React = {
    createElement: (tag, props, ...children) => ({ tag, props, children }),
    useSyncExternalStore: (_, read) => read(),
    useEffect(fn) {
      cleanup ??= fn()
    },
    useRef(init) {
      return (ref ??= { current: init })
    },
    useState(init) {
      return [
        state ?? init,
        (next) => {
          state = next
        },
      ]
    },
  }
  const updates = {
    subscribe: () => () => {},
    status: async () => (pending ? { phase: 'idle' } : { phase: 'ready', version: target }),
  }
  const window = {
    dshDesktop: { protocolVersion: 1, updates },
    __ModuleLoader__: {
      load(mod) {
        plugin = mod.factory(() => React)
      },
    },
  }
  runInNewContext(code, {
    window,
    AbortController,
    AbortSignal: deadline ? { any: AbortSignal.any.bind(AbortSignal), timeout: () => deadline } : AbortSignal,
  })
  const ctx = {
    effect: (fn) => fn(),
    locale: { register() {} },
    slots: {
      inject: (_, fn) => fn(),
      register: (_, view) => {
        page = view
      },
    },
    remote: {
      $mount: async () => () => {},
      upgradeDoctor: {
        check: async () => ({
          ok: true,
          value: {
            current: '0.4.0-rc.1',
            target,
            status: 'ready',
            issues: [],
            prepared: [],
            repairs: [{ name: 'test-plugin', sessions, status: 'ready' }],
          },
        }),
      },
    },
    sessions: {
      list: { getSnapshot: () => ({ ids: known }) },
      async refresh() {
        calls.push('refresh')
        if (refresh) await refresh
        if (!missing) known = sessions
      },
      retainInfo(id) {
        return { getSnapshot: () => ({ retainedBy: { mainView: selected === id ? 1 : 0 } }) }
      },
      async using(id, options, fn) {
        assert(known.includes(id))
        assert.equal(options.source, 'controllerOperation')
        calls.push('retain ' + id)
        try {
          if (wait) await wait
          await fn({
            sessionId: id,
            binding: { session: { getSnapshot: () => ({ openState: fail === 'load' ? 'error' : 'open' }) } },
          })
        } finally {
          calls.push('release ' + id)
        }
      },
    },
    workspaces: { list: { getSnapshot: () => ({ archivedSessionIds: archived }) } },
    uiWorkspace: {
      openSession(id) {
        calls.push('open ' + id)
        if (fail === 'navigate') throw Error('sensitive detail')
        selected = id
      },
    },
    get(name) {
      return this[name]
    },
  }
  await plugin.apply(ctx)
  await tick()
  const draw = () => page({ close: () => calls.push('close') })
  function buttons(node) {
    if (!node?.tag) return []
    if (node.tag === 'button' && node.children[0] !== '重新检查') return [node]
    return node.children.flatMap(buttons)
  }
  return { draw, buttons: () => buttons(draw()), calls, selected: () => selected, unmount: () => cleanup?.() }
}

test('one button per repair round, exact session opens before closing the settings panel', async () => {
  for (const i of [0, 1]) {
    const ui = await render()
    const links = ui.buttons()
    assert.equal(links.length, 2)
    assert.notEqual(links[0].children[0], links[1].children[0])
    await links[i].props.onClick()
    assert.equal(ui.selected(), ids[i])
    assert(ui.calls.indexOf('close') > ui.calls.indexOf('open ' + ids[i]))
    assert(ui.calls.includes('release ' + ids[i]))
  }
})

test('a pending plan after an upgrade links to the same repair session', async () => {
  const ui = await render({ pending: true, sessions: [ids[0]] })
  const [button] = ui.buttons()
  assert.equal(button.children[0], '打开修复对话')
  await button.props.onClick()
  assert.equal(ui.selected(), ids[0])
})

test('missing, archived, unreadable or rejected sessions leave settings open with a safe message and ID', async () => {
  for (const options of [{ missing: true }, { archived: ids }, { fail: 'load' }, { fail: 'navigate' }]) {
    const ui = await render(options)
    await ui.buttons()[0].props.onClick()
    assert(!ui.calls.includes('close'))
    assert.equal(ui.selected(), undefined)
    const body = JSON.stringify(ui.draw())
    assert.match(body, /alert/)
    assert.match(body, /session-first/)
    assert.doesNotMatch(body, /sensitive detail/)
  }
})

test('an unmounted panel never pulls the user into a late conversation', async () => {
  let finish
  const ui = await render({
    wait: new Promise((resolve) => {
      finish = resolve
    }),
  })
  const run = ui.buttons()[1].props.onClick()
  await tick()
  ui.unmount()
  finish()
  await run
  assert.equal(ui.selected(), undefined)
  assert(!ui.calls.includes('close'))
})

test('no navigation for missing or malformed ids', async () => {
  for (const sessions of [[], ['../session-one', 'https://example.org']]) {
    const ui = await render({ sessions })
    assert.equal(ui.buttons().length, 0)
  }
})

test('hung catalog refresh times out, releases controls and never navigates after expiry', async () => {
  const timeout = new AbortController()
  let finish
  const ui = await render({
    refresh: new Promise((resolve) => {
      finish = resolve
    }),
    deadline: timeout.signal,
  })
  const pending = ui.buttons()[0].props.onClick()
  await tick()
  assert(ui.buttons().every((x) => x.props.disabled))
  timeout.abort()
  await tick()
  const enabled = ui.buttons().every((x) => !x.props.disabled)
  finish()
  await pending
  assert.equal(enabled, true)
  assert.match(JSON.stringify(ui.draw()), /alert/)
  assert.equal(ui.selected(), undefined)
})
