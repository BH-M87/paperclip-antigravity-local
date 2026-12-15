# Antigravity Local for Paperclip

English | [简体中文](./README.zh-CN.md)

Run [Paperclip](https://github.com/paperclipai/paperclip) agents through the Google Antigravity CLI (`agy`) with the account already signed in on your machine. The adapter discovers available models, resumes conversations by task, and reports progress, responses, and token usage to Paperclip.

**Adapter type:** `antigravity_local`. This is an independent adapter for self-hosted Paperclip. It runs locally alongside the built-in adapters. It is not an official Google or Paperclip project.

## Installation

Tested on macOS with Paperclip `2026.1207.0`, Node.js `24.24.0`, and Antigravity CLI `1.5.30`. The package requires Node.js `>=24.11` and `@paperclipai/adapter-utils` `2026.1207.0`.

### 1. Check the CLI login

Install Antigravity CLI under the same OS account that runs Paperclip. Make sure the Paperclip service can find `agy` on its `PATH`. If needed, run `agy login` in that account's terminal, then verify that your preferred model appears:

```sh
agy --version
agy models
```

### 2. Link Paperclip’s adapter utilities

Clone the repository into a directory you intend to keep. Set `PAPERCLIP_ROOT` to the directory containing your Paperclip installation’s `node_modules`, not the adapter repository. The commands below link the host’s copy of the utilities so Paperclip and the adapter use the same package version.

```sh
git clone https://github.com/BH-M87/paperclip-antigravity-local.git
cd paperclip-antigravity-local

PAPERCLIP_ROOT="/absolute/path/to/paperclip"
ADAPTER_UTILS="$PAPERCLIP_ROOT/node_modules/@paperclipai/adapter-utils"
test -f "$ADAPTER_UTILS/package.json" &&
  npm install --offline --ignore-scripts --no-save --package-lock=false \
    --no-fund --no-audit "$ADAPTER_UTILS" &&
  npm test
```

The tests use a simulated CLI in `tests/bin/agy` and do not call a real model. Do not add that directory to your normal `PATH`.

### 3. Register the adapter

As a Paperclip instance administrator, install an adapter from a local path and select the root of this clone. Alternatively, send the following JSON to `POST /api/adapters/install`, replacing the example path with the absolute path to your clone:

```json
{
  "packageName": "/absolute/path/to/paperclip-antigravity-local",
  "isLocalPath": true
}
```

Keep the clone and its dependency link in place. Adapter code runs inside the Paperclip server process, so review changes before updating.

## Agent configuration

Create or edit an agent and select `antigravity_local`. Choose a model family and a thinking level supported by your account. For example:

```json
{
  "model": "gemini-4-carbon",
  "modelReasoningEffort": "high",
  "timeoutSec": 600,
  "graceSec": 10
}
```

This selects `gemini-4-carbon-high`. Unsupported combinations return an error rather than silently switching models. With **Auto**, the adapter prefers a variant without an effort suffix, then High, then the first listed variant in that family.

## Assigned skills

Select skills in the agent’s **Skills** tab in Paperclip. Version `0.3.0` supports ephemeral delivery in both CLI and ACP mode. Skills under `~/.agents/skills` remain under your control and appear as read-only external entries. The adapter filters out Paperclip’s automatic `paperclip`, `complain`, and `suggestion-box` defaults unless explicitly assigned.

For each run, the adapter copies assigned bundles into a private temporary directory and passes it to `agy` with `--add-dir`. The prompt lists the current `SKILL.md` paths and includes any connector instructions inline. No files are installed in your project or home directory. The temporary directory is removed when the run ends, including after failure or cancellation.

Each bundle needs a regular `SKILL.md` and may contain up to 200 files totaling at most 16 MiB. The adapter resolves a linked source directory and copies internal links as real files. It skips broken links, cycles, links outside the resolved bundle, `.git`, `node_modules`, `.DS_Store`, and `__pycache__`.

On upgrade from `0.2.1`, each existing task starts a fresh conversation on its next run. Later runs can resume across changing temporary paths. Adding, removing, upgrading, or editing a skill, or changing connector instructions, starts a fresh conversation.

## Assigned tools (optional)

`assignedMcp` defaults to `false`. Enable **Use assigned Paperclip tools** only on an agent with tools assigned in Paperclip. Set the access and per-call approval policies in Paperclip first. Verify with a read-only query and inspect the run's tool decisions.

With this option a sandboxed `agy acp` process starts for each run. A temporary loopback relay maps namespaced connection tools to CLI-compatible names. The relay uses the current assignment's bearer token in memory. It gives the CLI a separate temporary credential. Only a matching one-time ACP request for the current session, server, tool and arguments can reach Paperclip. Paperclip still decides whether to allow, deny or require human approval. The adapter never approves a pending Paperclip action.

Tools run serially, with a limit of 32 distinct requests per run. Duplicate argument sets, ambiguous names, unsupported tools and other local permission prompts are rejected. A changed assignment starts a new conversation. The adapter refuses tool replay during disposition repair. If a result is uncertain, inspect the original task and its tool decisions before issuing another request.

For a newly assigned, checked-out Ask, the adapter can save the answer and mark the task complete after successful tool calls and an explicit completion signal from the model. It rechecks the agent, company and current run before writing.

For a newly assigned Standard task created by a person and handled entirely by ego-lite, the model can submit its result to that person for review with a final `[[BROWSER_REVIEW]]` line. This requires successful tool receipts including opening the page and closing the space, unchanged task ownership, and no blocker, handoff, result schema or execution policy. The task moves to `in_review` with its creator as reviewer. Other task modes keep their existing lifecycle.

## Workspaces and sessions

- **Use a project workspace for new tasks.** Set a local folder on the Paperclip project and assign the task to that project. For tasks without a project, Paperclip can provide a task or agent directory. Leave `Working directory (deprecated)` blank for new agents.
- Existing `adapterConfig.cwd` values are a fallback when Paperclip supplies no directory or the workspace source is `agent_home`. Project and explicit task directories take precedence. The filesystem root and the user's home directory are not valid workspaces.
- The adapter resumes by explicit conversation ID only when the company, agent, task, workspace, repository ref, directory, execution environment, and model match. It never resumes the globally most recent conversation. Sessions from the built-in Antigravity Runner cannot be imported.
- Agent instructions, the task brief, wake context, and available handoff notes go to `agy` via standard input. Paperclip receives progress, the final response, and per-run token usage. On resume, the adapter calculates the difference between cumulative totals. It does not estimate subscription costs.

## Permissions and limitations

- The adapter uses the CLI's existing login without reading or copying Google login files. It does not accept Google API key overrides or managed AI connections. Agents running under the same OS account may share a login and quota. Separate workspaces and sessions do not isolate OS permissions.
- The default CLI mode runs with `--sandbox` and leaves interactive permissions to the operator. The optional ACP mode only forwards assigned tool requests as described above.
- Only local execution is supported. SSH, remote execution environments, persistent ACP sessions, and Google Drive authorization are not supported. Local execution still sends task context to the selected model. Review sensitive material before assigning a task.
- The adapter shares Paperclip's prompt, workspace, process control, and session rotation utilities with [gemini-local](https://github.com/paperclipai/paperclip/tree/v2026.1207.0/packages/adapters/gemini-local). Model discovery, conversation arguments, and stream parsing are specific to `agy`.

## Verification and maintenance

Paperclip’s environment check verifies the CLI, model catalog, and any configured working directory without sending a model prompt. To test a real session, give an agent a random phrase, then ask it to repeat the phrase in the next turn of the same task. Check the conversation ID, run logs, and token counts.

| Endpoint | Purpose |
| --- | --- |
| `/api/adapters/antigravity_local/config-schema` | Agent configuration fields |
| `/api/adapters/antigravity_local/ui-parser.js` | Run log parser for the UI |

After upgrading Paperclip, check the utility version and rerun the tests. Hot reload refreshes the entry point, UI parser, run loop, event stream, prompt and session logic, skills, and assigned tool modules. Restart Paperclip while idle for changes to other imported modules.
