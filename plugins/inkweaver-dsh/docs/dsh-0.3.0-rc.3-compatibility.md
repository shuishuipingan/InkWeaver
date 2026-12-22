# DSH 0.3.0-rc.3 compatibility receipt

Verification date: 2026-12-22 (Asia/Hong_Kong)

## Official distribution anchor

The official npm package `@deepseek-ai/dsh` currently reports:

| Field | Observed value |
| --- | --- |
| `latest` | `0.3.0-rc.4` |
| qc target | `0.3.0-rc.3` (the version installed in the running Host) |
| repository | `git+https://github.com/deepseek-ai/deepseek-harness.git` |

InkWeaver 1.3.0 declares `engines.dsh: "^0.3.0-rc.3"` and was qualified against a
0.3.0-rc.3 Host. 0.3.0-rc.4 publishes the same package family, so the range admits
it; the lockfile pins the exact 0.3.0-rc.3 resolutions that were actually tested.

## Plugin dependency pins

| Package | Pin |
| --- | --- |
| `@deepseek-ai/dsh-agent` | `^0.3.0-rc.3` |
| `@deepseek-ai/dsh-agent-instructions` | `^0.3.0-rc.3` |
| `@deepseek-ai/dsh-agent-preset` | `^0.3.0-rc.3` |
| `@deepseek-ai/dsh-agent-preset-registry` | `^0.3.0-rc.3` |
| `@deepseek-ai/dsh-api-session-controller` | `^0.3.0-rc.3` |
| `@deepseek-ai/dsh-api-workspace-controller` | `^0.3.0-rc.3` |
| `@deepseek-ai/dsh-brand` | `^0.3.0-rc.3` |
| `@deepseek-ai/dsh-client-connection` | `^0.3.0-rc.3` |
| `@deepseek-ai/dsh-client-ui-layout` | `^0.3.0-rc.3` |
| `@deepseek-ai/dsh-client-ui-renderer` | `^0.3.0-rc.3` |
| `@deepseek-ai/dsh-client-ui-session` | `^0.3.0-rc.3` |
| `@deepseek-ai/dsh-client-ui-settings` | `^0.3.0-rc.3` |
| `@deepseek-ai/dsh-client-ui-sidebar` | `^0.3.0-rc.3` |
| `@deepseek-ai/dsh-client-ui-slots` | `^0.3.0-rc.3` |
| `@deepseek-ai/dsh-client-ui-workspace` | `^0.3.0-rc.3` |
| `@deepseek-ai/dsh-llm` | `^0.3.0-rc.3` |
| `@deepseek-ai/dsh-persona` | `^0.3.0-rc.3` |
| `@deepseek-ai/dsh-scope` | `^0.3.0-rc.3` |
| `@deepseek-ai/dsh-session` | `^0.3.0-rc.3` |
| `@deepseek-ai/dsh-settings` | `^0.3.0-rc.3` |
| `@deepseek-ai/dsh-tools` | `^0.3.0-rc.3` |
| `@deepseek-ai/dsh-workspace` | `^0.3.0-rc.3` |

`react` / `react-dom` move to `^19.3.1` with `@types/react ~19.3.0`, because the
0.3.0 client packages are React 19 only.

## Source-level migrations

