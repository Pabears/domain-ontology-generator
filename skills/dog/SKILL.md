---
name: dog
description: 生成和维护领域本体。用 DOG 导入、查询和验证固定快照，消费 Codex 提交的 JSON 本体增量，保留独立审查和串行应用回执。
---

# DOG · Domain Ontology Generator

DOG 的产物是领域本体、由本体派生的声明式契约和回执。Codex 主 agent 调度单实体建模，子 agent 根据原始证据拟定增量并独立审查。DOG 执行固定的范围、类型、质量及合并检查。

先读取项目的适用 `AGENTS.md`，用项目绝对根、稳定实体 ID、固定源文档版本或代码提交取证。读取代码用于核对领域事实。候选内容限本体结构和对应的验收记录。宿主已注册 DOG 时，先用 `dog_health` 核对版本，按宿主提供的 MCP 工具列表选择操作。只使用 Skill 时，可依据固定资料和本体文件准备候选或做独立审查，并通过项目 Git 交付。

团队通过 Git 共享同一基线的模型、证据索引、候选和审查记录。交接时记录相对路径、原始字节摘要和固定 Git 提交。完整候选写到文件，回执引用文件与摘要。各 checkout 重新导入固定基线并使用自己的项目内运行账本。独立作者与审查者可并行工作，交由负责发布的会话串行应用。

## 项目目录与资料

主 agent 负责收集和核对来源、维护来源索引，并为建模与审查选定固定资料。已有项目沿用本项目的目录约定。新项目可从以下布局开始。

- `README.md` 说明本体范围、目录约定和阅读入口。
- `source/` 存放来源索引及需要随项目保存的资料。索引使用稳定的来源 ID，记录原始链接和定位信息。文档记录可取得的版本或修订号及相关章节，代码记录仓库、完整 Git 提交和文件路径。
- `notes/` 按问题记录讨论、用户故事、推断和反例，并引用来源 ID。自拟案例标明为讨论案例。

目录层级用于归档和导航。领域的父子关系与成员归属由模型中的 `context.parent` 和 `context` 表达。快照索引记录本体版本沿革。

正式本体提案需要绑定来源时，主 agent 将选定资料整理成证据索引与来源清单，按下文约定提交给 DOG。DOG 校验已登记的输入、本体关系与质量断言，并维护版本、快照和回执。

## 读取与验证

- `dog_import_ontology({root,modelPath,expectedSha?,baseImportSha?})` 导入项目根内的 Tier 0 v3 JSON。保存 `importSha`、源文件摘要和契约摘要。
- `dog_open_imported_ontology({root,importSha,entity?,kind?,limit?,offset?})` 定向读取快照。按实体检查直接关系和关联动作。确需完整模型或派生契约时使用 `view:"model"`。
- 模型源文件和紧凑 JSON 各自最多 16 MiB。优先分页。单项摘要超过 16 KiB 时，可按索引核验并读取已发布的快照。完整返回包含派生契约，可能超过客户端的单条消息上限，先核对接收容量。
- `dog_check_ontology_quality({root,importSha,suite:{path,sha256}})` 从项目根内读取固定摘要的 `dog.ontology-quality/v1` JSON。按能力问题返回结构化断言结果，覆盖稳定实体、关系方向、证据类别、命令输入输出及写集、事件字段和状态机规则。`kind:"machine"` 可精确断言归属、现役／试验状态、完整状态与字段及全部规则，防止多出一条未审迁移。套件由项目维护，记录来源和必需或禁止的合同。失败返回能力问题与证据差异，便于定位返工。
- 静态检查能复核本体声明。出处的真实含义、生产生效和未知事实由独立审查取证。遇到证据不足时保留 `unknowns`，记录稳定 ID、对象、适用范围、原因、已有出处和缺失证据。
- Context 的 `owner` 引用一个 `people` 概念的稳定个人 ID，表示系统交付负责人。人员目录与 Context 归属通过受控层级工单更新；缺少同一责任范围的个人证据时省略 `owner`，不从父 Context 自动推定。

## 全局本体提案

