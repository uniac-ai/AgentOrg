// The page on the ground, in a real browser over the stand-in gateway: wider than a phone, its list
// at the left on the ground itself, between the frame's strip and its row of places, and what it
// shows in a card beside it, 6 px from the window's top and side and 12 from its foot, with a 1 px
// line, 14 px corners and a slight shadow. With the list put away the card widens in place.
// Below the split threshold the single pane ends at the bottom navigation.
import assert from "node:assert/strict";
import test from "node:test";
import type { Locator, Page } from "@playwright/test";
import { browser, type Gateway, SESSION, withBrowser, withGateway } from "./build-kit.ts";

withBrowser();

async function open(gateway: Gateway, width: number, height: number, hash: string): Promise<Page> {
  const page = await browser().newPage({ viewport: { width, height } });
  page.setDefaultTimeout(8000);
  await page.addInitScript((session) => localStorage.setItem("agentorg.session", session), SESSION);
  await page.goto(`${gateway.url}/${hash}`);
  await page.locator("main section").first().waitFor();
  return page;
}
/** The conversation the page opens beside its list, which it does once it has read the list. */
const opened = (page: Page) =>
  page.locator('main section[aria-label^="Conversation with"]').waitFor();
/** The list, the card, the frame's rows and the ground, read in one frame. */
const frame = (page: Page) =>
  page.evaluate(() => {
    const box = (e: Element | null) =>
      e &&
      Object.values(e.getBoundingClientRect().toJSON())
        .slice(0, 4)
        .map((n) => Math.round((n as number) * 100) / 100);
    const list = document.querySelector('main section[aria-label="Chats"]');
    // The card the conversation is in.
    const card =
      document.querySelector('main section[aria-label^="Conversation with"]')?.parentElement ??
      null;
    const style = card && getComputedStyle(card);
    const bar = document.querySelector('nav[aria-label="Main"]') as Element;
    return {
      list: box(list),
      listFill: list && getComputedStyle(list).backgroundColor,
      card: box(card),
      bar: box(bar),
      barLine: getComputedStyle(bar).borderTopWidth,
      line: style && `${style.borderTopWidth} ${style.borderTopColor}`,
      corners: style?.borderTopLeftRadius,
      // The card's own shadow, the last of those its classes set.
      shadow: style?.boxShadow.split(/,\s*(?=rgba?\()/).at(-1),
      fill: style?.backgroundColor,
      ground: getComputedStyle(document.querySelector("[data-shell]") as Element).backgroundColor,
    };
  });
/** The parts of the frame's left side, where each has come to rest. */
const side = (page: Page) =>
  page.evaluate(async () => {
    const parts = {
      button: document.querySelector("[data-side]:not([role])"),
      rows: document.querySelector('nav[aria-label="Main"]'),
      list: document.querySelector("main [data-list]"),
      notice: document.querySelector('[role="status"][data-side]'),
    };
    await Promise.all(
      Object.values(parts)
        .flatMap((part) => part?.getAnimations() ?? [])
        .map((moving) => moving.finished),
    );
    return Object.fromEntries(
      Object.entries(parts).map(([name, part]) => [
        name,
        part &&
          Object.values(part.getBoundingClientRect().toJSON())
            .slice(0, 4)
            .map((n) => Math.round(n as number)),
      ]),
    );
  });
/** The list is put away, and not looked at; or looked at. */
const away = (page: Page) =>
  page.locator("[data-shell][data-collapsed]:not([data-peek])").waitFor();
const looked = (page: Page) => page.locator("[data-shell][data-collapsed][data-peek]").waitFor();
const light = (page: Page) =>
  page.evaluate(() => {
    document.documentElement.dataset.theme = "light";
  });
const windowControls = (page: Page) =>
  page.evaluate(() => {
    document.documentElement.style.setProperty("--corner", "88px");
    document.documentElement.setAttribute("data-window-controls", "");
  });
async function corners(card: Locator, topLeft: string, rest = "14px") {
  const radii = await card.evaluate((node) => {
    const style = getComputedStyle(node);
    return [
      style.borderTopLeftRadius,
      style.borderTopRightRadius,
      style.borderBottomRightRadius,
      style.borderBottomLeftRadius,
    ];
  });
  assert.deepEqual(radii, [topLeft, rest, rest, rest]);
}

for (const screen of ["team", "chat"]) {
  test(
    `${screen} with no agents keeps its card through collapse, pointer and keyboard peek and resize`,
    withGateway(async (gateway) => {
      gateway.agents.clear();
      gateway.notes.set("ui/list-collapsed", true);
      const page = await open(gateway, 1200, 900, `#/${screen}`);
      const list = page.locator("main [data-list]");
      const card = page.locator("main [data-list] + div");
      const handle = page.getByRole("separator", { name: "List width" });
      await list.getByText(screen === "team" ? "No agents" : "No chats", { exact: true }).waitFor();
      await away(page);
      await page.locator("[data-shell]:not([data-instant])").waitFor();
      assert.equal(await card.count(), 1);
      assert.equal(await card.locator(":scope > *").count(), 0);
      const full = { x: 6, y: 6, width: 1188, height: 882 };
      assert.deepEqual(await card.boundingBox(), full);
      assert.deepEqual((await side(page)).list, [-324, 0, 300, 900]);
      assert.equal(await handle.count(), 0);
      await corners(card, "14px");
      await windowControls(page);
      await corners(card, "8px");

      await page.mouse.move(8, 300);
      await looked(page);
      assert.deepEqual((await side(page)).list, [0, 0, 300, 900]);
      assert.deepEqual(await card.boundingBox(), full);
      await corners(card, "8px");
      await page.mouse.move(720, 300);
      await away(page);
      assert.deepEqual((await side(page)).list, [-324, 0, 300, 900]);
      await page.keyboard.press("Tab");
      await looked(page);
      assert.equal(await page.locator(":focus").getAttribute("aria-label"), "Show list");
      assert.deepEqual((await side(page)).list, [0, 0, 300, 900]);
      assert.deepEqual(await card.boundingBox(), full);
      await page.keyboard.press("Enter");
      await handle.waitFor();
      assert.equal(await card.locator(":scope > *").count(), 0);
      assert.deepEqual(await card.boundingBox(), { x: 300, y: 6, width: 894, height: 882 });
      await corners(card, "14px");

      await page.getByRole("button", { name: "Hide list" }).click();
      await page.mouse.move(720, 300);
      await away(page);
      assert.deepEqual((await side(page)).list, [-324, 0, 300, 900]);
      for (const width of [895, 640, 390]) {
        await page.setViewportSize({ width, height: 900 });
        await card.waitFor({ state: "detached" });
        assert.equal((await list.boundingBox())?.width, width);
        assert.equal(await handle.count(), 0);
        assert.equal(await page.getByRole("button", { name: /^(Hide|Show) list$/ }).count(), 0);
      }
      await page.setViewportSize({ width: 896, height: 900 });
      await card.waitFor();
      await away(page);
      assert.deepEqual((await side(page)).list, [-324, 0, 300, 900]);
      assert.deepEqual(await card.boundingBox(), { x: 6, y: 6, width: 884, height: 882 });
      await corners(card, "8px");

      // The banner takes the corner while it is present. The card stays collapsed.
      const banner = page.getByRole("region", { name: "Set up" });
      gateway.setAccount("signed_out");
      await banner.waitFor();
      assert.deepEqual(await card.boundingBox(), { x: 6, y: 54, width: 884, height: 834 });
      await corners(card, "14px");
      gateway.setAccount("signed_in");
      await banner.waitFor({ state: "detached" });
      await corners(card, "8px");

      // Reserving the same horizontal space alone does not change a browser's card.
      await page.evaluate(() => document.documentElement.removeAttribute("data-window-controls"));
      await corners(card, "14px");
      await page.close();
    }),
  );
}

test(
  "wide, the list is on the ground at the left, 300 wide under the frame's rows, and the conversation is a card beside it, 6 from the window's top and side and 12 from its foot, with a thin line, 14 px corners and a slight shadow, in dark and in light",
  withGateway(async (gateway) => {
    const page = await open(gateway, 1440, 900, "#/chat");
    await opened(page);
    assert.deepEqual(await frame(page), {
      list: [0, 0, 300, 900],
      listFill: "rgba(0, 0, 0, 0)",
      card: [300, 6, 1134, 882],
      bar: [0, 0, 300, 900],
      barLine: "0px",
      line: "1px rgba(255, 255, 255, 0.08)",
      corners: "14px",
      shadow: "rgba(0, 0, 0, 0.4) 0px 2px 10px 0px",
      fill: "rgb(25, 25, 25)",
      ground: "rgb(20, 20, 20)",
    });
    // The list's rows start under the strip and its label, and end over the row of places.
    assert.deepEqual(
      await page.locator('main section[aria-label="Chats"]').evaluate((list) => {
        const style = getComputedStyle(list);
        return [style.paddingTop, style.paddingBottom];
      }),
      ["52px", "56px"],
    );
    await light(page);
    const seen = await frame(page);
    assert.deepEqual(
      [seen.line, seen.shadow, seen.fill, seen.ground],
      [
        "1px rgba(0, 0, 0, 0.07)",
        "rgba(0, 0, 0, 0.08) 0px 2px 10px 0px",
        "rgb(250, 250, 250)",
        "rgb(232, 230, 227)",
      ],
    );
    await page.close();
  }),
);

for (const screen of ["chat", "team"]) {
  test(
    `${screen} switches navigation and detail together and keeps the Mac card height on collapse`,
    withGateway(async (gateway) => {
      const page = await open(gateway, 1120, 760, `#/${screen}/a-reviewer`);
      const list = page.locator("main [data-list]");
      const nav = page.getByRole("navigation", { name: "Main" });
      const toggle = page.getByRole("button", { name: /^(Hide|Show) list$/ });
      const card = page.locator("main > div > div").first();
      const detail =
        screen === "chat"
          ? page.getByRole("region", { name: "Conversation with Reviewer" })
          : page.getByRole("heading", { name: "Reviewer", exact: true });
      await detail.waitFor();
      await page.getByRole("button", { name: "Dismiss", exact: true }).click();
      await windowControls(page);
      assert.deepEqual(await card.boundingBox(), { x: 300, y: 6, width: 814, height: 742 });
      await corners(card, "14px");
      for (const width of [895, 800, 640, 639, 390, 895]) {
        await page.setViewportSize({ width, height: 760 });
        await list.waitFor({ state: "detached" });
        assert.equal(await toggle.count(), 0);
        assert.deepEqual(await nav.boundingBox(), { x: 0, y: 704, width, height: 56 });
        assert.deepEqual(await card.boundingBox(), { x: 0, y: 0, width, height: 704 });
        await corners(card, "0px", "0px");
        assert.ok(await detail.isVisible());
      }
      // Even at the widest single pane, keyboard focus must not repeat an inline label.
      const search = nav.getByRole("button", { name: "Search" });
      await search.focus();
      await search.getByText("Search").waitFor();
      assert.equal(await page.getByRole("tooltip").count(), 0);
      await page.setViewportSize({ width: 896, height: 760 });
      await list.waitFor();
      assert.deepEqual(await toggle.boundingBox(), { x: 98, y: 10, width: 32, height: 32 });
      assert.deepEqual(await card.boundingBox(), { x: 300, y: 6, width: 590, height: 742 });
      await toggle.click();
      await page.mouse.move(600, 420);
      await away(page);
      const full = { x: 6, y: 6, width: 884, height: 742 };
      assert.deepEqual(await card.boundingBox(), full);
      await corners(card, "8px");
      assert.ok(await detail.isVisible());
      await page.mouse.move(6, 320);
      await looked(page);
      assert.deepEqual(await card.boundingBox(), full);
      await corners(card, "8px");
      await toggle.click();
      await page.getByRole("separator", { name: "List width" }).waitFor();
      assert.deepEqual(await card.boundingBox(), { x: 300, y: 6, width: 590, height: 742 });
      await corners(card, "14px");
      await page.close();
    }),
  );
}

test(
  "the list is put away by the first button of the strip: it, Search, the row of places and the notice go off the window's left edge with the list, and what is chosen widens in place on Chat and Team; it is so when the page opens again, and the same button brings them all back; narrower than both side by side there is no such button",
  withGateway(async (gateway) => {
    let page = await open(gateway, 1440, 900, "#/chat");
    await opened(page);
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const boxOf = async (name: string) => {
      const box = await button(name).boundingBox();
      return box && [box.x, box.y, box.width, box.height];
    };
    /** Whether the person's store says the list is away, once it says so or not. */
    const kept = async (wanted: boolean) => {
      for (let tries = 0; gateway.notes.get("ui/list-collapsed") !== wanted; tries++) {
        assert.ok(tries < 100, `the store says ${wanted}`);
        await page.waitForTimeout(40);
      }
    };
    // Each of the strip's buttons is 32 square, 10 from the window's corner, its icon where a
    // larger box had it.
    assert.deepEqual(await boxOf("Hide list"), [10, 10, 32, 32]);
    assert.deepEqual(
      await button("Hide list")
        .locator("svg")
        .evaluate((icon) => {
          const box = icon.getBoundingClientRect();
          return [box.width, box.left + box.width / 2, box.top + box.height / 2];
        }),
      [18, 26, 26],
    );
    assert.equal(await button("Hide list").getAttribute("aria-expanded"), "true");
    // Put away by a person, its going is seen: the parts of the left side move off.
    assert.ok(
      (await button("Hide list").evaluate((pressed) => {
        (pressed as HTMLButtonElement).click();
        return new Promise<number>((done) =>
          requestAnimationFrame(() =>
            done(
              document
                .getAnimations()
                .filter((one) => (one as CSSTransition).transitionProperty === "translate").length,
            ),
          ),
        );
      })) >= 4,
      "the button, the rows, the list and the notice move",
    );
    await away(page);
    assert.equal(await button("Show list").getAttribute("aria-expanded"), "false");
    // All of the left side is past the window's left edge, the list still there to come back.
    const gone = await side(page);
    assert.deepEqual(Object.keys(gone), ["button", "rows", "list", "notice"]);
    for (const [part, box] of Object.entries(gone))
      assert.ok(box && (box[0] ?? 0) + (box[2] ?? 0) < 0, `${part} is off the window: ${box}`);
    assert.deepEqual((await frame(page)).card, [6, 6, 1428, 882]);
    // The conversation is as it is beside its list: it has no way back to one.
    assert.equal(await button("All chats").count(), 0);
    // Search still opens from its key.
    await page.keyboard.press("ControlOrMeta+k");
    await page.getByRole("dialog", { name: "Search" }).waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("dialog", { name: "Search" }).waitFor({ state: "detached" });
    // It is kept: the page opens again as it was left, and Team's list is away as Chat's is.
    await kept(true);
    await page.goto(`${gateway.url}/#/team`);
    // As the page opens, what was kept is applied at once: nothing moves as the list is put away.
    await page.addInitScript(() => {
      new MutationObserver((_, watching) => {
        if (!document.querySelector("[data-shell][data-collapsed]")) return;
        watching.disconnect();
        (window as unknown as { movedAway: number }).movedAway = document
          .getAnimations()
          .filter((one) => (one as CSSTransition).transitionProperty === "translate").length;
      }).observe(document, { subtree: true, attributeFilter: ["data-collapsed"] });
    });
    await page.reload();
    await away(page);
    assert.equal(
      await page.evaluate(() => (window as unknown as { movedAway: number }).movedAway),
      0,
      "away at once as the page opens",
    );
    // What looks at it afterwards is seen to bring it: the motion is back.
    await page.locator("[data-shell]:not([data-instant])").waitFor();
    // The chosen agent's own heading, after the list's.
    await page.getByRole("main").getByRole("heading", { level: 1 }).nth(1).waitFor();
    const team = page.locator('main section[aria-label="Team"]');
    assert.deepEqual((await side(page)).list, [-324, 0, 300, 900], "Team's list is off the window");
    assert.deepEqual(
      await team.evaluate((list) =>
        Object.values((list.nextElementSibling as Element).getBoundingClientRect().toJSON()).slice(
          0,
          4,
        ),
      ),
      [6, 6, 1428, 882],
    );
    // The first thing Tab comes to is the button, which is back over the page with the rest for
    // as long as the keyboard is on it; pressed, it brings the list back for good.
    await page.keyboard.press("Tab");
    await looked(page);
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute("aria-label")),
      "Show list",
    );
    assert.deepEqual((await side(page)).button, [10, 10, 32, 32]);
    await page.keyboard.press("Enter");
    await page.locator("[data-shell]:not([data-collapsed])").waitFor();
    assert.deepEqual(await team.boundingBox(), { x: 0, y: 0, width: 300, height: 900 });
    await page
      .getByRole("navigation", { name: "Main" })
      .getByRole("button", { name: "Settings" })
      .waitFor();
    await kept(false);
    // Where a window draws its own buttons over the page's top left, their room is left: the
    // toggle follows the controls, but the card keeps its full height.
    await page.evaluate(() => document.documentElement.style.setProperty("--corner", "80px"));
    assert.deepEqual(await boxOf("Hide list"), [90, 10, 32, 32]);
    await button("Hide list").click();
    await page.mouse.move(800, 450);
    await away(page);
    assert.deepEqual(
      await team.evaluate((list) =>
        Object.values((list.nextElementSibling as Element).getBoundingClientRect().toJSON()).slice(
          0,
          4,
        ),
      ),
      [6, 6, 1428, 882],
    );
    await page.close();
    page = await open(gateway, 800, 900, "#/chat");
    assert.equal(await page.getByRole("button", { name: /^(Hide|Show) list$/ }).count(), 0);
    await page.close();
  }),
);

