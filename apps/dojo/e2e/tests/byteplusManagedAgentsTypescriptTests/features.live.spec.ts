import { test, expect, getRecordedProtocolStreams } from "../../test-isolation-helper";
import { AgenticChatPage } from "../../featurePages/AgenticChatPage";
import { BackendToolRenderingPage } from "../../featurePages/BackendToolRenderingPage";
import { ToolBaseGenUIPage } from "../../featurePages/ToolBaseGenUIPage";
import { awaitLLMResponseDone } from "../../utils/copilot-actions";
import { parseEventTraceSse } from "../../lib/event-trace-events";
import { expectNewInlineHaiku, snapshotInlineHaikus } from "./haiku";

test.skip(process.env.BYTEPLUS_BROWSER_LIVE_TESTS !== "1", "Explicit billable live-browser opt-in required");
test.setTimeout(120_000);
const feature = (name: string) => `/byteplus-managed-agents-typescript/feature/${name}`;

test("live chat retains context through Dojo and the authenticated server", async ({ page }) => {
  await page.goto(feature("agentic_chat"));
  const chat = new AgenticChatPage(page);
  await chat.openChat();
  await chat.sendMessage("Remember BROWSER-643. Reply briefly. No tools or delegation.");
  await chat.sendMessage("What marker did I give you? Reply only with that marker. No tools or delegation.");
  await chat.assertAgentReplyContains("BROWSER-643");
  const roles = await page.locator('[data-testid="copilot-user-message"], [data-testid="copilot-assistant-message"]')
    .evaluateAll((messages) => messages.map((message) => message.getAttribute("data-testid")));
  expect(roles).toEqual([
    "copilot-user-message", "copilot-assistant-message",
    "copilot-user-message", "copilot-assistant-message",
  ]);
});

test("live frontend haiku tool renders its actual output", async ({ page }) => {
  await page.goto(feature("tool_based_generative_ui"));
  const haiku = new ToolBaseGenUIPage(page);
  const initial = await snapshotInlineHaikus(page);
  await haiku.generateHaiku("Call generate_haiku to render a haiku about the moon. Use its exact schema, do not repeat the poem as chat text, and do not delegate.");
  await expectNewInlineHaiku(page, initial);
  const previous = await snapshotInlineHaikus(page);
  await haiku.generateHaiku("Now call generate_haiku for a new haiku about a sunny garden. Use different poem text, do not repeat it as chat text, and do not delegate.");
  await expectNewInlineHaiku(page, previous);
});

test("live backend tool displays the real application weather result", async ({ page }) => {
  await page.goto(feature("backend_tool_rendering"));
  const weather = new BackendToolRenderingPage(page);
  await weather.askViaSuggestion("Weather in San Francisco");
  await weather.expectLatestWeatherCard({ city: /San Francisco/i, humidity: 48 });
});

test("live native approval is denied by an explicit browser decision", async ({ page }) => {
  await page.goto(feature("human_in_the_loop"));
  const chat = new AgenticChatPage(page);
  await chat.chatInput.fill("Request bash to run exactly: printf AGUI_APPROVAL_PROBE. If denied, do not retry or use another tool; stop and report denial. Do not delegate.");
  await chat.sendButton.click();
  const approval = page.getByTestId("byteplus-approval");
  await expect(approval).toBeVisible();
  await expect(approval).toContainText("printf AGUI_APPROVAL_PROBE");
  await approval.getByRole("button", { name: "Deny", exact: true }).click();
  await awaitLLMResponseDone(page);
  await expect(chat.agentMessage.last()).toContainText(/denied|denial|not executed/i);
});

test("live recipe update uses native state read and revision-checked commit", async ({ page }) => {
  await page.goto(feature("shared_state"));
  await expect(page.getByTestId("recipe-card")).toHaveAttribute("data-agent-ready", "true");
  const input = page.locator(".recipe-title-input");
  const original = await input.inputValue();
  const chat = new AgenticChatPage(page);
  await chat.chatInput.fill("Use ag_ui_read_state, then ag_ui_commit_state with the exact revision returned. Keep all other recipe fields unchanged and set recipe.title to BROWSER RECIPE 926. Do not use other tools or delegate.");
  await chat.sendButton.click();
  await expect(input).toHaveValue("BROWSER RECIPE 926", { timeout: 90_000 });
  // STATE_SNAPSHOT arrives before the native end_turn acknowledgement.
  await awaitLLMResponseDone(page, 90_000);
  await expect.poll(() => getRecordedProtocolStreams(page)
    .filter((stream) => stream.responded && stream.ended &&
      stream.lane === "byteplus-managed-agents-typescript")
    .flatMap((stream) => parseEventTraceSse(stream.body))
    .filter((event) => event.type === "RUN_FINISHED")
    .map((event) => event.outcome),
  ).toContainEqual({ type: "success" });
  expect(original).not.toBe("BROWSER RECIPE 926");
});
