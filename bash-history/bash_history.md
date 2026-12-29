# bash_history 插件文件清单

记录每个 session 的 shell 命令，并注册 `bash_history` 工具供 agent 在
compaction 之后回溯。存储位置 `$DSH_HOME/bash_his/`，不依赖 session log。

## 文件清单

| 文件 | 行数 | 职责 | 关键导出 |
| --- | ---: | --- | --- |
| `index.mjs` | 64 | Cordis 插件入口，把各模块接起来 | `name`、`inject`、`apply` |
| `config.mjs` | 212 | 配置解析与校验，所有默认值集中在这里 | `DEFAULTS`、`resolveConfig`、`resolveDshHome` |
| `recorder.mjs` | 636 | 监听 `tools/execute` / `tools/result`，装 hook、开 watcher、组装记录、后台落盘 | `createRecorder` |
| `hook/sitecustomize.py` | 205 | 在 Python 进程内包裹文件写入 API，把真实路径追加进 trace | — |
| `trace.mjs` | 78 | 读一次 trace，逐行容错解析，读完删除 | `readTrace` |
| `watch.mjs` | 184 | 一次命令期间的有界多目录 `fs.watch` | `startWatcher` |
| `store.mjs` | 490 | 按天分目录的持久化与流式扫描 | `createStore`、`dayOf`、`sessionDirectoryName` |
| `query.mjs` | 501 | `list` / `search` / `file` / `stats` 的查询与渲染 | `runHistoryQuery`、`formatTimestamp` |
| `tool.mjs` | 238 | `bash_history` 工具定义、参数校验 | `createHistoryTool`、`readRequest` |
| `test/hook.test.mjs` | 197 | 真跑 `python3`，验证 hook 报什么、不报什么 | — |
| `test/watch.test.mjs` | 144 | watcher 的事件收集、深度/预算/跳过与失败退化 | — |
| `test/plugin.test.mjs` | 655 | 端到端：监听器 → 落盘 → 工具输出 | — |
| `test/store.test.mjs` | 175 | 存储层：跨天拆分、窗口跳过、预算截断 | — |

插件目录之外还有两个文件：

| 文件 | 作用 |
| --- | --- |
| `~/.dsh/skills/bash-history/SKILL.md` | 告诉 agent 什么时候用这个工具、怎么从 `seq` 跳到对话 |
| `~/.dsh/cordis.patch.yml` | 让所有 profile 加载这个插件的那一行 |

## 数据流

写入路径：

```
bash 工具调用
  → shellEnv contributor  每次模型 shell 调用都给出 DSH_TRACE_FILE=<本次调用的 trace 路径>
  → tools/execute         (recorder.onExecute) 记开始时间，walk cwd 子树并开一组 fs.watch
  → Python 子进程         site 启动时导入 sitecustomize.py，把写操作追加进 trace
  → tools/result          (recorder.onResult) 组装 ~200 字节记录，入队，立即返回
  → drain()               后台循环，每批 32 条，每条之间 setImmediate 让出事件循环
  → trace.readTrace() + watcher.stop()  合并两路观测结果
  → store.appendSession() 按 record.s 的本地日期分组追加
```

存储布局：

```
$DSH_HOME/bash_his/
  <session-id>/
    session.json                 {"v":1,"id":"<未转义的 session id>"}
    2026-12-03/commands.jsonl
    2026-12-04/commands.jsonl
```

trace 文件不在这个目录里：它在 `$TMPDIR/dsh-bash-history/<pid>/<session>/<callId>.jsonl`，
读完即删，所以不会混进 session 列表。

查询路径：

```
bash_history(action, ...)
  → tool.readRequest()          校验参数
  → query.runHistoryQuery()
  → store.scanSession() / scanAllSessions()   流式逐行，环形缓冲
  → 渲染 + conversation 指针
```

`store.scanSession` 的两个关键性质：

- **newest 顺序**：文件内行是递增的，所以取某天的"最后 N 条"，用环形缓冲，
  读满一天即可停止——`list` 只读最新一天目录。
- **oldest 顺序**：命中即停——`search` 与跨天的 `file` 兜底扫描用得到。
- `file` 用 newest 顺序：最新一次写入解释文件当前内容，更早的覆盖记录留在
  同一份答案里。

## 文件归因是怎么做的（重要）