test(
  "with the list away, the pointer at the window's left edge brings the frame's left side back over the card, as it is beside one, with a line and a shadow, the card where it was; it stays while the pointer is on it and goes when the pointer is past it or out of the window, but not out across that edge; the keyboard on one of its parts keeps it too",
  withGateway(async (gateway) => {
    const page = await open(gateway, 1440, 900, "#/chat");
    await opened(page);
    await page.getByRole("button", { name: "Hide list" }).click();
    await page.mouse.move(800, 450);
    await away(page);
    const card = (await frame(page)).card;
    // Once it has gone, near the edge is not at it.
    await side(page);
    await page.mouse.move(40, 300, { steps: 3 });
    await page.waitForTimeout(100);
    assert.equal(await page.locator("[data-shell][data-peek]").count(), 0);
    await page.mouse.move(8, 300, { steps: 3 });
    await looked(page);
    assert.deepEqual(await side(page), {
      button: [10, 10, 32, 32],
      rows: [0, 0, 300, 900],
      list: [0, 0, 300, 900],
      notice: [12, 798, 276, 40],
    });
    assert.deepEqual((await frame(page)).card, card, "the card is where it was, under it");
    // Over the card: the list on the ground with a line and a shadow at its end, and the frame's
    // own parts over the list, where a press reaches them.
    assert.deepEqual(
      await page.evaluate(() => {
        const list = document.querySelector("main [data-list]") as Element;
        const style = getComputedStyle(list);
        const at = (x: number, y: number) =>
          document.elementFromPoint(x, y)?.closest("button")?.getAttribute("aria-label") ??
          (list.contains(document.elementFromPoint(x, y)) ? "the list" : "the page");
        return {
          ground: style.backgroundColor,
          line: style.borderRightWidth,
          shadow: style.boxShadow !== "none",
          over: [at(26, 26), at(274, 26), at(30, 870), at(270, 870), at(150, 500), at(400, 500)],
        };
      }),
      {
        ground: "rgb(20, 20, 20)",
        line: "1px",
        shadow: true,
        over: ["Show list", "Search", "Chat", "Settings", "the list", "the page"],
      },
    );
    // On it, it stays; a little past it, it goes.
    await page.mouse.move(290, 400, { steps: 4 });
    await page.waitForTimeout(100);
    assert.equal(await page.locator("[data-shell][data-peek]").count(), 1);
    await page.mouse.move(330, 400, { steps: 3 });
    await away(page);
    // Out of the window across its left edge is at the edge; out another way is away.
    const leaves = (clientX: number) =>
      page.evaluate(
        (clientX) =>
          document.documentElement.dispatchEvent(new MouseEvent("mouseleave", { clientX })),
        clientX,
      );
    await leaves(-1);
    await looked(page);
    await leaves(500);
    await away(page);
    // The keyboard: Tab from the button, which the press left it on, is on Search.
    await page.keyboard.press("Tab");
    await looked(page);
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute("aria-label")),
      "Search",
    );
    await page.evaluate(() => (document.activeElement as HTMLElement).blur());
    await away(page);
    // A row chosen with the pointer has the keyboard, but is not looked at for it.
    await page.mouse.move(8, 300, { steps: 3 });
    await looked(page);
    await page
      .getByRole("main")
      .getByRole("list", { name: "Chats" })
      .getByRole("button")
      .filter({ hasText: "Reviewer" })
      .click();
    await page.locator('main section[aria-label="Conversation with Reviewer"]').waitFor();
    await page.mouse.move(700, 400, { steps: 3 });
    await away(page);
    await page.close();
  }),
);

