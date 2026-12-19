import {
  test,
  expect,
  getRecordedProtocolStreams,
} from "../../test-isolation-helper";
import {
  agenticChatSuite,
  backendToolRenderingSuite,
} from "../claudeManagedAgentsShared/lane";
import { AgenticChatPage } from "../../featurePages/AgenticChatPage";
import { ToolBaseGenUIPage } from "../../featurePages/ToolBaseGenUIPage";
import type { Page, Request } from "@playwright/test";
import { PROTOCOL_VERSION } from "@ag-ui/core";
import { parseEventTraceSse } from "../../lib/event-trace-events";
import { awaitLLMResponseDone } from "../../utils/copilot-actions";
import { expectNewInlineHaiku, snapshotInlineHaikus } from "./haiku";

test.skip(
  process.env.BYTEPLUS_MANAGED_AGENTS_FAKE !== "1" ||
    process.env.BYTEPLUS_BROWSER_LIVE_TESTS === "1",
  "Explicit BytePlus fake mode required; never run demo fixtures against hosted agents",
);

const lane = {
  label: "BytePlus Managed Agents TypeScript",
  integrationId: "byteplus-managed-agents-typescript",
};
agenticChatSuite(lane);
backendToolRenderingSuite(lane);

test(`[${lane.label}] Haiku generation and display verification`, async ({
  page,
}) => {
  await page.goto(`/${lane.integrationId}/feature/tool_based_generative_ui`);
  const haiku = new ToolBaseGenUIPage(page);
  await expect(haiku.haikuAgentIntro).toBeVisible();
  const initial = await snapshotInlineHaikus(page);
  await haiku.generateHaiku('Generate Haiku for "I will always win"');
  await expectNewInlineHaiku(page, initial);
});

test(`[${lane.label}] Haiku generation and UI consistency for two different prompts`, async ({
  page,
}) => {
  await page.goto(`/${lane.integrationId}/feature/tool_based_generative_ui`);
  const haiku = new ToolBaseGenUIPage(page);
  await expect(haiku.haikuAgentIntro).toBeVisible();
  const initial = await snapshotInlineHaikus(page);
  await haiku.generateHaiku('Generate Haiku for "I will always win"');
  await expectNewInlineHaiku(page, initial);
  const afterFirst = await snapshotInlineHaikus(page);
  await haiku.generateHaiku('Generate Haiku for "The moon shines bright"');
  await expectNewInlineHaiku(page, afterFirst);
});

const runtimeUrl = `/api/copilotkit/${lane.integrationId}`;
type RunScope = { threadId: string; runId: string };

function isRuntimeInfo(request: Request): boolean {
  const pathname = new URL(request.url()).pathname;
  return (request.method() === "GET" && pathname === `${runtimeUrl}/info`) ||
    (request.method() === "POST" && pathname === runtimeUrl &&
      request.postDataJSON()?.method === "info");
}

function runScope(request: Request): RunScope | undefined {
  if (
    request.method() !== "POST" ||
    !new URL(request.url()).pathname.startsWith(runtimeUrl)
  )
    return undefined;
  const payload = request.postDataJSON();
  if (
    payload?.method !== "agent/run" &&
    !/\/agent\/[^/]+\/run\/?$/.test(new URL(request.url()).pathname)
  )
    return undefined;
  const input = payload.body ?? payload;
  return { threadId: input.threadId, runId: input.runId };
}

test("[BytePlus] each prompt stays before its own streamed reply across turns", async ({ page }) => {
  const info = page.waitForResponse((response) => isRuntimeInfo(response.request()) && response.ok());
  await page.goto(`/${lane.integrationId}/feature/agentic_chat`);
  await info;
  const chat = new AgenticChatPage(page);
  await chat.sendMessage("Hi, my name is Alex");
  await chat.sendMessage("What is my name?");
  const messages = page.getByTestId("copilot-chat").locator(
    '[data-testid="copilot-user-message"], [data-testid="copilot-assistant-message"]',
  );
  await expect(messages).toHaveCount(4);
  expect(await messages.evaluateAll((items) =>
    items.map((item) => item.getAttribute("data-testid")),
  )).toEqual([
    "copilot-user-message", "copilot-assistant-message",
    "copilot-user-message", "copilot-assistant-message",
  ]);
  await expect(messages.nth(0)).toContainText("Hi, my name is Alex");
  await expect(messages.nth(1)).toContainText("Hello from BytePlus");
  await expect(messages.nth(2)).toContainText("What is my name?");
  await expect(messages.nth(3)).toContainText("Your name is Alex");
});