**不解析命令行，不解析脚本源码，不做字符串匹配。** 两路观测：

| 来源 | 覆盖 | 精度 |
| --- | --- | --- |
| Python hook（主） | Python 程序的文件写入 | 精确到具体文件，含运行时拼出来的名字 |
| `fs.watch`（兜底） | 其他一切在 cwd 及其子目录下新建/改写的条目 | 按 `watchDepth` 分层，目录数受 `watchMaxDirs` 约束 |

两者都只回答同一个问题："这条命令执行期间，**谁真的被写了**"。归因不再是猜测。

### Python hook 怎么接进去

`hook/sitecustomize.py` 是标准 CPython 启动路径的一部分：只要它在 `sys.path`
上，`site` 就会在解释器初始化时导入它。插件在加载时把 `hook/` 目录**前插**到
`process.env.PYTHONPATH`，子进程继承（`scrubbedParentEnv()` 只剥掉
`KEY|PASSWORD|SECRET|TOKEN` 形状的名字和 `DSH_*`，`PYTHONPATH` 会通过），
于是 harness 启动的每个 `python` 都自动带上 hook——**不改脚本、不改二进制、
不装包、不要 root**。

每次调用写到哪里由 `ctx.shellEnv` 决定：插件注册一个 contributor，声明
`DSH_TRACE_FILE`，`resolve(execution)` 返回本次调用专属的路径（调用前已
`mkdir` 好）。shell 执行器每次重建 `DSH_*` 快照，所以：

- 模型 shell 调用 → 有 `DSH_TRACE_FILE` → hook 生效。
- harness 内部启动的其它 Python（MCP server、子 agent）→ 没有该变量 → 不打开
  trace、不包裹写入 API；但 `sitecustomize` 仍会按 CPython 的规则把已有的系统/用户
  `sitecustomize` 执行一次。

hook 包裹的写入入口：

| 被包裹 | 记录的路径 |
| --- | --- |
| `builtins.open`、`io.open` | `w`/`a`/`x`/`+` 模式的目标（`pathlib.Path.open`、`write_text` 都走这里） |
| `os.open` | flags 含 `O_WRONLY`/`O_RDWR`/`O_CREAT`/`O_APPEND`/`O_TRUNC` |
| `os.mkdir`、`os.makedirs` | 新建目录 |
| `os.rename`、`os.replace`、`os.link`、`os.symlink` | **目标** |
| `shutil.copyfile`/`copy`/`copy2`/`move` | **目标** |

于是 `numpy.save`、`json.dump`、`csv.writer`、`pathlib.write_text` 这类都覆盖
到了，因为它们最终都调用 `open`。`torch.save` 的默认 zip 格式由 C++ 的
`PyTorchFileWriter` 直接写文件，不经过 Python 的 `open`，因此 Python hook 看不到；
目录 watcher 只能在 `watchDepth` 范围内兜底。传
`_use_new_zipfile_serialization=False` 时它走 Python I/O，可以被 hook 记录。

写路径用 `os.path.abspath` 解析，所以程序 `os.chdir` 之后的相对路径也会落到
正确的绝对路径上。

hook 的三条硬约束：

1. **绝不打断被观测的进程**：每个 wrapper 用 `try/except` 包住自己的上报逻辑，
   失败就静默跳过。
2. **绝不递归**：trace 的文件描述符在任何包裹之前用原始 `os.open` 打开，上报走
   `os.write`；重入标志用 `threading.local()`，避免多个线程并发写文件时互相
   吞掉报告。
3. **不吞掉用户自己的 `sitecustomize`**：导入时先在 `sys.path` 上找别的
   `sitecustomize.py`，找到就用 `importlib` 按文件路径加载它，而不是在 hook 目录
   仍在 `sys.path` 最前面时再次 `__import__("sitecustomize")`；后者会递归到
   递归上限、泄漏大量 trace 文件描述符，并让系统/用户 `sitecustomize` 根本不执行。

### `fs.watch` 兜底

`onExecute` 里在 session 的 cwd 上开一组**非递归** watch，成本是 Linux 上每个
目录一个 `inotify` watch。它接住 Python 之外的一切：shell 重定向、`curl -o`、
`git clone`、`tar x`、以及 C 扩展直接落盘的文件。

