// Desktop-only update observation. No write or installation endpoint is mounted.
window.__ModuleLoader__.load({
  id: 'dsh-upgrade-doctor',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const pkg = 'dsh-upgrade-doctor'
    const id = pkg + '#upgradeDoctor/check'
    const contribution = {
      package: pkg,
      descriptors: [
        {
          id,
          service: 'upgradeDoctor',
          namespace: 'upgradeDoctor',
          method: 'check',
          invocation: { kind: 'direct' },
          parameters: ['target', 'refresh'].map((name) => ({
            name,
            wire: name,
            source: 'json',
            codec: { mode: 'strict', typeSymbol: id + ':' + name, create: () => ({}) },
          })),
          result: { mode: 'src-json' },
        },
      ],
    }

    const labels = {
      clean: '未发现已知冲突',
      ready: '修复已准备',
      partial: '部分修复已准备',
      blocked: '发现插件兼容性问题',
    }
    const failure = '检查未完成，请稍后重试或使用命令行。'

    async function apply(ctx) {
      const desktop = window.dshDesktop
      const bridge = desktop?.protocolVersion === 1 ? desktop.updates : undefined
      if (!bridge) return
      const seen = new Set()
      const listeners = new Set()
      const subscribe = (fn) => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      }
      let state = { message: '等待桌面端发现新版本。' }
      let disposed = false,
        received = false,
        sequence = 0
      let unsubscribe, unmount, service
      function show(next) {
        if (disposed) return
        state = next
        for (const notify of listeners) notify()
      }
      async function inspect(target, refresh) {
        const serial = ++sequence
        show({ target, checking: true, message: '正在检查插件兼容性，如需 AI 修复可能需要几分钟…' })
        try {
          const response = await service.check(target, refresh)
          if (disposed || serial !== sequence) return
          const report = response?.ok === true ? response.value : undefined
          if (!report || report.target !== target || !Object.hasOwn(labels, report.status)) throw new Error()
          show({ target, report, message: labels[report.status] })
        } catch {
          if (serial === sequence) show({ target, message: failure })
        }
      }
      function observe({ phase, version } = {}) {
        if (disposed) return
        if (phase === 'idle') {
          if (state.target) return
          const serial = ++sequence
          show({ message: '暂未发现新版本。' })
          void service
            .check('pending', false)
            .then((response) => {
              const report = response?.ok && response.value
              if (serial === sequence && report && /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(report.target)) {
                show({
                  report,
                  target: report.target,
                  pending: true,
                  message: '已升级，之前准备的修复仍待应用。',
                })
              }
            })
            .catch(() => {})
          return
        }
        if (
          !['available', 'downloading', 'ready'].includes(phase) ||
          typeof version !== 'string' ||
          version.length > 100 ||
          !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version)
        )
          return
        if (seen.has(version)) {
          if (state.target !== version) show({ target: version, message: '已检查过此版本，可重新检查。' })
          return
        }
        seen.add(version)
        void inspect(version, false)
      }
      function Page() {
        const { message, target, report, checking, pending } = React.useSyncExternalStore(
          subscribe,
          () => state,
        )
        const prepared = report?.prepared || []
        const repairs = report?.repairs || []
        const ready = repairs.filter((item) => item.status === 'ready')
        const unresolved =
          report?.issues.filter(
            (issue) => ![...prepared, ...ready].some((item) => item.name === issue.name),
          ) || []
        return h(
          'section',
          { style: { maxWidth: 720, padding: '20px 24px', lineHeight: 1.65, overflowWrap: 'anywhere' } },
          h('h2', { style: { fontSize: 21, margin: '0 0 6px' } }, '升级前检查'),
          h(
            'p',
            { style: { fontSize: 14, opacity: 0.75, margin: '0 0 16px' } },
            '发现新版本后自动准备修复。当前配置保持不变，桌面更新照常进行。',
          ),
          target && h('strong', null, report ? report.current + ' → ' + target : '目标版本 ' + target),
          h('p', { role: 'status', style: { fontWeight: 550, margin: '8px 0' } }, message),
          report?.undeclaredCount > 0 &&
            h(
              'p',
              { style: { fontSize: 13, opacity: 0.8 } },
              '共检查 ' + report.checked + ' 个包，其中 ' + report.undeclaredCount + ' 个未声明版本范围。',
            ),
          target &&
            !pending &&
            h(
              'button',
              {
                type: 'button',
                disabled: !!checking,
                style: {
                  font: 'inherit',
                  fontSize: 13,
                  padding: '5px 13px',
                  color: 'inherit',
                  cursor: 'pointer',
                  border: '1px solid color-mix(in srgb, currentColor 20%, transparent)',
                  borderRadius: 8,
                  background: 'transparent',
                },
                onClick: () => inspect(target, true),
              },
              '重新检查',
            ),
          report?.probeFailed && h('p', { role: 'alert' }, '启动器检查未完成。请在终端指定 --runtime 复查。'),
          repairs.length > 0 &&
            h(
              'section',
              { style: { margin: '12px 0', fontSize: 14 } },
              h('h3', { style: { fontSize: 15, marginBottom: 6 } }, 'AI 修复'),
              ...repairs.map((item) =>
                h(
                  'div',
                  {
                    key: item.name,
                    style: {
                      padding: '8px 0',
                      borderBottom: '1px solid color-mix(in srgb, currentColor 12%, transparent)',
                    },
                  },
                  h(
                    'strong',
                    null,
                    item.name +
                      ' · ' +
                      ({ ready: '候选已准备', failed: '未通过', manual: '需人工处理' }[item.status] ??
                        item.status),
                  ),
                  item.sessions.length > 0 &&
                    h(
                      'div',
                      { style: { fontSize: 12, opacity: 0.8, userSelect: 'text' } },
                      '会话 ' + item.sessions.join(' → '),
                    ),
                  item.repo &&
                    h(
                      'div',
                      { style: { fontSize: 12, userSelect: 'text' } },
                      item.repo + ' · ' + item.branch,
                    ),
                  item.url && h('div', { style: { fontSize: 12, userSelect: 'text' } }, item.url),
                  item.failedAt && h('div', null, '停止阶段 · ' + item.failedAt),
                  item.publication === 'failed' && h('div', null, '已保留本地补丁，发布失败。'),
                ),
              ),
            ),
          (prepared.length > 0 || ready.length > 0) &&
            h(
              'div',
              null,
              prepared.length > 0 &&
                h('h3', { style: { fontSize: 15, marginBottom: 6 } }, '已准备 ' + prepared.length + ' 个包'),
              ...prepared.map((p, i) =>
                h(
                  'div',
                  {
                    key: i,
                    style: {
                      display: 'flex',
                      flexWrap: 'wrap',
                      justifyContent: 'space-between',
                      gap: '2px 16px',
                      fontSize: 13,
                      padding: '6px 0',
                      borderBottom: '1px solid color-mix(in srgb, currentColor 12%, transparent)',
                    },
                  },
                  h('span', null, p.name),
                  h('span', { style: { opacity: 0.8 } }, p.from + ' → ' + p.to),
                ),
              ),
              !unresolved.length &&
                h('p', { style: { fontSize: 14 } }, '升级完成后先退出桌面端，再在终端执行以下命令。'),
              !unresolved.length &&
                h(
                  'code',
                  {
                    style: {
                      display: 'block',
                      fontSize: 12,
                      padding: 12,
                      borderRadius: 8,
                      background: 'color-mix(in srgb, currentColor 6%, transparent)',
                      userSelect: 'text',
                    },
                  },
                  'node "$HOME/.dsh/profiles/desktop/node_modules/dsh-upgrade-doctor/cli.js" apply --target ' +
                    target +
                    ' --profile desktop',
                ),
            ),
          unresolved.length > 0 &&
            h(
              'div',
              null,
              h('h3', null, '需人工处理'),
              h('ul', null, ...unresolved.map((p, i) => h('li', { key: i }, p.name + ' · ' + p.reason))),
            ),
        )
      }

      ctx.effect(
        () => () => {
          disposed = true
          listeners.clear()
          unsubscribe?.()
          return unmount?.()
        },
        'upgrade-doctor: updates',
      )
      ctx.effect(
        () => ctx.locale.register(pkg, { zh: { title: '升级前检查' }, en: { title: 'Upgrade Doctor' } }),
        'upgrade-doctor: locale',
      )
      ctx.slots.inject('settings.section', () =>
        ctx.slots.register(
          {
            name: 'settings.section',
            id: pkg,
            order: 75,
            label: () => '升级前检查',
            locale: pkg,
          },
          Page,
        ),
      )
      try {
        unmount = await ctx.remote.$mount(contribution)
        if (disposed) {
          await unmount()
          return
        }
        service = ctx.get?.('remote:upgradeDoctor') ?? ctx.remote.upgradeDoctor
        unsubscribe = bridge.subscribe((event) => {
          received = true
          observe(event)
        })
        void bridge
          .status()
          .then((event) => {
            if (!received) observe(event)
          })
          .catch(() => {
            if (!received) show({ message: failure })
          })
      } catch {
        show({ message: failure })
      }
    }
    return { inject: ['slots', 'locale', 'remote'], apply }
  },
})
