# DOG · 领域本体生成器

[English](README.md) · **简体中文** · [项目主页](https://www.innotechlab.org/dog/zh/) · [DSH 安装指南](https://github.com/Pabears/domain-ontology-generator/blob/main/plugins/dog-dsh/README.zh-CN.md) · [预构建插件](https://github.com/Pabears/domain-ontology-generator/releases)

同一笔借阅登记两次，第二次应该返回什么？在 DOG 的[图书馆示例](https://github.com/Pabears/domain-ontology-generator/blob/main/examples/library/README.md)里，首次登记把借阅记录从 `pending` 改为 `registered`，返回 `recorded`。重复登记保持原状态，返回 `alreadyRegistered`。团队可以把这两条业务规则写进模型，用验收套件逐条核对。

DOG（Domain Ontology Generator）帮团队维护这样的领域模型。模型用稳定 ID 连接实体、命令、事件和状态转换。每次改动都可以追溯到需求、证据、候选文件和审查记录。团队通过 JSON 交接模型，DOG 在本地 SQLite 中记录工单和回执，发布时生成快照与差异。

DOG 可以作为 Codex 的 MCP 服务或 DeepSeek Harness（DSH）的原生插件运行。DOG 本身无需模型 API 密钥。需要模型协助起草或审查时，由宿主提供模型。

## 快速开始

在 DSH 的 web 配置中，运行以下命令即可安装 [npm 预构建包](https://www.npmjs.com/package/dog-dsh)。每个配置只选一种安装方式。

```sh
dsh plugin --profile web add dog-dsh@0.7.7
```

**先试跑一次变更。** 安装 [Bun 1.4.5](https://bun.com/docs/installation)，然后克隆仓库并运行演示。

```sh
git clone https://github.com/Pabears/domain-ontology-generator.git
cd domain-ontology-generator
bun install --frozen-lockfile
bun run demo
```

[演示](https://github.com/Pabears/domain-ontology-generator/blob/main/scripts/demo.ts)会为借阅模型新增只读命令 `checkLoan`。**第一次提交被拒绝是预期结果。** 该候选错误地声明了对 `loan` 的写入权限。去掉这项写入后，9 项检查全部通过，DOG 发布第 1 版快照。

演示模拟候选作者、独立审查者和批准人的操作，DOG 在真实的临时项目中校验、应用和发布，结束后会清理临时目录。演示无需连接外部模型或提供 API 密钥。

**在宿主中使用。** 使用 DSH 时，建议从[项目主页](https://www.innotechlab.org/dog/zh/)添加[固定版本插件索引](https://www.innotechlab.org/dog/dsh-index.json)。Codex 用户可按[安装和验证](#安装和验证)构建本地插件。安装后，在新会话中调用 `dog_health`，核对 `pluginVersion` 为 `0.7.7`。

**构建并验证两个插件。** 验证 DSH 还需要 Node.js 24.9 或更高版本。安装好依赖后，在仓库根目录运行以下命令。仅构建 Codex 插件时只需 Bun，执行 `bun run build:codex` 即可。

```sh
bun run build
bun run verify:dsh
bun run verify:dsh:chain
```

最后两步会在临时目录加载 DSH 插件，核对 26 个工具并跑完一轮变更。

- [图书馆示例](https://github.com/Pabears/domain-ontology-generator/blob/main/examples/library/README.md) 包含可直接导入的模型、验收套件和关系反向的反例。
- [DOG Skill](https://github.com/Pabears/domain-ontology-generator/blob/main/skills/dog/SKILL.md) 说明从固定证据到发布快照的操作顺序。
- [DSH 安装指南](https://github.com/Pabears/domain-ontology-generator/blob/main/plugins/dog-dsh/README.zh-CN.md) 说明如何配置项目账本。

## 单实体工单

### 按领域层级评审

每个 `context` 都是有稳定 ID 的本体概念。根的 `parent` 为 `null`，子域引用父域 ID。每个实体、动作、事件等概念用 `context` 指向其直接归属域。L0、L1、L2 等级从父链计算。跨域调用、写入和依赖仍由业务关系表达。

`people` 是全局人员概念，以稳定的个人 ID 标识，同名或改名的人仍可区分。Context 可用 `owner` 引用一个 `people.id`，表示该 Context 的**系统交付负责人**。未核实个人责任时省略 `owner`。子 Context 不自动继承父域的负责人。变更人员或负责人须走受控本体提案，提供对应职责范围及来源。评审视图同时显示 owner ID 和姓名，可用 `kind:"people"` 查询人员目录。

在 `dog_open_imported_ontology` 中传 `view:"review"` 查看根域，加 `context:"<域 ID>"` 只展开其直接子域和本层成员。用 `level:1` 可以横向比较一级域。实体详情仍可按稳定 ID 查看。旧平面快照按各上下文均为 L0 读取。

| 环节 | 执行者 | 凭据 |
| --- | --- | --- |
| 导入基线 | DOG `dog_import_ontology` | 项目、源文件摘要、`importSha` 和契约摘要 |
| 冻结工单 | DOG `dog_submit_ontology_patch` | 固定需求、实体范围、基线、后继版本及可选质量套件 |
| 提交候选 | 作者产出，DOG `dog_submit_ontology_candidate` 校验 | 结构化增量、候选及产物摘要、出处、待证项 |
| 登记独立审查 | 独立审查者取证，主 agent 用 `dog_record_ontology_review` 登记 | 与同一候选绑定的审查结果和回执 |
| 裁决 | 授权者用 `dog_decide` 记录 | 候选、审查和批准或返工回执 |
| 应用 | DOG `dog_apply_ontology_patch` | 预期项目头、合并后质量检查及后继导入摘要 |

先用 `dog_import_ontology` 导入项目根内的 Tier 0 v3 JSON。`expectedSha` 用于核对源文件，`baseImportSha` 用于固定前一份快照。用 `dog_open_imported_ontology` 读取固定快照，按实体查看直接关系和关联命令。

模型源文件和紧凑 JSON 各自最多 16 MiB，按 UTF-8 字节计。读取时优先使用摘要、`kind` 分页或 `view:"review"`。单项摘要超过 16 KiB 时可改读固定快照，先按索引核对文件摘要。

`view:"model"` 同时返回模型和派生契约，响应可能远大于源文件。MCP TypeScript SDK 1.32.2 的标准输入输出客户端默认只接收 10 MiB 的单条消息。需要完整返回时，按实际响应大小为 `StdioClientTransport` 设置有限的 `maxBufferSize`。16 MiB 边界测试使用 80 MiB 接收成功，其他模型仍需按内容核算。

每个系统实体独立建单。候选作者与审查者按同一候选和固定资料取证。候选回执和 `dog_review` 返回原提案字节的 `proposalSha256`，可核对 Git 原件。不同实体并行准备，按当前项目头串行应用。

`unknowns` 存放待证事实的稳定 ID、对象或字段、适用范围、原因、需要的证据和已有来源。明确的资料遗漏、互相冲突的结论和缺证分别记入复验。通过 `requiredDirectActionIds` 或 `requiredUnknownIds` 冻结必须保留的 ID，通过 `allowStringEnums:true` 显式选择有限字符串字段。旧基线候选在获得批准后，可按当前项目头进行三方校验和应用。 [Tier 0 v3](https://github.com/Pabears/domain-ontology-generator/blob/main/src/tier0/v3.ts)

已有值对象需要修正时，在实体工单的 `allowedExistingConceptIds` 中明确列出其 ID。DOG 只接受基线里与目标实体有直接关系的 `valueObject`。它可以更新术语和属性，但不会成为修改第三方关系的入口。已有 `command` 的 allowlist 用法保持不变。候选不能临时加关系来扩大值对象范围。

## 团队协作

通过项目 Git 仓库交接候选 JSON、独立审查、质量套件和发布回执。作者提交完整文件，聊天和工单只需引用路径与摘要。审查者在自己的 checkout 核对原始文档版本、源码提交、关系方向和待证项，并把结论绑定到同一候选摘要。负责人按合入顺序复验冲突、审批及质量检查。

更新已有关系时，若其原有阶段、实现状态或出处等扩展字段，候选须用 `metadata:[{"key":"...","value":"..."}]` 明确列出更新后保留的全部扩展字段。DOG 拒绝省略 `metadata` 的更新。空列表可明确清除旧扩展字段。此规则避免把旧 `planned` 状态带到新的源码实现关系。未编辑的历史关系保持原样。已发布快照通过新提案修订。

需要记录工单的架构分工时，可传 `architecture`，其中 `method` 使用 `dog.architecture/v1`，`modules` 结构见[校验规则](https://github.com/Pabears/domain-ontology-generator/blob/main/src/architecture.ts)。候选审查由独立人员或其宿主会话完成，DOG 校验并登记实际审查回执。

同事可以直接阅读 [DOG Skill](https://github.com/Pabears/domain-ontology-generator/blob/main/skills/dog/SKILL.md) 并按它的取证、建模和审查方式贡献候选。安装插件或接入本地 MCP 后，就能运行 DOG 工具和记录本地回执。各 checkout 的 `importSha` 包含项目身份，跨机器交接使用模型的相对路径和字节摘要、稳定实体 ID、来源清单摘要以及 Git 提交。每个 checkout 使用自己的运行账本。

## 本体提案与架构快照

每个项目维护一份架构快照索引，同时最多开放一份本体提案。实体写入只对当前开放提案有效。MCP 操作通过 `changeId` 标识提案。原有的 `dog_start_ontology_change`、`dog_get_ontology_change` 和 `dog_commit_ontology_change` 名称仍然可用。

| 操作 | 编辑状态与交付 |
| --- | --- |
| `dog_open_ontology_proposal` | 冻结需求、资料集和父快照，进入 `open`。如果 `snapshots/index.json` 已存在，首次导入的模型必须匹配索引最后一版。新项目从导入的基线 0 开始。 |
| `dog_get_ontology_proposal` | 返回编辑状态、父架构编号、所选提案和每张工单的进度。查询开放提案时返回 `workingImportSha` 和 `latestSeq`。 |
| `dog_withdraw_ontology_proposal` | 归档尚未开始发布的开放提案，登记为 `withdrawn`，恢复最近提交的基线。首次发布前恢复固定的初始基线 0。 |
| `dog_restart_ontology_proposal` | 在一次事务中撤销旧提案，并基于同一基线开启一份新提案。 |
| `dog_commit_ontology_proposal` | 核对所有工单、独立审查、批准、实际应用顺序及最终质量。发布 `snapshots/N/model.json`、回执和父子差异，更新 `snapshots/index.json`，再登记已冻结状态 `committed`。返回的 `architectureSnapshot` 给出编号、父编号和相对路径。 |

每张实体或 Context 工单必须带上开放提案的 `changeId`。Context 层级工单可冻结 `peopleIds`、`contextIds` 和成员迁移范围，在同一候选中创建人员并设置负责人。第一批工单使用开轮回执中的 `change.baseline.importSha`。可在同一工单内返工修订。已应用的实体需要继续修改时，可以最新工作版本为基线再开一张工单。并行候选按实际工作头串行合并。

撤销前读取开放提案。向 `dog_withdraw_ontology_proposal` 传入 `root`、原 `changeId`、`reason`，以及与读取结果对应的 `expectedWorkingImportSha` 和 `expectedSeq`。无成员事件时序号为 0。撤销后可另行开轮。冻结后的需求和质量套件如需变更，也可通过 `dog_restart_ontology_proposal` 一次撤销并开轮，额外传入不同的 `newChangeId`、新 `requirements` 和可选的新 `sourceSet`。旧提案及其工单仍可查询，旧提案的 `change.withdrawal` 返回归档回执。响应丢失时重放完整请求。新提案须使用新工单 ID，重新冻结输入、提交候选、独立审查并串行应用。最终发布重跑新提案的全部冻结质量套件。

新项目的第一次成功提交将导入的起点登记为 #0，将本次成果登记为 #1。以后每次成功提交只增加一版。提交开始发布后会冻结写入，进程退出或写盘失败时，用相同的 `changeId` 重试即可。项目内的提案账本路径在首次开启时绑定。历史已提交轮次保留原回执。升级前已开放的轮次需重放开轮请求以核对架构基线。

可用 `dog_diff_ontology` 按两个导入摘要复算同项目任意版本的结构差异，查看分页结果。

`dog.ontology-source-set/v1` 固定证据索引和 Git 来源。代码项保存仓库 URL、完整提交、文件路径与证据 ID。已核对源码字节时同时登记 Git blob 对象 ID 与 SHA-256。DOG 保存清单和证据索引的原始字节，把两版来源摘要写入变更 diff。源码核对和部署取证由项目审查者完成。 [来源清单校验](https://github.com/Pabears/domain-ontology-generator/blob/main/src/ontology-source-set.ts)

## 项目数据存放

工具仓库存放 DOG 源码、文档和合成测试数据。工单、候选、评审、快照和发布回执保存在对应项目目录。导入、工单注册和账本写入会拒绝工具仓库内的路径，包含其 Git worktree 和指向仓库的符号链接。

使用项目独立账本时，将 `DDD_ORDER_DB` 和 `DOG_MCP_DB` 指向项目内两个独立的 SQLite 文件。项目根应放在 DOG 仓库之外。团队分享模型之前，先核对来源、责任人和审查原文。请勿将实际项目资料、日志、令牌或账本提交到工具仓库。

新快照使用 `dog.ontology-architecture-snapshots/v1`。若已有项目使用自定义 v1 标识，可在对应项目的宿主进程中设置 `DOG_LEGACY_SNAPSHOT_SCHEMA` 为旧索引的完整 `schema`，或设置 `DOG_LEGACY_ARCHITECTURE_METHOD` 为旧工单的完整 `architecture.method`。配置只额外接受精确匹配的旧值，保留已有快照和工单标识。不要把项目专用值写入插件包。

## 本体质量

项目用 `dog.ontology-quality/v1` JSON 维护能力问题。每个问题包含稳定 ID、问题、资料定位和可判定的检查。检查支持概念类型、Context 父子与负责人、成员归属、关系的方向和证据类别、禁止关系、命令输入输出和写集、事件载荷及状态机规则的静态转换。命令与事件字段支持按需核对或精确匹配。 [套件结构与验证](https://github.com/Pabears/domain-ontology-generator/blob/main/src/ontology-quality.ts)

`dog_check_ontology_quality` 接收项目根、`importSha` 和套件的 `{path,sha256}`。回执保留本体、契约和套件摘要以及每个问题的结果。对重要断言准备能通过结构校验的反例，例如颠倒关系、抬高证据等级或改变字段类型，确认检查能够发现业务表达错误。

工单传入 `qualitySuite:{path,sha256}` 时，DOG 将验收内容冻结进输入。候选提交和基于当前头合并后的结果都必须通过该套件。返工继续使用同一套件摘要。源码原义、证据充分性及生产状态由独立审查确认，业务待证保留在各修订的证据中。

## 安装和验证

### Codex 本地插件

在 DOG 源码仓库运行以下命令。已安装插件更新后，以宿主实际发现的工具及能力为准。

```sh
bun install --frozen-lockfile
bun run build:codex
codex plugin marketplace add "$PWD"
codex plugin add dog@dog-local
```

### DeepSeek Harness

推荐在 DSH 的「插件」页启用「自定义插件索引」，打开「发现」，添加 [Innotech Lab 插件索引](https://www.innotechlab.org/dog/dsh-index.json)。选择 DOG，核对来源和版本后安装。也可用下面的命令在 `web` profile 中安装指定版本。

```sh
dsh plugin --profile web add github:Pabears/domain-ontology-generator#v0.7.7
```

DSH 使用同一套源码构建原生插件。`bun run build:dsh` 生成 `plugins/dog-dsh/index.js`，在 DSH 的 **Plugins** 页选择 **Add plugin** 安装该目录。已启用 `plugin_manager` 的会话也可直接安装。DSH 运行时不需要 Bun，工具以原生 `dog_*` 名称注册，并随包提供 `dog` Skill。

```sh
bun run build:dsh
# 然后在 DSH Plugins 页添加 <DOG 仓库>/plugins/dog-dsh
```

`bun run build:plugin` 是 `build:codex` 的兼容别名，`bun run build` 同时构建两个目标。DSH 插件是 profile 级、单实例的。在 profile 的 `cordis.patch.yml` 中按行 id `dog` 选择项目账本：

```yaml
- id: dog
  config:
    projectRoot: /path/to/project
    # 或显式指定
    # orderDb: /path/to/project/.ddd_codegen/runtime/orders.sqlite
    # mcpDb: /path/to/project/.ddd_codegen/runtime/mcp.sqlite
```

也可以设置 `DOG_PROJECT_ROOT`、`DDD_ORDER_DB`、`DOG_MCP_DB`。多个项目需要切换配置或使用独立 profile。DSH 不支持 MCP 资源订阅，工单通知使用 `dog_status`、`dog_review` 和 `dog_query` 轮询。

插件从 `src/mcp-entry.ts` 构建 Codex 的 stdio 入口，从 `src/dsh/index.ts` 构建 DSH 的 Host 入口。用 `dog_health` 核对版本和运行方式，可用工具以宿主实际发现的列表为准。按项目、工单和修订用 `dog_status`、`dog_review` 及 `dog_query` 读取绑定证据。支持 MCP 资源订阅的宿主可订阅工单回执的 `notificationUri`。收到并处理事件后，用 `dog_ack` 确认。同一通知 ID 的重放按同一事件处理。当前聊天送达以宿主的实际投递记录为准。

### 为 Codex 配置项目账本

在 Codex 中开启提案前，请选择项目内的账本。可以把构建好的 DOG 注册为带项目账本的 MCP 服务。在项目根目录执行，`dog_root` 指向构建过插件的 DOG 工具目录。启动新的 Codex 会话后，调用该服务的 `dog_health`。若同时安装了本地插件，确认提案与后续工单都使用同一个项目服务。

```sh
project_root="$(pwd -P)"
dog_root="/path/to/domain-ontology-generator"
codex mcp add dog-project \
  --env "DDD_ORDER_DB=$project_root/.ddd_codegen/runtime/orders.sqlite" \
  --env "DOG_MCP_DB=$project_root/.ddd_codegen/runtime/mcp.sqlite" \
  -- sh "$dog_root/plugins/dog/start-mcp.sh" "$dog_root/plugins/dog/dist/src/mcp.js"
```

### 开发验证

切回 DOG 源码仓库根目录运行以下命令。

```sh
bun run typecheck
bun test --timeout 65000
bun run build:dsh
bun run verify:dsh
bun run verify:dsh:chain
```

离线验证使用临时项目、受控 Test MCP 客户端和独立账本。验证应覆盖完整冻结、候选、独立审查、裁决和应用链，核查重复提交、过期绑定及冲突拒绝，并确认构建产物从纯 stdio 入口启动。`verify:dsh` 直接加载 DSH 构建产物，注册 26 个工具、调用 `dog_health` 并读取随包 Skill。`verify:dsh:chain` 在临时项目账本上跑通候选、独立审查、裁决、应用、快照发布和重放。运行不需要 Bun。已冻结的历史修订继续引用当时的构建、评估快照和原始证据。

## 贡献与许可

提交改动前，请用合成数据补充可复现的测试，并运行上面的类型检查和验证。集成测试需要在本机回环地址启动临时服务和监听临时目录。

DOG 源码使用 [MIT 许可证](LICENSE)。两种插件构建时都会附带 `LICENSE` 和 `THIRD_PARTY_NOTICES.txt`，后者列出随包依赖及各自的许可条款。分发构建产物时请保留这些文件。