目录集合在开 watch 前**按广度优先**walk 出来：从 cwd 出发，向下 `watchDepth`
层（默认 3），最多 `watchMaxDirs` 个目录（默认 128），`.git` 默认不下钻
（`watchSkipDirs`）。广度优先保证预算先花在离 cwd 最近的层上；符号链接不下钻，
所以链接成环不会让 walk 无界。

两层上限都是必要的：Linux 上递归 watch 等于每个子目录一个 `inotify` watch，
几万个子目录会撞 `fs.inotify.max_user_watches`（常见 8192/65536）。树太宽或太深
时，插件退化成"少看几个目录"，而不是把配额耗尽。

`FSEvents` 会把 watch 开始**之前**缓冲的事件重放出来，所以只信事件是不够的。
开 watch 之前先给**每个**将 watch 的目录做一次基线快照（条目 → mtime，总数上限
512 条），事件里的路径按基线判定：

- 基线里没有 → 新文件 → 采纳。
- 基线里有、mtime 前进了 → 被覆盖 → 采纳。
- 基线里有、mtime 没动 → 是重放的旧事件 → 丢弃。

超出 512 条上限的条目没有基线，因此命中它们的事件一律采纳——多记可恢复，
漏记不可恢复。

用"和基线比"而不是"和开 watch 的时刻比"，是因为 `Date.now()` 只有毫秒精度而
`mtimeMs` 有亚毫秒精度，同一毫秒内写成的文件会被误判。

事件是异步到达的，所以关闭前等一个宽限期（默认 150ms；实测 FSEvents 延迟
12–13ms）。

命令期间**新建的**子目录不在 walk 的结果里，所以没有 watch；它本身会被父目录的
watch 作为一条事件上报（记成目录），但写进它里面的文件看不到。

### 路径规范化

两路观测对同一个文件可能给出不同拼写：hook 用 `getcwd()`（**已解析符号链接**，
macOS 上是 `/private/var/...`），watcher 用 session 记录的 cwd（`/var/...`）。
所以落盘前所有路径都过一遍 `realpath`，`cwd` 也一样。这样同一个文件只有一条
记录，查询时用相对路径也能对上。

### 合并与去重

观测到的路径先 `realpath`，再确认仍然存在，然后：

- 目录只有在**没有**已知文件落在它里面时才保留——`ckpt/` 在
  `ckpt/step_0.pt` 旁边没有信息量。
- 总条数上限 `maxTrackedFiles`。

### 覆盖

重跑脚本会重写同名文件，hook 每次运行都如实上报，于是覆盖**作为一条新的记录**
落盘：同一个路径在不同时间对应不同的命令。`action: "file"` 按最新优先列出全部
写入历史，最早那条是创建者，最新那条解释文件当前的内容——"这个 ckpt 是哪来的、
被谁覆盖过"一次答完。

`touch` 只改 mtime 不写内容，但它是 `os.utime`/shell 内建，hook 不管；watcher
会因为 mtime 前进而记录它。这与"命令期间被改动"的判据一致。

### 这个方案不覆盖什么

- **完全没有读历史。** 只记录写目标，`cat`、`grep`、`tsc` 读了哪些文件一概不知。
- **C 扩展自己写的文件。** `h5py`、`cv2.imwrite`、`pyarrow`、`PIL.save` 直接走
  C 库，不经过 Python 的文件 API，hook 看不到。落在 `watchDepth` 层内的能靠
  watcher 接住，更深的接不住。
- **超出 `watchDepth` 或 `watchMaxDirs` 的写入。** watcher 的覆盖面就是这两个
  上限划定的那部分；调大它们要付 `inotify` 配额和 walk 时间。
- **`python -S`**（跳过 `site`）的进程不带 hook。
- **命令结束后被删掉的文件**不记录——只记还存在的产出。
- 路径含 shell 变量、glob、命令替换的部分无所谓，因为不再解析命令；但
  `xargs`/`find -exec` 起的子进程仍然受上面两条限制。

工具在找不到归因时会**如实说明**这一点，并提示改用有界的 `find -newermt`
或可用的 session-search 工具按时间查对话。

### 后台任务与最终更新

