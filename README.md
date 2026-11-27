# Host Evidence

English | [简体中文](README.zh-CN.md)

**AI-assisted troubleshooting for a Docker Compose website, with evidence you can inspect.**

A local, single-user workbench for checking one configured Linux host over SSH. Describe a failure, let the model choose bounded checks, and review observations alongside its diagnosis. **v0.1 diagnoses only: it cannot restart, deploy, edit configuration, or delete data.**

The UI is Chinese-first. This is an early implementation, not a production incident-response system or a promise of correct root-cause analysis.

## Quick start: no account needed

Requires Node.js 22+ and npm. From the project directory:

```sh
npm ci
npm run dev
```

Open `http://127.0.0.1:4318`. Select a scenario and click **运行演示**.

**Demo is deterministic synthetic playback, not AI inference or a live host check.** It makes no SSH or model API calls. It demonstrates 502/upstream mismatch, stopped application, healthy HTTP, and insufficient evidence. Missing credentials never silently activate demo mode.

For a production frontend build:

```sh
npm run build
npm start
```

The server still binds only to `127.0.0.1`. Do not put it behind a public reverse proxy: there is no multi-user login or remote-deployment security model.

## Real diagnosis

1. Configure system OpenSSH to access an authorized Linux host using keys or an agent. Verify the host key yourself beforehand. Password prompts, unknown host keys and privilege escalation are not supported.
2. Copy `config.example.json` to a **private** location, such as `config.local.json`. Set the SSH alias, Compose project name, exact website URL and approved pinned IP. The example address is documentation-only. Optional `sshConfig` is an absolute path to your private OpenSSH configuration.
3. Configure the `ai` section yourself: protocol, base URL, model name, authentication mode and credential environment-variable name (examples below). Set `HOST_EVIDENCE_CONFIG` to the private file and supply the selected credential through the server environment. **No model subscription, API credits or built-in key are provided.** No desktop-session credentials are read and unrelated provider environment variables are not used.
4. Restart Host Evidence. Select the project, host and target under **真实诊断**. Check the displayed model endpoint before agreeing to send evidence. Container logs have a separate opt-in, disabled by default.

PowerShell configuration example (supply your API credential securely in the environment separately):

```powershell
$env:HOST_EVIDENCE_CONFIG = 'C:\private\host-evidence.json'
npm run dev
```

POSIX shell:

```sh
HOST_EVIDENCE_CONFIG=/private/host-evidence.json npm run dev
```

Configuration is loaded at process start. The UI's refresh button refreshes readiness information; it does not reload edited files. `PORT` may override 4318. There is **no default provider or model**; omitting `ai` leaves demo available and live diagnosis disabled. A configuration-ready badge only means local validation passed, not that credentials or model compatibility have been tested. Real diagnosis incurs your chosen provider's charges.

### Bring your own model

Two protocols are supported, not a promise of compatibility with every service advertising an AI API:

| `provider` | Request API | Requirements |
| --- | --- | --- |
| `anthropic` | Anthropic Messages (`/v1/messages`) | Messages-compatible SSE, `tool_use`/`tool_result`; `api-key`, `bearer` or explicit `none` auth |
| `openai-compatible` | Chat Completions (`/chat/completions` under `baseUrl`) | Chat Completions SSE and function tool calls; `bearer` or explicit `none` auth |

The app does not use Responses, Gemini-native, or Ollama-native APIs. An Ollama/local endpoint can be used through its compatible Chat Completions API **only when the chosen model supports tool calling and streaming**. Incompatible responses fail visibly; there is no silent model/provider fallback.

Example `ai` section for a Chat Completions service (the URL is the official OpenAI endpoint, replace it for your own service):

```json
{
  "provider": "openai-compatible",
  "baseUrl": "https://api.openai.com/v1",
  "model": "REPLACE_WITH_YOUR_TOOL_CAPABLE_MODEL",
  "auth": "bearer",
  "apiKeyEnv": "HOST_EVIDENCE_MODEL_KEY"
}
```

For Anthropic Messages, use `provider: "anthropic"`, `baseUrl: "https://api.anthropic.com"`, a model available to your account, and `auth: "api-key"`. For an explicitly unauthenticated local compatible service:

```json
{
  "provider": "openai-compatible",
  "baseUrl": "http://127.0.0.1:11434/v1",
  "model": "REPLACE_WITH_YOUR_LOCAL_TOOL_CAPABLE_MODEL",
  "auth": "none"
}
```

`apiKeyEnv` is the **name** of an environment variable, never the secret itself. Non-loopback endpoints require HTTPS; loopback HTTP is allowed for local services. Credentials, queries and fragments in `baseUrl` are rejected. HTTP redirects are refused to prevent accidental evidence/credential forwarding. The operator is responsible for trusting the configured endpoint and any service-side forwarding. No connectivity test or paid request occurs just by opening the UI.

## What it can inspect

| Check | Scope and limitation |
| --- | --- |
| Containers | Containers carrying the configured Compose project label; no unrelated container discovery |
| State | Selected status, exit/OOM, restart, health status, network and published-port fields; no raw inspect or environment values |
| Logs | Discovered containers only, last 15 minutes / at most 80 lines, with explicit consent and best-effort redaction |
| HTTP | HEAD to the configured URL from the SSH host, TLS verification on, fixed IP, proxies and redirects disabled; no response body |
| Nginx | Static routing subset from explicitly allowlisted `.conf` files; no automatic filesystem discovery, includes, `nginx -T` or container exec |
| Disk | Host `df -Pk` output; it is not container storage-usage attribution |

