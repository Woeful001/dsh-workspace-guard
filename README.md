# dsh-workspace-guard

在日常使用中，我们总是发现大肥鱼喜欢到处下崽。

今天盘根多一个 `a.md`，明天 `D:\` 躺着三个验证脚本，后天 `C:\Users\You\Desktop` 冒出一份「说明文档」——等你发现的时候，工作区里该有的东西一个没少，工作区外倒是枝繁叶茂。

这个插件就是给大肥鱼装一道**产房围栏**：文件可以生，但只能在划定的地方生。

---

## 一、现象：不是偶发，是稳定复现

| 症状 | 例子 |
|---|---|
| 盘根直接下崽 | `D:\test.py`、`C:\a.md`、`/foo` |
| 命令把 cwd 设成盘根 | `cd D:\ && python xx.py` |
| 上跳逃逸 | 工作区里写 `../out/result.md` |
| 脏目录堆积 | 桌面、下载、程序安装目录里出现 agent 产物 |

## 二、原因：三层叠加，都不是模型的锅

### 1）出厂沙箱就是「全放行」

DSH 的基础组合 `@deepseek-ai/dsh-base` 里写得很直白：

```yaml
- id: sandbox-policy
  config:
    mode: !!js process.env.DSH_PERMISSION_MODE ?? 'danger-full-access'
    workspaceRoot: !!js process.cwd()
- id: approval
  config:
    policy: !!js "(process.env.DSH_PERMISSION_MODE ?? 'danger-full-access') === 'danger-full-access' ? 'never' : 'ask'"
```

默认 `danger-full-access` + `never`：**任何路径都能写，且不弹审批**。所以「写到哪」完全取决于模型当下的判断，宿主不设边界。

### 2）工作区根只是 `process.cwd()` 的兜底

沙箱策略里的 `workspaceRoot` 默认取进程工作目录。会话没有 cwd、或宿主从奇怪目录启动时，`write("a.md")` 的相对路径就解析到了盘根或安装目录——这不是模型「想」去那里，而是它以为那儿就是工作区。

### 3）提示词是软约束，长任务里必然衰减

`AGENTS.md` 写「只准在工作区写文件」有用，但它和上下文预算竞争：任务跑长、上下文压缩、子代理另起一轮，规则就淡了。**靠自觉的约束，在长任务里等于没有约束。**

一句话总结：出厂全放行 + 工作区根可能是任意目录 + 软约束会衰减 = 到处下崽。

## 三、技术路线：为什么是「工具层守卫」

四条可选路线，各有代价：

| 路线 | 做法 | 代价 |
|---|---|---|
| A. 沙箱 | `/permission` 切 `workspace-write` | 硬边界，但越界一次就要审批打断；错误信息对模型不友好 |
| B. 提示词 | AGENTS.md 立规矩 | 零成本，软约束，长任务必失效 |
| C. 替换 fs provider | 换掉 `ctx.fs` | 能力最强，风险最高：一个 provider 崩了整层文件工具陪葬 |
| **D. 工具层守卫（本插件）** | `ctx.tools.guard()` | 硬拦 + 可读纠错，不碰 provider，不增加审批摩擦 |

选 D 的关键在于 DSH 的守卫接口语义：

```js
ctx.tools.guard((execution) => {
  // 返回字符串 = 拒绝；返回 undefined = 放行
})
```

它注册在 `tools/pre-execute` 之后的**单调**阶段——**一旦拒绝，后续任何监听器都翻不回来**。所以这不是「建议」，是这一轮调用真的不会发生，而模型在同一轮就能读到拒绝原因并改写路径重试。

守卫只读 `execution.name` 和 `execution.arguments`：不看文件内容、不联网、不写日志。

### 判定顺序

```
1. 目标是盘根直接子项（C:\a.md、D:\x.py、cwd: "D:\"）→ 拒绝   [driveRoot]
2. 目标命中 denyRoots 前缀                              → 拒绝   [denyRoots]
3. requireWorkspace 且目标不在工作区/allowRoots/临时目录/伪文件 → 拒绝 [requireWorkspace]
```

覆盖两类工具：文件类（`write` / `edit` / `apply_patch` 等，读 `path` 系参数）与命令类（`bash` / `pwsh` / `ops_bash`，扫命令文本里的绝对路径与 cwd）。

命令文本扫描有三个细节值得说：

- **先解析引号再扫裸 token**。Windows 路径常带空格，按空白切分会把 `D:\Program Files\dsh` 截成 `D:\Program`，误判成盘根子项——这个假阳性在自测里真出现过，现在是先取引号内完整路径。
- **`/dev/null` 这类伪文件放行**。它们不落盘，拦住只会让正常命令莫名失败。
- **MSYS 写法映射回盘符**。`/d/Program Files/x` 会先转成 `D:\Program Files\x` 再判定，否则同一路径换个写法就能绕过，或者被误判成越界。
- **Windows 的 `/flag` 不是路径**。`cmdkey /list`、`npm /x` 这类斜杠开关只在非 Windows 平台才按 POSIX 根路径判定。
- **存在性兜底**。Windows 上单段 `/word` 且文件系统里确实不存在时，直接按开关放行（`/list`、`/f`、`/im`）；真实路径（`/c/Users/...`、`/tmp/x`）不受影响。注意这条只作用于命令文本扫描，文件工具的显式 `path` 参数永远按路径处理——写新文件时目标本来就不存在。

## 四、解决方案

### 三档，按需选

| 档位 | 配置 | 效果 |
|---|---|---|
| 轻（默认） | `driveRootWrites: true` | 只拦盘根直接子项 |
| 中 | 加 `denyRoots: [...]` | 桌面、下载、安装目录一律拦 |
| 重 | `requireWorkspace: true` + `allowRoots` | 只允许会话工作区；`../` 上跳会被解析后拒绝 |

### 设置页

插件带一个浏览器半边，注册在 **设置 → 工作区守卫**：两个开关 + 两个多行目录列表 + 保存/恢复默认。保存走 Harness 生成的 `remote.settings`（`describe()` 读、`update(ns, patch, revision)` 写），写进 profile 的 Cordis patch 后宿主重载该条目，**规则立刻生效**。

### 安装

```bash
# 1. 放进 profile 的 node_modules
cp -r dsh-workspace-guard ~/.dsh/profiles/<profile>/node_modules/