后台（`kind: "background"`）或超时后提升（`kind: "promoted"`）的 shell 调用在
工具返回后仍在写文件。插件在 base 记录写入时保留 watcher 和 trace，等可选的
`ctx.jobs` 服务发出 `settled` / `removed` 事件时再读取完整写入集合，追加一条
最终更新记录：`u: 1`、结算时间 `e`、可解析出的退出码 `x`，以及与 base 共用的
`id`。查询层按 `id` 合并 base 和 update，所以一条后台命令仍然只显示一次，且
文件归因覆盖到任务真正结束。若 harness 退出或 jobs 服务卸载时任务还在跑，插件
会在 shutdown/detach 时用当前观察结果写最终更新。没有 jobs 服务时退回旧行为：
只在工具返回时记录已经观测到的文件。

### rtk 不是文件写入拦截器

rtk（`github.com/rtk-ai/rtk`）压缩的是**命令输出**：它通过 agent 的
`PreToolUse` hook 把 `git status` 改写成 `rtk git status`，再由自己的 filter
把 stdout 缩成几行。它不观察任何文件系统事件，也没有 syscall 拦截层，
"这文件是谁写的"不在它解决的问题里。不能拿它当文件归因的参考实现。

### 观测手段与权限

| 手段 | 权限 | 粒度 |
| --- | --- | --- |
| Linux `inotify` | 普通用户 | 逐文件事件（每目录一个 watch） |
| macOS `FSEvents`（`…FlagFileEvents`） | 普通用户 | 逐文件事件，递归、内核合并 |
| Node `fs.watch(dir, { recursive: true })` | 普通用户 | 上述两者的封装 |
| Python `sitecustomize` + `PYTHONPATH` | 普通用户 | 该进程的全部 Python 级写入，精确路径 |
| `DYLD_INSERT_LIBRARIES` | 普通用户 | 仅对**非 SIP 保护**的二进制（自装的 python/node 可以） |
| `strace` / `opensnoop` / `auditd` / EndpointSecurity | root 或 Apple 授权 | 逐 syscall，带 PID |

"必须 root"只对最后一行成立。本插件用第二行的 `fs.watch` 和第四行的
`sitecustomize`，都是普通用户权限。

**为什么不用 `DYLD_INSERT_LIBRARIES` / `LD_PRELOAD`。** 它能拦到 C 扩展和任何
语言的写入，理论上最彻底，但要自己写并分发一个 dylib/so，拦截 `open`/`openat`/
`fopen`/`rename` 一整套，还要处理 SIP、库校验、签名和架构匹配。收益是补上
"非 Python 深层写入"这个边角，代价是维护一个二进制构建产物。当前不做。

**为什么不常驻递归 watch 整个仓库。** Linux 上递归 watch 是每个目录一个
`inotify` watch，几万个子目录会撞 `fs.inotify.max_user_watches`（默认常见
8192/65536）。所以 watcher 只在命令期间存在，且目录集合由 `watchDepth` /
`watchMaxDirs` 显式封顶。

如果以后要真实的、跨语言的全量读写历史，正确落点是 DSH 的 shell 执行服务
（`packages/shell`）里做成显式能力：那里能在每次 exec 前后拿到窗口，也能统一
处理沙箱与并发，而不是在这个纯 ESM 外挂插件里硬塞。

## 记录格式

每行一条 JSON：

```json
{"v":1,"t":"bash","s":1764749521000,"e":1764749521500,"cwd":"/work/project",
 "cmd":"python train.py","q":41234,"x":0,"files":["/work/project/ckpt/model.pt"]}
```

| 字段 | 含义 |
| --- | --- |
| `v` | 记录格式版本，当前为 1 |
| `t` | 工具名（`bash` / `pwsh`） |
| `s` / `e` | 开始 / 结束时间，epoch 毫秒 |
| `cwd` | 实际工作目录（已 `realpath`） |
| `cmd` | 命令原文 |
| `q` | 调用发生时的 session 事件 `seq`，回到对话的指针 |
| `id` | 后台调用的执行标识，base 与最终更新共用 |
| `u` | `1` 表示这是后台调用的最终更新；查询时与同 `id` 的 base 合并 |
| `x` | 退出码；`null` 表示被信号终止 |
| `to` / `ab` / `bg` | 超时 / 中止 / 后台 |
| `job` | 后台任务 id |
| `deny` | 沙箱拒绝 |
| `err` | 工具级失败的错误码（来自 `error.info.code`） |
| `files` | 命令执行期间**观测到**被写入的路径；目录以 `/` 结尾 |