- 项目独立账本通过 `DDD_ORDER_DB` 指向项目目录内的文件。首次以 `dog_open_ontology_proposal` 冻结 `requirements`、`changeId` 和已导入的 `baseImportSha`，登记版本 0。若项目已有架构索引，基线必须匹配其最新模型。每个项目只使用一个提案账本，同一时间只开放一份提案。
- 首次开轮可用 `baseSourceSet` 为版本 0 绑定资料。每轮可用 `sourceSet` 固定该轮资料，省略时沿用基线资料。两者都接收项目根相对路径与原始字节 SHA-256（`{path,sha256}`）。`dog.ontology-source-set/v1` 清单包含 `evidence`（同样的项目内引用）和 `code`（仓库 URL、完整 Git `commit`、文件路径和关联证据 ID）。已核对源码原件时，文件条目同时记录 `blobOid` 和原始字节 `sha256`。同一仓库可绑定多个提交。新的来源集只能增补 ID；原有 ID 的内容及代码绑定不可重新定义，更正资料须另起 ID。源码取证版本和实际部署版本各有各的出处。
- 给该轮所有 `dog_submit_ontology_patch` 工单传同一个 `changeId`，以本轮基线或当前工作头准备候选。已应用的实体可用新工单继续迭代。按现有流程独立审查、批准和应用。每次应用指定当前工作头摘要，单张工单的中间模型版本保持唯一。
- `dog_get_ontology_proposal` 查看已提交快照、冻结资料和工单状态。全部子工单完成后执行 `dog_commit_ontology_proposal`。DOG 按序核验应用回执，将下一版架构模型、回执和差异发布到项目的 `snapshots/`；本轮待证项另存为 `snapshots/N/unknowns.json`，索引给出文件摘要和数量，记录所属工单与候选摘要。旧轮次的待证项仍在对应历史快照，本轮侧档不是自动生成的“当前全部未决清单”。只有成功更新索引后才登记 `committed`。提交中断时重放同一请求。项目的 `.ddd_codegen/ontology/changes/` 保存清单和证据索引的原始字节、变更 diff 与摘要。DOG 校验这些字节和 Git 引用格式，具体代码与线上部署由审查者核实。同一提交可重放。
- 经授权可撤销尚未开始发布的提案。用 `dog_get_ontology_proposal` 读取开放提案，向 `dog_withdraw_ontology_proposal` 传 `root`、原 `changeId`、`reason`，以及回执的 `workingImportSha` 和 `latestSeq`，分别填入 `expectedWorkingImportSha` 与 `expectedSeq`。无成员事件时使用序号 0。撤销后状态为 `withdrawn`，恢复最近提交的基线，首次发布前恢复固定初始基线。旧需求、套件、候选、审查和应用回执仍可追溯。发布已经开始时重放提交请求。
- 冻结契约或质量套件需要变更时开新提案。可用 `dog_restart_ontology_proposal` 原子撤销并开轮，在撤销参数之外传不同的 `newChangeId`、新 `requirements` 和可选的新 `sourceSet`。新提案使用新工单 ID，独立审查新的精确候选，提交时重跑该提案全部冻结套件。响应丢失时重放原撤销或重启请求。

- `dog_diff_ontology` 根据同一项目内两个 `importSha` 比较实体、关系和状态机。按稳定 ID 计算增删改，并分页返回变动。

## 单实体变更

架构评审从 `dog_open_imported_ontology({root,importSha,view:"review"})` 开始。选定域后传 `context`，翻页读取直接子域和直接成员。横向比较时传 `level`。对同一固定摘要逐域展开，业务关系和状态机仍按其稳定 ID 核对。

结构调整在开放的本体提案内建单。在 `ontologyPatch.contextHierarchy` 冻结允许创建或调整父级的 `contextIds` 和允许调整归属的 `assignmentIds`。候选的 `hierarchy.contexts` 列出每个域的 `id,parent`（新增域还需 `term`），`hierarchy.assignments` 列出每个成员的 `id,context`。首次从平面模型迁移时为所有原有域显式指定父级。用 `contextParent` 和 `contextMember` 断言保护已评审的边界。

