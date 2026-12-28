# dsh-workspace-guard

在日常使用中，我们总是发现大肥鱼喜欢到处下崽。

今天盘根多一个 `a.md`，明天 `D:\` 躺着三个验证脚本，后天 `C:\Users\You\Desktop` 冒出一份「说明文档」——等你发现的时候，工作区里该有的东西一个没少，工作区外倒是枝繁叶茂。

这个插件给大肥鱼装一道**产房围栏**：文件可以生，但只能在划定的地方生。它工作在工具执行层——拦下调用、当轮告诉模型该写哪里，而不是等写到一半再报错。

> **兼容性**：`engines.dsh` = `^0.4.0-rc.1`（适配 0.4.0-rc.1 并在重启后实机验证通过；0.3.x 不再声明支持）。
> 0.4.0-rc.1 下用到的接口逐一核对过：`ctx.tools.guard()`、`sandboxPolicy.resolve({ session })`、`settings.describe()/update(ns, patch, expectedRevision)`、客户端 `settings.section` 槽。
> 0.4.0 起客户端关联服务键改为冒号形式（`inject` 用 `remote:settings`），属性访问仍是 `ctx.remote.settings`。
> 拒绝返回 `{ reason, info }` 结构化对象（`info = { name: 'WorkspaceGuardError', code: 'WORKSPACE_GUARD_DENIED', reason: '<规则名>' }`），0.4.0-rc.1 的管线仍按这个形态解构。

---

## 一、现象

| 症状 | 例子 |
|---|---|
| 盘根直接下崽 | `D:\test.py`、`C:\a.md` |
| 命令把 cwd 设成盘根 | `cd D:\ && python xx.py` |
| 上跳逃逸 | 工作区里写 `../out/result.md` |
| 脏目录堆积 | 桌面、下载、程序安装目录里出现 agent 产物 |

## 二、原因：三层叠加

### 1）出厂沙箱就是「全放行」

DSH 的基础组合 `@deepseek-ai/dsh-base` 里写着：

```yaml
- id: sandbox-policy
  config:
    mode: !!js process.env.DSH_PERMISSION_MODE ?? 'danger-full-access'
    workspaceRoot: !!js process.cwd()
- id: approval
  config:
    policy: !!js "(process.env.DSH_PERMISSION_MODE ?? 'danger-full-access') === 'danger-full-access' ? 'never' : 'ask'"
