import { expect, type Locator, type Page } from "@playwright/test";

function inlineCards(page: Page) {
  return page.getByTestId("copilot-chat").getByTestId("haiku-card");
}

function contents(cards: Locator): Promise<string[]> {
  return cards.evaluateAll((elements) => elements.map((card) => {
    const lines = Array.from(card.querySelectorAll('[data-testid="haiku-japanese-line"]'))
      .map((line) => (line.textContent ?? "").replace(/\s/g, ""));
    return lines.length === 3 && lines.every(Boolean) ? lines.join("") : "";
  }));
}

export function snapshotInlineHaikus(page: Page): Promise<string[]> {
  return contents(inlineCards(page));
}

/** A new carousel slide alone must never satisfy the inline tool-render check. */
export async function expectNewInlineHaiku(
  page: Page,
  previous: string[],
): Promise<void> {
  const cards = inlineCards(page);
  await expect.poll(() => cards.count()).toBeGreaterThan(previous.length);
  let newContent = "";
  let newIndex = -1;
  await expect.poll(async () => {
    const current = await contents(cards);
    newIndex = current.findIndex((content, index) =>
      index >= previous.length && Boolean(content) && !previous.includes(content),
    );
    newContent = current[newIndex] ?? "";
    return newContent;
  }).not.toBe("");
  await expect(cards.nth(newIndex)).toBeVisible();

  const carousel = page.getByTestId("haiku-carousel");
  await expect(carousel).toBeVisible();
  await expect.poll(() => contents(carousel.getByTestId("haiku-card")))
    .toContain(newContent);
}
