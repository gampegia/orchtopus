// What the e2e specs do on the session screen: pick a session, find its decision card and press
// the hold button with a real pointer. Shared by the needs-you flows and the secret sweep.
import { expect, type Locator, type Page } from '@playwright/test';

export function sessionRow(page: Page, task: string): Locator {
  return page
    .getByRole('navigation', { name: 'Sessions' })
    .getByRole('option', { name: new RegExp(task) });
}

/** The decision card above the selected session. */
export function caseCard(page: Page): Locator {
  return page.locator('.case-region .case-card');
}

export async function selectSession(page: Page, task: string): Promise<void> {
  await sessionRow(page, task).click();
  await expect(page.getByRole('main').locator('.session-header')).toContainText(task);
}

/** Pointer down on the hold button, `ms` later up again. */
export async function holdButton(page: Page, button: Locator, ms: number): Promise<void> {
  const box = await button.boundingBox();
  if (box === null) throw new Error('hold button not on screen');
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(ms);
  await page.mouse.up();
}
