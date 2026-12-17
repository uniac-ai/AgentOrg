// Provider arrivals and plan changes are independent of agent and list changes.
import assert from "node:assert/strict";
import test from "node:test";
import type { Page } from "@playwright/test";
import {
  agentsRead,
  badge,
  choose,
  type Gateway,
  open,
  panel,
  plus,
  withBrowser,
  withGateway,
} from "./build-kit.ts";
import { choose as section, settings } from "./manage-kit.ts";

withBrowser();

const willow = { executor: "willow", revision: "r1", name: "Willow" };
const cedar = { executor: "cedar", revision: "r2", name: "Cedar" };
const picker = (page: Page) => panel(page).getByRole("combobox", { name: "Execution provider" });
const submit = (page: Page) => panel(page).getByRole("button", { name: "Create", exact: true });
const made = (g: Gateway) => g.calls.filter((c) => c.method === "create");
const waitEnabled = (page: Page) => submit(page).and(page.locator(":enabled")).waitFor();
const waitDisabled = (page: Page) => submit(page).and(page.locator(":disabled")).waitFor();
const startOn = (page: Page) =>
  panel(page).getByRole("button", { name: "Continue with ChatGPT on Willow" });
const cancelOn = (page: Page) =>
  panel(page).getByRole("button", { name: "Cancel sign-in on Willow" });
const connecting = (page: Page) =>
  panel(page).getByRole("button", { name: "Connecting to ChatGPT on Willow" });
const setup = async (gateway: Gateway) => {
  gateway.setAccount("none");
  const page = await open(gateway);
  await agentsRead(page);
  await plus(page).click();
  await panel(page).getByLabel("Name").fill("Skylark");
  return page;
};

test(
  "Empty keeps a named draft through zero providers, late discovery, loss and reattachment",
  withGateway(async (gateway) => {
    gateway.emptyLists();
    gateway.setExecutors([]);
    const page = await setup(gateway);
    await panel(page).getByText("No providers connected.").waitFor();
    await waitDisabled(page);
    assert.equal(await badge(page).textContent(), "Empty");
    const old = gateway.holdReply("creation.catalog");
    gateway.setExecutors([]);
    await old.ready;
    gateway.setExecutors([willow, cedar]);
    await waitEnabled(page);
    assert.equal(await picker(page).inputValue(), "willow");
    old.release();
    await choose(page, "Base", /Code reviewer/);
    await panel(page).getByLabel("Repository").fill("First answer");
    await choose(page, "Base", /Assistant/);
    await picker(page).press("ArrowDown");
    await picker(page).press("Enter");
    assert.equal(await picker(page).inputValue(), "cedar");
    gateway.setExecutors([willow]);
    await panel(page).getByText("Selected provider unavailable.").waitFor();
    await waitDisabled(page);
    assert.equal(await picker(page).getAttribute("title"), "Cedar");
    assert.equal(await panel(page).getByLabel("Name").inputValue(), "Skylark");
    gateway.setExecutors([willow, { ...cedar, revision: "r3" }]);
    await waitEnabled(page);
    assert.equal(await picker(page).inputValue(), "cedar");
    assert.equal(made(gateway).length, 0);
    await submit(page).click();
    await panel(page).waitFor({ state: "detached" });
    const choice = { executor: "cedar", revision: "r3" };
    assert.deepEqual(
      gateway.calls.find((c) => c.slot === "creation" && c.method === "check")?.input.choice,
      choice,
    );
    assert.equal(made(gateway).length, 1);
    const call = made(gateway)[0];
    assert.ok(call);
    assert.equal(call.slot, "creation");
    assert.deepEqual(call.input.choice, choice);
    assert.deepEqual((call.input.request as { stack: unknown }).stack, {
      base: { provider: "bundled", creatable: "assistant" },
      units: [],
    });
    await page.close();
  }),
);