/** The left side's going and coming take long enough for a pointer to come back while it goes. */
const SLOW =
  '[data-shell] :is(nav[aria-label="Main"], [data-list], [data-side]) { transition-duration: 100s !important; }';
/** Whether the left side is looked at, once a moment has passed in which it could have gone. */
const stays = async (page: Page) => {
  await page.waitForTimeout(100);
  return (await page.locator("[data-shell][data-collapsed][data-peek]").count()) === 1;
};

/**
 * Every different set of boxes the parts of the left side have, read on each frame from before
 * `act` until thirty frames after it: after the list is put away or brought back, if `act` is to
 * do that, or else after `act` is done. A side that does not move has one. With them, as `away`,
 * whether the list was ever put away and not looked at, in a frame or between two changes of the
 * page: it starts to go then, even when no frame has caught it gone anywhere yet.
 */
async function sampled(page: Page, act: () => Promise<unknown>, changes = true) {
  await page.evaluate((changes) => {
    const parts = {
      button: document.querySelector("[data-side]:not([role])"),
      rows: document.querySelector('nav[aria-label="Main"]'),
      list: document.querySelector("main [data-list]"),
      notice: document.querySelector('[role="status"][data-side]'),
    };
    const shell = document.querySelector("[data-shell]") as HTMLElement;
    const was = shell.hasAttribute("data-collapsed");
    const seen = new Set<string>();
    const watched = window as unknown as {
      acted: boolean;
      seen: Promise<{ boxes: string[]; away: boolean }>;
    };
    watched.acted = false;
    let after = 0;
    let away = false;
    const gone = () => {
      away ||= shell.hasAttribute("data-collapsed") && !shell.hasAttribute("data-peek");
    };
    const marks = new MutationObserver(gone);
    marks.observe(shell, { attributeFilter: ["data-collapsed", "data-peek"] });
    watched.seen = new Promise((done) => {
      const frame = () => {
        gone();
        seen.add(
          JSON.stringify(
            Object.fromEntries(
              Object.entries(parts).map(([name, part]) => [
                name,
                part &&
                  Object.values(part.getBoundingClientRect().toJSON())
                    .slice(0, 4)
                    .map((n) => Math.round((n as number) * 100) / 100),
              ]),
            ),
          ),
        );
        const begun = changes ? shell.hasAttribute("data-collapsed") !== was : watched.acted;
        if (begun && ++after > 30) {
          marks.disconnect();
          done({ boxes: [...seen], away });
        } else requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
    });
  }, changes);
  await act();
  return page.evaluate(() => {
    const watched = window as unknown as {
      acted: boolean;
      seen: Promise<{ boxes: string[]; away: boolean }>;
    };
    watched.acted = true;
    return watched.seen;
  });
}
/** The same, of a press of the mouse where it rests, with no move after it. */
const pressedStill = (page: Page) =>
  sampled(page, () => page.mouse.down().then(() => page.mouse.up()));

test(
  "put away by a press, the frame's left side is not taken from under the pointer: it stays where it was, over the card, which has the window behind it, for as long as the pointer is anywhere in its room, and goes when the pointer is past it; a pointer back in its room before it has gone brings it back, and once it has gone only the window's edge does; a press on it while the keyboard has it keeps it; put away or brought back by a press or a key, no part of it moves in any frame",
  withGateway(async (gateway) => {
    const page = await open(gateway, 1440, 900, "#/chat");
    await opened(page);
    const there = {
      button: [10, 10, 32, 32],
      rows: [0, 0, 300, 900],
      list: [0, 0, 300, 900],
      notice: [12, 798, 276, 40],
    };
    assert.deepEqual(await side(page), there);
    // Nothing of it moves as it is put away under a pointer that rests on the button: every part
    // is where it was in every frame from the press on.
    await page.mouse.move(26, 26, { steps: 3 });
    // The pointer has rested there long enough for the button to say what it is.
    await page.locator('[data-slot="tooltip-content"]').waitFor();
    const still = { boxes: [JSON.stringify(there)], away: false };
    assert.deepEqual(await pressedStill(page), still);
    await looked(page);
    assert.deepEqual(await side(page), there);
    assert.deepEqual((await frame(page)).card, [6, 6, 1428, 882]);
    // Nor as the same button, pressed again, brings the list back for good: the card moves aside.
    assert.deepEqual(await pressedStill(page), still);
    await page.locator("[data-shell]:not([data-collapsed])").waitFor();
    assert.deepEqual((await frame(page)).card, [300, 6, 1134, 882]);
    // Nor at the pointer's first move after a press.
    await sampled(page, () => page.mouse.down().then(() => page.mouse.up()));
    await looked(page);
    assert.deepEqual(
      await sampled(page, () => page.mouse.move(40, 60, { steps: 2 }), false),
      still,
    );
    assert.equal(
      await page.getByRole("button", { name: "Show list" }).getAttribute("aria-expanded"),
      "false",
    );
    // Its gaps, its list, the room under the list's last row, its row of places and the little
    // past its end are all on it.
    for (const [x, y] of [
      [150, 26],
      [150, 300],
      [150, 760],
      [150, 880],
      [296, 450],
      [310, 450],
    ] as const) {
      await page.mouse.move(x, y, { steps: 3 });
      assert.ok(await stays(page), `at ${x}, ${y}`);
    }
    await page.mouse.move(330, 450, { steps: 3 });
    await away(page);
    // Gone, the pointer in its room does not bring it: the window's edge does.
    await side(page);
    await page.mouse.move(150, 450, { steps: 3 });
    assert.equal(await stays(page), false);
    await page.mouse.move(8, 450, { steps: 3 });
    await looked(page);
    await side(page);
    // On its way off the window it is still there to come back to.
    const slow = await page.addStyleTag({ content: SLOW });
    await page.mouse.move(330, 450, { steps: 3 });
    await away(page);
    assert.ok(
      await page.evaluate(() => {
        const rows = document.querySelector('nav[aria-label="Main"]') as Element;
        return rows.getAnimations().length > 0 && rows.getBoundingClientRect().right > 200;
      }),
      "it has not gone far yet",
    );
    await page.mouse.move(200, 450, { steps: 3 });
    await looked(page);
    await slow.evaluate((style) => (style as Element).remove());
    assert.deepEqual(await side(page), there);
    // The keyboard on one of its parts keeps it; a press on it then is the pointer's hold.
    await page.mouse.move(700, 450, { steps: 3 });
    await away(page);
    await side(page);
    await page.keyboard.press("Tab");
    await looked(page);
    await page.mouse.click(150, 26);
    assert.ok(await stays(page), "pressed on, it stays");
    await page.mouse.move(700, 450, { steps: 3 });
    await away(page);
    await side(page);
    // Brought back and put away from the keyboard, it does not start to go either: the keyboard
    // is on its button.
    await page.getByRole("button", { name: "Show list" }).focus();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Shift+Tab");
    await looked(page);
    await side(page);
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute("aria-label")),
      "Show list",
    );
    assert.deepEqual(await sampled(page, () => page.keyboard.press("Enter")), still);
    await page.locator("[data-shell]:not([data-collapsed])").waitFor();
    assert.deepEqual(await sampled(page, () => page.keyboard.press("Enter")), still);
    await looked(page);
    await page.close();
  }),
);

