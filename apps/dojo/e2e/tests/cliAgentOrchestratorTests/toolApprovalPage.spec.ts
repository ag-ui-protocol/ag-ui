import type { Page } from "@playwright/test";
import { expect, test } from "../../test-isolation-helper";
import {
  awaitLLMResponseDone,
  gotoAndAwaitRuntimeInfo,
  sendChatMessage,
} from "../../utils/copilot-actions";

// These run against the stub in
// integrations/cli-agent-orchestrator/scripts/ci-stub-server.mjs, which plays
// CAO's AG-UI run plane: the first run ends with an interrupt outcome for a
// terminal waiting at a permission prompt, and a run that resumes it with
// `{ approved }` ends with success. They test the Dojo page against that
// contract. The check against a real cao-server and Claude Code is
// integrations/cli-agent-orchestrator/scripts/e2e-local.sh.

const PAGE = "/cli-agent-orchestrator/feature/tool_approval";

async function requestApprovals(page: Page) {
  await gotoAndAwaitRuntimeInfo(page, PAGE);
  await sendChatMessage(page, "Check which agents have a pending approval.");
  await awaitLLMResponseDone(page);
  const card = page.getByTestId("approval-card");
  await expect(card).toBeVisible();
  await expect(card).toContainText("claude-code:permission_request");
  await expect(card).toContainText("claude_code in terminal stub0001");
  return card;
}

test("[CLI Agent Orchestrator] A waiting terminal shows an approval card", async ({
  page,
}) => {
  test.slow();
  const card = await requestApprovals(page);
  await expect(card.getByTestId("approval-approve")).toBeEnabled();
  await expect(card.getByTestId("approval-reject")).toBeEnabled();
});

test("[CLI Agent Orchestrator] Approve clears the card and the resumed run completes", async ({
  page,
}) => {
  test.slow();
  const card = await requestApprovals(page);

  await card.getByTestId("approval-approve").click();
  await awaitLLMResponseDone(page);
  await expect(card).toBeHidden();
  await expect(page.getByText("Approved: the agent continues.")).toBeVisible();
});

test("[CLI Agent Orchestrator] Reject clears the card and the resumed run completes", async ({
  page,
}) => {
  test.slow();
  const card = await requestApprovals(page);

  // Reject sends { approved: false }. The stub answers that and a "cancelled"
  // entry the same way ("Rejected"), so this test does not tell them apart.
  await card.getByTestId("approval-reject").click();
  await awaitLLMResponseDone(page);
  await expect(card).toBeHidden();
  await expect(page.getByText("Rejected: the agent was denied.")).toBeVisible();
});

test("[CLI Agent Orchestrator] With nothing pending no approval card is shown", async ({
  page,
}) => {
  test.slow();
  await gotoAndAwaitRuntimeInfo(page, PAGE);
  // Precondition: nothing is shown before any run.
  await expect(page.getByTestId("approval-card")).toHaveCount(0);

  await sendChatMessage(page, "Is there anything waiting? Nothing pending?");
  await awaitLLMResponseDone(page);
  await expect(
    page.getByText("No agents are waiting on an approval."),
  ).toBeVisible();
  await expect(page.getByTestId("approval-card")).toHaveCount(0);
});