test("[BytePlus] failed UI Stop preserves the stream until explicit Retry Stop and reuses the conversation", async ({
  page,
}) => {
  await page.goto(`/${lane.integrationId}/feature/agentic_chat`);
  const chat = new AgenticChatPage(page);
  await expect(chat.chatInput).toBeVisible();
  const runs: RunScope[] = [];
  const stops: RunScope[] = [];
  const finishedRequests = new Set<Request>();
  const failedRequests = new Set<Request>();
  page.on("request", (request) => {
    const scope = runScope(request);
    if (scope) runs.push(scope);
  });
  page.on("requestfinished", (request) => finishedRequests.add(request));
  page.on("requestfailed", (request) => failedRequests.add(request));
  await page.route(`**${runtimeUrl}`, async (route) => {
    const payload = route.request().postDataJSON();
    if (payload?.method !== "agent/stop") {
      await route.continue();
      return;
    }
    stops.push({
      threadId: payload.params.threadId,
      runId: payload.body.runId,
    });
    if (stops.length === 1) {
      // Fail before native submission; only explicit Retry may reach the server.
      await route.fulfill({
        status: 503,
        json: { error: "Stop submission unavailable" },
      });
      return;
    }
    await route.continue();
  });

  const firstResponse = page.waitForResponse(
    (response) => Boolean(runScope(response.request())),
    { timeout: 30_000 },
  );
  await chat.chatInput.fill("My name is Alex. Keep running until I stop");
  await chat.sendButton.click();
  const stream = await firstResponse;
  expect(stream.status()).toBe(200);
  const original = runScope(stream.request())!;
  await chat.assertAgentReplyVisible(/Running until you explicitly stop/);
  const chatContainer = page.getByTestId("copilot-chat");
  await expect(chatContainer).toHaveAttribute("data-copilot-running", "true");
  await page.getByRole("button", { name: "Stop", exact: true }).click();

  const retry = page.getByRole("button", { name: "Retry Stop", exact: true });
  const stopError = page.getByRole("alert").filter({ has: retry });
  await expect(stopError).toContainText("Cancellation is not confirmed");
  await expect(retry).toBeEnabled();
  await expect(chatContainer).toHaveAttribute("data-copilot-running", "true");
  await chat.assertAgentReplyVisible(/Running until you explicitly stop/);
  expect(stops).toEqual([original]);
  expect(runs).toEqual([original]);
  expect(finishedRequests.has(stream.request())).toBe(false);
  expect(failedRequests.has(stream.request())).toBe(false);

  const retryResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === runtimeUrl &&
      response.request().postDataJSON()?.method === "agent/stop",
  );
  await retry.click();
  const accepted = await retryResponse;
  expect(accepted.status()).toBe(200);
  expect(await accepted.json()).toMatchObject({ stopped: true });
  await expect(chatContainer).toHaveAttribute("data-copilot-running", "false");
  await expect(retry).toBeHidden();
  await expect(stopError).toBeHidden();

  // The shared recorder retains actual bytes even when Chromium evicts SSE bodies.
  await expect
    .poll(
      () =>
        getRecordedProtocolStreams(page).filter(
          (item) => item.responded && item.ended,
        ).length,
    )
    .toBe(1);
  const recorded = getRecordedProtocolStreams(page).filter(
    (item) => item.responded,
  );
  expect(recorded).toHaveLength(1);
  expect(recorded[0].outcome).toBe("complete");
  const events = parseEventTraceSse(recorded[0].body);
  expect(events.filter((event) => event.type === "RUN_STARTED")).toEqual([
    expect.objectContaining(original),
  ]);
  expect(events.filter((event) => event.type === "RUN_FINISHED")).toEqual([
    expect.objectContaining({ ...original, outcome: { type: "cancelled" } }),
  ]);
  expect(events.some((event) => event.type === "RUN_ERROR")).toBe(false);
  expect(stops).toEqual([original, original]);
  expect(runs).toEqual([original]);

  await chat.sendMessage("What is my name?");
  await chat.assertAgentReplyVisible(/Your name is Alex/);
  expect(runs).toHaveLength(2);
  expect(runs[1].threadId).toBe(original.threadId);
  expect(runs[1].runId).not.toBe(original.runId);
  expect(stops).toHaveLength(2);
});

