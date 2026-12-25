# DOG · Domain Ontology Generator

**English** · [简体中文](README.zh-CN.md) · [Project website](https://www.innotechlab.org/dog/) · [DSH plugin](https://github.com/Pabears/domain-ontology-generator/blob/main/plugins/dog-dsh/README.md) · [Releases](https://github.com/Pabears/domain-ontology-generator/releases)

What should happen if a librarian registers the same loan twice? In the [library model](https://github.com/Pabears/domain-ontology-generator/blob/main/examples/library/model.v3.json), the first request changes the loan from `pending` to `registered` and returns `recorded`. The second keeps the same state and returns `alreadyRegistered`. The [quality suite](https://github.com/Pabears/domain-ontology-generator/blob/main/examples/library/quality.json) checks both cases.

DOG helps a team agree on rules like these and track how they change. In DOG, a **domain ontology** is a JSON model that gives each entity, command, event and relationship a stable ID. DOG checks changes against the model and its evidence, records who reviewed and approved each change, and publishes versioned snapshots with diffs.

DOG runs locally as a Codex MCP server or a DeepSeek Harness (DSH) plugin. It stores work orders and receipts in SQLite. DOG itself needs no model API key. Your host can use its own model to help draft or review changes.

## Try a change locally

Install [Bun 1.4.5](https://bun.com/docs/installation), then clone DOG and run the demo.

```sh
git clone https://github.com/Pabears/domain-ontology-generator.git
cd domain-ontology-generator
bun install --frozen-lockfile
bun run demo
```

The [demo](https://github.com/Pabears/domain-ontology-generator/blob/main/scripts/demo.ts) adds a read-only `checkLoan` command to the library model. **The first rejection is expected.** The proposed command declares that it can write to `loan`. Once the author removes that write, all nine checks pass and DOG publishes snapshot #1.

The demo simulates the author, independent reviewer and approver. DOG runs the checks and saves the snapshots in a real temporary project, then removes it. The demo needs no external model or API key.

## Connect a host

### DeepSeek Harness

Install the [prebuilt npm package](https://www.npmjs.com/package/dog-dsh) into the DSH web profile with one command. Choose just one installation method per profile.

```sh
dsh plugin --profile web add dog-dsh@0.7.7
```

DSH uses Node.js 24.9 or later. For a graphical installation, visit the [project website](https://www.innotechlab.org/dog/). In DSH, turn on **Plugins → Custom plugin indexes**, then use **Discover → Add index source** to add the [DOG index](https://www.innotechlab.org/dog/dsh-index.json). Select DOG and check the version and source before installing.

To install the pinned version from GitHub in the `web` profile, run

```sh
dsh plugin --profile web add github:Pabears/domain-ontology-generator#v0.7.7
```

Set the project directory in the profile's `cordis.patch.yml`. Use an absolute path outside this repository.

```yaml
- id: dog
  config:
    projectRoot: /path/to/project
```

Restart DSH and call `dog_health` with `{}` in a new session. For this release, `pluginVersion` should be `0.7.7`. See the [DSH guide](https://github.com/Pabears/domain-ontology-generator/blob/main/plugins/dog-dsh/README.md) for local package installation, database paths and verification.

### Codex

From the DOG repository root, build the plugin and add the local marketplace.

```sh
bun install --frozen-lockfile
bun run build:codex
codex plugin marketplace add "$PWD"
codex plugin add dog@dog-local
```

Before opening a proposal, configure a ledger inside the project you are modeling. One way to do this is to register the built MCP server with explicit database paths. Run these commands **from the project directory**, replacing `dog_root` with the path to the DOG checkout.

```sh
project_root="$(pwd -P)"
dog_root="/path/to/domain-ontology-generator"
codex mcp add dog-project \
  --env "DDD_ORDER_DB=$project_root/.ddd_codegen/runtime/orders.sqlite" \
  --env "DOG_MCP_DB=$project_root/.ddd_codegen/runtime/mcp.sqlite" \
  -- sh "$dog_root/plugins/dog/start-mcp.sh" "$dog_root/plugins/dog/dist/src/mcp.js"
```

In a new session, ask Codex to call `dog_health` on `dog-project`. Expect version `0.7.7` and `ontologyOnly: true`. If both the plugin and project server are available, use the project server throughout the proposal.

## Inspect the library model

Copy the example into a temporary project from the DOG repository root. These commands print its absolute path and the SHA-256 digest of each input.

```sh
project="$(mktemp -d)"
cp examples/library/model.v3.json examples/library/quality.json examples/library/README.md "$project/"
(cd "$project" && pwd -P && shasum -a 256 model.v3.json quality.json)
```

Use the printed path for `<root>` and the file digests below. Copy `importSha` from the first result into the next two calls.

| Tool | Arguments |
| --- | --- |
| `dog_import_ontology` | `{"root":"<root>","modelPath":"model.v3.json","expectedSha":"<model digest>"}` |
| `dog_open_imported_ontology` | `{"root":"<root>","importSha":"<importSha>","entity":"loan-record"}` |
| `dog_check_ontology_quality` | `{"root":"<root>","importSha":"<importSha>","suite":{"path":"quality.json","sha256":"<suite digest>"}}` |

The suite should pass all seven checks across three questions. To see what a failed check looks like, swap `from` and `to` on `offersBorrow` in the temporary model. Recompute the model digest, import it again and rerun the suite with the new `importSha`. The `borrowContract` case should report `wrongDirectionOrEndpoint`.

## Review and publish a change

1. **Pin the baseline.** Import a model and use `dog_open_ontology_proposal` to record the requirements, evidence and parent snapshot. Each project has at most one open proposal.
2. **Scope the work.** Call `dog_submit_ontology_patch` with the same `changeId` for each entity or context change. Include a quality suite to require those checks during review and publication.
3. **Submit a candidate.** An author supplies a JSON change through `dog_submit_ontology_candidate`. Record unresolved claims in `unknowns` with their evidence and scope.
4. **Review and decide.** A separate reviewer checks the source material against the exact candidate. Record the review with `dog_record_ontology_review`. An authorized decision maker uses `dog_decide` to approve or request changes.
5. **Apply and publish.** Prepare candidates in parallel and apply approved changes one at a time with `dog_apply_ontology_patch`, checking the current project version each time. After all work orders are applied, `dog_commit_ontology_proposal` writes the model, receipts and diff under `snapshots/`.

Share stable IDs, project-relative files and their digests across checkouts. Each checkout uses its own `importSha` and local ledger. Keep project data, logs, credentials and databases outside the DOG tool repository. See the [DOG skill](https://github.com/Pabears/domain-ontology-generator/blob/main/skills/dog/SKILL.md) and [Chinese reference](README.zh-CN.md) for hierarchy changes, evidence and recovery.

## Build and test

From the DOG repository root, use Bun and Node.js 24.9 or later to run the full suite.

```sh
bun run typecheck
bun test --timeout 65000
bun run build
bun run verify:dsh
bun run verify:dsh:chain
```

The build produces the Codex and DSH plugins. The DSH checks load the bundle, verify 26 tools and the `dog` skill, then exercise a complete proposal in a temporary project. Integration tests use local loopback connections and filesystem watchers.

## License

DOG is available under the [MIT License](LICENSE). Keep `LICENSE` and `THIRD_PARTY_NOTICES.txt` with any plugin bundle you redistribute.
