# DOG for DeepSeek Harness

**English** · [简体中文](README.zh-CN.md) · [Website](https://www.innotechlab.org/dog/) · [Source](https://github.com/Pabears/domain-ontology-generator)

DOG gives DeepSeek Harness (DSH) 26 local `dog_*` tools and the `dog` skill. You can import a domain model, check business rules, review a proposed change and publish the next snapshot. DOG runs inside DSH using Node.js 24.9 or later. The prebuilt plugin needs no Bun installation or separate model API key.

## Install 0.7.7

Install the [prebuilt npm package](https://www.npmjs.com/package/dog-dsh) into the DSH web profile with one command. Choose just one installation method per profile.

```sh
dsh plugin --profile web add dog-dsh@0.7.7
```

**Plugin index.** Follow the [project website](https://www.innotechlab.org/dog/) to add the DOG index. In DSH, enable **Plugins → Custom plugin indexes**, open **Discover → Add index source** and paste this URL.

```text
https://www.innotechlab.org/dog/dsh-index.json
```

Choose DOG, confirm the version and source, then install.

**GitHub.** To install this release directly in the `web` profile, run

```sh
dsh plugin --profile web add github:Pabears/domain-ontology-generator#v0.7.7
```

**Local package.** Download `dog-dsh-0.7.7.tgz` from [GitHub Releases](https://github.com/Pabears/domain-ontology-generator/releases) and unpack it in a directory you intend to keep. In **Plugins → Add plugin**, select the extracted `package` directory containing `package.json` and `cordis.patch.yml`.

## Choose the project

Use one DOG instance per DSH profile. Set an absolute path to the directory containing your model and its evidence, outside the DOG source checkout. In the **profile's** `cordis.patch.yml`, configure the row with ID `dog`.

```yaml
- id: dog
  config:
    projectRoot: /path/to/project
```

The plugin creates two SQLite databases under `<projectRoot>/.ddd_codegen/runtime/`. Work orders go into `orders.sqlite` and MCP receipts into `mcp.sqlite`. The proposal ledger must stay inside the project. To work on another project, change the configuration or use a separate profile.

| Setting | Environment variable | Purpose |
| --- | --- | --- |
| `projectRoot` | `DOG_PROJECT_ROOT` | Base directory for default paths |
| `orderDb` | `DDD_ORDER_DB` | Explicit path to the proposal ledger |
| `mcpDb` | `DOG_MCP_DB` | Explicit path to the receipt store |

For each row, the profile setting takes precedence over the environment variable. Explicit database paths take precedence over paths derived from `projectRoot`. By default the receipt store sits beside the ledger.

## Check the installation

Restart DSH or reload the plugin. In a new session, ask DSH to call `dog_health` with `{}`. For this release the result should be

```json
{"pluginVersion":"0.7.7","ontologyOnly":true,"modelExecution":"external"}
```

Try the [library example](https://github.com/Pabears/domain-ontology-generator/tree/main/examples/library). Copy its `model.v3.json`, `quality.json` and `README.md` to an empty project. Ask DSH to import the model, inspect `loan-record` and run the quality suite against that import. Expect seven checks to pass, including the rule that a second registration returns `alreadyRegistered`.

- Use `dog_status`, `dog_review` and `dog_query` to poll work orders. DSH has no MCP resource subscriptions. DOG keeps `notificationUri` in the receipt.
- DSH omits some pattern, length and numeric constraints from the tool schemas shown to the model. DOG checks the full schema when the tool runs.

## Build from source

Run these commands from the root of the [source repository](https://github.com/Pabears/domain-ontology-generator) with Bun 1.4.5 and Node.js 24.9 or later.

```sh
bun install --frozen-lockfile
bun run build:dsh
bun run typecheck
bun run verify:dsh
bun run verify:dsh:chain
```

Select `plugins/dog-dsh` in **Plugins → Add plugin**. If you rebuild, reload the plugin. If you move a linked checkout, reinstall it from the new location. The verification scripts run the built plugin with a test host and a temporary ledger.

DOG uses the [MIT License](https://github.com/Pabears/domain-ontology-generator/blob/main/LICENSE). Keep `LICENSE` and `THIRD_PARTY_NOTICES.txt` with any plugin bundle you redistribute.