test(
  "a publication change during check or a disconnect invalidates the old submission",
  withGateway(async (gateway) => {
    gateway.setExecutors([willow, cedar]);
    const page = await setup(gateway);
    await picker(page).selectOption({ label: "Cedar" });
    await waitEnabled(page);
    const held = gateway.holdReply("creation.check");
    await submit(page).click();
    await held.ready;
    gateway.setExecutors([willow]);
    await panel(page).getByText("Selected provider unavailable.").waitFor();
    held.release();
    gateway.setExecutors([willow, cedar]);
    await waitEnabled(page);
    gateway.goAway();
    await waitDisabled(page);
    gateway.setExecutors([willow]);
    gateway.goAway(false);
    await panel(page).getByText("Selected provider unavailable.").waitFor();
    assert.equal(await panel(page).getByLabel("Name").inputValue(), "Skylark");
    assert.equal(made(gateway).length, 0);
    await page.close();
  }),
);

test(
  "only an owner click starts plan consent, cancel works immediately, and Create stays separate",
  withGateway(async (gateway) => {
    gateway.setPlan("willow", "signed_out");
    const page = await setup(gateway);
    const start = startOn(page);
    const cancel = cancelOn(page);
    const calls = () => gateway.calls.filter((c) => c.slot === "$plan" && c.method !== "status");
    await start.waitFor();
    await panel(page).getByLabel("Name").press("Enter");
    assert.equal(await submit(page).count(), 0);
    assert.equal(calls().length, 0);
    await start.click();
    await cancel.click();
    await start.click();
    await cancel.waitFor();
    assert.deepEqual(
      calls().map((c) => c.method),
      ["start", "cancel", "start"],
    );
    for (const call of calls())
      assert.deepEqual(call.input, { choice: { executor: "willow", revision: "r1" } });
    gateway.setPlan("willow", "ineligible");
    await panel(page)
      .getByText(/can’t use its ChatGPT plan/)
      .waitFor();
    await start.click();
    await cancel.waitFor();
    gateway.setPlan("willow", "signed_in");
    await waitEnabled(page);
    assert.equal(made(gateway).length, 0);
    await submit(page).click();
    await page.waitForURL(/#\/team\/a-6$/);
    await page.getByText("You're using your ChatGPT plan").waitFor();
    await page.getByRole("link", { name: "Manage usage" }).waitFor();
    await page.getByRole("button", { name: "Dismiss" }).click();
    gateway.setPlan("willow", "signed_out");
    await page.getByRole("button", { name: "Continue with ChatGPT on Skylark" }).click();
    await page.getByRole("button", { name: "Cancel sign-in on Skylark" }).waitFor();
    assert.deepEqual(calls().at(-1)?.input, { agent: "a-6" });
    await page.getByRole("button", { name: "Cancel sign-in on Skylark" }).click();
    await page.getByRole("button", { name: "Continue with ChatGPT on Skylark" }).waitFor();
    assert.equal(calls().at(-1)?.method, "cancel");
    assert.deepEqual(calls().at(-1)?.input, { agent: "a-6" });
    assert.equal(gateway.planCancellations.accepted, 2);
    assert.equal(gateway.planCancellations.rejected, 0);
    await page.close();
  }),
);

test(
  "a pending event before start resolves is followed by a fresh owner status without another event",
  withGateway(async (gateway) => {
    gateway.setPlan("willow", "signed_out");
    const page = await setup(gateway);
    const held = gateway.holdReply("$plan.start");
    await startOn(page).click();
    await held.ready;
    await connecting(page).and(page.locator(":disabled")).waitFor();
    assert.equal(await cancelOn(page).count(), 0);
    // The original action may finish after the component that sent it has gone.
    await panel(page).getByRole("button", { name: "Close", exact: true }).click();
    await panel(page).waitFor({ state: "detached" });
    await plus(page).click();
    await connecting(page).and(page.locator(":disabled")).waitFor();
    const reads = () =>
      gateway.calls.filter((c) => c.slot === "$plan" && c.method === "status").length;
    const before = reads();
    held.release();
    await cancelOn(page).and(page.locator(":enabled")).waitFor();
    assert.ok(reads() > before);
    await cancelOn(page).click();
    await startOn(page).waitFor();
    assert.equal(gateway.planCancellations.accepted, 1);
    assert.equal(made(gateway).length, 0);
    await page.close();
  }),
);

test(
  "only the originating tab can cancel and late cancellation cannot undo completed sign-in",
  withGateway(async (gateway) => {
    gateway.setPlan("willow", "signed_out");
    const owner = await setup(gateway);
    const other = await setup(gateway);
    await startOn(owner).click();
    await cancelOn(owner).and(owner.locator(":enabled")).waitFor();
    await connecting(other).and(other.locator(":disabled")).waitFor();
    assert.equal(await cancelOn(other).count(), 0);
    assert.equal(await submit(other).count(), 0);
    const release = gateway.hold("$plan.cancel");
    await cancelOn(owner).click();
    await cancelOn(owner).and(owner.locator(":disabled")).waitFor();
    gateway.setPlan("willow", "signed_in");
    await waitEnabled(other);
    await waitEnabled(owner);
    const refreshed = gateway.holdReply("$plan.status");
    release();
    await refreshed.ready;
    refreshed.release();
    await waitEnabled(owner);
    assert.equal(gateway.planCancellations.rejected, 1);
    assert.equal(gateway.planCancellations.accepted, 0);
    assert.equal(
      gateway.calls.some((c) => c.slot === "$plan" && c.method === "logout"),
      false,
    );
    assert.equal(made(gateway).length, 0);
    await other.close();
    await owner.close();
  }),
);

test(
  "a delayed cancel cannot end a second sign-in after an ineligible result",
  withGateway(async (gateway) => {
    gateway.setPlan("willow", "signed_out");
    const first = await setup(gateway);
    const next = await setup(gateway);
    await startOn(first).click();
    await connecting(next).waitFor();
    const release = gateway.hold("$plan.cancel");
    await cancelOn(first).click();
    await cancelOn(first).and(first.locator(":disabled")).waitFor();
    gateway.setPlan("willow", "ineligible");
    await panel(next)
      .getByText(/can’t use its ChatGPT plan/)
      .waitFor();
    await startOn(next).click();
    await cancelOn(next).and(next.locator(":enabled")).waitFor();
    await connecting(first).waitFor();
    const refreshed = gateway.holdReply("$plan.status");
    release();
    await refreshed.ready;
    refreshed.release();
    await connecting(first).and(first.locator(":disabled")).waitFor();
    assert.equal(gateway.planCancellations.rejected, 1);
    await cancelOn(next).click();
    await startOn(first).waitFor();
    assert.equal(gateway.planCancellations.accepted, 1);
    assert.equal(made(gateway).length, 0);
    await next.close();
    await first.close();
  }),
);

test(
  "losing and republishing an executor invalidates the pending action and stale status",
  withGateway(async (gateway) => {
    gateway.setPlan("willow", "signed_out");
    const page = await setup(gateway);
    await startOn(page).click();
    await cancelOn(page).and(page.locator(":enabled")).waitFor();
    const stale = gateway.holdReply("$plan.status");
    gateway.setExecutors([willow]);
    await stale.ready;
    gateway.setExecutors([cedar]);
    await panel(page).getByText("Selected provider unavailable.").waitFor();
    await waitDisabled(page);
    assert.equal(await cancelOn(page).count(), 0);
    gateway.setExecutors([{ ...willow, revision: "r3" }, cedar]);
    await connecting(page).and(page.locator(":disabled")).waitFor();
    stale.release();
    gateway.setPlan("willow", "signed_out");
    await startOn(page).click();
    await cancelOn(page).click();
    await startOn(page).waitFor();
    const cancels = gateway.calls.filter((c) => c.slot === "$plan" && c.method === "cancel");
    assert.equal(cancels.length, 1);
    assert.deepEqual(cancels[0]?.input, { choice: { executor: "willow", revision: "r3" } });
    assert.equal(gateway.planCancellations.accepted, 1);
    assert.equal(await panel(page).getByLabel("Name").inputValue(), "Skylark");
    assert.equal(made(gateway).length, 0);
    await page.close();
  }),
);

test(
  "Desktop app requests work folders only by a fresh explicit invitation",
  withGateway(async (gateway) => {
    gateway.setAccount("none");
    gateway.enablePairing({ computer: true });
    const page = await open(gateway);
    await agentsRead(page);
    await page
      .getByRole("navigation", { name: "Main" })
      .getByRole("button", { name: "Settings" })
      .click();
    await section(page, "Account");
    const account = settings(page);
    const device = account.getByRole("combobox", { name: "Device" });
    const invite = account.getByRole("button", { name: "Get pairing code" });
    const shown = account.getByText("Coordinator address", { exact: true });
    const calls = () =>
      gateway.calls
        .filter((c) => c.slot === "$devices" && c.method === "invite")
        .map((c) => c.input);
    const select = async (name: string) => {
      await device.click();
      await page.getByRole("option", { name, exact: true }).click();
    };
    await device.getByText("Desktop app", { exact: true }).waitFor();
    assert.equal((await device.textContent())?.trim(), "Desktop app");
    await invite.click();
    await shown.waitFor();
    await select("Desktop app with work folders");
    await shown.waitFor({ state: "detached" });
    await account
      .getByText("Owner access and execution. Turn on work folders on the paired Mac.", {
        exact: true,
      })
      .waitFor();
    assert.deepEqual(calls(), [{ role: "desktop" }]);
    await invite.click();
    await shown.waitFor();
    await select("Desktop app");
    await shown.waitFor({ state: "detached" });
    assert.deepEqual(calls(), [{ role: "desktop" }, { role: "desktop-computer" }]);
    await select("Desktop app with work folders");
    // The coordinator can withdraw the option even after this sheet opened.
    gateway.enablePairing();
    await invite.click();
    await account.getByText("Couldn’t get a pairing code.", { exact: true }).waitFor();
    assert.equal(await shown.count(), 0);
    await page.close();
  }),
);

test(
  "Account scopes sign-out by provider and reveals a short-lived invitation only deliberately",
  withGateway(async (gateway) => {
    gateway.setAccount("none");
    gateway.enablePairing();
    gateway.setPlan("willow", "signed_in");
    const page = await open(gateway);
    await agentsRead(page);
    await page
      .getByRole("navigation", { name: "Main" })
      .getByRole("button", { name: "Settings" })
      .click();
    await section(page, "Account");
    const account = settings(page);
    await account.getByRole("link", { name: "Manage usage" }).waitFor();
    await account.getByRole("button", { name: "Sign out on Willow" }).click();
    await account.getByRole("button", { name: "Continue with ChatGPT on Willow" }).waitFor();
    assert.deepEqual(
      gateway.calls.find((c) => c.slot === "$plan" && c.method === "logout")?.input,
      { choice: { executor: "willow", revision: "r1" } },
    );
    const invite = account.getByRole("button", { name: "Get pairing code" });
    const shown = account.getByText("Coordinator address", { exact: true });
    const invites = () =>
      gateway.calls.filter((c) => c.slot === "$devices" && c.method === "invite");
    await invite.waitFor();
    await account
      .getByText("Owner access and execution on the paired Mac.", { exact: true })
      .waitFor();
    assert.equal(invites().length, 0);
    await invite.click();
    await shown.waitFor();
    await account.getByRole("combobox", { name: "Device" }).click();
    assert.equal(await page.getByRole("option", { name: /work folders/ }).count(), 0);
    await page.getByRole("option", { name: "Execution provider" }).click();
    await shown.waitFor({ state: "detached" });
    await account.getByText(/Execution only/).waitFor();
    await page.clock.install();
    await invite.click();
    await shown.waitFor();
    await page.clock.fastForward(121_000);
    await shown.waitFor({ state: "detached" });
    assert.deepEqual(
      invites().map((c) => c.input),
      [{ role: "desktop" }, { role: "provider" }],
    );
    await page.close();
  }),
);