| Area | 0.1.x / 0.2.x | 0.3.0-rc.3 |
| --- | --- | --- |
| Settings page | `settings.register(ns, schema)` | `settings.configure({ auto: false })` with a `register` fallback |
| Settings slot | `settings.plugin.item` | `settings.section` (`{ id, order, label, inject }`) |
| Host RPC | `ConnectionRpcHandler(endpoint, payload, signal)` | the handler now receives a fourth `PeerScope` argument |
| Preset discovery | `@deepseek-ai/dsh-agent-presets` scanning user/shipped roots | `@deepseek-ai/dsh-agent-preset-registry` with `register({ id, name, description, plugins })` |
| Preset rows | composed from a directory listing | declared through `@deepseek-ai/dsh-agent-preset` entries (`config.id` + `plugins`) |
| Prompt assembly | `system-prompt/assemble` returned `tools` | declarations are tool-provider owned; sections carry an explicit `order` |
| Client runtime | `@deepseek-ai/dsh-client-runtime/client` | `@deepseek-ai/dsh-client-ui-renderer/client` (slots) plus `dsh-client-ui-session` / `dsh-client-ui-workspace` |
| Client injections | `dsh-client-runtime`, `dsh-client-ui-settings-plugins` | `dsh-client-connection`, `dsh-client-ui-layout`, `dsh-client-ui-session`, `dsh-client-ui-settings`, `dsh-client-ui-sidebar`, `dsh-client-ui-workspace` |
| Icons | `IconListPenOutline16` etc. from `dsh-client-ui-primitives` | the 0.3.0 primitives export no icon components; the plugin inlines two SVGs |
| Tool execution | `ctx.tools.execute({ callId, name, arguments })` single call | `ctx.tools.execute({ calls: [{ type: 'tool-call', id, name, arguments }] })` batch with `results[].result` |
| Tool declarations | `ctx.tools.schemas()` | `ctx.tools.getAll(scope)`; a root registry (`dsh-tool-registry-native`) must be mounted |
| Tool results | `isError` inside a `tool-result` content block | `message.isError` on `ToolResultMessage`; content blocks are flat |
| Approval | `approval/request` waterfall supplied the outcome | unchanged event name, reached through `ApprovalService.request()` inside an open turn |
| Session stack | `@deepseek-ai/dsh-session` served `ctx.sessions` | `dsh-session-persistence-jsonl` + `dsh-session-data-persisted` + `dsh-session-projection` + `dsh-session-store` |
| `foldSurface` | `@deepseek-ai/dsh-session/surface` | `@deepseek-ai/dsh-session-store` |
| Agent listing | `ctx.agents.roots()` | `ctx.agents.list()` |
| Preset personas | `{{cwd}}` prompt variable | 0.3.0 registers only `provider` / `model`; `{{cwd}}` aborts the first request, so the personas now name the session directory in prose and `working-directory-context` supplies the path as a runtime-context entry |

## Qualification evidence

`pnpm run test` (typecheck + build + `scripts/verify-built.mjs` + vitest) passes:
41 test files, 436 tests passing, 3 skipped.

The keyless real-Loader chains that exercise the 0.3.0 composition are:

| Spec | Evidence |
| --- | --- |
| `tests/complete-chapter.snapshot.spec.ts` | boots the real Loader app, records five native approvals, replays `request/header`, and reconstructs the same requests after a restart |
| `tests/agent-guardrails.snapshot.spec.ts` | approval-disabled stop and invalid nested-call stop |
| `tests/asset-approval.e2e.spec.ts` | rejected approval leaves no manifest; stale revision is rejected after approval |
| `tests/v2-proposal.snapshot.spec.ts` | proposal persists in the durable inbox and is exposed through the loopback route |
| `tests/v2-authoring-chain.snapshot.spec.ts` | twelve stages cross controller prompt, bound Session, real ToolRuntime, and Host `proposal/list` refresh |
| `tests/preset-session.spec.ts` | installed preset isolates the novel tool surface; V2 exposes only `novel_read` / `novel_propose_change` |

## Installed bytes

```text
package: @shuishuipingan/inkweaver-dsh@1.3.0
files:   44
shasum:  e0ea09f4b4c5658072259ccede89c65316c5526d
```

The npm tarball and the local `npm pack` output share that shasum, so the
published bytes are the qualified bytes.

## Known limits

- The bundled preset also mounts `@deepseek-ai/dsh-agent-instructions`. That
  loader needs a Host-provided `execHosts` / `fs` realm and stays `never started`
  in a stub composition, so the repository's package and preset gates mount the
  persona and novel rows only. A real Host profile loads it normally; the gate
  never claims to have proven it.
- Full release qualification still requires its own clean source checkout. The
  receipts above are focused evidence for this upgrade, not a substitute.