```

默认 `danger-full-access` + 审批 `never`：任何路径都能写，且不弹确认。写到哪，完全取决于模型当下的判断。

### 2）工作区根只是 `process.cwd()` 的兜底

`workspaceRoot` 默认取进程工作目录。会话没有 cwd、或宿主从奇怪目录启动时，`write("a.md")` 的相对路径就落在盘根或安装目录——不是模型想去那儿，是它以为那儿就是工作区。

### 3）提示词是软约束

`AGENTS.md` 里写「只准在工作区写文件」有用，但它要和上下文预算竞争：任务跑长、触发压缩、子代理另起一轮，规则就淡了。靠自觉的约束，在长任务里等于没有约束。

## 三、为什么是「工具层守卫」

| 路线 | 做法 | 代价 |
|---|---|---|
| A. 沙箱 | `/permission` 切 `workspace-write` | 硬边界，但越界一次就要审批打断；错误信息对模型不友好 |
| B. 提示词 | AGENTS.md 立规矩 | 零成本，软约束，长任务必失效 |
| C. 替换 fs provider | 换掉 `ctx.fs` | 能力最强，风险最高：一个 provider 崩了整层文件工具陪葬 |
| **D. 工具层守卫（本插件）** | `ctx.tools.guard()` | 硬拦 + 可读纠错，不碰 provider，不增加审批摩擦 |

关键在于 DSH 守卫接口的语义：

```js
ctx.tools.guard((execution) => {
  // 返回字符串 = 拒绝；返回 undefined = 放行
})
```

它注册在 `tools/pre-execute` 之后的**单调**阶段——一旦拒绝，后续任何监听器都翻不回来。所以这不是建议，是这一轮调用真的不会发生；而模型在同一轮就能读到拒绝原因并改写路径。

守卫只读 `execution.name` 与 `execution.arguments`：不看文件内容、不联网、不写日志。

## 四、判定规则

### 4.1 三条规则，按顺序

```
1. 目标是盘根直接子项（C:\a.md、D:\x.py、cwd: "D:\"）      → 拒绝 [driveRoot]
2. 目标命中 denyRoots 前缀                                → 拒绝 [denyRoots]
3. requireWorkspace 且目标不在工作区/allowRoots/临时目录   → 拒绝 [requireWorkspace]
```

拒绝信息里的方括号是命中的规则名，排查时一眼能看出是哪条在拦：

```
WORKSPACE_GUARD_DENIED[driveRoot]: 目标路径 D:\a.md 不在允许范围。
请用相对路径写入 会话工作区 D:\work\scratch（例如 ./out/result.md），
临时文件放工作区的 .tmp/ 下，交付物放工作区内的子目录。
不要写到盘根、程序安装目录、桌面或用户主目录。
```

### 4.2 两条通路：文件工具与命令工具

| 通路 | 工具 | 判定对象 |
|---|---|---|
| 文件类 | `write` / `edit` / `apply_patch` | 显式 `path` 参数，目标存不存在都判——新建文件也要判 |
| 命令类 | `bash` / `pwsh` / `terminal` / `ops_bash` | 命令文本，按**写意图**筛选 |

文件读取类工具（`read` / `glob` / `grep`）从不经过这道判定：**读不设限，只限写**，与 DSH 文件围栏的语义一致。

### 4.3 命令文本按「写意图」判定

只从带写意图的片段里取路径；纯读取片段整段跳过：

- **重定向**：`> file`、`>> file`、`2> file`
- **写类动词**（片段开头）：`copy` `cp` `move` `mv` `robocopy` `xcopy` `del` `rm` `mkdir` `tee` `touch` `install` `ln` `mklink` `cd` `Set-Location` `New-Item` `Set-Content` `Out-File` 等
- **写模式打开**：`open(..., 'w' | 'a' | 'x')`

其余一律放行。所以：

| 写法 | 结果 |
|---|---|
| `cat D:\a.txt`、`type D:\a.txt` | 放行（读） |
| `python -c "open('D:/a.txt')"` | 放行（只读打开） |
| `echo hi > D:\a.txt` | 拒绝 `[driveRoot]` |
| `python -c "open('D:/a.txt','w')"` | 拒绝 `[driveRoot]` |
| `copy a.txt D:\a.txt`、`mkdir D:\x` | 拒绝 `[driveRoot]` |
| `cd D:\` | 拒绝 `[driveRoot]` |
| `node -e "f=x=>'C:/x.txt'"` | 放行（`=>` 不是重定向，0.3.4 起） |

### 4.4 Windows 上的四个细节

命令文本扫描要处理真实世界的写法，否则不是漏就是误伤：

- **引号内空格路径**。`cd "D:\Program Files\dsh"` 按空白切分会截成 `D:\Program`，被误判成盘根子项；现在先取引号内完整路径。
- **嵌套引号**。`python -c "open('D:/a.txt','w')"` 外层引号整段不是路径，于是再进引号内容扫一遍，才看得见真正的目标。
- **MSYS 写法**。`/d/Program Files/x` 先映射回 `D:\Program Files\x` 再判定，否则换个写法就能绕过。
- **斜杠开关不是路径**。`cmdkey /list`、`schtasks /f` 里的 `/list`、`/f` 在 Windows 上只可能是开关：单段 `/word` 且系统里确实不存在该路径时，按开关放行。`/dev/null` 这类伪文件同理。

> **装了新版还是被拦？** 先确认在跑的是不是新代码：插件模块按 URL 缓存，升级或改代码后**必须重启 DSH**，否则进程里仍是旧逻辑。拒绝文案方括号里的规则名（`[driveRoot]` / `[denyRoots]` / `[requireWorkspace]`）可以用来判断是哪条规则在拦。

## 五、档位与配置

| 档位 | 配置 | 效果 |
|---|---|---|
| 轻（默认） | `driveRootWrites: true` | 只拦盘根直接子项 |
| 中 | 加 `denyRoots: [...]` | 桌面、下载、安装目录一律拦 |
| 重 | `requireWorkspace: true` + `allowRoots` | 只允许会话工作区；`../` 上跳会被解析后拒绝 |

```yaml
- id: workspace-guard
  name: dsh-workspace-guard
  config:
    driveRootWrites: true
    denyRoots: ['C:\Users\You\Desktop']
    allowRoots: []
    requireWorkspace: false
```

**设置页**：装好后在 设置 → 工作区守卫 里改——两个开关 + 两个多行目录列表 + 保存/恢复默认。保存走 Harness 生成的 `remote.settings`（`describe()` 读、`update(ns, patch, revision)` 写），写进 profile 的 Cordis patch 后宿主重载该条目，规则立刻生效。

## 六、安装

```bash
# 1. 放进 profile 的 node_modules
cp -r dsh-workspace-guard ~/.dsh/profiles/<profile>/node_modules/