# 2. 登记：package.json 的 dependencies 与 dsh.profile.bundles
#    "dsh-workspace-guard": "file:./node_modules/dsh-workspace-guard"
#    "bundles": [ ..., "dsh-workspace-guard" ]

# 3. 在 profile 的 cordis.patch.yml 里配置（可选，默认档就能用）
# - id: workspace-guard
#   name: dsh-workspace-guard
#   config:
#     driveRootWrites: true
#     denyRoots: ['C:\Users\You\Desktop']
#     allowRoots: []
#     requireWorkspace: false
```

重启一次 DSH，设置页出现「工作区守卫」即安装成功。

### 命中时模型看到什么

```
WORKSPACE_GUARD_DENIED[driveRoot]: 目标路径 D:\a.md 不在允许范围。
请用相对路径写入 会话工作区 D:\work\scratch（例如 ./out/result.md），
临时文件放工作区的 .tmp/ 下，交付物放工作区内的子目录。
不要写到盘根、程序安装目录、桌面或用户主目录。
```

方括号里是命中的规则名，排查时一眼能看出是哪条在拦。

### 实测矩阵

| 场景 | 默认档 | 严格档 |
|---|---|---|
| 写盘根 `D:\a.md` | 拒绝 | 拒绝 |
| 命令重定向 `> D:\a.txt` | 拒绝 | 拒绝 |
| `cwd: "D:\"` | 拒绝 | 拒绝 |
| `cd "D:\Program Files\dsh" && ...` | 放行 | 放行 |
| MSYS 写法 `/d/_tmp.md` | 拒绝（映射成盘根） | 拒绝 |
| Windows 开关 `/list`、`/f`、`/im` | 放行 | 放行 |
| `/dev/null` 等伪文件 | 放行 | 放行 |
| MSYS 真路径 `/c/Users/You` | 放行 | 拒绝 requireWorkspace |
| 工作区绝对路径 | 放行 | 放行 |
| 带空格相对路径 `out/my report.md` | 放行 | 放行 |
| `../escape.md` | 放行 | 拒绝 |

