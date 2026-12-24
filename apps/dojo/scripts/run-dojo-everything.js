#!/usr/bin/env node

const { execSync } = require("child_process");
const path = require("path");
const concurrently = require("concurrently");
const { randomBytes } = require("node:crypto");

// 1.2.3: the in-memory dev server provisions persistence itself, so graphs no
// longer need to compile their own checkpointer for threads.getState (1.1.13
// 500'd with "No checkpointer set" once the compiled MemorySaver was removed).
// Supersedes the old 1.1.13 pin that dodged the 1.1.14 schema-extraction regression.
const LANGGRAPH_CLI_VERSION = "1.2.3";

// Parse command line arguments
const args = process.argv.slice(2);
const showHelp = args.includes("--help") || args.includes("-h");
const dryRun = args.includes("--dry-run");

function parseList(flag) {
  const idx = args.indexOf(flag);
  if (idx !== -1 && args[idx + 1]) {
    return args[idx + 1]
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return null;
}

const onlyList = parseList("--only") || parseList("--include");
const excludeList = parseList("--exclude") || [];

if (showHelp) {
  console.log(`
Usage: node run-dojo-everything.js [options]

Options:
  --dry-run       Show what would be started without actually running
  --only list     Comma-separated services to include (defaults to configured services)
  --exclude list  Comma-separated services to exclude
  --help, -h      Show this help message

Examples:
  node run-dojo-everything.js
  node run-dojo-everything.js --dry-run
  node run-dojo-everything.js --only dojo,server-starter
  node run-dojo-everything.js --exclude crew-ai,mastra
`);
  process.exit(0);
}

const gitRoot = execSync("git rev-parse --show-toplevel", {
  encoding: "utf-8",
}).trim();
const integrationsRoot = path.join(gitRoot, "integrations");
const middlewaresRoot = path.join(gitRoot, "middlewares");

// Port of the aimock server the e2e harness starts. Kept configurable (and in
// sync with apps/dojo/e2e/aimock-setup.ts, which reads the same env var) so
// parallel worktrees / runs don't collide on one aimock port.
const AIMOCK_PORT = Number(process.env.AIMOCK_PORT) || 5555;
const byteplusFake = process.env.BYTEPLUS_MANAGED_AGENTS_FAKE === "1";
const byteplusAuthSecret = process.env.BYTEPLUS_DOJO_AUTH_SECRET ||
  (byteplusFake ? randomBytes(32).toString("base64url") : undefined);
const byteplusAuthEnv = byteplusAuthSecret ? { BYTEPLUS_DOJO_AUTH_SECRET: byteplusAuthSecret } : {};
const byteplusFakeIds = Object.fromEntries([
  "agentic_chat", "tool_based_generative_ui", "backend_tool_rendering", "human_in_the_loop", "shared_state",
].map((feature) => [feature, `agent_byteplus_fake_${feature}`]));

function byteplusConfigurationProblems() {
  const problems = [];
  if (!byteplusAuthSecret || byteplusAuthSecret.length < 32)
    problems.push("BYTEPLUS_DOJO_AUTH_SECRET (at least 32 characters)");
  if (byteplusFake) return problems;
  for (const key of ["ARK_API_KEY", "BYTEPLUS_ENVIRONMENT_ID"]) {
    if (!process.env[key]?.trim()) problems.push(key);
  }
  let ids;
  try {
    ids = JSON.parse(process.env.BYTEPLUS_MANAGED_AGENT_IDS || "{}");
  } catch {
    // JSON parser errors can include the supplied configuration; report names only.
  }
  const features = Object.keys(byteplusFakeIds).filter(
    (feature) => feature !== "shared_state" || process.env.BYTEPLUS_ENABLE_SHARED_STATE === "1",
  );
  if (!ids || typeof ids !== "object" || Array.isArray(ids) ||
      !features.some((feature) => typeof ids[feature] === "string" && ids[feature]) ||
      features.some((feature) => ids[feature] !== undefined &&
        (typeof ids[feature] !== "string" || !ids[feature]))) {
    problems.push("BYTEPLUS_MANAGED_AGENT_IDS (enabled feature IDs)");
  }
  return problems;
}

// Claude Managed Agents example servers. With ANTHROPIC_API_KEY set they
// provision real managed agents (setup) and talk to the real API. Keyless —
// the e2e lanes — they talk to the Managed Agents fake mounted on aimock
// (apps/dojo/e2e/managed-agents-fake.ts) and skip setup: aimock only starts in
// Playwright's globalSetup, after these servers, so provisioning at boot would
// find nothing to talk to. They load a checked-in file of fake ids instead,
// which the fake maps back to the Dojo feature.
const MANAGED_AGENTS_FAKE_IDS_PATH = path.join(
  gitRoot,
  "apps/dojo/e2e/fixtures/claude-managed-agents/ids.json",
);
const managedAgentsCommand = (setup, serve) =>
  process.env.ANTHROPIC_API_KEY ? `${setup}; ${serve}` : serve;
const managedAgentsEnv = () =>
  process.env.ANTHROPIC_API_KEY
    ? { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY }
    : {
        ANTHROPIC_API_KEY:
          "sk-ant-api03-test-key-for-llmock-000000000000000000000000000000000000000000000000-000000000000AA",
        ANTHROPIC_BASE_URL: `http://localhost:${AIMOCK_PORT}`,
        MANAGED_AGENTS_IDS_PATH: MANAGED_AGENTS_FAKE_IDS_PATH,
      };

// The ADK-JS examples run in-process with the Dojo. Route their tested
// OpenAI-compatible model adapter to aimock by default so keyless local and CI
// runs stay deterministic no matter which API keys (e.g. GOOGLE_GENAI_API_KEY)
// happen to be exported in the developer's shell. Opting out is explicit:
//   ADK_JS_USE_GEMINI=1        keep the native Gemini model string (bring your
//                              own real GOOGLE_GENAI_API_KEY or GEMINI_API_KEY)
//   ADK_JS_OPENAI_BASE_URL=... route the adapter to a custom OpenAI-compatible
//                              endpoint instead of aimock
const adkJsUseGemini = ["1", "true", "yes"].includes(
  (process.env.ADK_JS_USE_GEMINI || "").trim().toLowerCase(),
);
const adkJsEnv = adkJsUseGemini
  ? {
      // Explicit native mode wins over inherited custom/mock settings. The
      // official base URL also replaces the harness-wide Gemini mock default.
      ADK_JS_OPENAI_BASE_URL: "",
      GOOGLE_GEMINI_BASE_URL:
        process.env.GOOGLE_GEMINI_BASE_URL ||
        "https://generativelanguage.googleapis.com",
    }
  : {
      ADK_JS_OPENAI_BASE_URL:
        process.env.ADK_JS_OPENAI_BASE_URL ||
        `http://localhost:${AIMOCK_PORT}/v1`,
    };

// The watsonx agent also runs in-process with the Dojo. watsonx orchestrate's
// chat endpoint is OpenAI-compatible
// (<instance>/v1/orchestrate/<agent>/chat/completions), which aimock normalizes
// to /v1/chat/completions, so keyless runs point the instance URL at aimock and
// skip the IAM exchange with a placeholder bearer token. Opt out with
//   WATSONX_USE_LIVE=1   use the WATSONX_* credentials from your shell instead
const watsonxUseLive = ["1", "true", "yes"].includes(
  (process.env.WATSONX_USE_LIVE || "").trim().toLowerCase(),
);
const watsonxEnv = watsonxUseLive
  ? {}
  : {
      WATSONX_REGION: "mock",
      WATSONX_INSTANCE_ID: "dojo-e2e",
      WATSONX_AGENT_ID: "dojo-e2e-agent",
      WATSONX_API_KEY: "",
      WATSONX_BEARER_TOKEN: "aimock-watsonx-token",
      WATSONX_BASE_URL: `http://localhost:${AIMOCK_PORT}/instances/dojo-e2e`,
    };

// Define all runnable services keyed by a stable id
const ALL_SERVICES = {
  "server-starter": [
    {
      command: "uv run dev",
      name: "Server Starter",
      cwd: path.join(integrationsRoot, "server-starter/python/examples"),
      env: { PORT: 8000 },
    },
  ],
  "server-starter-all": [
    {
      command: "uv run dev",
      name: "Server AF",
      cwd: path.join(
        integrationsRoot,
        "server-starter-all-features/python/examples",
      ),
      env: { PORT: 8001 },
    },
  ],
  ag2: [
    {
      command: "uv run dev",
      name: "AG2",
      cwd: path.join(integrationsRoot, "ag2/python/examples"),
      env: { PORT: 8018 },
    },
  ],
  // Serves both Agent Spec runtimes: /langgraph/* and /wayflow/*.
  "agent-spec": [
    {
      command: "uv run --extra langgraph --extra wayflow dev",
      name: "Agent Spec",
      cwd: path.join(integrationsRoot, "agent-spec/python/examples"),
      env: { PORT: 8027 },
    },
  ],
  agno: [
    {
      command: "uv run dev",
      name: "Agno",
      cwd: path.join(integrationsRoot, "agno/python/examples"),
      env: { PORT: 8002 },
    },
  ],
  "crew-ai": [
    {
      command: "uv run dev",
      name: "CrewAI",
      cwd: path.join(integrationsRoot, "crew-ai/python/examples"),
      env: { PORT: 8003 },
    },
  ],
  "langgraph-fastapi": [
    {
      command: "uv run dev",
      name: "LG FastAPI",
      cwd: path.join(integrationsRoot, "langgraph/python/examples"),
      env: { PORT: 8004 },
    },
  ],
  "langgraph-platform-python": [
    {
      command: `pnpx @langchain/langgraph-cli@${LANGGRAPH_CLI_VERSION} dev --no-browser --host 127.0.0.1 --port 8005`,
      name: "LG Platform Py",
      cwd: path.join(integrationsRoot, "langgraph/python/examples"),
      env: {
        PORT: 8005,
        // langgraph-api 0.7.97 requires DATABASE_URI at import time,
        // breaking the in-memory dev server. Pin until upstream fixes it.
        UV_CONSTRAINT: path.join(
          integrationsRoot,
          "langgraph/python/examples/constraints.txt",
        ),
      },
    },
  ],
  "langgraph-platform-typescript": [
    {
      command: `pnpx @langchain/langgraph-cli@${LANGGRAPH_CLI_VERSION} dev --no-browser --host 127.0.0.1 --port 8006`,
      name: "LG Platform TS",
      cwd: path.join(integrationsRoot, "langgraph/typescript/examples"),
      env: { PORT: 8006 },
    },
  ],
  langroid: [
    {
      command: "uv run dev",
      name: "Langroid",
      cwd: path.join(integrationsRoot, "langroid/python/examples"),
      env: { PORT: 8021 },
    },
  ],
  "llama-index": [
    {
      command: "uv run dev",
      name: "Llama Index",
      cwd: path.join(integrationsRoot, "llama-index/python/examples"),
      env: { PORT: 8007 },
    },
  ],
  mastra: [
    {
      command: "npm run dev",
      name: "Mastra",
      cwd: path.join(integrationsRoot, "mastra/typescript/examples"),
      env: {
        PORT: 8008,
        OPENAI_API_KEY: process.env.OPENAI_API_KEY || "test-key",
        ...(!process.env.OPENAI_API_KEY && {
          OPENAI_BASE_URL: "http://localhost:5555/v1",
        }),
      },
    },
  ],
  "pydantic-ai": [
    {
      command: "uv run dev",
      name: "Pydantic AI",
      cwd: path.join(integrationsRoot, "pydantic-ai/python/examples"),
      env: { PORT: 8009 },
    },
  ],
  "aws-strands": [
    {
      command: "poetry run dev",
      name: "AWS Strands",
      cwd: path.join(integrationsRoot, "aws-strands/python/examples"),
      env: { PORT: 8017, STRANDS_DEMO_FIXED_WEATHER: "1" },
    },
  ],
  "aws-strands-harness": [
    {
      command: "poetry run dev-harness",
      name: "AWS Strands Harness",
      cwd: path.join(integrationsRoot, "aws-strands/python/examples"),
      env: { PORT: 8033, STRANDS_DEMO_FIXED_WEATHER: "1" },
    },
  ],
  "aws-strands-typescript": [
    {
      command: "pnpm run dojo",
      name: "AWS Strands (TypeScript)",
      cwd: path.join(integrationsRoot, "aws-strands/typescript/examples"),
      env: { PORT: 8022, STRANDS_DEMO_FIXED_WEATHER: "1" },
    },
  ],
  "adk-middleware": [
    {
      command: "uv run dev",
      name: "ADK Middleware",
      cwd: path.join(integrationsRoot, "adk-middleware/python/examples"),
      env: { PORT: 8010 },
    },
  ],
  antigravity: [
    {
      command: "uv run dev",
      name: "Antigravity",
      cwd: path.join(integrationsRoot, "antigravity/python/examples"),
      env: {
        PORT: 8029,
        // The harness wants GEMINI_API_KEY even against aimock (it ignores
        // the value), and AIMOCK_CONTEXT scopes the Antigravity fixtures.
        GEMINI_API_KEY: process.env.GEMINI_API_KEY || "fake-gemini-key",
        AIMOCK_CONTEXT: "antigravity",
      },
    },
  ],
  "a2a-middleware": [
    {
      command: "uv run buildings_management.py",
      name: "A2A Middleware: Buildings Management",
      cwd: path.join(middlewaresRoot, "a2a-middleware/examples"),
      env: { PORT: 8011 },
    },
    {
      command: "uv run finance.py",
      name: "A2A Middleware: Finance",
      cwd: path.join(middlewaresRoot, "a2a-middleware/examples"),
      env: { PORT: 8012 },
    },
    {
      command: "uv run it.py",
      name: "A2A Middleware: IT",
      cwd: path.join(middlewaresRoot, "a2a-middleware/examples"),
      env: { PORT: 8013 },
    },
    {
      command: "uv run orchestrator.py",
      name: "A2A Middleware: Orchestrator",
      cwd: path.join(middlewaresRoot, "a2a-middleware/examples"),
      env: { PORT: 8014 },
    },
  ],
  "openai-agents-python": [
    {
      command: "uv run dev",
      name: "OpenAI Agents SDK (Python)",
      cwd: path.join(integrationsRoot, "openai-agents/python/examples"),
      env: { PORT: 8031 },
    },
  ],
  "claude-agent-sdk-python": [
    {
      command: "uv run dev",
      name: "Claude Agent SDK (Python)",
      cwd: path.join(integrationsRoot, "claude-agent-sdk/python/examples"),
      env: {
        PORT: 8019,
        ANTHROPIC_API_KEY:
          process.env.ANTHROPIC_API_KEY ||
          "sk-ant-api03-test-key-for-llmock-000000000000000000000000000000000000000000000000-000000000000AA",
        ...(!process.env.ANTHROPIC_API_KEY && {
          ANTHROPIC_BASE_URL: "http://localhost:5555",
        }),
      },
    },
  ],
  "claude-agent-sdk-typescript": [
    {
      command: "npx tsx examples/server.ts",
      name: "Claude Agent SDK (TypeScript)",
      cwd: path.join(integrationsRoot, "claude-agent-sdk/typescript"),
      env: {
        PORT: 8020,
        ANTHROPIC_API_KEY:
          process.env.ANTHROPIC_API_KEY ||
          "sk-ant-api03-test-key-for-llmock-000000000000000000000000000000000000000000000000-000000000000AA",
        ...(!process.env.ANTHROPIC_API_KEY && {
          ANTHROPIC_BASE_URL: "http://localhost:5555",
        }),
      },
    },
  ],
  "claude-managed-agents-dotnet": [
    {
      // With a real key, provision the example agents (idempotent) before
      // serving. Keyless (e2e), serve the checked-in fake ids instead: see
      // managedAgentsEnv().
      command: managedAgentsCommand(
        "dotnet run --project AGUIDojoServer/AGUIDojoServer.csproj --no-build -- setup",
        'dotnet run --project AGUIDojoServer/AGUIDojoServer.csproj --urls "http://localhost:8026" --no-build',
      ),
      name: "Claude Managed Agents (.NET)",
      cwd: path.join(integrationsRoot, "claude-managed-agents/dotnet/examples"),
      env: {
        PORT: 8026,
        ...managedAgentsEnv(),
      },
    },
  ],
  "claude-managed-agents-python": [
    {
      // See claude-managed-agents-dotnet above.
      command: managedAgentsCommand("uv run python setup.py", "uv run dev"),
      name: "Claude Managed Agents (Python)",
      cwd: path.join(integrationsRoot, "claude-managed-agents/python/examples"),
      env: {
        PORT: 8025,
        ...managedAgentsEnv(),
      },
    },
  ],
  "claude-managed-agents-typescript": [
    {
      // See claude-managed-agents-dotnet above.
      command: managedAgentsCommand("npx tsx examples/setup.ts", "npx tsx examples/server.ts"),
      name: "Claude Managed Agents (TypeScript)",
      cwd: path.join(integrationsRoot, "claude-managed-agents/typescript"),
      env: {
        PORT: 8024,
        ...managedAgentsEnv(),
      },
    },
  ],
  "byteplus-managed-agents-typescript": [
    {
      command: "pnpm exec tsx examples/server.ts",
      name: "BytePlus Managed Agents (TypeScript)",
      cwd: path.join(integrationsRoot, "byteplus-managed-agents/typescript"),
      env: {
        HOST: "127.0.0.1", PORT: 8032,
        ...byteplusAuthEnv,
        ...(byteplusFake ? {
          ARK_API_KEY: "byteplus-local-session-fake",
          BYTEPLUS_MANAGED_AGENTS_BASE_URL: `http://localhost:${AIMOCK_PORT}/byteplus/api/v3`,
          BYTEPLUS_MANAGED_AGENT_IDS: JSON.stringify(byteplusFakeIds),
          BYTEPLUS_ENVIRONMENT_ID: "env_byteplus_fake",
          BYTEPLUS_ENABLE_SHARED_STATE: "1",
        } : {}),
      },
    },
  ],
  "cloudflare-agents": [
    {
      // wrangler dev runs the Worker on a local workerd with a local Durable
      // Object store; no Cloudflare account or network access is needed.
      command: "pnpm run dojo",
      name: "Cloudflare Agents",
      cwd: path.join(
        integrationsRoot,
        "community/cloudflare-agents/typescript/examples",
      ),
      env: { PORT: 8030 },
    },
  ],
  "microsoft-agent-framework-python": [
    {
      command: "uv run dev",
      name: "Microsoft Agent Framework (Python)",
      cwd: path.join(
        integrationsRoot,
        "microsoft-agent-framework/python/examples",
      ),
      env: { PORT: 8015 },
    },
  ],
  "microsoft-agent-framework-dotnet": [
    {
      command:
        'dotnet run --project AGUIDojoServer/AGUIDojoServer.csproj --urls "http://localhost:8016" --no-build',
      name: "Microsoft Agent Framework (.NET)",
      cwd: path.join(
        integrationsRoot,
        "microsoft-agent-framework/dotnet/examples",
      ),
      env: { PORT: 8016 },
    },
  ],
  "ag-ui-dotnet": [
    {
      command:
        'dotnet run --project AGUIDojoServer/AGUIDojoServer.csproj --urls "http://localhost:8023" --no-build',
      name: "AG-UI .NET SDK",
      cwd: path.join(gitRoot, "sdks/dotnet/samples/AGUIClientServer"),
      env: { PORT: 8023 },
    },
  ],
  "spring-ai": [
    {
      command: "java -jar target/spring-ai-dojo-server.jar",
      name: "Spring AI",
      cwd: path.join(integrationsRoot, "community/spring-ai/java/examples"),
      env: { PORT: 8028 },
    },
  ],
  dojo: [
    {
      command: "pnpm run start",
      name: "Dojo",
      cwd: path.join(gitRoot, "apps/dojo"),
      env: {
        PORT: 9999,
        AG2_URL: "http://localhost:8018",
        AGENT_SPEC_URL: "http://localhost:8027",
        SERVER_STARTER_URL: "http://localhost:8000",
        SERVER_STARTER_ALL_FEATURES_URL: "http://localhost:8001",
        AGNO_URL: "http://localhost:8002",
        CREW_AI_URL: "http://localhost:8003",
        LANGGRAPH_FAST_API_URL: "http://localhost:8004",
        LANGGRAPH_PYTHON_URL: "http://localhost:8005",
        LANGGRAPH_TYPESCRIPT_URL: "http://localhost:8006",
        LLAMA_INDEX_URL: "http://localhost:8007",
        MASTRA_URL: "http://localhost:8008",
        PYDANTIC_AI_URL: "http://localhost:8009",
        ADK_MIDDLEWARE_URL: "http://localhost:8010",
        A2A_MIDDLEWARE_BUILDINGS_MANAGEMENT_URL: "http://localhost:8011",
        A2A_MIDDLEWARE_FINANCE_URL: "http://localhost:8012",
        A2A_MIDDLEWARE_IT_URL: "http://localhost:8013",
        A2A_MIDDLEWARE_ORCHESTRATOR_URL: "http://localhost:8014",
        AGENT_FRAMEWORK_PYTHON_URL: "http://localhost:8015",
        AGENT_FRAMEWORK_DOTNET_URL: "http://localhost:8016",
        AGUI_DOTNET_URL: "http://localhost:8023",
        AWS_STRANDS_URL: "http://localhost:8017",
        AWS_STRANDS_TYPESCRIPT_URL: "http://localhost:8022",
        AWS_STRANDS_HARNESS_URL: "http://localhost:8033",
        CLAUDE_AGENT_SDK_PYTHON_URL: "http://localhost:8019",
        CLAUDE_AGENT_SDK_TYPESCRIPT_URL: "http://localhost:8020",
        CLAUDE_MANAGED_AGENTS_DOTNET_URL: "http://localhost:8026",
        CLAUDE_MANAGED_AGENTS_PYTHON_URL: "http://localhost:8025",
        CLAUDE_MANAGED_AGENTS_TYPESCRIPT_URL: "http://localhost:8024",
        BYTEPLUS_MANAGED_AGENTS_TYPESCRIPT_URL: "http://localhost:8032",
        ...byteplusAuthEnv,
        LANGROID_URL: "http://localhost:8021",
        SPRING_AI_URL: "http://localhost:8028",
        CLOUDFLARE_AGENTS_URL: "http://localhost:8030",
        OPENAI_AGENTS_PYTHON_URL: "http://localhost:8031",
        ...adkJsEnv,
        ...watsonxEnv,
        NEXT_PUBLIC_CUSTOM_DOMAIN_TITLE:
          "cpkdojo.local___CopilotKit Feature Viewer",
      },
    },
  ],
  "dojo-dev": [
    {
      command: byteplusFake || process.env.BYTEPLUS_BROWSER_LIVE_TESTS === "1"
        ? "pnpm exec nx run demo-viewer:dev"
        : "pnpm run dev --filter=demo-viewer...",
      name: "Dojo (dev)",
      cwd: gitRoot,
      env: {
        PORT: 9999,
        AG2_URL: "http://localhost:8018",
        AGENT_SPEC_URL: "http://localhost:8027",
        SERVER_STARTER_URL: "http://localhost:8000",
        SERVER_STARTER_ALL_FEATURES_URL: "http://localhost:8001",
        AGNO_URL: "http://localhost:8002",
        CREW_AI_URL: "http://localhost:8003",
        LANGGRAPH_FAST_API_URL: "http://localhost:8004",
        LANGGRAPH_PYTHON_URL: "http://localhost:8005",
        LANGGRAPH_TYPESCRIPT_URL: "http://localhost:8006",
        LLAMA_INDEX_URL: "http://localhost:8007",
        MASTRA_URL: "http://localhost:8008",
        PYDANTIC_AI_URL: "http://localhost:8009",
        ADK_MIDDLEWARE_URL: "http://localhost:8010",
        A2A_MIDDLEWARE_BUILDINGS_MANAGEMENT_URL: "http://localhost:8011",
        A2A_MIDDLEWARE_FINANCE_URL: "http://localhost:8012",
        A2A_MIDDLEWARE_IT_URL: "http://localhost:8013",
        A2A_MIDDLEWARE_ORCHESTRATOR_URL: "http://localhost:8014",
        AGENT_FRAMEWORK_PYTHON_URL: "http://localhost:8015",
        AGENT_FRAMEWORK_DOTNET_URL: "http://localhost:8016",
        AGUI_DOTNET_URL: "http://localhost:8023",
        AWS_STRANDS_URL: "http://localhost:8017",
        AWS_STRANDS_TYPESCRIPT_URL: "http://localhost:8022",
        AWS_STRANDS_HARNESS_URL: "http://localhost:8033",
        CLAUDE_AGENT_SDK_PYTHON_URL: "http://localhost:8019",
        CLAUDE_AGENT_SDK_TYPESCRIPT_URL: "http://localhost:8020",
        CLAUDE_MANAGED_AGENTS_DOTNET_URL: "http://localhost:8026",
        CLAUDE_MANAGED_AGENTS_PYTHON_URL: "http://localhost:8025",
        CLAUDE_MANAGED_AGENTS_TYPESCRIPT_URL: "http://localhost:8024",
        BYTEPLUS_MANAGED_AGENTS_TYPESCRIPT_URL: "http://localhost:8032",
        ...byteplusAuthEnv,
        LANGROID_URL: "http://localhost:8021",
        SPRING_AI_URL: "http://localhost:8028",
        CLOUDFLARE_AGENTS_URL: "http://localhost:8030",
        OPENAI_AGENTS_PYTHON_URL: "http://localhost:8031",
        ...adkJsEnv,
        ...watsonxEnv,
        NEXT_PUBLIC_CUSTOM_DOMAIN_TITLE:
          "cpkdojo.local___CopilotKit Feature Viewer",
      },
    },
  ],
};

function printDryRunServices(procs) {
  console.log("Dry run - would start the following services:");
  procs.forEach((proc) => {
    console.log(`  - ${proc.name} (${proc.cwd})`);
    console.log(`    Command: ${proc.command}`);
    console.log(`    Environment variables:`);
    if (proc.env) {
      Object.entries(proc.env).forEach(([key, value]) => {
        console.log(`      ${key}: ${/(SECRET|TOKEN|API_KEY)/.test(key) ? "<redacted>" : value}`);
      });
    } else {
      console.log("      No environment variables specified.");
    }
    console.log("");
  });
  process.exit(0);
}

async function main() {
  // determine selection
  let selectedKeys = Object.keys(ALL_SERVICES);
  if (onlyList && onlyList.length) {
    selectedKeys = onlyList;
  }
  if (excludeList && excludeList.length) {
    selectedKeys = selectedKeys.filter((k) => !excludeList.includes(k));
  }

  if (selectedKeys.includes("dojo") && selectedKeys.includes("dojo-dev")) {
    selectedKeys = selectedKeys.filter((x) => x != "dojo-dev");
  }

  const byteplusKey = "byteplus-managed-agents-typescript";
  if (selectedKeys.includes(byteplusKey)) {
    if (byteplusFake && process.env.BYTEPLUS_BROWSER_LIVE_TESTS === "1") {
      console.error("Conflicting BytePlus modes: disable fake mode before opting into live browser tests.");
      process.exitCode = 1;
      return;
    }
    const problems = byteplusConfigurationProblems();
    if (problems.length) {
      const message = `BytePlus requires: ${problems.join(", ")}`;
      if (onlyList?.includes(byteplusKey)) {
        console.error(message);
        process.exitCode = 1;
        return;
      }
      console.warn(`Skipping unconfigured ${byteplusKey}. ${message}`);
      selectedKeys = selectedKeys.filter((key) => key !== byteplusKey);
    }
  }

  // LLMock: inject OPENAI_BASE_URL, OPENAI_API_BASE, and OPENAI_API_KEY
  // defaults so all framework agents route OpenAI API calls to the mock server
  // when running.  OPENAI_API_BASE is the legacy env var used by llama-index
  // (via resolve_openai_credentials) and litellm (used by crew-ai).
  const openaiEnvDefaults = {
    OPENAI_BASE_URL: process.env.OPENAI_BASE_URL || "http://localhost:5555/v1",
    OPENAI_API_BASE: process.env.OPENAI_API_BASE || "http://localhost:5555/v1",
    OPENAI_API_KEY: process.env.OPENAI_API_KEY || "sk-mock",
    OPENAI_CHAT_MODEL_ID: process.env.OPENAI_CHAT_MODEL_ID || "gpt-4o",
  };

  // LLMock: inject GOOGLE_GEMINI_BASE_URL so ADK middleware agents (which keep
  // their native Gemini model strings) route to the mock server via the genai
  // client's built-in env var support. No /v1 suffix — the genai client appends
  // the full /v1beta/models/{model}:generateContent path itself.
  const geminiEnvDefaults = {
    GOOGLE_GEMINI_BASE_URL:
      process.env.GOOGLE_GEMINI_BASE_URL || "http://localhost:5555",
    GOOGLE_API_KEY: process.env.GOOGLE_API_KEY || "fake-gemini-key",
  };

  // Build processes, warn for unknown keys
  const procs = [];
  for (const key of selectedKeys) {
    const svcs = ALL_SERVICES[key];
    if (!svcs || svcs.length === 0) {
      console.warn(`Skipping unknown service: ${key}`);
      continue;
    }
    for (const svc of svcs) {
      svc.env = { ...openaiEnvDefaults, ...geminiEnvDefaults, ...svc.env };
    }
    procs.push(...svcs);
  }

  if (dryRun) {
    printDryRunServices(procs);
    return;
  }

  console.log("Starting services: ", procs.map((p) => p.name).join(", "));

  const { result } = concurrently(procs, {
    killOthersOn: ["failure", "success"],
  });

  await result
    .then(() => process.exit(0))
    .catch(() => {
      // concurrently's rejection contains command objects, including their env.
      console.error("One or more Dojo services failed; see service output above.");
      process.exit(1);
    });
}

if (require.main === module) {
  main().catch(() => {
    console.error("Unable to start Dojo services; check configuration and service selection.");
    process.exitCode = 1;
  });
}

module.exports = { main };
