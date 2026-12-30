# dsh-ledger-memory · 项目台账

`dsh-ledger-memory` 是 DeepSeek Harness（DSH）的项目记忆插件。它把**当前做到哪一步**写进活跃台账，把**为什么这样做**放进决策卡，把每轮的处理过程追加到流水。换到同一项目的新对话时，插件会把已记录的状态和相关资料提供给模型。

例如，上次对话修好了导入功能，但还没验证空表格。你可以在新对话里问：“上次验证了哪些输入？找到对应测试记录，再继续检查空表格。”模型可以先读当前事项，再从记忆地图、日志或项目文件核对依据。**摘要说明上次记录了什么，测试结果才说明哪些检查通过了。**

[安装与升级](#安装与升级) · [第一次使用](#第一次使用) · [看板和记忆地图](#看板和记忆地图) · [数据与隐私](#数据与隐私) · [上下文压缩机制](#上下文压缩机制) · [工具索引](#工具索引) · [源码自检](#源码自检)

## 安装与升级

需要 Node.js **22.19.0 或更高版本**。插件面向 DSH 桌面端和 Web 端，声明的宿主范围为 `>=0.1.2-alpha.2 <0.5.0-0`，当前针对官方 **0.4.0-rc.2** 适配。范围声明不表示其中每个预发布版均通过实测。插件使用宿主提供的 `@deepseek-ai/cordis`（peer 版本 `^4.0.1`），不要求安装独立的记忆管理器。

在 DSH 的插件管理界面搜索 `dsh-ledger-memory` 并安装，或使用 DSH 命令：

```sh
dsh plugin add dsh-ledger-memory
```

**升级已有安装**时，先备份项目清单和记忆目录，再用原来的插件管理方式更新。如果自行维护 DSH 配置档的依赖，请在该配置档的包目录中使用原来的包管理器，以下命令任选其一。不要在业务项目里安装插件来更新宿主。

```sh
npm install dsh-ledger-memory@latest
# 或
pnpm add dsh-ledger-memory@latest
```

重新启动对应的 DSH 宿主，在插件列表核对实际加载的版本，再在项目对话中执行 `/ledger status`。若仍加载旧版，先确认修改的是当前配置档，再检查依赖范围、锁文件、所用 registry 和包管理器的发布时间限制。升级插件与迁移旧台账是两件事，**不必为升级而重新初始化项目**。

## 第一次使用

1. **确认目录。** 在项目根目录打开对话，输入 `/ledger status`。如果同一个工作区包含多个项目，先用 `/ledger lock packages/editor` 选择子项目，再检查状态。
2. **建立台账。** 仅在项目尚未登记时使用 `/ledger init`。确认文件位置、日志选项及是否使用 Git。一次性排查可以改用 `ledger_note` 写问题记录，无需初始化台账。
3. **记录进度。** 完成一段工作后输入 `/ledger update`，或要求模型写明已验证结果、证据位置、未解决问题和下一步。用 `/ledger show` 查看实际保存的内容。
4. **换对话接续。** 在同一项目中询问未完成事项及其依据。若要把进度交给无法访问该目录的人，使用 `/ledger handoff` 另存交接摘要，分享前检查内容。

插件会提示模型维护台账，也会按设置采集事件、刷新状态或整理符合条件的已完成事项。模型没有执行写入、写入冲突或新稿被暂存时，当前台账可能仍是旧版。先看写入结果，再决定是否重试。

### 对话命令

输入 `/ledger` 可打开命令选择卡。

| 命令 | 用途 |
|---|---|
| `/ledger status`、`/ledger show` | 查看项目、台账文件、Git 与日志状态；阅读活跃台账 |
| `/ledger init`、`/ledger update`、`/ledger archive` | 请求模型初始化、更新进度或整理旧条目 |
| `/ledger log` | 查看各档日志开关与文件统计；查询具体内容用 `ledger_log` |
| `/ledger lock`、`/ledger lock off` | 查看或解除当前对话的项目锁；指定子项目时在 `lock` 后加路径 |
| `/ledger compact` | 请求一次全量压缩 |
| `/ledger mode` | 查看兼容旧清单的模式字段；常规流程统一先分流再压缩 |
| `/ledger principles` | 查看根本原则；`pending` 列出提案，`approve <id>` 批准，`deny <id>` 否决 |
| `/ledger handoff` | 请求导出独立交接摘要 |

### 设置面板

**设置 → 项目台账** 共 **41 项**配置，涵盖压缩、注入、活动日志和跨项目访问等。默认以设置面板为准。切换为“以项目清单为准”后，项目中明确指定的 `mode`、`blockInjection`、`fileAnchor`、`maxActiveLines`、`changeRegisterMax` 和 `logLevels` 优先，其余选项仍由面板控制。

需要在回合结束时手动决定是否记录或压缩，可开启 `turnEndOffer`。关闭选择卡不等于批准写入。

## 看板和记忆地图

从侧栏打开 **项目台账**，先核对选中的项目。最近活跃的项目不一定是当前对话的项目。

- **找一条记录**：在看板按编号、标题或正文搜索。台账和决策可编辑标题与正文，目标、经验和教训可按字段修改。先预览格式，再保存。流水只能追加，根本原则在看板中只读。
- **查一项决定的来历**：在大记忆地图查看最近变化与问题主线，沿已核实的关系回到原文。可以按日期比较变化、查看某段原话出现在哪些记录中，或按证据地址前后翻页。时间靠后、文字相似不代表已经取代旧决定。
- **核对跨会话接续**：投递记录区分“已送达”“已读取原文”和“已采用”。模型收到过摘要，不能证明上次操作已成功。检查实际文件、命令结果或服务状态后再继续。
- **留下待讨论意见**：`ledger_opinions` 在项目中暂存意见，可与 Ledger Core 桌面控制台共用。暂存意见不会直接改写记忆；用户提出复核时再处理。

**保存发生冲突时**，先下载草稿，再刷新原件、对照差异并合并。未保存的草稿只在当前页面内暂存，刷新、关闭或插件重载可能使其丢失。工具也可用 `ledger_read({target:'decisions',entry:cardId,editable:true})` 获取快照，用原 `entry`、`ifMatch:etag` 和 `preview:true` 预览 `ledger_write` 的改动，确认后再保存。不要只替换版本号重发旧稿。

### 临时事项

插单、限本次的例外和待还原的改动可以单独记录。例如，向 `ledger_map` 传入以下参数，记录插单前的返回位置：

```json
{
  "op": "temporary",
  "temporary": {
    "action": "create",
    "kind": "interrupt",
    "id": "check-preview",
    "title": "检查预览",
    "scope": "当前文稿",
    "quote": "先看一下预览，正文等会儿再改。",
    "returnTo": "第二节校对",
    "endWhen": "预览已检查"
  }
}
```

`list` 默认只列未结束事项，`read` 按 `id` 查历史。`update`、`use`、`close` 需要刚读到的 `expectedRevision`。关闭时填写 `reason` 和 `result`，标记 `verified` 还需 `evidence`。若还原失败，使用 `restoreFailed:true` 并记录影响和还原依据。插单结束只提示返回点，不自动执行原任务。

`exception` 必须绑定 `workId`，记录适用范围和明确答复。它不修改项目原则，也不授予软件权限。跨设备离线编辑不能依赖同一文件系统的修订检查来互斥。

## 数据与隐私

**默认启用的 L4 日志会记录用户消息。** 在处理敏感项目之前，请先核对日志档位、压缩素材采集范围和共享目录权限。记忆文件保存在本地，但被选入上下文的片段会随请求发给当前配置的模型。关闭某个日志档位不会删除已有记录，也不等于关闭压缩素材采集。

### 记忆的分类与存放位置

新项目默认使用 **V5 卡片协议和 V3 子目录布局**。项目根目录的 `.ledger-memory.json` 指向记忆目录，默认名称为 `<项目名>-ledger-memory/`。下表是常用名称，实际路径取决于项目清单，部分文件仅在使用相应功能后生成。

| 文件或目录 | 内容 |
|---|---|
| `LEDGER.md`、`STATE.md` | 当前进度、项目概况和近期会话状态；不代替原始证据 |
| `JOURNAL.md`、`_ledger-log/` | 追加式工作流水和分档活动日志 |
| `decisions/`、`goals/`、`lessons/` | 决策、目标、经验与教训，每张卡单独保存 |
| `PRINCIPLES.md` | 使用者制定的根本原则 |
| `_work-items/`、`_temporary-items/` | 事项历史与待合并稿；临时例外、插单和还原记录 |
| `_ledger-archive/`、`_stash/` | 已归档内容和分流后按需查阅的材料 |
| `extensions/`、`_handoff/` | 自定义记录和可选交接摘要 |

初始化默认合并 `.gitignore` 规则；`ledger_init` 仅在显式指定 `gitInit:true` 时初始化 Git。插件不自动暂存 V3 记忆目录或跨项目写入。旧式平铺项目应另查 `autoGitAdd`。忽略规则不会取消 Git 对已跟踪文件的跟踪，也不会阻止其他同步软件复制文件。提交、打包或共享前请检查清单、日志、交接摘要和实际文件列表。

### 活动日志

| 档位 | 默认 | 内容 |
|---|---|---|
| L0 | 开 | 台账变更里程碑 |
| L1 | 开 | 模型写入的回合小结、阻塞与下一步 |
| L2 | 开 | 文件读写记录 |
| L3 | 关 | 工具调用记录 |
| L4 | 开 | 宿主提供的用户消息，以及可核实的提问卡、选项和回答；受长度限制 |

日志按周保存。常规查询不包含 L4；需要时使用 `ledger_log({view:'users'})`，或用 `ledger_log({levels:['L4'],view:'raw',grep:'提问卡'})` 核对选项和答复。未选的选项不代表用户明确否决。采集需要有效的项目绑定、已登记的日志目录及对应档位，不能把缺失记录当作事件未发生的证明。

### 锁定到子项目与跨项目访问

从包含多个项目的工作区启动对话时，`/ledger lock packages/editor` 将本对话绑定到指定子项目。锁定信息按会话保存在宿主插件数据目录，可跨重启保留。若工作目录自身已有台账，则优先使用该台账。目标被移动后请重新核对 `/ledger status`。

临时查看或更新**另一个**项目时，台账工具可显式传目标项目根目录的绝对路径 `root`，不要传记忆子目录。两个开关独立，默认均关闭：

- `allowCrossProjectRead` 允许查询，不允许写入。可先用 `ledger_status({root})` 核对目标规则和修订号。
- `allowCrossProjectWrite` 允许受支持的写入，不授予通用查询权限。若需读取原件或预览，还要打开读取开关。

跨项目操作沿用目标项目的规则，记录来源会话，不切换当前项目锁，也不算本项目的收尾记录。跨项目不开放初始化、迁移、修改原则或压缩，不改变宿主文件权限。若目标清单、活跃台账或必需文件出现链接冲突，请核对原件并等待同步完成，不要重新初始化。检索跳过的文件可在 `coverage.gaps` 查看。

### 根本原则与扩展记忆

模型可以用 `ledger_propose_principle` 提交提案，由使用者执行 `/ledger principles approve <id>` 批准；也可走另一条路径，用 `ledger_principles_access` 请求一次限时写入授权。授权默认有效 10 分钟，首次成功写入后用尽。普通编辑和预览不能代替授权。

扩展记忆支持 **6 种模式**：`decisions`、`goals`、`lessons` 按卡保存，`active`、`journal`、`plain` 按单文件保存，其中 `journal` 只追加。例如，可把产品术语单独存为 `plain`，让它按需参与检索。扩展不能占用核心名称或另设一套根本原则。

## 更新事项和核对证据

下列示例是模型调用插件工具的参数，不是终端命令。先用 `ledger_status` 取得实际 `revision`，同一事项后续继续使用相同的 `id`。

```js
ledger_write({
  target: 'active', ifRevision: revision,
  workItem: {
    id: 'import-empty-sheet', status: 'active', goal: '验证空表格导入',
    progress: '已核对有数据的表格', gap: '缺少空表格用例',
    next: '补充空表格测试', evidence: 'checks.md',
    process: '核对了普通表格的导入结果。', dependencies: []
  }
})
```

`workItem` 保存当前快照，`process` 另行追加到流水。不要同时传 `content` 或 `mode`。完成时清空 `gap` 和 `next`。自动归档还需满足独立性、依赖、固定状态和证据等条件，例如 `receipt` 指向记忆目录内真实存在、含独立一行 `[import-empty-sheet] PASS` 的验收记录。不能仅根据“已完成”字样推断验收通过。

- **待合并稿**：返回 `pending` 和 `workRef` 时，新稿还没有生效。用 `ledger_archive({workAction:'list'})` 列出版本，用 `workAction:'read'` 和 `workRef` 回读。核对当前内容后带 `ifRevision` 合并；手工合并还要提供完整 `newActive` 和读取时的 `activeHash`。`restore` 用于恢复当前已不存在的历史事项。
- **原文检索**：`ledger_search({query:'空表格导入'})` 返回候选和覆盖情况。要核对同一版原文，连同查询词传入 `scopes:[hit.scope]`、`ref:hit.ref`、`version:hit.version` 和 `offset:hit.offset`。版本变化后重新搜索。可选的 `docs`、`code`、`sessions` 只覆盖可访问的项目资料和宿主提供的可见事件。
- **修正判断**：在决策正文中用独立行 `- [claim:import.empty] …` 标识判断，后续用 `- [corrects:import.empty] …` 更正，或用 `- [review:import.empty] …` 标记待复核。搜索排序和相似文本本身不是替代关系。

## 上下文压缩机制

插件**只支持全量压缩**，不再提供增量或轻量压缩模式。在达到设定的上下文占用比例（默认 70%）后检查触发条件，不保证恰好在该比例压缩。官方 DSH 0.4.0-rc.2 的内核压缩线按 `min(窗口 × 90%, 窗口 − 32768 tokens)` 估算（默认 `thresholdRatio=0.9`、`headroomTokens=32768`）；窗口较小时内核可能先于插件触发压缩。关闭插件自动压缩不会关闭宿主自身的压缩。

启用 `requireFlushBeforeCompact` 和 `hardMaintenanceGate` 时，常规全量压缩会按顺序检查同一项目、同一会话、本轮的三项结果：**有效写入 → L1 小结（启用时）→ 分流**。分流用 `keep` 保留接下来必需的内容，`stash` 保存可稍后回查的材料，`drop` 标识已被取代的内容。保留条数和素材长度均有限制。

普通模式和 PTC 模式使用同一套检查。PTC 可以在一次 `run_code` 中依次等待三项操作，也可以分多次执行。子调用结果和外层程序都需要完成；并发发起、只打印成功文字或跨项目写入不能代替本项目的成功回执。已经发出正式答复后，如果收到补漏提示，先核对已有记录，不要重复追加。最后一次补分流应单独执行，避免与其他工作混在一起。结束回合本身不授予压缩资格。

没有台账时，插件不主动发起常规全量压缩，也不为此催写。回合末 78% 的紧急路径、用户手动执行 `/ledger compact` 和宿主自身的压缩不受上述检查限制。排查触发原因时，可查看插件数据中 `shadowed.json` 对应 `summarySeq` 的 `gateAudit`；旧记录可能没有此字段。

### 压缩后如何回查

插件会尝试保存用户原话、报错、改动文件清单和重读位置，恢复时结合台账、近期会话状态与 L1 小结。它不提供整段会话的永久备份。

1. **找一段旧对话**：按提示的 `seq` 范围用 `ledger_recall` 的 `mode:'index'` 看索引，再用 `mode:'events'` 和 `seqs` 读取选中的可见事件。一次最多查询 20,000 个序号。
2. **补一段缺页**：按“恢复缺页”提示传入 `recoveryId`。临时快照限定在同一宿主进程、会话和项目中，最多保留最近 3 份，有效期 30 分钟。
3. **继续翻页**：将返回的 `next` 对象原样传回。长事件按 UTF-16 的 `[start,end)` 区间分页，自行递增序号可能跳过同一事件尚未读完的部分。

## 协议、迁移与配套工具

- **V2 / V3 目录布局**：旧版平铺布局仍可读取。新项目默认采用子目录，`layout:'flat'` 可用于新建平铺项目。旧项目应先用 `ledger_migrate` 检测和预览，备份后再执行迁移，不要直接改 `memoryRoot` 指向空目录。
- **V4 文件指纹**：优先识别 `.ledger-memory.json`，兼容旧清单 `.dsh-ledger.json`。记忆文件可在文档头、标题注释和链接定义中保存身份标记，协助判断文件是否改名、移动或来自其他项目。若标记被清除或不同副本冲突，需核对原件。指纹不是备份。
- **V5 卡片状态**：卡片记录状态、置信度、范围和触发词，可区分尚未核实、已否决、已替代和已完成的结论。旧卡可分批补齐抬头。卡片的存储方式与 `blockInjection` 分开：前者决定怎样保存文件，后者决定如何按段提供活跃台账。

[记忆枢纽 / Ledger Core](https://github.com/18477514055/ledger-memory) 是可选的桌面控制台。发现本机运行中的配套服务时，插件可通过本地回环地址通知服务当前项目路径、平台和会话标识。若不需要该通知，可在启动宿主前设置 `LEDGER_NO_DAEMON_BRIDGE=1`。

其他平台：[Antigravity 插件](https://github.com/18477514055/agy-ledger-memory) · [Codex 适配器](https://github.com/18477514055/codex-ledger-memory) · [Pi 扩展](https://github.com/18477514055/pi-ledger-memory)。

## 工具索引

插件注册 25 个工具。下表按用途分组，具体可用项取决于宿主配置。

| 用途 | 模型可调用的工具 |
|---|---|
| 检查、初始化和迁移 | `ledger_status`、`ledger_init`、`ledger_conform`、`ledger_migrate`、`ledger_lock` |
| 阅读、写入和归档 | `ledger_read`、`ledger_write`、`ledger_archive` |
| 目标、经验、索引和扩展 | `ledger_goals`、`ledger_lessons`、`ledger_index`、`ledger_extension` |
| 检索、地图和意见 | `ledger_search`、`ledger_map`、`ledger_opinions` |
| 活动日志和对话回查 | `ledger_log`、`ledger_log_write`、`ledger_recall` |
| 分流、压缩和回合末选择 | `ledger_triage`、`ledger_compact`、`ledger_checkpoint` |
| 原则提案和授权 | `ledger_propose_principle`、`ledger_principles_access` |
| 单次问题记录和交接 | `ledger_note`、`ledger_handoff` |

## 源码自检

自检脚本**只在源码仓库**，不在 npm 包里。整个 `tools/` 目录不发布，这是有意的发布边界。请在包含测试脚本的源码目录运行，不要在已安装的插件目录执行 `npm test`。

```sh
npm test                             # 主自检和当前源码包含的接续测试
npm run test:continuity              # 单独运行接续等测试，缺少可选套件时会提示跳过
npm run test:board                   # 看板后端、编辑冲突、客户端约定与隔离测试
node tools/diagnose-compaction-integration.mjs  # 本地压缩流程诊断
node tools/run-board-validation.mjs  # 看板综合验证并保留输出
node tools/board-project-smoke.mjs /path/to/project  # 只读检查项目看板与搜索耗时
```

公开快照不含项目记忆和内部开发探针。依赖这些材料的检查会显示为跳过，不计入通过项。

## 许可

MIT · [源代码](https://github.com/18477514055/dsh-ledger-memory) · [问题反馈](https://github.com/18477514055/dsh-ledger-memory/issues)
