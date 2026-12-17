# 图书馆借阅示例

[合成模型](model.v3.json) 用 Tier 0 v3 描述一条借阅记录。[验收套件](quality.json) 检查以下两条规则。[旧版词汇表](model.v1.ts) 保留作对照。

- **R1** 借阅记录提供 `borrow` 命令，接收馆藏副本编号 `copyId` 和读者编号 `memberId`，仅写入 `loan` 聚合，返回 `outcome`。事件 `borrowed` 包含这两个编号。所有字段均为字符串。
- **R2** 首次登记从 `pending` 进入 `registered`，结果为 `recorded`。再次登记保持 `registered`，结果为 `alreadyRegistered`。状态机标记为 `proposed`，仅供静态检查。

## 试跑

从 DOG 仓库根目录复制样例到独立临时项目，打印项目根和两个文件的 SHA-256。

```sh
project=$(mktemp -d)
cp examples/library/model.v3.json examples/library/quality.json examples/library/README.md "$project/"
(cd "$project" && pwd -P && shasum -a 256 model.v3.json quality.json)
```

在已连接 DOG 的 MCP 客户端依次调用以下工具。用上一步的目录和文件摘要替换尖括号占位符，后两步的 `importSha` 取自第一步导入回执。

| 工具 | 参数 |
| --- | --- |
| `dog_import_ontology` | `{"root":"<项目根>","modelPath":"model.v3.json","expectedSha":"<模型摘要>"}` |
| `dog_open_imported_ontology` | `{"root":"<项目根>","importSha":"<导入摘要>","entity":"loan-record"}` |
| `dog_check_ontology_quality` | `{"root":"<项目根>","importSha":"<导入摘要>","suite":{"path":"quality.json","sha256":"<套件摘要>"}}` |

预期看到 2 条直接关系、1 个命令、1 个状态机。质量结果为 `passed`，3 个问题共 7 项检查通过。

试着在临时项目中交换 `offersBorrow` 的 `from` 与 `to`，重新计算模型摘要并导入。用新的 `importSha` 和原验收套件复查，`borrowContract` 应报告 `wrongDirectionOrEndpoint`。
