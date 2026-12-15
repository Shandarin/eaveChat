import { join } from "node:path";

export const launchOptions = {
  channel: process.env.CHROME_CHANNEL,
  headless: process.env.E2E_HEADED !== "1",
};

let step = 0;
export async function shot(page, label) {
  if (!process.env.E2E_DIR) return;
  const name = String(++step).padStart(3,"0") + "-" + label.replace(/[^\p{L}\p{N}.-]/gu,"-");
  await page.screenshot({
    path: join(process.env.E2E_DIR, name + ".png"),
    fullPage:true, timeout:10000,
    mask:[page.locator('input[type=password]:visible, #cf:visible, #rp:visible, #inference:visible')],
  });
}

export async function failureScreens(browser) {
  if (!process.env.E2E_DIR) return;
  for (const context of browser?.contexts() ?? [])
    for (const page of context.pages())
      await shot(page,"测试失败现场").catch(error => console.warn(error.message));
}