# 2. package.json：dependencies 与 dsh.profile.bundles 各加一项
#    "dsh-workspace-guard": "file:./node_modules/dsh-workspace-guard"
#    "bundles": [ ..., "dsh-workspace-guard" ]

# 3. 可选：在 profile 的 cordis.patch.yml 里覆盖上面第五节那段配置
```

重启一次 DSH，设置页出现「工作区守卫」即安装成功。

## 七、实测矩阵

| 场景 | 默认档 | 严格档 |
|---|---|---|
| 写盘根 `D:\a.md` | 拒绝 | 拒绝 |
| 命令重定向 `> D:\a.txt` | 拒绝 | 拒绝 |
| `cwd: "D:\"`、`cd D:\` | 拒绝 | 拒绝 |
| 写模式 `open('D:/a.md','w')` | 拒绝 | 拒绝 |
| `cd "D:\Program Files\dsh" && …` | 放行 | 放行 |
| MSYS 写法 `/d/_tmp.md` | 拒绝（映射成盘根） | 拒绝 |
| Windows 开关 `/list`、`/f` | 放行 | 放行 |
| `/dev/null` 等伪文件 | 放行 | 放行 |
| 读取 `cat D:\a.txt` | 放行 | 放行 |
| 只读 `open('D:/a.txt')` | 放行 | 放行 |
| 工作区绝对路径 | 放行 | 放行 |
| 带空格相对路径 `out/my report.md` | 放行 | 放行 |
| `../escape.md` | 放行 | 拒绝 |
| 工作区外写入 `C:\Users\You\Desktop\a.md` | 放行 | 拒绝 |

## 八、和内建 `workspace-write` 的关系

两层各管一段，叠加使用：

| 层 | 位置 | 作用 | 越界时模型看到 |
|---|---|---|---|
| 守卫（本插件） | 工具执行层 `ctx.tools.guard()` | 拦下调用，给出可执行的纠正指令 | 「改用相对路径写工作区 / 临时文件放 .tmp」 |
| 沙箱（`workspace-write`） | 执行后端（Windows 走 ACL 受限令牌） | 真的写不进去 | 结构化拒绝 + 提权提示 |

| 沙箱档位 | 守卫的作用 |
|---|---|
| `danger-full-access`（出厂默认） | 守卫是唯一一道，价值最大 |
| `workspace-write` | 仍有用：把「被后端拒绝 → 发起提权 → 打断用户」换成「当轮自纠」 |
| `read-only` | 仍有信息价值：模型先拿到可读原因，而不是一堵墙 |

建议顺序：先用 `workspace-write` 拿到硬边界，再用本插件把审批摩擦换成自纠。

## 九、已知边界

1. **命令文本扫描不是沙箱**。变量拼接（`> "$OUT/x"`）、脚本内部写盘（`python make.py` 里的 `open`）都看不到。它拦的是「模型顺手写绝对路径」这个高频行为，不是恶意规避。
2. **守卫不是内核边界**。真正的保障是沙箱；本插件解决的是「拦得住 + 说得清」。
3. **改配置不会自动热生效**。直接编辑 `cordis.patch.yml` 后，需要走设置页保存（内部 `configEditor → loader.update`）、或触碰插件模块文件触发 HMR、或重启。
4. **ESM 模块按 URL 缓存**。同路径重新加载仍是旧代码；升级请走版本号。
5. **`requireWorkspace: true` + 空 `allowRoots` 会把 agent 锁死**：它连 profile 里的配置都改不了（配置在工作区外）。用这一档时，请把 profile 目录填进 `allowRoots`。

## 十、隐私与安全

- **不联网**：没有 fetch、没有 http、没有遥测、没有「检查更新」。
- **不读文件**：只看工具调用的 `name` 和 `arguments`，不打开、不扫描、不上传任何文件内容。
- **不写日志**：拒绝原因只作为工具结果返回给模型。
- **无安装脚本**：没有 `preinstall` / `postinstall`，安装即拷贝。
- **依赖极小**：仅 peer 依赖 `@deepseek-ai/schemastery`（Harness 自带），运行时依赖为零。
- **配置明文可审计**：所有设置写在 profile 的 `cordis.patch.yml`，随时能看、能改、能删。
- **拒绝文案不含敏感信息**：只回显被拒路径与会话工作区，不输出环境变量、不输出其他目录内容。

## License

MIT