test(
  "looked at, the frame's left side stays while a menu opened from one of its rows is open and while a row is dragged, wherever the pointer goes meanwhile, and goes as the menu closes or the row is let go with the pointer past it",
  withGateway(async (gateway) => {
    const page = await open(gateway, 1440, 900, "#/chat");
    await opened(page);
    await page.getByRole("button", { name: "Hide list" }).click();
    await looked(page);
    const row = page
      .getByRole("main")
      .getByRole("list", { name: "Chats" })
      .getByRole("button")
      .filter({ hasText: "Research" });
    const at = await row.boundingBox();
    assert.ok(at);
    const y = at.y + at.height / 2;
    // A right-click near the row's end opens its menu past the side's end.
    await page.mouse.click(250, y, { button: "right" });
    const pin = page.getByRole("menuitem", { name: "Pin", exact: true });
    const item = await pin.boundingBox();
    assert.ok(item);
    const past = item.x + item.width - 8;
    assert.ok(past > 312, `the menu's items run past the side: ${past}`);
    await page.mouse.move(past, item.y + item.height / 2, { steps: 4 });
    assert.ok(await stays(page), "it stays while its menu is open");
    // Chosen, the menu closes with the pointer past the side.
    await page.mouse.down();
    await page.mouse.up();
    await away(page);
    for (let tries = 0; !gateway.notes.has("ui/pinned-conversations"); tries++) {
      assert.ok(tries < 100, "the pin is kept");
      await page.waitForTimeout(40);
    }
    assert.deepEqual(gateway.notes.get("ui/pinned-conversations"), ["a-research"]);
    await side(page);
    // A row picked up and carried past the side keeps it until it is let go.
    await page.mouse.move(8, 450, { steps: 3 });
    await looked(page);
    await side(page);
    const other = await page
      .getByRole("main")
      .getByRole("list", { name: "Chats" })
      .getByRole("button")
      .filter({ hasText: "Reviewer" })
      .boundingBox();
    assert.ok(other);
    await page.mouse.move(150, other.y + other.height / 2, { steps: 3 });
    await page.mouse.down();
    await page.mouse.move(500, 500, { steps: 6 });
    await page.locator("[data-dragged]").waitFor();
    assert.ok(await stays(page), "it stays while a row is dragged");
    await page.mouse.up();
    await away(page);
    await page.close();
  }),
);

