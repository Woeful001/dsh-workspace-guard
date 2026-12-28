/**
 * dsh-workspace-guard — browser half.
 *
 * 在 Settings 里注册「工作区守卫」一页，通过生成的 `remote.settings` 命名空间
 * 读写本插件自己的那行配置：`describe()` 返回每个可配置插件条目的生效值与
 * revision，`update(ns, patch, revision)` 把 patch 合并进 profile 的用户段。
 * Host 随后重载该条目，守卫下一次工具调用就用新规则。
 *
 * 纯 JavaScript，经 `window.__ModuleLoader__.load` 自注册，只依赖平台种子
 * `react`，样式走 `--dsw-alias-*` 主题令牌，浅色/深色自动跟随。
 *
 * @module dsh-workspace-guard/client
 */
window.__ModuleLoader__.load({
  id: 'dsh-workspace-guard',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const h = React.createElement

    const DEFAULTS = { driveRootWrites: true, requireWorkspace: false, denyRoots: '', allowRoots: '' }

    const DICTIONARIES = {
      'zh-CN': {
        title: '工作区守卫',
        description:
          '在工具执行层拦下「写到盘根或越界目录」的文件操作。命中时模型当轮就拿到拒绝原因，并被要求改成工作区相对路径。',
        driveRootWrites: '拦截盘根写入',
        driveRootWritesHint: '拒绝 C:\\a.md、D:\\x.py、cwd 为盘根这类调用。',
        requireWorkspace: '只允许写入会话工作区',
        requireWorkspaceHint: '开启后，工作区之外的绝对路径一律拒绝（系统临时目录与下方白名单除外），../ 上跳路径也会被解析后拒绝。',
        denyRoots: '禁止目录（每行一条）',
        denyRootsHint: '例如 C:\\Users\\You\\Desktop。写这些目录下的任何文件都会被拒绝。',
        allowRoots: '额外允许目录（每行一条）',
        allowRootsHint: '只在开启「只允许写入会话工作区」时生效，用来放行共享目录。',
        save: '保存',
        saving: '保存中…',
        reset: '恢复默认',
        saved: '已保存，规则立即生效',
        loading: '读取配置中…',
        unavailable: '未在 settings 中找到本插件条目。',
        readOnly: '当前配置由更高层覆盖，页面只读。',
        failed: '读取失败：',
        saveFailed: '保存失败：',
      },
      en: {
        title: 'Workspace guard',
        description:
          'Blocks file operations that land on a drive root or outside the allowed roots, and hands the model an actionable reason in the same turn.',
        driveRootWrites: 'Block drive-root writes',
        driveRootWritesHint: 'Deny C:\\a.md, D:\\x.py, and commands whose cwd is a drive root.',
        requireWorkspace: 'Only allow the session workspace',
        requireWorkspaceHint:
          'Deny every absolute path outside the workspace (system temp and the allowlist excepted); ../ escapes are resolved and refused too.',
        denyRoots: 'Denied directories (one per line)',
        denyRootsHint: 'For example C:\\Users\\Me\\Desktop. Any write below these paths is refused.',
        allowRoots: 'Extra allowed directories (one per line)',
        allowRootsHint: 'Only meaningful while "Only allow the session workspace" is on.',
        save: 'Save',
        saving: 'Saving…',
        reset: 'Restore defaults',
        saved: 'Saved — rules apply immediately',
        loading: 'Loading configuration…',
        unavailable: 'This plugin has no entry in settings.',
        readOnly: 'Configuration is overridden by a higher layer; this page is read-only.',
        failed: 'Failed to load: ',
        saveFailed: 'Failed to save: ',
      },
    }

    const CSS = [
      '.wg-section{display:flex;flex-direction:column;gap:18px;padding:4px 2px 24px;max-width:720px}',
      '.wg-title{margin:0;font-size:16px;font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.wg-desc{margin:6px 0 0;font-size:13px;line-height:1.6;color:var(--dsw-alias-label-secondary)}',
      '.wg-field{display:flex;flex-direction:column;gap:6px}',
      '.wg-check{display:flex;align-items:center;gap:8px;font-size:13px;color:var(--dsw-alias-label-primary);cursor:pointer}',
      '.wg-label{font-size:13px;font-weight:500;color:var(--dsw-alias-label-primary)}',
      '.wg-hint{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary)}',
      '.wg-textarea{box-sizing:border-box;width:100%;min-height:84px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-family:ui-monospace,Consolas,monospace;font-size:12px;line-height:1.6;resize:vertical}',
      '.wg-actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap}',
      '.wg-button{height:30px;padding:0 14px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-size:13px;cursor:pointer}',
      '.wg-button.primary{background:var(--dsw-alias-label-primary);color:var(--dsw-alias-label-primary-inverted,var(--dsw-alias-bg-layer-1,#fff));border-color:transparent;font-weight:500}',
      '.wg-button.primary:hover:not(:disabled){background:var(--dsw-alias-label-primary-dimmed,var(--dsw-alias-label-primary))}',
      '.wg-button:not(.primary):hover:not(:disabled){border-color:var(--dsw-alias-border-l3,var(--dsw-alias-border-l2))}',
      '.wg-button:disabled{opacity:.5;cursor:not-allowed}',
      '.wg-status{font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.wg-status.ok{color:var(--dsw-alias-state-success-primary)}',
      '.wg-status.error{color:var(--dsw-alias-state-error-primary)}',
      '.wg-note{padding:12px 14px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;color:var(--dsw-alias-label-secondary);font-size:13px}',
    ].join('\n')

    const NAMESPACE_CANDIDATES = ['workspace-guard', 'include:workspace-guard', 'dsh-workspace-guard']
    let navTitle = DICTIONARIES['zh-CN'].title

    /** 客户端 ctx 注入的 settings 面；slot props 没给 remote 时用它兜底。 */
    let injectedRemote = null

    /** 把渲染期异常显示出来，而不是留一个白屏。种子 React 若没有 Component 就降级为不加边界。 */
    const ErrorBoundary =
      typeof React.Component === 'function'
        ? class ErrorBoundary extends React.Component {
            constructor(props) {
              super(props)
              this.state = { error: null }
            }

            static getDerivedStateFromError(error) {
              return { error }
            }

            render() {
              if (this.state.error !== null) {
                return React.createElement(
                  'div',
                  { className: 'wg-note', style: { color: 'var(--dsw-alias-state-error-primary)' } },
                  `工作区守卫页面渲染失败：${messageOf(this.state.error)}`,
                )
              }
              return this.props.children
            }
          }
        : null

    function GuardedSection(props) {
      if (ErrorBoundary === null) return React.createElement(WorkspaceGuardSection, props)
      return React.createElement(ErrorBoundary, null, React.createElement(WorkspaceGuardSection, props))
    }

    function installStyles() {
      const tagId = 'dsh-workspace-guard/settings.css'
      if (typeof document === 'undefined') return
      if (document.querySelector(`style[data-plugin-css=${JSON.stringify(tagId)}]`) !== null) return
      const tag = document.createElement('style')
      tag.dataset.plugin = 'dsh-workspace-guard'
      tag.dataset.pluginCss = tagId
      tag.textContent = CSS
      document.head.appendChild(tag)
    }

    function messageOf(error) {
      if (error === null || error === undefined) return 'unknown error'
      if (typeof error === 'string') return error
      return typeof error.message === 'string' ? error.message : String(error)
    }

    function findNamespace(namespaces) {
      const list = Array.isArray(namespaces) ? namespaces : []
      for (const candidate of NAMESPACE_CANDIDATES) {
        const hit = list.find((view) => view && view.ns === candidate)
        if (hit !== undefined) return hit
      }
      const renamed = list.find((view) => typeof view?.ns === 'string' && view.ns.endsWith(':workspace-guard'))
      if (renamed !== undefined) return renamed
      return list.find((view) => {
        try {
          return JSON.stringify(view?.schema ?? null).includes('driveRootWrites')
        } catch {
          return false
        }
      })
    }

    const linesOf = (value) => (Array.isArray(value) ? value.filter((item) => typeof item === 'string') : []).join('\n')
    const listOf = (text) =>
      String(text ?? '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)

    function draftOf(value) {
      const source = value !== null && typeof value === 'object' ? value : {}
      return {
        driveRootWrites: source.driveRootWrites !== false,
        requireWorkspace: source.requireWorkspace === true,
        denyRoots: linesOf(source.denyRoots),
        allowRoots: linesOf(source.allowRoots),
      }
    }

    function WorkspaceGuardSection(props) {
      const remote = (props !== null && props !== undefined && props.remote) || injectedRemote
      const [phase, setPhase] = React.useState(remote ? 'loading' : 'missing')
      const [failure, setFailure] = React.useState('')
      const [view, setView] = React.useState(null)
      const [writable, setWritable] = React.useState(true)
      const [draft, setDraft] = React.useState(null)
      const [saving, setSaving] = React.useState(false)
      const [notice, setNotice] = React.useState(null)

      React.useEffect(() => {
        if (!remote) return undefined
        let alive = true
        remote
          .describe()
          .then((response) => {
            if (!alive) return
            if (response === null || response === undefined || response.ok !== true) {
              throw new Error(response?.error?.message ?? 'settings.describe failed')
            }
            const result = response.value
            const found = findNamespace(result?.namespaces)
            if (found === undefined) {
              setPhase('missing')
              return
            }
            setView(found)
            setWritable(result.writable !== false)
            setDraft(draftOf(found.value))
            setPhase('ready')
          })
          .catch((error) => {
            if (!alive) return
            setFailure(messageOf(error))
            setPhase('error')
          })
        return () => {
          alive = false
        }
      }, [remote])

      const t = DICTIONARIES['zh-CN']
      React.useEffect(() => {
        navTitle = t.title
      }, [t])

      if (phase === 'loading') return h('div', { className: 'wg-section' }, h('div', { className: 'wg-note' }, t.loading))
      if (phase === 'missing') return h('div', { className: 'wg-section' }, h('div', { className: 'wg-note' }, t.unavailable))
      if (phase === 'error') {
        return h('div', { className: 'wg-section' }, h('div', { className: 'wg-note' }, `${t.failed}${failure}`))
      }

      const disabled = writable !== true || saving === true
      const update = (patch) => setDraft({ ...draft, ...patch })

      const save = () => {
        setSaving(true)
        setNotice(null)
        remote
          .update(
            view.ns,
            {
              driveRootWrites: draft.driveRootWrites,
              requireWorkspace: draft.requireWorkspace,
              denyRoots: listOf(draft.denyRoots),
              allowRoots: listOf(draft.allowRoots),
            },
            view.revision,
          )
          .then((response) => {
            if (response === null || response === undefined || response.ok !== true) {
              throw new Error(response?.error?.message ?? 'settings.update failed')
            }
            const updated = response.value
            setView(updated)
            setDraft(draftOf(updated?.value))
            setSaving(false)
            setNotice({ kind: 'ok', text: t.saved })
          })
          .catch((error) => {
            setSaving(false)
            setNotice({ kind: 'error', text: `${t.saveFailed}${messageOf(error)}` })
          })
      }

      const restore = () => {
        setDraft({ ...DEFAULTS })
        setNotice(null)
      }

      const toggleField = (key, label, hint) =>
        h(
          'div',
          { className: 'wg-field' },
          h(
            'label',
            { className: 'wg-check' },
            h('input', {
              type: 'checkbox',
              checked: draft[key],
              disabled,
              onChange: (event) => update({ [key]: event.target.checked }),
            }),
            label,
          ),
          h('p', { className: 'wg-hint' }, hint),
        )

      const listField = (key, label, hint, id) =>
        h(
          'div',
          { className: 'wg-field' },
          h('label', { className: 'wg-label', htmlFor: id }, label),
          h('textarea', {
            id,
            className: 'wg-textarea',
            value: draft[key],
            disabled,
            spellCheck: false,
            placeholder: 'C:\\Users\\You\\Desktop',
            onChange: (event) => update({ [key]: event.target.value }),
          }),
          h('p', { className: 'wg-hint' }, hint),
        )

      return h(
        'div',
        { className: 'wg-section' },
        h('div', null, h('h2', { className: 'wg-title' }, t.title), h('p', { className: 'wg-desc' }, t.description)),
        toggleField('driveRootWrites', t.driveRootWrites, t.driveRootWritesHint),
        toggleField('requireWorkspace', t.requireWorkspace, t.requireWorkspaceHint),
        listField('denyRoots', t.denyRoots, t.denyRootsHint, 'wg-deny-roots'),
        listField('allowRoots', t.allowRoots, t.allowRootsHint, 'wg-allow-roots'),
        h(
          'div',
          { className: 'wg-actions' },
          h('button', { type: 'button', className: 'wg-button primary', disabled, onClick: save }, saving ? t.saving : t.save),
          h('button', { type: 'button', className: 'wg-button', disabled, onClick: restore }, t.reset),
          notice === null ? null : h('span', { className: `wg-status ${notice.kind}` }, notice.text),
          writable === true ? null : h('span', { className: 'wg-status' }, t.readOnly),
        ),
      )
    }

    // DSH 0.4.0 起，关联服务键改用冒号：remote:settings（属性访问仍是 ctx.remote.settings）。
    const inject = ['slots', 'remote', 'remote:settings']

    function apply(ctx) {
      injectedRemote = (ctx.remote && ctx.remote.settings) || null
      ctx.effect(() => {
        installStyles()
        return () => {}
      }, 'workspace-guard: styles')
      ctx.effect(
        () =>
          ctx.slots.inject('settings.section', () =>
            ctx.slots.register(
              {
                name: 'settings.section',
                id: 'workspace-guard',
                order: 31,
                label: () => navTitle,
                inject: () => ({ remote: injectedRemote }),
              },
              GuardedSection,
            ),
          ),
        'workspace-guard: settings page',
      )
    }

    exports.apply = apply
    exports.inject = inject
    exports.WorkspaceGuardSection = GuardedSection
    return module.exports
  },
})