Remote probes require GNU-compatible `timeout`, Docker CLI and, for HTTP, curl. Nginx source files must be explicitly listed under `/etc/nginx`, `/srv`, `/opt`, `/home` or `/data`; sensitive/hidden path components and traversal are rejected. The operator must own/trust these paths and ensure they represent the intended deployment. Static files are **not proof of active Nginx configuration**.

HTTP probes use a pinned IP, so they **do not test ordinary DNS resolution**. Private/loopback IPs can be explicitly configured for legitimate local services; link-local/metadata/multicast addresses are rejected. The host's network view does not establish accessibility from a browser, the public internet or a proxy container. HEAD itself may trigger access logs or badly designed application side effects.

Targets cannot contain credentials, query strings or fragments. Models cannot choose arbitrary hosts, URLs, paths or shell commands. Source-file parsing is deliberately partial: variables, rewrites, regex locations and missing includes remain coverage gaps.

## Trust and privacy

- SSH access and Docker access may confer root-equivalent power. Fixed read-only probes are **application policy, not OS-level privilege isolation**. Use a dedicated, appropriately authorized account; this app does not change group membership, sudo rules or host trust.
- SSH configuration is trusted operator input; its proxy commands and identity settings are executed by system OpenSSH. Never use an untrusted SSH config.
- Symptoms, approved URLs, selected container metadata, minimized routing information and opted-in logs are sent to the configured model provider. Minimize sensitive names and paths too.
- Redaction covers common token/password assignments, bearer values, URL credentials/query strings, private-key blocks and terminal controls. It **cannot guarantee removal of all secrets or personal data**. Leave logs disabled unless you are authorized to send them.
- Logs and model output are untrusted. The model is instructed to ignore embedded instructions; execution scope is enforced independently by typed probes and server-side allowlists. Prompt-injection immunity is not claimed.
- Evidence references are checked for existence. A valid reference does **not** prove that the model's conclusion is correct. Review the evidence before applying any manual advice.
- Evidence and reports stay in process memory, not a database. The API retains at most 12 runs; records older than one hour are inaccessible and pruned on subsequent starts. Restarting clears them. No raw logs are deliberately persisted by the app.
- Local pages use exact Host/Origin checks and a memory-only session token; there is no security boundary against other programs or users already controlling your machine.

A run is limited to 12 probes, 6 model requests and 180 seconds. Each probe has a 64 KiB raw output budget, each run 256 KiB, and commands have local/remote timeouts. Each model response is capped at 3,000 output tokens, with no automatic API retries. These are limits, not a fixed dollar-price guarantee. Cancel stops new dispatch and aborts local requests; remote processes are bounded by `timeout`, not guaranteed to stop at the instant of cancellation.

## Development and verification

```sh
npm run typecheck
npm test
npm run build
```

Tests cover transport quoting, scope, pinned destinations, output budgets, redaction, static Nginx parsing, API Host/Origin/token gates, cancellation, report references, and a streamed SDK exchange against an in-process fake HTTP transport. Multi-interface adapters are tested offline; they make no paid API requests.

`fixtures/lab` contains a deliberately broken, synthetic Compose deployment: the proxy routes to port 3000 while the backend listens on 8080. It publishes only on loopback. Run it only on your own test host with a unique project name and free port, and remove its containers/network afterward. It is a test fixture, not a production deployment recommendation.

`scripts/collect-lab.ts PRIVATE_CONFIG OUTPUT_JSON` runs actual read-only probes against your configured lab and writes an evidence file without calling AI. That file can contain host details; keep it private. It does not create or destroy the lab. For example:

```sh
npx tsx scripts/collect-lab.ts config.local.json artifacts/lab.local.json
```

**Verification status (2026-11-26):** 138 unit/integration tests and the production build passed, including both model protocol adapters, explicit credential selection, no-auth mode, streamed tool turns and invalid-response handling. HTTP integration tests exercise the real provider router and SDKs against synthetic SSE responses, verify consent/target rejection before dispatch, sanitized authentication failures, and in-flight cancellation followed by a new run. These tests do not contact external model services or SSH hosts. An isolated Linux Compose lab reproduced HTTP 502 and upstream connection refusal; all eight live collector checks completed after fixing a Docker template incompatibility with absent health fields. The lab containers, network and temporary source files were removed and cleanup verified. The browser demo completed with evidence-linked findings before the multi-provider update. The updated provider-status UI has passed typechecking/build but has not yet been rechecked in the browser because the development preview tool was unavailable.

The official SDK adapter has simulated streamed transport coverage; a billed end-to-end provider run has **not** been performed. Developer-session subagent evaluations, where reported, are supplementary reasoning tests, not the application runtime or proof of API integration. No claim of broad production compatibility is made.

## Direction

v0.1 focuses on scoped evidence collection and diagnosis. Confirmation-bound repairs with exact changes, backups and verification are future work. Kubernetes, continuous monitoring, arbitrary terminal agents and automatic upgrades are outside this version.

Related tools already cover parts of this space: DockSight offers Docker evidence/chat/actions, Versus Incident focuses on incidents and observability, and 1Panel manages servers. This project aims at a small, bounded website investigation flow; it does not claim to invent AI troubleshooting.

Development is AI-assisted. Review the code and verification limits before trusting it with a real host. MIT license.
