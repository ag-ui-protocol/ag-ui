# Local browser tests

From the repository root, with a local Linux Docker engine already running:

```sh
node scripts/local-browser/run.mjs protocol-fixture
```

This selects the self-contained protocol fixture (eight real Chromium scenarios,
including expected failures checked by the Node harness). It does not claim to
run the full Dojo matrix. To run one exact scenario title:

```sh
node scripts/local-browser/run.mjs protocol-fixture --case 'fresh-runs: each prompt gets its own run'
```

The guest checks the title through Playwright discovery before launching Chromium.
A title that matches zero or multiple scenarios fails. Unknown suites and extra
arguments fail. Browser-free routing regressions use
`node --test scripts/local-browser/policy.test.mjs`.
Use Nx for the repository's existing project tests; this standalone harness does
not build the workspace or add a CI target.

On Mac, `pnpm test:protocol-fixture` in `apps/dojo/e2e` routes to this same container
runner, including a direct `tsx --test fixture-tests/protocol-check.test.ts` call.
The guest executes the original Node test on Linux, so it does not recurse.
Normal Dojo `pnpm test`, direct Playwright config/fixture launches, UI/report
commands and event-trace updates fail explicitly on Mac until their services can
be provisioned safely in an isolated guest. `CI=true` does not override this.
Never run a host browser, including headless or via MCP, raw CLI or IDE launchers.
This repository registers no browser MCP. Dart Chrome and Kotlin Wasm/Karma
require separate guest support. Kotlin stops Mac browser task selection, even
for dry runs. Use the VM and JVM checks for local SDK coverage.
There is no host fallback and no missing-Docker skip. Linux CI keeps its existing
commands, coverage, versions, workers, retries and reporting behavior.

## Isolation and failure behavior

The runner copies an explicit list of source files from the working tree into a
fresh temporary build context. Symlinks are rejected. It never includes `.git`,
`.env`, host dependencies, credentials, browser profiles or home directories.
The pinned Playwright 1.61.1 image matches the E2E package and is digest pinned;
the minimal dependency lock reuses integrity hashes from the E2E npm lockfile.
Image construction can download public dependencies, with install scripts
suppressed; tests never run during construction.
The Docker client uses a temporary configuration and home, a private PATH
containing only Docker, an anonymous public registry entry, and the default
builder. On Mac it uses the installed Docker Desktop CLI and Buildx. This keeps personal contexts, proxy
settings, credential helpers and the Mac Keychain out of image preparation. The
runner uses `unix:///var/run/docker.sock` by default. If the local engine uses a
different socket, set `DOCKER_HOST` to its `unix://` address.