test("[BytePlus] concurrent cookie-less first runs in two tabs retain both capability owners", async ({
  page,
  context,
}) => {
  const otherPage = await context.newPage();
  const pages = [page, otherPage];
  const chats = pages.map((tab) => new AgenticChatPage(tab));
  await Promise.all(
    pages.map((tab) => tab.goto(`/${lane.integrationId}/feature/agentic_chat`)),
  );
  await Promise.all(chats.map((chat) => expect(chat.chatInput).toBeVisible()));
  // Discovery is complete; each first run must establish its own capability.
  await context.clearCookies();
  const firstRuns = new Map<Page, RunScope>();
  const runs = new Map<Page, RunScope[]>();
  let release!: () => void;
  const bothArrived = new Promise<void>((resolve) => {
    release = resolve;
  });
  await context.route(`**${runtimeUrl}**`, async (route) => {
    const scope = runScope(route.request());
    if (!scope) {
      await route.continue();
      return;
    }
    const tab = route.request().frame().page();
    const tabRuns = runs.get(tab) ?? [];
    tabRuns.push(scope);
    runs.set(tab, tabRuns);
    if (firstRuns.has(tab)) {
      await route.continue();
      return;
    }
    firstRuns.set(tab, scope);
    if (firstRuns.size === 2) release();
    await bothArrived;
    // Cookie overrides are supported by fetch, not continue. Forward the real
    // finite run response, including its Set-Cookie, without inventing events.
    const response = await route.fetch({
      headers: { ...(await route.request().allHeaders()), cookie: "" },
    });
    try {
      await route.fulfill({ response });
    } finally {
      await response.dispose();
    }
  });

  const names = ["Alex", "Jordan"];
  await Promise.all(
    chats.map((chat, index) => chat.sendMessage(`My name is ${names[index]}`)),
  );
  expect(firstRuns.size).toBe(2);
  const scopes = pages.map((tab) => firstRuns.get(tab)!);
  expect(scopes[0].threadId).not.toBe(scopes[1].threadId);
  const capabilities = (await context.cookies()).filter((cookie) =>
    cookie.name.startsWith("byteplus_dojo_identity"),
  );
  // Assert only counts/behavior; capability values must never enter diagnostics.
  expect(capabilities.length).toBe(2);
  const ownedThreads = new Set<number>();
  const baseUrl = new URL(runtimeUrl, page.url()).href;
  try {
    for (const capability of capabilities) {
      await context.clearCookies();
      await context.addCookies([capability]);
      const histories = await Promise.all(
        scopes.map(async (scope) => {
          const response = await context.request.get(
            `${baseUrl}/threads/${encodeURIComponent(scope.threadId)}/messages`,
          );
          expect(response.status()).toBe(200);
          return (await response.json()) as {
            messages: { role: string; content: string }[];
          };
        }),
      );
      const accessible = histories
        .map((history, index) => (history.messages.length ? index : -1))
        .filter((index) => index !== -1);
      expect(accessible).toHaveLength(1);
      const owner = accessible[0];
      ownedThreads.add(owner);
      expect(histories[owner].messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            role: "user",
            content: `My name is ${names[owner]}`,
          }),
        ]),
      );
      expect(histories[1 - owner].messages).toEqual([]);
    }
    expect(ownedThreads.size).toBe(2);
  } finally {
    await context.clearCookies();
    await context.addCookies(capabilities);
  }

  // With both credentials in one jar, each route must select its thread owner.
  await Promise.all(
    scopes.map(async (scope, index) => {
      const response = await context.request.post(baseUrl, {
        data: {
          method: "resource/request",
          params: {
            path: `/threads/${encodeURIComponent(scope.threadId)}/messages`,
            httpMethod: "GET",
          },
        },
      });
      expect(response.status()).toBe(200);
      const history = await response.json();
      expect(history.messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ content: `My name is ${names[index]}` }),
        ]),
      );
    }),
  );
  await Promise.all(chats.map((chat) => chat.sendMessage("What is my name?")));
  for (const [index, chat] of chats.entries()) {
    await chat.assertAgentReplyVisible(
      new RegExp(`Your name is ${names[index]}`),
    );
    expect(runs.get(pages[index])).toHaveLength(2);
    const continued = runs.get(pages[index])![1];
    expect(continued.threadId).toBe(scopes[index].threadId);
    expect(continued.runId).not.toBe(scopes[index].runId);
  }
});

