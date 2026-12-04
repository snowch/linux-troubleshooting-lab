// Copyright © 2026 Christopher Snow. Small real releases exercise the update protocol.
const { chromium, expect } = require("playwright/test"),
  assert = require("node:assert/strict"),
  fs = require("node:fs/promises"),
  path = require("node:path"),
  os = require("node:os"),
  { createServer } = require("node:http");
(async () => {
  const { buildOffline } = await import("../scripts/offline.mjs"),
    temporary = await fs.mkdtemp(path.join(os.tmpdir(), "linux-updates-"));
  const roots = {},
    releases = {};
  for (const version of ["a", "b"]) {
    const root = path.join(temporary, version);
    roots[version] = root;
    await fs.mkdir(root);
    for (const file of [
      "offline.mjs", "header-controls.mjs", "header-controls.LICENSE.txt", "app-status.css",
      "release-contract.mjs",
      "release-metadata.mjs",
      "experiment-state.mjs",
    ])
      await fs.copyFile("src/" + file, path.join(root, file));
    await fs.writeFile(
      path.join(root, "index.html"),
      '<html><head><link rel="stylesheet" href="./app-status.css"><script type="module" src="./fixture.mjs"></script></head><body><header><!-- app-status-control --><button id="theme">Theme</button></header><main><textarea id="source">starter</textarea><pre id="output">recorded output</pre><details id="notes"><summary>Notes</summary>Reading</details></main></body></html>',
    );
    await fs.writeFile(
      path.join(root, "fixture.mjs"),
      `import './experiment-state.mjs';document.body.dataset.version='${version}';window.veto=false;window.labWorkbench={isBusy:()=>window.veto,saveReading:async()=>({code:document.querySelector('#source').value,output:document.querySelector('#output').textContent}),restoreReading:async saved=>{document.querySelector('#source').value=saved.code;document.querySelector('#output').textContent=saved.output;}};dispatchEvent(new Event('lab-workbench-ready'));`,
    );
    await fs.writeFile(path.join(root, "offline-proof.bin"), "Offline release proof " + version);
    releases[version] = await buildOffline(root);
  }
  let phase = "legacy";
  let heldRelease = null, hold, releaseHold, heldRequests = 0, corruptRelease = null;
  const offlineProof = "offline-proof.bin";
  function holdProof(id) {
    heldRelease = id; heldRequests = 0;
    hold = new Promise(resolve => { releaseHold = resolve; });
  }
  function unblockProof() { heldRelease = null; releaseHold?.(); }
  const legacyFiles = ["index.html", "lab.mjs", "runtime/libv86.mjs"];
  const legacyHTML =
    '<html><body><p id="legacy">Original open lesson</p></body></html>';
  const legacyWorker = (await fs.readFile("src/offline.template.js", "utf8"))
    .replace("__VERSION__", "legacy")
    .replace("__FILES__", JSON.stringify(legacyFiles));
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://local"),
        name = url.pathname.replace(/^\/lab\//, "") || "index.html";
      if (phase === "legacy") {
        const body =
          name === "offline.js"
            ? legacyWorker
            : name === "index.html"
              ? legacyHTML
              : name === "lab.mjs"
                ? "export const oldLesson=1;"
                : name === "runtime/libv86.mjs"
                  ? "export const originalRuntime=1;"
                  : null;
        if (body === null) throw Error();
        res
          .writeHead(200, {
            "Content-Type": name.endsWith(".html")
              ? "text/html"
              : "text/javascript",
          })
          .end(body);
        return;
      }
      let root = roots[phase];
      const pin = name.match(/^releases\/([a-f0-9]{64})\//);
      if (pin)
        root =
          roots[Object.keys(releases).find((v) => releases[v].id === pin[1])];
      let body = await fs.readFile(path.join(root, name));
      if (pin && name.endsWith("/" + offlineProof)) {
        if (pin[1] === heldRelease) { heldRequests++; await hold; }
        if (pin[1] === corruptRelease) body = Buffer.from(body.map(byte => byte ^ 1));
      }
      res
        .writeHead(200, {
          "Content-Type": name.endsWith(".html")
            ? "text/html"
            : name.endsWith(".css")
              ? "text/css"
              : name.endsWith(".json")
              ? "application/json"
              : "text/javascript",
          "Cache-Control": "no-store",
        })
        .end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + server.address().port + "/lab/";
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM || "/usr/bin/chromium",
  });
  const rpc = async (page, data) =>
    page.evaluate(
      (data) =>
        new Promise((resolve, reject) => {
          const c = new MessageChannel(),
            timer = setTimeout(
              () => reject(Error("Worker RPC timeout")),
              20000,
            );
          c.port1.onmessage = ({ data: r }) => {
            if (
              r.done ||
              Object.hasOwn(r, "result") ||
              Object.hasOwn(r, "error")
            ) {
              clearTimeout(timer);
              resolve(r);
            }
          };
          navigator.serviceWorker.controller.postMessage(data, [c.port2]);
        }),
      data,
    );
  try {
    const context = await browser.newContext(),
      old = await context.newPage();
    await old.goto(base);
    await old.evaluate(async () => {
      await navigator.serviceWorker.register("./offline.js");
      await navigator.serviceWorker.ready;
    });
    await expect
      .poll(() => old.evaluate(() => !!navigator.serviceWorker.controller))
      .toBe(true);
    await rpc(old, "download");
    phase = "a";
    await old.evaluate(async () => {
      await navigator.serviceWorker.register("./sw.js", {
        updateViaCache: "none",
      });
    });
    await expect
      .poll(() =>
        old.evaluate(() =>
          navigator.serviceWorker.controller?.scriptURL.endsWith("/sw.js"),
        ),
      )
      .toBe(true);
    assert.match(
      await old.evaluate(() =>
        fetch("./runtime/libv86.mjs").then((r) => r.text()),
      ),
      /originalRuntime/,
    );
    assert.equal(
      (await rpc(old, "status")).saved,
      true,
      "Old protocol and complete original runtime survive worker migration",
    );
    await old.close();
    const p = await context.newPage();
    await p.goto(base + "#one");
    await expect(p.locator("body")).toHaveAttribute("data-version", "a");
    await p.locator("#source").fill("first window edit");
    await p.locator("#notes").evaluate((n) => (n.open = true));
    await p.locator("#app-status-open").click();
    await expect(p.locator("#download-update")).toBeVisible({ timeout: 30000 });
    await p.locator("#download-update").click();
    await expect(p.locator("#offline-status")).toContainText(
      "Downloaded and ready to use offline",
      { timeout: 30000 },
    );
    await expect(p.locator("#app-status-open [data-badge='saved']")).toBeVisible();
    await expect(p.locator("#app-status-open")).toHaveAccessibleDescription(/Downloaded and ready to use offline/);
    await p.locator("#app-status-close").click();
    const q = await context.newPage();
    await q.goto(base + "#two");
    await expect(q.locator("body")).toHaveAttribute("data-version", "a");
    await q.locator("#source").fill("second window edit");
    phase = "b";
    await p.locator("#app-status-open").click();
    await p.locator("#app-status-details").evaluate((n) => (n.open = true));
    await p.locator("#check-update").click();
    await expect(p.locator("#download-update")).toHaveText(
      "Update offline copy",
      { timeout: 30000 },
    );
    await expect(p.locator("#app-status-open [data-badge='update']")).toBeVisible();
    await expect(p.locator("#app-status-open .lab-header-badge")).toHaveAttribute("data-badge", "saved");
    await p.locator("#download-update").click();
    await expect(p.locator("#restart-update")).toBeVisible({ timeout: 30000 });
    await q.evaluate(() => (window.veto = true));
    await p.locator("#restart-update").click();
    await expect(p.locator("#app-status-error")).not.toBeEmpty({
      timeout: 20000,
    });
    await expect(q.locator("body")).toHaveAttribute("data-version", "a");
    await expect(p.locator("body")).toHaveAttribute("data-version", "a");
    await q.evaluate(() => (window.veto = false));
    await q.evaluate(() => {
      window.originalOpen = indexedDB.open.bind(indexedDB);
      indexedDB.open = () => {
        throw Error("Storage deliberately blocked");
      };
    });
    await p.locator("#restart-update").click();
    await expect(p.locator("#app-status-error")).toContainText(
      /storage|save/i,
      { timeout: 20000 },
    );
    await expect(q.locator("#source")).toHaveValue("second window edit");
    await q.evaluate(() => (indexedDB.open = window.originalOpen));
    await p.locator("#restart-update").click();
    await expect(p.locator("body")).toHaveAttribute("data-version", "b", {
      timeout: 30000,
    });
    await expect(q.locator("body")).toHaveAttribute("data-version", "b", {
      timeout: 30000,
    });
    await expect(p.locator("#source")).toHaveValue("first window edit");
    await expect(q.locator("#source")).toHaveValue("second window edit");
    assert.equal(await p.locator("#notes").evaluate((n) => n.open), true);
    await expect(p.locator("#output")).toHaveText("recorded output");
    await expect(q.locator("#output")).toHaveText("recorded output");
    // Recovery removes operational URL parameters before reloading; keep that window's snapshot reachable.
    await p.locator('#source').fill('query recovery edit');
    await p.evaluate(async()=>{const url=new URL(location.href);url.searchParams.set('download','1');url.searchParams.set('gpu-release',document.querySelector('meta[name="gpu-release"]').content);history.replaceState(null,'',url);const script=document.querySelector('script[src*="/fixture.mjs"]').src;await(await import(new URL('./experiment-state.mjs',script))).saveReadingState();url.searchParams.delete('download');url.searchParams.delete('gpu-release');history.replaceState(null,'',url);});
    await p.reload();await expect(p.locator('#source')).toHaveValue('query recovery edit');
    await context.setOffline(true);
    await p.reload();
    await expect(p.locator("body")).toHaveAttribute("data-version", "b");
    await context.close();
    const empty = await browser.newContext(),
      e = await empty.newPage();
    await e.goto(base);
    await e.evaluate(async () => {
      const scope = new URL("./", location.href).href;
      await caches.open("linux-course:" + scope + ":empty-old-cache");
      await navigator.serviceWorker.ready;
    });
    await expect
      .poll(() => e.evaluate(() => !!navigator.serviceWorker.controller))
      .toBe(true);
    const state = await rpc(e, { type: "STATUS", running: releases.b.id });
    assert.equal(
      state.result?.legacy ?? state.legacy,
      false,
      "An empty old cache is not an offline copy",
    );
    await empty.close();
    // Fresh profile: drive the real worker with a gated fixture asset. A
    // cancelled first save is not a failed verification or a ready copy.
    phase = "a";
    let lifecycle = await browser.newContext(), l = await lifecycle.newPage();
    try {
      await l.goto(base);
      let button = l.locator("#app-status-open"), badge = button.locator(".lab-header-badge");
      const assertBadge = async (state, description) => {
        await expect(badge).toHaveAttribute("data-badge", state, { timeout: 30000 });
        await expect(button).toHaveAccessibleName("App status and offline access: " + description);
        await expect(l.locator("#app-status-open-announcement")).toHaveText("App status and offline access: " + description);
      };
      await button.click();
      await expect(l.locator("#download-update")).toBeVisible();
      await assertBadge("neutral", "not yet initialised");
      holdProof(releases.a.id);
      await l.locator("#download-update").click();
      await expect.poll(() => heldRequests, { timeout: 30000 }).toBeGreaterThan(0);
      await assertBadge("busy", "busy");
      await l.emulateMedia({ reducedMotion: "reduce" });
      await expect(badge.locator("svg")).toHaveCSS("animation-name", "none");
      await l.locator("#cancel-download").click();
      unblockProof();
      await assertBadge("neutral", "not yet initialised");
      await expect(l.locator("#download-update")).toBeEnabled();

      // Use a fresh browser profile: a cancelled transfer may retain
      // individually verified bytes, which would bypass the HTTP fault below.
      await lifecycle.close();
      lifecycle = await browser.newContext();
      l = await lifecycle.newPage();
      await l.goto(base);
      button = l.locator("#app-status-open");
      badge = button.locator(".lab-header-badge");
      await button.click();
      await expect(l.locator("#download-update")).toBeVisible();
      // The worker must reject different bytes at an immutable asset URL;
      // readiness is not inferred from connectivity or a download request.
      corruptRelease = releases.a.id;
      await l.locator("#download-update").click();
      await expect(l.locator("#app-status-error")).toContainText(/A downloaded file did not match the release/i, { timeout: 30000 });
      await assertBadge("unavailable", "unavailable");
      corruptRelease = null;
      await l.locator("#download-update").click();
      await expect(l.locator("#offline-status")).toContainText("Downloaded and ready to use offline", { timeout: 30000 });
      await assertBadge("saved", "ready for offline use");

      // A terminal update failure must keep the older verified copy green.
      // New-version indication stays separate from readiness.
      phase = "b";
      await l.locator("#app-status-details").evaluate(n => { n.open = true; });
      await l.locator("#check-update").click();
      await expect(l.locator("#download-update")).toHaveText("Update offline copy", { timeout: 30000 });
      await expect(button.locator(".lab-header-update")).toBeVisible();
      await assertBadge("saved", "ready for offline use");
      corruptRelease = releases.b.id;
      await l.locator("#download-update").click();
      await expect(l.locator("#app-status-error")).toContainText(/A downloaded file did not match the release/i, { timeout: 30000 });
      await assertBadge("saved", "ready for offline use");
      await expect(button.locator(".lab-header-update")).toBeVisible();
      corruptRelease = null;
      await l.locator("#download-update").click();
      await expect(l.locator("#restart-update")).toBeVisible({ timeout: 30000 });
      await assertBadge("saved", "ready for offline use");
      console.log("PASS real worker badge lifecycle: fresh/held/cancelled/failed/retried first save and prior verified copy retained after failed update");
    } finally {
      unblockProof(); corruptRelease = null;
      await lifecycle.close();
    }
    console.log(
      "PASS legacy complete-copy/old-client protocol migration; empty cache never ready; two-window busy/storage veto; atomic exact-release restart; drafts, output, disclosures and routes restored; updated copy opens offline.",
    );
  } finally {
    await browser.close();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await fs.rm(temporary, { recursive: true, force: true });
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