1. 在开放提案中带上相同的 `changeId`，用 `dog_submit_ontology_patch` 冻结原始需求、`ontologyPatch` 的基线、目标实体和新版本。需要从需求追溯验收时提供逐字原文的 `acceptanceChecklist`。项目有质量套件时，通过 `qualitySuite:{path,sha256}` 冻结。返工沿用该套件摘要，验收标准有实质变化时记录原因并重启提案。
2. Codex 作者在隔离工作区产出以 `concepts`、`relationships`、可选 `machines`、`unknowns` 和必要的 `acceptance` 构成的提案。机器一次提交完整状态、字段和规则表；每条规则有非空 `sourceRefs`，机器 `status` 为 `active`、`experimental`、`proposed` 或 `historical`。现役机器的每条规则至少引用一条与固定 Git 提交、blob OID 和字节摘要配对的代码来源；试验／提案机器可引用研究资料，但不能通过 DOG `decide` 执行。`unknowns` 可指向既有或带目标 aggregate 的待建机器／迁移，引用的来源 ID 必须在本轮冻结资料中。不同实体并行准备。验收记录保留可观察的结果与可推翻错误结论的原始反例。
3. 用 `dog_submit_ontology_candidate` 传登记项目根内的 JSON 路径与原始字节 SHA-256，绑定原 `inputSha` 和当前序号。DOG 校验变更范围、稳定 ID、契约和冻结的质量断言。保存 `proposalSha256`、候选摘要和原始工单回执。
4. 将精确候选的摘要、冻结需求和固定资料交给独立审查者。在 `dog_record_ontology_review` 登记实际核对结果。来源不足使用 `needs_evidence`，发现错误使用 `requires_rework`，确认后使用 `ready_for_human_review`。
5. 按用户委托通过 `dog_decide` 记录批准或返工。用 `dog_apply_ontology_patch` 串行应用，绑定预期项目头、候选摘要、批准序号、幂等键和冻结版本。DOG 对最新合并结果重跑冻结的质量断言，成功后保存后继导入摘要。应用前保留原参数，以便通过 `dog_recover_ontology_apply` 恢复回执。

新增系统时用 `createEntity` 冻结语境与术语。已有概念的允许变更、必需直接动作和必需待证项由 `ontologyPatch` 约束。使用有限字符串时按当前工具 Schema 设置 `allowStringEnums:true`。

要更正已有 `valueObject`，在目标实体工单的 `allowedExistingConceptIds` 逐项列出其稳定 ID。DOG 仅允许基线关系中与该实体直接相连的值对象更新；反向关系同样可作依据。值对象只取得概念更新权，不会扩大可编辑关系的端点范围；它连向其他实体的关系仍须另建工单。原有命令 allowlist 保持兼容，其他概念类型不能借此字段进入工单。

已有关系若带 `snapshotPhase`、`implementationStatus`、`implementationSourceRefs` 等扩展字段，候选更新这条关系时必须提供 `metadata` 列表，明确更新后的**全部**扩展字段。未列出的旧扩展字段会移除；`metadata:[]` 表示全部清除。`id/from/to/verb/evidenceClass` 仍写在关系顶层，不得再写进 `metadata`。例如：

```json
{"id":"checkoutUpdatesCatalog","from":"checkout","to":"catalog","verb":"借出图书后更新馆藏可借数量","evidenceClass":"repositoryImplementation","metadata":[{"key":"snapshotPhase","value":"phaseOneImplementation"},{"key":"implementationStatus","value":"implementedInFixedRepository"},{"key":"implementationSourceRefs","value":"fixedCheckoutCode"}]}
```

已有关系带扩展字段却省略 `metadata` 时，DOG 拒绝该候选，避免旧计划状态跟随新的实现结论。新形式的 `evidenceClass:null` 表示清除证据类别；旧五字段形式的 `null` 仍保持既有类别。未触及的历史关系不受影响；要更正已发布快照，仍应打开新的本体提案。

## 宿主安装

Codex 使用 `codex plugin add dog@dog-local`；DSH 在 web 配置中可运行 `dsh plugin --profile web add dog-dsh` 安装预构建包，或从 **Plugins** 页选择已构建的 `plugins/dog-dsh`。两者暴露同一组 `dog_*` 工具和本 Skill。DSH 按 profile 选择项目账本（插件 config 的 `projectRoot`、`orderDb`、`mcpDb`，或 `DOG_PROJECT_ROOT`、`DDD_ORDER_DB`、`DOG_MCP_DB`），每个 profile 只使用一个 DOG 实例。

## 回执与历史

`dog_status`、`dog_review`、`dog_query` 和 `dog_attach_revision` 按本体工单及修订读取。宿主支持 MCP 资源订阅时，使用回执的 `notificationUri`，处理后按原通知 ID `dog_ack`。历史 Tier 0 模型可通过 `dog_open_ontology` 只读核对。
