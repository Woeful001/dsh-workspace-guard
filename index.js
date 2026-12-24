/**
 * dsh-workspace-guard — 在工具执行层硬拦「写盘根 / 写越界目录」。
 *
 * ## 为什么需要它
 *
 * dsh-base 的出厂组合是：
 *
 *     sandbox-policy:  mode = DSH_PERMISSION_MODE ?? 'danger-full-access'
 *                      workspaceRoot = process.cwd()
 *     approval:        policy = 'never'（全放行时）
 *
 * 也就是默认「任何路径都能写」，而 workspaceRoot 只是 process.cwd() 兜底。
 * 当会话没有 cwd（或是从奇怪目录启动的进程）时，模型一句 `write("a.md")`
 * 就落在盘根/安装目录里；模型再随手把临时脚本、验证产物写到别处，就成了
 * 「到处产文件」。切到 workspace-write 能从沙箱层解决，但那会让所有写入被
 * 拒一次再申请提权；这个插件给的是更轻的一档：**只在目标明显不对时拒绝，
 * 并把模型引导回工作区相对路径**。
 *
 * ## 拦截点
 *
 * 用 `ctx.tools.guard()`（比 tools/pre-execute 更晚、单调、不可被后续监听器
 * 翻回允许），所以行为是硬拒绝，不是"建议"。被拦的调用返回失败内容，模型
 * 当轮就能看到原因并改写路径重试。
 *
 * 覆盖两类工具：
 *   - 文件类：write / edit / apply_patch 等，读 path、file_path 这类参数。
 *   - 命令类：bash / pwsh / ops_bash 等，扫描命令文本里的绝对路径与 cwd。
 *
 * ## 判定顺序
 *
 *   1. 目标是盘根直接子项（`C:\a.md`、`D:\x.py`、`/foo`）→ 拒绝
 *   2. 目标命中 denyRoots 前缀 → 拒绝
 *   3. requireWorkspace 且目标不在会话工作区 / allowRoots / 系统临时目录 → 拒绝
 *
 * 相对路径默认放行：相对路径本来就落在工具自己的 cwd（会话工作区）里。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import z from '@deepseek-ai/schemastery'

export const name = 'workspace-guard'

/** tools 必需（cordis 的 inject 是「服务名 → 配置」映射或数组，不是 required/optional 对象）。
 *  sandboxPolicy 只用于取会话工作区，用 ctx.get() 读取，缺了就退化成只看绝对路径。 */
export const inject = ['tools']

const DEFAULTS = {
  driveRootWrites: true,
  denyRoots: [],
  allowRoots: [],
  requireWorkspace: false,
  extraPathKeys: [],
}

/**
 * 用户可见配置；每个字段都标 `.volatile()`，Settings 页才能把它当「活字段」编辑。
 * 字段名必须与 readConfig / 客户端页面里的名字一致。
 */
export const Config = z.object({
  driveRootWrites: z
    .boolean()
    .default(true)
    .volatile()
    .description('拦截盘根写入：拒绝 C:\\a.md、D:\\x.py，以及 cwd 为盘根的命令。'),
  denyRoots: z
    .array(z.string())
    .default([])
    .volatile()
    .description('禁止写入的目录前缀，例如 C:\\Users\\You\\Desktop。'),
  allowRoots: z
    .array(z.string())
    .default([])
    .volatile()
    .description('额外允许写入的目录；只在 requireWorkspace 打开时生效。'),
  requireWorkspace: z
    .boolean()
    .default(false)
    .volatile()
    .description('只允许写入会话工作区（系统临时目录与 allowRoots 除外）。'),
  extraPathKeys: z
    .array(z.string())
    .default([])
    .volatile()
    .description('额外视为「路径参数」的工具参数名，供第三方文件工具使用。'),
})

/** 文件类工具名（DSH 内置 + dsh-ops 家族）。 */
const FILE_TOOLS = new Set([
  'write',
  'edit',
  'apply_patch',
  'str_replace_editor',
  'ops_write',
  'ops_edit',
  'ops_patch',
])

/** 命令类工具名。 */
const SHELL_TOOLS = new Set([
  'bash',
  'pwsh',
  'terminal',
  'ops_bash',
  'ops_pwsh',
  'ops_terminal',
])