### 开关误判回归（v0.3.1）

修复前，Windows 命令行里的斜杠开关会被当成 POSIX 根路径。实测对照：

| 输入 | 修复前 | 修复后·默认档 | 修复后·严格档 |
|---|---|---|---|
| `/list`（`cmdkey /list`） | 拒绝 `[driveRoot]` | 放行 | 放行 |
| `/f`、`/im`（`schtasks /f`） | 拒绝 `[driveRoot]` | 放行 | 放行 |
| `/c/Users/You` | 拒绝 `[driveRoot]` | 放行 | 拒绝 `[requireWorkspace]` |
| `/tmp/x` | 拒绝 `[driveRoot]` | 放行 | 放行 |
| `D:\a.md` | 拒绝 `[driveRoot]` | 拒绝 `[driveRoot]` | 拒绝 `[driveRoot]` |
| `out/a.md` | 放行 | 放行 | 放行 |

判定公式：

```js
// 三个条件同时成立，才把这段文本当成命令行开关
platform === 'win32'
  && /^\/[A-Za-z][A-Za-z0-9_-]*$/.test(token)   // 单段 /word
  && !fs.existsSync(token)                       // 系统里确实没有这个路径
```

这条兜底**只作用于命令文本扫描**。文件工具的显式 `path` 参数永远按路径处理——写新文件时目标本来就不存在，若用「存在性」当免罪牌，`write D:\a.md` 会被直接放过。

## 五、和内建 `workspace-write` 的关系

不冲突，是互补：

- **`workspace-write`** 是内核/后端级边界（Windows 上走 ACL 受限令牌），管的是「能不能写」；
- **本插件**是工具层护栏，管的是「别乱写，并且告诉你该写哪」。

建议顺序：先开 `workspace-write` 拿到硬边界，再用本插件把「被拒绝一次 → 发起提权」的摩擦换成「当轮自纠」。

## 六、已知边界（重要，别当成安全边界）

1. **命令文本扫描不是沙箱**。变量拼接、`%TEMP%`、脚本内部再拼路径，都能绕过。它拦的是「模型顺手写绝对路径」这个高频行为，不是恶意规避。
2. **改配置不会自动热生效**。直接编辑 `cordis.patch.yml` 后，需要走设置页保存（内部 `configEditor → loader.update`）、或触碰插件模块文件触发 HMR、或重启。这一点在自测里被反复验证过。
3. **ESM 模块按 URL 缓存**。改插件代码后用同一路径重新加载仍是旧代码；发布新版本请走版本号升级。
4. **`requireWorkspace: true` + 空 `allowRoots` 会把 agent 锁死**：它连自己 profile 里的配置都改不了（配置文件在工作区外）。要用这一档，请同时把 profile 目录填进 `allowRoots`。

## 七、隐私与安全

- **不联网**：没有 fetch、没有 http、没有遥测、没有「检查更新」。
- **不读文件**：守卫只看工具调用的 `name` 和 `arguments`，不打开、不扫描、不上传任何文件内容。
- **不写日志**：拒绝原因只作为工具结果返回给模型，不落盘。
- **无安装脚本**：`package.json` 里没有 `preinstall` / `postinstall`，安装即拷贝。
- **依赖极小**：仅 peer 依赖 `@deepseek-ai/schemastery`（Harness 自带），运行时依赖为零。
- **配置明文可审计**：所有设置写在 profile 的 `cordis.patch.yml`，你随时能看、能改、能删。
- **拒绝文案不含敏感信息**：只回显被拒路径与会话工作区，不输出环境变量、不输出其他目录内容。