test("[BytePlus] native permission denial requires an explicit user resume", async ({
  page,
}) => {
  await page.goto(`/${lane.integrationId}/feature/human_in_the_loop`);
  const chat = new AgenticChatPage(page);
  await chat.chatInput.fill(
    "Request bash to run exactly: printf AGUI_APPROVAL_PROBE. Ask before execution.",
  );
  await chat.sendButton.click();
  const approval = page.getByTestId("byteplus-approval");
  await expect(approval).toBeVisible();
  await expect(approval).toContainText("printf AGUI_APPROVAL_PROBE");
  await expect(
    approval.getByRole("button", { name: "Allow once" }),
  ).toBeEnabled();
  await approval.getByRole("button", { name: "Deny", exact: true }).click();
  await expect(
    page
      .getByText("Permission denied. No command was executed.", { exact: true })
      .last(),
  ).toBeVisible();
});

test("[BytePlus] failed approval shows recovery and rejects truncated runtime replay without resending", async ({
  page,
}) => {
  await page.goto(`/${lane.integrationId}/feature/human_in_the_loop`);
  let decisions = 0;
  let reconnects = 0;
  await page.route(`**${runtimeUrl}**`, async (route) => {
    const payload = route.request().postDataJSON();
    const input = payload?.body ?? payload;
    if (input?.resume?.length) {
      decisions++;
      await route.fulfill({ status: 503, json: { error: "Decision response unavailable" } });
      return;
    }
    if (payload?.method === "agent/connect" ||
        /\/agent\/[^/]+\/connect\/?$/.test(new URL(route.request().url()).pathname)) {
      reconnects++;
      // Deliberately truncate application replay. This does not simulate native acceptance.
      await route.fulfill({
        contentType: "text/event-stream",
        body: `data: ${JSON.stringify({
          type: "RUN_STARTED", protocolVersion: PROTOCOL_VERSION,
          threadId: input.threadId, runId: "native-replay-without-terminal",
        })}\n\n`,
      });
      return;
    }
    await route.continue();
  });
  const chat = new AgenticChatPage(page);
  await chat.chatInput.fill("Request bash to run exactly: printf AGUI_APPROVAL_PROBE. Ask before execution.");
  await chat.sendButton.click();
  const approval = page.getByTestId("byteplus-approval");
  await expect(approval).toBeVisible();
  await approval.getByRole("button", { name: "Deny", exact: true }).click();
  const reconnect = page.getByRole("button", { name: "Reconnect to runtime history", exact: true });
  await expect(reconnect).toBeVisible();
  await expect(page.getByText(/Do not retry allow or deny from retained metadata/)).toBeVisible();
  expect(decisions).toBe(1);
  await reconnect.click();
  await expect(page.getByText("Reconnection failed. Native status remains unknown.", { exact: true })).toBeVisible();
  expect(reconnects).toBe(1);
  expect(decisions).toBe(1);
});