test(
  "with the list away, a touch brings the frame's left side back by a swipe in from the window's left edge, and sends it away by a touch past it or by choosing a conversation",
  withGateway(async (gateway) => {
    const page = await browser().newPage({
      viewport: { width: 1024, height: 768 },
      hasTouch: true,
    });
    page.setDefaultTimeout(8000);
    await page.addInitScript(
      (session) => localStorage.setItem("agentorg.session", session),
      SESSION,
    );
    await page.goto(`${gateway.url}/#/chat`);
    await opened(page);
    // Put away by a touch, it goes at once: no pointer is left on it.
    await page.touchscreen.tap(26, 26);
    await away(page);
    /** A finger down at the first point, moved through the rest, and lifted. */
    const touch = (points: [number, number][]) =>
      page.evaluate((points) => {
        const fire = (type: string, [clientX, clientY]: [number, number]) => {
          const one = new Touch({ identifier: 1, target: document.body, clientX, clientY });
          document.body.dispatchEvent(
            new TouchEvent(type, {
              bubbles: true,
              touches: type === "touchend" ? [] : [one],
              changedTouches: [one],
            }),
          );
        };
        const [first, ...rest] = points as [[number, number], ...[number, number][]];
        fire("touchstart", first);
        for (const point of rest) fire("touchmove", point);
        fire("touchend", points.at(-1) as [number, number]);
      }, points);
    // A swipe that starts in the page, or runs up and down, is the page's own.
    await touch([
      [200, 400],
      [300, 402],
    ]);
    await touch([
      [6, 400],
      [10, 500],
    ]);
    await page.waitForTimeout(100);
    assert.equal(await page.locator("[data-shell][data-peek]").count(), 0);
    await touch([
      [6, 400],
      [30, 402],
      [80, 404],
    ]);
    await looked(page);
    assert.deepEqual((await side(page)).list, [0, 0, 300, 768]);
    // A touch on it changes nothing; one past it sends it away.
    await touch([[150, 400]]);
    await page.waitForTimeout(100);
    assert.equal(await page.locator("[data-shell][data-peek]").count(), 1);
    await touch([[600, 400]]);
    await away(page);
    // A conversation chosen in it is what it was looked at for.
    await touch([
      [6, 400],
      [60, 402],
    ]);
    await looked(page);
    await side(page);
    const row = await page
      .getByRole("main")
      .getByRole("list", { name: "Chats" })
      .getByRole("button")
      .filter({ hasText: "Reviewer" })
      .boundingBox();
    assert.ok(row);
    await page.touchscreen.tap(row.x + row.width / 2, row.y + row.height / 2);
    await page.locator('main section[aria-label="Conversation with Reviewer"]').waitFor();
    await away(page);
    await page.close();
  }),
);

test(
  "on a phone there is no card: the conversation runs to the window's edges above the row of places, with no line, corners or shadow, and the row along the foot is on the ground under its 1 px line",
  withGateway(async (gateway) => {
    const page = await open(gateway, 390, 844, "#/chat/a-reviewer");
    await opened(page);
    // The plan's notice has a row of its own above the page until it is dismissed.
    const notice = page.getByRole("status").filter({ hasText: "ChatGPT plan" });
    await notice.getByRole("button", { name: "Dismiss" }).click();
    await notice.waitFor({ state: "detached" });
    assert.deepEqual(await frame(page), {
      list: null,
      listFill: null,
      card: [0, 0, 390, 788],
      bar: [0, 788, 390, 56],
      barLine: "1px",
      line: "0px rgba(255, 255, 255, 0.08)",
      corners: "0px",
      shadow: "none",
      fill: "rgb(25, 25, 25)",
      ground: "rgb(20, 20, 20)",
    });
    await light(page);
    const seen = await frame(page);
    assert.deepEqual([seen.fill, seen.ground], ["rgb(250, 250, 250)", "rgb(232, 230, 227)"]);
    await page.close();
  }),
);