用于多人/多项目环境时，建议 `denyRoots` 里显式列出共享盘与用户目录，并保持 `requireWorkspace: false`——严格档更适合「跑批处理」而不是「日常写代码」。

## 八、常见问题：拦截范围到底有多大

### Q1 只拦 `C:\`、`D:\` 盘根，还是工作区外任意路径？

取决于档位，默认档**只拦盘根**：

| 档位 | 拦什么 |
|---|---|
| `driveRootWrites: true`（默认） | 盘根直接子项：`C:\a.md`、`D:\x.py`、`cwd: "D:\"` |
| 再加 `denyRoots: [...]` | 这些目录下的任意写入 |
| 再加 `requireWorkspace: true` | 工作区外的**任意绝对路径**（临时目录、`allowRoots`、`/dev/*` 除外），含 `../` 上跳 |

所以「工作区外任意路径」需要显式开第三档；默认档刻意保守，只处理最高频的「顺手写盘根」。

### Q2 shell 重定向、脚本里的 `open()` 也走这道闸吗？

**不是同一道闸，覆盖面也不同。** 守卫分两条判定通路：

- **文件类工具**（`write` / `edit` / `apply_patch`）读显式 `path` 参数，目标存不存在都判——新建文件也要判。
- **命令类工具**（`bash` / `pwsh` / `ops_bash`）**只扫命令文本**，不解析脚本内容。

实测（默认档，工作区 `D:\work\scratch`）：

| 写法 | 结果 | 原因 |
|---|---|---|
| `cat D:\a.txt`、`type D:\a.txt` | 放行 | 读操作，不产生写入 |
| `python -c "open('D:/a.txt')"` | 放行 | 只读打开，没有写模式 |
| `echo hi > D:\a.txt` | 拒绝 `[driveRoot]` | 重定向是写 |
| `python -c "open('D:/a.txt','w')"` | 拒绝 `[driveRoot]` | 写模式；嵌套引号也会被扫出来（v0.3.2 起） |
| `copy a.txt D:\a.txt`、`mkdir D:\x` | 拒绝 `[driveRoot]` | 写类动词，取该片段里的路径 |
| `echo hi > "$OUT/a.txt"` | 放行 | 变量展开，文本里看不到 |
| `python make.py` | 放行 | 脚本内部写盘，守卫看不到 |

命令类工具按**写意图**判定：片段里有重定向、写类动词（`copy`/`mv`/`mkdir`/`del`/`tee`/`touch`/`cd`…），或 `open(..., 'w'|'a'|'x')`，才去取路径；纯读取片段整段跳过。这与 DSH fs 围栏的语义一致——**读不设限，只限写**。

最后一类是**已知边界**：真正兜住它的是沙箱（`workspace-write`），不是本插件。守卫的目标是「模型顺手写绝对路径」这个高频行为，不是恶意规避。

### Q3 它和 DSH 自带的 `workspace-write` 是叠加，还是只在放开权限时才有用？

**叠加，两层各管一段：**

| 层 | 位置 | 作用 | 越界时模型看到 |
|---|---|---|---|
| 守卫（本插件） | 工具执行层 `ctx.tools.guard()` | 拦下调用，给可执行的纠正指令 | 「改用相对路径写工作区 / 临时文件放 .tmp」 |
| 沙箱（`workspace-write`） | 执行后端（Windows 走 ACL 受限令牌） | 真的写不进去 | 结构化拒绝 + 提权提示 |

组合起来的行为：

| 沙箱档位 | 守卫是否有用 |
|---|---|
| `danger-full-access`（出厂默认） | **守卫是唯一一道**，价值最大 |
| `workspace-write` | 仍然有用：把「被后端拒绝 → 发起提权 → 打断用户」换成「当轮自纠」 |
| `read-only` | 仍有信息价值：模型先拿到可读原因，而不是一堵墙 |

所以不是「只在放开权限时才有用」——它和沙箱是纵深防御的两层，但**守卫不是内核边界**，越权路径的最终保障仍然是沙箱。

## License

MIT