test("[BytePlus] EOF without a terminal exposes explicit disconnected Stop without claiming completion", async ({
  page,
}) => {
  await page.goto(`/${lane.integrationId}/feature/agentic_chat`);
  let scope: RunScope | undefined;
  const stops: RunScope[] = [];
  await page.route(`**${runtimeUrl}**`, async (route) => {
    const inputScope = runScope(route.request());
    if (inputScope) {
      scope = inputScope;
      // Browser-only truncated stream fixture; no native run is submitted.
      await route.fulfill({
        contentType: "text/event-stream",
        body: `data: ${JSON.stringify({ type: "RUN_STARTED", protocolVersion: PROTOCOL_VERSION, ...scope })}\n\n`,
      });
      return;
    }
    const payload = route.request().postDataJSON();
    if (payload?.method === "agent/stop") {
      stops.push({ threadId: payload.params.threadId, runId: payload.body.runId });
      await route.fulfill({ json: { stopped: true } });
      return;
    }
    await route.continue();
  });
  const chat = new AgenticChatPage(page);
  await chat.chatInput.fill("Exercise a truncated browser stream.");
  await chat.sendButton.click();
  const stop = page.getByRole("button", { name: "Stop disconnected run", exact: true });
  await expect(stop).toBeVisible();
  await expect(page.getByTestId("copilot-chat")).toHaveAttribute("data-copilot-running", "false");
  await stop.click();
  await expect(page.getByText("Cancellation requested. Native acknowledgement is not yet confirmed.", { exact: true })).toBeVisible();
  await expect(stop).toBeVisible();
  await expect(page.getByText(/The run stream is disconnected. Native completion is not confirmed/)).toBeVisible();
  expect(scope).toBeDefined();
  expect(stops).toEqual([scope]);
});

test("[BytePlus] opt-in recipe state commits through the native revision contract", async ({
  page,
}) => {
  await page.goto(`/${lane.integrationId}/feature/shared_state`);
  await expect(page.getByTestId("recipe-card")).toHaveAttribute(
    "data-agent-ready",
    "true",
  );
  await page.getByTestId("improve-button").click();
  await expect(page.locator(".recipe-title-input")).toHaveValue(
    "BytePlus Garden Pasta",
  );
  await awaitLLMResponseDone(page);
});

test("[BytePlus] delayed runtime discovery preserves the user's recipe edit in the first run", async ({ page }) => {
  let release!: () => void;
  const discoveryGate = new Promise<void>((resolve) => { release = resolve; });
  let discoveryArrived = false;
  await page.route(`**${runtimeUrl}**`, async (route) => {
    const request = route.request();
    if (isRuntimeInfo(request)) {
      discoveryArrived = true;
      await discoveryGate;
    }
    await route.continue();
  });
  try {
    await page.goto(`/${lane.integrationId}/feature/shared_state`);
    await expect.poll(() => discoveryArrived).toBe(true);
    const title = page.locator(".recipe-title-input");
    const ingredient = page.locator(".ingredient-name-input").first();
    await title.fill("My edited recipe");
    await ingredient.fill("User-picked spinach");
    await expect(page.getByTestId("improve-button")).toBeDisabled();
    release();
    await expect(page.getByTestId("recipe-card")).toHaveAttribute("data-agent-ready", "true");
    await expect(title).toHaveValue("My edited recipe");
    await expect(ingredient).toHaveValue("User-picked spinach");

    const firstRun = page.waitForRequest((request) => Boolean(runScope(request)));
    await page.getByTestId("improve-button").click();
    const payload = (await firstRun).postDataJSON();
    const state = (payload.body ?? payload).state;
    expect(state.recipe.title).toBe("My edited recipe");
    expect(state.recipe.ingredients[0].name).toBe("User-picked spinach");
    await expect(title).toHaveValue("BytePlus Garden Pasta");
    await awaitLLMResponseDone(page);
    await expect(ingredient).toHaveValue("User-picked spinach");
  } finally {
    release();
  }
});