## 从命令跳回对话

`q` 就是 `session_event_read` 需要的 `seq`：

```
session_event_read { "session_id": "...", "seq": 41234, "before": 20, "after": 20 }
```

没有 `q` 时退化为按时间窗口：

```
session_event_search { "session_id": "...", "time_from": "...", "time_to": "..." }
```

这两个工具来自 `@deepseek-ai/dsh-experimental-session-search` bundle，默认关闭。
插件只在检测到对应工具已注册时才输出指针行；两者都不可用时省略指针，`q` 仍
保留在记录里。`list`、`search`、`file` 的输出按同一个 `id` 合并后台 base 与
最终更新。

## 配置

全部可选，非法值在加载时直接报错。见 `config.mjs` 的 `DEFAULTS`。

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `root` | `$DSH_HOME/bash_his` | 历史根目录 |
| `traceDir` | `$TMPDIR/dsh-bash-history/<pid>` | Python trace 落点，读完即删 |
| `maxQueuedRecords` | 512 | 写入队列上限，满了丢最旧的 |
| `maxTrackedFiles` | 24 | 单条命令最多记几个路径 |
| `pythonHook` | `true` | 关掉就不再注入 `PYTHONPATH` / `DSH_TRACE_FILE` |
| `maxTraceBytes` | 256 KiB | 单次读取 trace 的字节上限 |
| `watch` | `true` | 关掉就不再开 `fs.watch` |
| `watchGraceMs` | 150 | 关 watch 前等待在途事件的时间 |
| `watchDepth` | 3 | 从 cwd 往下看几层，`0` 只看 cwd |
| `watchMaxDirs` | 128 | 最多同时 watch 几个目录 |
| `watchSkipDirs` | `[".git"]` | 不下钻的目录名 |
| `flushTimeoutMs` | 2000 | 退出时刷盘的最长等待 |
| `queryMaxBytes` / `queryMaxRecords` | 8 MiB / 20000 | `stats` 用 |
| `scanMaxBytes` / `scanMaxMs` | 256 MiB / 5000 | `list`/`search`/`file` 用 |
| `queryMaxSessions` | 200 | 跨 session 查询的 session 上限 |
| `toolNames` | `["bash","pwsh"]` | 记录哪些工具 |
| `enabled` | `true` | 总开关 |

## 清理

没有自动删除。日期目录就是删除单位：

```sh
rm -rf ~/.dsh/bash_his/*/2026-11-01
rm -rf ~/.dsh/bash_his/<session-id>
```

trace 目录不用管：读完即删，残留只会出现在 harness 崩溃时，且位于系统临时目录。

## 测试

```sh
cd ~/.dsh/plugins/bash-history && node --test test/*.test.mjs
```

45 项，覆盖：真跑 `python3` 验证 hook 报出精确路径（含运行时拼的名字、
`chdir` 后的相对路径、`rename`/`move` 目标）、只读不报、无 `DSH_TRACE_FILE`
时零副作用、`-S` 绕过、标准库不受影响、被遮蔽的 `sitecustomize` 会执行且不泄漏
文件描述符、多线程并发写不丢报告；watcher 的事件收集、递归、目录不存在时退化；
端到端从注入环境到落盘（真 `python3`）、重跑覆盖同名文件、目录去重、`realpath`
规范化、跨午夜拆目录、窗口跳过整天、字节与时间预算截断、产出者远在最近窗口之外
仍能归因、后台任务结算后的最终更新与查询合并、缺 `files` 记录不再崩、符号链接
cwd、目录精确匹配、session 活跃度排序、无 session-search 工具时省略指针、`seq`
指针。

## 建议阅读顺序

1. `index.mjs` — 64 行，看清装配关系。
2. `recorder.mjs` — 记录怎么产生、hook 怎么接进去、watcher 怎么开。
3. `hook/sitecustomize.py` — 文件归因的主路径：包裹了哪些 API、为什么不会递归。
4. `watch.mjs` + `trace.mjs` — 兜底观测与 trace 读取。
5. `store.mjs` — 存储布局、按天分组、两种扫描顺序。
6. `query.mjs` — 渲染和 `seq` 指针。
7. `tool.mjs` — 模型看到的参数与描述。