const PATH_KEYS = [
  'path',
  'file_path',
  'filePath',
  'target',
  'destination',
  'dest',
  'to',
  'output',
  'outputPath',
]

const CWD_KEYS = ['cwd', 'workdir', 'workingDirectory']

const readConfig = (value) => {
  if (typeof value !== 'object' || value === null) return { ...DEFAULTS }
  const config = { ...DEFAULTS }
  for (const key of Object.keys(DEFAULTS)) {
    // schemastery 的 .volatile() 会把已解析字段包成懒包装（.get() 取值），
    // 普通字段则原样到达；两种形态都接受。
    let field = value[key]
    if (field !== null && typeof field === 'object' && typeof field.get === 'function') field = field.get()
    if (field === undefined || field === null) continue
    config[key] = field
  }
  config.denyRoots = Array.isArray(config.denyRoots) ? config.denyRoots.filter((r) => typeof r === 'string') : []
  config.allowRoots = Array.isArray(config.allowRoots) ? config.allowRoots.filter((r) => typeof r === 'string') : []
  config.extraPathKeys = Array.isArray(config.extraPathKeys) ? config.extraPathKeys.filter((k) => typeof k === 'string') : []
  return config
}

/** Windows 盘符路径统一成反斜杠，便于前缀比较；其它平台原样返回。 */
const normalize = (value) => (/^[A-Za-z]:/.test(value) ? value.replace(/\//g, '\\') : value)

const trimSep = (value) => value.replace(/[\\/]+$/, '')

/** 绝对路径判定：盘符、UNC、POSIX 根。 */
const isAbsolute = (value) => /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\') || value.startsWith('/')

/**
 * 如果这条绝对路径的父目录就是盘根，返回该根，否则 undefined。
 * `C:\a.md` → `C:\`；`C:\dir\a.md` → undefined；`/tmp` 不算（POSIX 下 /tmp 是合法临时区）。
 */
/** POSIX 根只在非 Windows 平台参与判定；Windows 上 `/list` 这类是命令行开关，不是路径。 */
const POSIX_ROOTS = process.platform !== 'win32'

const driveRootOf = (value) => {
  const normalized = normalize(value)
  const drive = /^([A-Za-z]:)\\([^\\]+)$/.exec(normalized)
  if (drive) return `${drive[1]}\\`
  if (POSIX_ROOTS && /^\/[^/]+$/.test(normalized)) return '/'
  return undefined
}

/**
 * Windows 上把 MSYS/波什写法映射回盘符：`/d/Program Files/x` → `D:\\Program Files\\x`。
 * 只认「单个字母段」开头的路径，`/tmp`、`/dev/null` 之类保持原样。
 */
const toWindowsSpelling = (value) => {
  if (process.platform !== 'win32') return value
  const msys = /^\/([a-zA-Z])(?:\/(.*))?$/.exec(value)
  if (msys === null) return value
  const rest = (msys[2] ?? '').replace(/\//g, '\\')
  return `${msys[1].toUpperCase()}:\\${rest}`
}

const under = (value, root) => {
  const target = trimSep(normalize(value)).toLowerCase()
  const base = trimSep(normalize(root)).toLowerCase()
  if (!base) return false
  return target === base || target.startsWith(`${base}\\`) || target.startsWith(`${base}/`)
}

const underAny = (value, roots) => roots.some((root) => under(value, root))

/** 路径本身就是一个根：`D:`、`D:\`、`/`。 */
const isRootItself = (value) => /^[A-Za-z]:[\\/]?$/.test(normalize(value)) || normalize(value) === '\\' || (POSIX_ROOTS && value === '/')

/**
 * Windows 上的命令行开关形状：单段 `/word`，且系统里并不存在这个路径。
 * `cmdkey /list`、`schtasks /f` 里的 `/list`、`/f` 属于这一类；
 * 真实路径（`/c/Users/...`、`/tmp/x`）有后续分隔符或无斜杠，不会命中。
 */
const looksLikeWindowsFlag = (value) => {
  if (process.platform !== 'win32') return false
  if (!/^\/[A-Za-z][A-Za-z0-9_-]*$/.test(value)) return false
  try {
    return !fs.existsSync(value)
  } catch {
    return true
  }
}

/** 系统伪文件：既不落盘，也不该被白名单规则拦。 */
const PSEUDO_PATHS = new Set(['/dev/null', '/dev/stdout', '/dev/stderr', '/dev/zero', '/dev/random', '/dev/urandom'])

const isTemp = (value) => {
  const temp = normalize(os.tmpdir())
  return under(value, temp) || under(value, '/tmp') || under(value, '/var/tmp')
}

/** 从一段命令文本里粗略抽取绝对路径（够用即可，误报的方向是「更严格」）。
 *  先取引号内的完整路径：Windows 路径常含空格，直接按空白切分会得到
 *  `D:\Program` 这种截断片段，被误判成「盘根直接子项」。 */
const scanAbsolute = (text, found) => {
  const pattern = /(?:^|[\s`=<>(|;&,:'"])((?:[A-Za-z]:[\\/]|\/)[^\s"'\`<>|;&,)]*)/g
  let match
  while ((match = pattern.exec(text)) !== null) {
    const value = match[1]
    if (value.length > 2) found.push(value)
  }
}

/** 从命令文本里抽绝对路径：引号内整段优先，整段不是路径时再扫引号内容（嵌套引号场景）。 */
const absolutePathsInCommand = (command) => {
  const found = []

  const quotedPattern = /"([^"]*)"|'([^']*)'/g
  let quoted
  while ((quoted = quotedPattern.exec(command)) !== null) {
    const value = (quoted[1] ?? quoted[2] ?? '').trim()
    if (!value) continue
    if (isAbsolute(value)) found.push(value)
    else scanAbsolute(value, found)
  }

  scanAbsolute(command.replace(/"[^"]*"|'[^']*'/g, ' '), found)
  return found
}

/** 会话工作区：优先问 sandboxPolicy（它就是 workspaceRoot 的唯一权威）。 */
const workspaceRootOf = (ctx, execution) => {
  const policy = ctx.get('sandboxPolicy')
  if (!policy) return undefined
  try {
    const session = execution && execution.agent ? execution.agent.session : undefined
    const resolved = policy.resolve(session ? { session } : {})
    return resolved && typeof resolved.workspaceRoot === 'string' ? resolved.workspaceRoot : undefined
  } catch {
    return typeof policy.workspaceRoot === 'string' ? policy.workspaceRoot : undefined
  }
}

const denialText = (target, root, rule) => {
  const where = root ? `会话工作区 ${root}` : '会话工作区'
  return [
    `WORKSPACE_GUARD_DENIED[${rule}]: 目标路径 ${target} 不在允许范围。`,
    `请用相对路径写入 ${where}（例如 ./out/result.md），临时文件放工作区的 .tmp/ 下，交付物放工作区内的子目录。`,
    '不要写到盘根、程序安装目录、桌面或用户主目录。',
    '如果这个路径确实必须写，先告诉用户原因，由用户调整 /permission 或插件的 allowRoots。',
  ].join('')
}

/**
 * 结构化拒绝（DSH 0.3.0-rc.4 起，rc.5 沿用）：
 * `ToolGuard` 可以返回 `{ reason, info }`，其中 `info` 是 `ToolErrorInfo`
 * （name / code / reason），由管线记进结果里的 `error.info`。
 * 0.3.0-rc.4 的 `checkGuards` 与管线同样按对象解构，所以这一形态在两版都成立。
 */
const WorkspaceGuardError = 'WorkspaceGuardError'
const denialResult = (target, root, rule) => ({
  reason: denialText(target, root, rule),
  info: { name: WorkspaceGuardError, code: 'WORKSPACE_GUARD_DENIED', reason: rule },
})

/**
 * 一段命令是否包含「写意图」：重定向、写类动词、或 open(..., 'w'|'a'|'x')。
 * 读操作（cat / type / grep / open('x') 无写模式）不算——DSH 的 fs 围栏本身也只限写。
 */
/**
 * 写类动词只在「片段开头」才算数：`x.md` 里的 `md`、`form.copy` 里的 `copy` 都不是命令。
 */
const WRITE_HINTS = /^\s*(?:sudo|doas|command|call|time|env\s+\S+\s+)*(tee|touch|mkdir|md|copy|cp|move|mv|robocopy|xcopy|del|erase|rm|rd|rmdir|install|ln|mklink|cd|chdir|pushd|set-location|sl|new-item|set-content|add-content|out-file)\b/i

const segmentIsWrite = (segment) => {
  // `=>` 与 `->` 不是重定向：排除掉它们前面的符号再匹配。
  if (/(?:^|[^=<>-])>{1,2}\s*[^&\s]/.test(segment)) return true
  if (WRITE_HINTS.test(segment)) return true
  if (/open\s*\([^)]*,\s*['"][wax]/i.test(segment)) return true
  return false
}

const collectTargets = (execution, config) => {
  const args = execution.arguments
  if (typeof args !== 'object' || args === null) return { targets: [], cwds: [] }

  const keys = [...PATH_KEYS, ...config.extraPathKeys]
  const targets = []
  const cwds = []

  if (FILE_TOOLS.has(execution.name)) {
    for (const key of keys) {
      const value = args[key]
      if (typeof value === 'string' && value.trim()) targets.push(value.trim())
    }
  }

  if (SHELL_TOOLS.has(execution.name)) {
    for (const key of CWD_KEYS) {
      const value = args[key]
      if (typeof value === 'string' && value.trim()) cwds.push(value.trim())
    }
    const command = typeof args.command === 'string' ? args.command : typeof args.script === 'string' ? args.script : ''
    if (command) {
      // 只从「写意图」的片段里取路径；纯读取片段整段跳过。
      for (const segment of command.split(/[;&|\n]+/)) {
        if (!segment.trim()) continue
        if (!segmentIsWrite(segment)) continue
        targets.push(...absolutePathsInCommand(segment))
      }
    }
  }

  return { targets, cwds }
}

const verdict = (target, config, root) => {
  if (looksLikeWindowsFlag(target.trim())) return undefined
  const value = normalize(toWindowsSpelling(target.trim()))
  if (!isAbsolute(value)) return undefined

  if (config.driveRootWrites && (driveRootOf(value) || isRootItself(value))) return denialResult(value, root, 'driveRoot')
  if (config.denyRoots.length > 0 && underAny(value, config.denyRoots)) return denialResult(value, root, 'denyRoots')

  if (config.requireWorkspace) {
    if (PSEUDO_PATHS.has(value)) return undefined
    if (isTemp(value)) return undefined
    if (config.allowRoots.length > 0 && underAny(value, config.allowRoots)) return undefined
    if (root && under(value, root)) return undefined
    return denialResult(value, root, 'requireWorkspace')
  }

  return undefined
}

export function apply(ctx, rawConfig) {
  const config = readConfig(rawConfig)

  ctx.tools.guard((execution) => {
    const { targets, cwds } = collectTargets(execution, config)
    if (targets.length === 0 && cwds.length === 0) return undefined

    const root = workspaceRootOf(ctx, execution)

    for (const cwd of cwds) {
      const value = normalize(cwd)
      if (config.driveRootWrites && isAbsolute(value) && (driveRootOf(value) || isRootItself(value))) {
        return {
          reason: `WORKSPACE_GUARD_DENIED[cwdRoot]: 工作目录 ${value} 是盘根，禁止以它为 cwd 执行命令。请改用会话工作区${root ? ` ${root}` : ''}或它的子目录。`,
          info: { name: WorkspaceGuardError, code: 'WORKSPACE_GUARD_DENIED', reason: 'cwdRoot' },
        }
      }
    }

    for (const target of targets) {
      const reason = verdict(target, config, root)
      if (reason) return reason

      // 相对路径里带 `..` 的，按会话工作区解析后再判一次，防止 `../escape.md` 溜出去。
      if (root && !isAbsolute(target) && target.includes('..')) {
        const resolved = path.resolve(root, target)
        const escaped = verdict(resolved, config, root)
        if (escaped) return escaped
      }
    }

    return undefined
  })

  ctx.logger?.info?.(
    'workspace-guard: 已启用（driveRootWrites=%s requireWorkspace=%s denyRoots=%d）',
    config.driveRootWrites,
    config.requireWorkspace,
    config.denyRoots.length,
  )
}


// 故意不提供 default 导出：插件对象就是本模块的命名空间（name / inject / Config / apply），
// 这样 Loader 会把 `Config` 挂到 `entry.fiber.runtime.Config` 上，Settings 才能发现本条目。
// 一旦改成 `export default {...}`，Config 只作为命名导出存在，设置页会报「未找到本插件条目」。
