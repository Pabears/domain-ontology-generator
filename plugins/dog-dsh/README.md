# DOG · DSH 原生插件

DOG 是 Domain Ontology Generator：用固定资料、稳定实体 ID 和本体基线生成可追溯的领域本体、契约、质量报告和回执。本包是它在 DeepSeek Harness（DSH）中的原生发布形态。

## 能力

- 在 Host 进程内启动 DOG 运行时，把 26 个工具以原生 `dog_*` 名称注册到 `ctx.tools`，模型可直接调用。
- 随包注册 `dog` Skill，说明导入、提案、单实体工单、质量检查、独立审查、应用与快照发布的完整流程。
- 与 Codex 发布形态共用同一套源码：Codex 走 stdio MCP，DSH 走进程内 MCP + 原生工具注册。不启动 Bun 子进程，也不依赖 MCP 客户端的 `mcp__dog__` 前缀。

## 安装

在 DSH 的插件页启用「自定义插件索引」，打开「发现」并添加 [Innotech Lab 插件索引](https://www.innotechlab.org/dog/dsh-index.json)。选择 DOG，核对来源和版本后安装。也可从 [GitHub Releases](https://github.com/Pabears/domain-ontology-generator/releases) 下载预构建的 `dog-dsh-0.7.6.tgz`，将它解压到固定目录，从 **Plugins → Add plugin** 选择包含 `package.json` 的 `package` 文件夹。使用预构建包无需安装 Bun。

打开新会话运行 `dog_health`，核对插件版本。首次使用本体功能前，请按下文设置独立的项目账本。

## 从源码构建

在 DOG 仓库构建 DSH 插件：

```sh
bun install --frozen-lockfile
bun run build:dsh
```

然后在 DSH 的 **Plugins** 页选择 **Add plugin**，安装本目录（`dog/plugins/dog-dsh`）的绝对路径；已启用 `plugin_manager` 的会话也可以直接调用 `install_bundle`。安装后在新会话中调用 `dog_health` 核对版本。本地安装链接的是检出目录；修改代码或重新构建后，禁用再启用该 bundle（或重启 DSH）以加载新的 `index.js`。

## 项目账本

DOG 的提案、候选、审查和应用回执都绑定项目内账本。每个 profile 只使用一个 DOG 实例；同一时间只开放一份提案。用以下任一方式选择账本：

- 插件 config 的 `projectRoot`：默认使用 `<projectRoot>/.ddd_codegen/runtime/orders.sqlite` 与同目录下的 `mcp.sqlite`；项目可在 `orderDb`、`mcpDb` 中覆盖。
- 环境变量 `DDD_ORDER_DB`、`DOG_MCP_DB`；`DOG_PROJECT_ROOT` 可作为 `projectRoot` 的环境变量形式。

本 bundle 的 `cordis.patch.yml` 以空 config 安装，不提供设置表单；在 profile 的 `cordis.patch.yml` 中按行 id 覆盖：

```yaml
- id: dog
  config:
    projectRoot: /path/to/project
    # 或显式指定
    # orderDb: /path/to/project/.ddd_codegen/runtime/orders.sqlite
    # mcpDb: /path/to/project/.ddd_codegen/runtime/mcp.sqlite
```

账本必须位于对应项目根内，否则提案工具会拒绝写入。多项目请切换 config，或为另一个项目准备独立的 DSH profile。

## 限制

- DSH 的 MCP 资源订阅不可用；工单通知使用 `dog_status`、`dog_review` 和 `dog_query` 轮询，`notificationUri` 仅作回执记录。
- 工具参数中的 `pattern`、长度和数值边界不会出现在 DSH 模型 schema 中；首次构建仍在进程内按原始 Zod schema 校验，因此非法参数仍会失败。
- 若从本地源码链接安装，移动 DOG checkout 后需要重新运行 `bun run build:dsh` 并重新安装。

## 验证

```sh
bun run typecheck
bun run verify:dsh
```

`verify:dsh` 使用 Node 24 直接加载构建产物，注册 26 个工具并调用 `dog_health`。DSH 自身要求 Node >= 24.9，与 `node:sqlite` 的运行要求一致。
