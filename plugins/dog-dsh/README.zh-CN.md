# DOG · DeepSeek Harness 原生插件

[English](README.md) · **简体中文** · [项目主页](https://www.innotechlab.org/dog/zh/) · [源码](https://github.com/Pabears/domain-ontology-generator)

DOG 为 DeepSeek Harness（DSH）提供 26 个本地 `dog_*` 工具和 `dog` 技能。你可以导入领域模型、验证业务规则、审查变更并发布下一版快照。插件在 DSH 宿主进程内运行，使用 Node.js 24.9 或更高版本。使用预构建插件无需安装 Bun，也无需为 DOG 另配模型 API 密钥。

## 安装 0.7.7

在 DSH 的 web 配置中，运行以下命令即可安装 [npm 预构建包](https://www.npmjs.com/package/dog-dsh)。每个配置只选一种安装方式。

```sh
dsh plugin --profile web add dog-dsh@0.7.7
```

**推荐从[项目主页](https://www.innotechlab.org/dog/zh/)添加固定版本插件索引。** 在 DSH「插件」页启用「自定义插件索引」，打开「发现 → 添加索引源」，粘贴下面的网址。

```text
https://www.innotechlab.org/dog/dsh-index.json
```

选择 DOG，核对来源与版本后安装。

**从 GitHub 安装。** 要在 `web` profile 中安装当前版本，请运行以下命令。

```sh
dsh plugin --profile web add github:Pabears/domain-ontology-generator#v0.7.7
```

**使用本地包。** 从 [GitHub Releases](https://github.com/Pabears/domain-ontology-generator/releases) 下载 `dog-dsh-0.7.7.tgz`，解压到固定目录。在 **Plugins → Add plugin** 中选择解压出的 `package` 文件夹，其中应有 `package.json` 和 `cordis.patch.yml`。

## 选择项目

每个 DSH profile 使用一个 DOG 实例。选择存放模型和证据的项目目录，使用绝对路径，放在 DOG 源码仓库之外。请在 **profile 的 `cordis.patch.yml`** 中配置 ID 为 `dog` 的行。

```yaml
- id: dog
  config:
    projectRoot: /path/to/project
```

默认情况下，DOG 在 `<projectRoot>/.ddd_codegen/runtime/` 下创建两个 SQLite 文件。工单写入 `orders.sqlite`，MCP 回执写入 `mcp.sqlite`。提案账本必须在当前项目根目录内，同一项目同一时间最多开放一个提案。处理另一个项目时，请切换配置或使用独立的 profile。

| 配置项 | 环境变量 | 用途 |
| --- | --- | --- |
| `projectRoot` | `DOG_PROJECT_ROOT` | 生成默认数据库路径的项目根目录 |
| `orderDb` | `DDD_ORDER_DB` | 指定提案账本文件 |
| `mcpDb` | `DOG_MCP_DB` | 指定回执数据库文件 |

同一项优先使用 profile 配置，其次读取环境变量。显式指定的数据库路径优先于根据 `projectRoot` 生成的默认路径。未指定回执文件时，它与账本存放在同一目录。

## 检查安装结果

重启 DSH 或重新加载插件。在新会话中让 DSH 用空参数 `{}` 调用 `dog_health`。当前版本的预期结果如下。

```json
{"pluginVersion":"0.7.7","ontologyOnly":true,"modelExecution":"external"}
```

可以试跑[图书馆借阅示例](https://github.com/Pabears/domain-ontology-generator/tree/main/examples/library)。将 `model.v3.json`、`quality.json` 和 `README.md` 复制到独立的空项目。让 DSH 导入模型、查看 `loan-record`，再用同一份导入摘要运行质量套件。预期 7 项检查全部通过，其中包括重复登记返回 `alreadyRegistered` 的规则。

- DSH 不提供 MCP 资源订阅。用 `dog_status`、`dog_review` 和 `dog_query` 轮询工单，`notificationUri` 只作回执记录。
- DSH 展示给模型的工具参数不包含部分正则表达式、长度和数值边界。DOG 执行工具时仍会按完整的 Zod 规则校验输入。

## 从源码构建

准备 Bun 1.4.5 和 Node.js 24.9 或更高版本，在 [DOG 源码仓库](https://github.com/Pabears/domain-ontology-generator)的根目录运行以下命令。

```sh
bun install --frozen-lockfile
bun run build:dsh
bun run typecheck
bun run verify:dsh
bun run verify:dsh:chain
```

在 **Plugins → Add plugin** 中选择 `plugins/dog-dsh` 目录。已启用 `plugin_manager` 的会话也可调用 `install_bundle`。本地安装会链接到检出目录。重新构建后请重载插件，移动检出目录后请从新位置重新安装。验证脚本使用测试宿主和临时账本运行构建产物。

DOG 采用 [MIT 许可证](https://github.com/Pabears/domain-ontology-generator/blob/main/LICENSE)。分发插件时请保留 `LICENSE` 和 `THIRD_PARTY_NOTICES.txt`。