Before image construction the runner atomically reserves the shared per-user
slot `/tmp/agui-local-browser-<uid>.lock`. Set `AGUI_BROWSER_LOCK` to an absolute
directory path to share another slot across cooperating test runners. An occupied
slot fails without building or touching the holder. The test container is named
`local-pr-browser-tests`. An existing container with
that name causes an error and is never removed or replaced. Test execution uses
no network, no ports, no host mounts or services, two CPUs, 4 GiB of memory, one
browser worker, no retries, a nonroot user, dropped capabilities, no new
privileges, a read-only root filesystem and disposable writable temporary state.
Only guest loopback is available to the fixture's HTTP server. Chromium sandboxing
is explicitly enabled. The runner uses the
[Playwright 1.61.1 seccomp profile](https://github.com/microsoft/playwright/blob/v1.61.1/utils/docker/seccomp_profile.json)
with one change. The filter permits `chroot` so the kernel can check the
capability in Chromium's own user namespace. Docker grants the guest no
capabilities. An engine that cannot support this setup fails explicitly.
No GUI, display, host devices, host network or Docker socket enter the guest.

Image preparation has a ten-minute timeout; the guest has a three-minute timeout
plus ten seconds to terminate. The runner removes only the container ID it
created and its temporary context on normal exit, failure or handled signals.
Interrupted creation uses the private CID file or a unique ownership label
when the daemon did not return the ID. If ownership or removal cannot be
confirmed, the runner preserves the lock, its `recovery.json`, and the private
state directory. Verify the recorded label and IDs on the configured daemon
before removing any container or releasing the slot.
SIGKILL or a Docker daemon outage can leave that container behind; investigate
ownership before cleanup. The image/build cache is retained for reuse; this
command never prunes Docker resources. Console output is the result; no browser
report viewer is opened. Failed or incomplete scenarios must fail the harness.

## Coverage inventory and current limitations

| Family / entry point                                                                | Local behavior                                                                                                       |
| ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `e2e/fixture-tests/protocol-check.test.ts` → nested Playwright config/spec          | Supported selection: `protocol-fixture`; eight Chromium scenarios against guest loopback                             |
| `e2e/test-isolation-setup.ts` → direct `chromium.launch()`                          | Mac guard before mock setup or launch; full Dojo service provisioning is not included                                |
| `e2e/playwright.config.ts` / shared fixture / matrix specs                          | Mac guards; 38 integration lanes listed below require isolated Dojo and backend builds                               |
| `e2e/scripts/update-event-traces.ts` → `runEventTraceLane`                          | Mac guard; LangGraph Python/TypeScript/FastAPI and Strands Python/TypeScript captures require corresponding services |
| `test:event-trace-unit` synthetic Playwright CLI discovery                          | Browser-free: uses `--list` or injected spawn; unchanged                                                             |
| `test:ui`, `report`                                                                 | Explicit Mac error; no host viewer                                                                                   |
| E2E `postinstall` / CI browser install                                              | Installs browser binaries but does not launch them; not used by this runner (install scripts disabled)               |
| Optional Next Playwright peer (root lock 1.56.0), optional Vitest browser providers | No browser-enabled test configuration or launcher found; no suite invented                                           |
| Docs Mintlify/Puppeteer transitive dependency                                       | Docs has dev/build scripts, no browser test suite; excluded from this test runner                                    |
| Python, Go, Rust, Ruby, Java, .NET SDK unit tests; TS Jest/Vitest                   | No browser launcher found; existing native/Node test commands unchanged                                              |
| Kotlin Android instrumentation and Swift native platform tests                      | Require their native platforms; Linux Chromium does not validate Android, macOS, iOS or Safari                       |
| Ad-hoc demos / agent Playwright MCP                                                 | Not an automated suite; never use these to launch a host browser for local validation                                |

Full Dojo is not yet supported by this offline runner. Even mocked lanes require
the Dojo app and workspace dependencies built and started; other lanes also need
Python, .NET, Java or additional Node service toolchains. Existing launchers may
fall back to external services when configuration is missing. Do not reuse host
servers, credentials, ports or display, and do not count a fixture pass as matrix
coverage. Adding a lane requires a bounded, pinned guest build and explicit local
mock services, all tested with egress disabled. Current CI remains responsible for
this unchanged coverage; browser work awaiting guest support remains untested locally.

| CI suite                           | Browser test path                          | Required services                              |
| ---------------------------------- | ------------------------------------------ | ---------------------------------------------- |
| `a2a-middleware`                   | `tests/a2aMiddlewareTests`                 | `["dojo", "a2a-middleware"]`                   |
| `adk-middleware`                   | `tests/adkMiddlewareTests`                 | `["dojo", "adk-middleware"]`                   |
| `antigravity`                      | `tests/antigravityTests`                   | `["dojo", "antigravity"]`                      |
| `adk-js`                           | `tests/adkJsTests`                         | `["dojo"]`                                     |
| `agent-spec-langgraph`             | `tests/agentSpecLanggraphTests`            | `["dojo", "agent-spec"]`                       |
| `agent-spec-wayflow`               | `tests/agentSpecWayflowTests`              | `["dojo", "agent-spec"]`                       |
| `agno`                             | `tests/agnoTests`                          | `["dojo", "agno"]`                             |
| `cloudflare-agents`                | `tests/cloudflareAgentsTests`              | `["dojo", "cloudflare-agents"]`                |
| `crew-ai`                          | `tests/crewAITests`                        | `["dojo", "crew-ai"]`                          |
| `crewai-conversational-flows`      | `tests/crewAIConversationalFlowsTests`     | `["dojo", "crew-ai"]`                          |
| `langchain`                        | `tests/langchainTests`                     | `["dojo"]`                                     |
| `langroid`                         | `tests/langroidTests`                      | `["dojo", "langroid"]`                         |
| `langgraph-python`                 | `tests/langgraphPythonTests`               | `["dojo", "langgraph-platform-python"]`        |
| `langgraph-typescript`             | `tests/langgraphTypescriptTests`           | `["dojo", "langgraph-platform-typescript"]`    |
| `langgraph-fastapi`                | `tests/langgraphFastAPITests`              | `["dojo", "langgraph-fastapi"]`                |
| `llama-index`                      | `tests/llamaIndexTests`                    | `["dojo", "llama-index"]`                      |
| `mastra`                           | `tests/mastraTests`                        | `["dojo", "mastra"]`                           |
| `mastra-agent-local`               | `tests/mastraAgentLocalTests`              | `["dojo"]`                                     |
| `middleware-starter`               | `tests/middlewareStarterTests`             | `["dojo"]`                                     |
| `pi`                               | `tests/piTests`                            | `["dojo", "pi"]`                               |
| `pydantic-ai`                      | `tests/pydanticAITests`                    | `["dojo", "pydantic-ai"]`                      |
| `server-starter`                   | `tests/serverStarterTests`                 | `["dojo", "server-starter"]`                   |
| `server-starter-all`               | `tests/serverStarterAllFeaturesTests`      | `["dojo", "server-starter-all"]`               |
| `aws-strands`                      | `tests/awsStrandsTests`                    | `["dojo", "aws-strands"]`                      |
| `aws-strands-harness`              | `tests/awsStrandsHarnessTests`             | `["dojo", "aws-strands-harness"]`              |
| `aws-strands-typescript`           | `tests/awsStrandsTypescriptTests`          | `["dojo", "aws-strands-typescript"]`           |
| `claude-agent-sdk-python`          | `tests/claudeAgentSdkPythonTests`          | `["dojo", "claude-agent-sdk-python"]`          |
| `claude-agent-sdk-typescript`      | `tests/claudeAgentSdkTypescriptTests`      | `["dojo", "claude-agent-sdk-typescript"]`      |
| `claude-managed-agents-python`     | `tests/claudeManagedAgentsPythonTests`     | `["dojo", "claude-managed-agents-python"]`     |
| `claude-managed-agents-typescript` | `tests/claudeManagedAgentsTypescriptTests` | `["dojo", "claude-managed-agents-typescript"]` |
| `claude-managed-agents-dotnet`     | `tests/claudeManagedAgentsDotnetTests`     | `["dojo", "claude-managed-agents-dotnet"]`     |
| `ag2`                              | `tests/ag2Tests`                           | `["dojo", "ag2"]`                              |
| `microsoft-agent-framework-python` | `tests/microsoftAgentFrameworkPythonTests` | `["dojo", "microsoft-agent-framework-python"]` |
| `microsoft-agent-framework-dotnet` | `tests/microsoftAgentFrameworkDotnetTests` | `["dojo", "microsoft-agent-framework-dotnet"]` |
| `ag-ui-dotnet`                     | `tests/agUiDotnetTests`                    | `["dojo", "ag-ui-dotnet"]`                     |
| `openai-agents-python`             | `tests/openaiAgentsPythonTests`            | `["dojo", "openai-agents-python"]`             |
| `watsonx`                          | `tests/watsonxTests`                       | `["dojo"]`                                     |
| `spring-ai`                        | `tests/springAiTests`                      | `["dojo", "spring-ai"]`                        |

Version/sandbox reference: [Playwright Docker guidance](https://playwright.dev/docs/docker).
