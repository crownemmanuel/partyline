// Reliability probe (docs/RELIABILITY.md): time-to-first-audio, stale roster, page freeze,
// LiveKit restart and dead <audio> elements, with Chrome fake mics.
// Scenarios: ptt,switch,stale,control,freeze,leak,remote,return,crew,restart. Use a dedicated test host.
// Run --only=crew for 15-way simultaneous audio. Restart is opt-in via --lkpid.
//   node reliability.mjs --url=https://<lan>:9443 --code=123456 --admin-url=http://127.0.0.1:9442 [--only=a,b] [--lkpid=<data dir>/livekit.pid]  (restart kills livekit-server)
import { chromium } from "playwright";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, "").split("=")).map(([k, v]) => [k, v ?? "true"]));
const only = args.only ? new Set(args.only.split(",")) : null;
const want = (k) => !only || only.has(k);
let failures = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launch({
  channel: "chrome",
  headless: args.headed !== "true",
  args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required", "--ignore-certificate-errors"],
});
const holes = {};
const sockets = {};
async function client(name, { url = args.url, local = false } = {}) {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, permissions: ["microphone"] });
  // control-socket blackhole: holes[name] = true drops this client's messages to the server
  await ctx.routeWebSocket(/\/api\/ws/, (ws) => {
    const server = ws.connectToServer();
    sockets[name] = ws;
    ws.onMessage((m) => { if (!holes[name]) server.send(m); });
    server.onMessage((m) => ws.send(m));
  });
  await ctx.addInitScript(() => {
    localStorage.setItem("pl.prefs", JSON.stringify({ noiseFilter: false }));
    // Synthetic mic tones are intentionally removed by noise isolation. Check decoded
    // energy as well as packets, so a stalled microphone can't pass on silent frames.
    window.__connections = [];
    const PC = window.RTCPeerConnection;
    window.RTCPeerConnection = class extends PC {
      constructor(...a) {
        super(...a);
        window.__connections.push(this);
      }
    };
  });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => { failures++; console.error(`[${name}] pageerror`, e.message); });
  await page.goto(url);
  if (!local) {
    await page.getByPlaceholder("000000").fill(args.code);
    await page.getByPlaceholder("Camera 2").fill(name);
    await page.getByRole("button", { name: "Join" }).click();
  }
  await page.waitForFunction(() => window.partyline?.get().rtc === "connected", null, { timeout: 20000 });
  return { name, page, id: await page.evaluate(() => window.partyline.get().meId) };
}
const st = (c) => c.page.evaluate(() => window.partyline.get());
const send = (c, t, p) => c.page.evaluate(([t, p]) => window.partyline.send(t, p), [t, p]);

/** Wall-clock ms at which `listener` first has audio from `speakerId` that is both arriving and audible. */
function firstAudio(listener, speakerId, timeoutMs = 8000) {
  return listener.page.evaluate(
    async ([sid, timeoutMs]) => {
      const t0 = Date.now();
      const base = (await window.partyline.inboundPackets())[sid] ?? 0;
      let pkt = null;
      let audible = null;
      while (Date.now() - t0 < timeoutMs) {
        const n = (await window.partyline.inboundPackets())[sid] ?? 0;
        if (pkt === null && n !== base && n > 0) pkt = Date.now();
        const el = [...document.querySelectorAll("audio")].find((a) => a.dataset.identity === sid && a.srcObject);
        if (pkt !== null && audible === null && el && el.volume > 0 && !el.muted && !el.paused) audible = Date.now();
        if (pkt !== null && audible !== null) break;
        await new Promise((r) => setTimeout(r, 5));
      }
      return { pkt, audible };
    },
    [speakerId, timeoutMs],
  );
}
async function measure(label, listener, speaker, act) {
  const p = firstAudio(listener, speaker.id);
  await sleep(50);
  const t0 = Date.now();
  await act();
  const r = await p;
  const fmt = (t) => (t === null ? "never" : `${t - t0} ms`);
  console.log(`${label}: packets ${fmt(r.pkt)}, audible ${fmt(r.audible)}`);
  if (r.audible === null) failures++;
  return { ...r, elapsed: r.audible === null ? Infinity : r.audible - t0 };
}

try {
const P = await client("Producer", { url: args["admin-url"], local: true });
args.code = (await st(P)).server?.joinCode ?? args.code;
const C1 = await client("Camera 1");
const C2 = await client("Camera 2");
const B1 = await client("Backstage 1");
const groups = (await st(P)).groups;
const camera = groups.find((g) => g.id === "camera")?.id ?? groups[1].id;
const backstage = groups.find((g) => g.id === "backstage")?.id ?? groups[2].id;
for (const c of [C1, C2]) await send(P, "admin.device.update", { deviceId: c.id, groupId: camera });
await send(P, "admin.device.update", { deviceId: B1.id, groupId: backstage });
await sleep(1500);
const talk = (c, targets, live) => c.page.evaluate(([t, l]) => window.partyline.setTalkTargets(t, l), [targets, live]);
const mic = (c, live) => c.page.evaluate((l) => window.partyline.setMicLive(l), live);

if (want("ptt")) {
  console.log("\n== PTT on a stable route (listener already permitted)");
  await talk(P, [`g:${camera}`], false);
  await sleep(1500);
  for (let i = 0; i < 5; i++) {
    await measure(`  P→camera unmute #${i + 1}, at C1`, C1, P, () => mic(P, true));
    await sleep(600);
    await mic(P, false);
    await sleep(1200);
  }
}

if (want("switch")) {
  console.log("\n== Target switch + talk at once (listener NOT permitted before)");
  for (let i = 0; i < 5; i++) {
    await talk(P, [`g:${camera}`], false);
    await sleep(1500);
    await measure(`  P camera→backstage + mic, at B1`, B1, P, () => talk(P, [`g:${backstage}`], true));
    if (args.debug) console.log(JSON.stringify(await B1.page.evaluate((pid) => ({
      els: [...document.querySelectorAll("audio")].map((a) => ({ id: a.dataset.identity, vol: a.volume, paused: a.paused, muted: a.muted, src: !!a.srcObject, live: a.srcObject?.getTracks().map((t) => t.readyState + "/" + t.enabled + "/" + t.muted) })),
      targets: window.partyline.get().devices[pid]?.live.talkTargets,
    }), P.id)));
    await sleep(600);
    await mic(P, false);
    await sleep(500);
  }
  for (let i = 0; i < 3; i++) {
    await talk(P, [`g:${camera}`], false);
    await sleep(1500);
    await measure(`  P camera→d:B1 + mic, at B1`, B1, P, () => talk(P, [`d:${B1.id}`], true));
    await sleep(600);
    await mic(P, false);
    await sleep(500);
  }
}

if (want("stale")) {
  console.log("\n== Speaker's control socket drops messages while LiveKit stays up");
  await talk(C1, [`g:${camera}`], false);
  await send(P, "state.set", { listenGroupIds: [backstage] }); // P does not listen to Camera
  await sleep(1500);
  holes["Camera 1"] = true;
  await measure(`  C1 reply-to-producer (d:P) + mic, at P`, P, C1, () => talk(C1, [`d:${P.id}`], true));
  console.log(`  P's roster says C1 targets ${JSON.stringify((await st(P)).devices[C1.id].live.talkTargets)}`);
  await mic(C1, false);
  holes["Camera 1"] = false;
  await talk(C1, [`g:${camera}`], false);
  await send(P, "state.set", { listenGroupIds: groups.map((g) => g.id) });
  await sleep(1000);
}

if (want("freeze")) {
  console.log("\n== Page freeze (Chrome page lifecycle) on C2, then visible again");
  await C2.page.evaluate(() => window.dispatchEvent(new Event("freeze")));
  await sleep(1000);
  console.log(`  C2 rtc after freeze: ${(await st(C2)).rtc}`);
  await C2.page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("resume"));
  });
  let rtc = "";
  const t0 = Date.now();
  while (Date.now() - t0 < 20000) {
    rtc = (await st(C2)).rtc;
    if (rtc === "connected") break;
    await sleep(250);
  }
  console.log(`  C2 rtc ${rtc === "connected" ? `back after ${Date.now() - t0} ms` : `still ${rtc} after 20 s`}`);
  await talk(P, [`g:${camera}`], false);
  await sleep(1500);
  await measure(`  P→camera after C2's freeze, at C2`, C2, P, () => mic(P, true));
  await mic(P, false);
}

if (want("leak")) {
  console.log("\n== <audio> elements after 4 resubscribes (B1)");
  for (let i = 0; i < 4; i++) {
    await talk(P, [`g:${backstage}`], false);
    await sleep(1200);
    await talk(P, [`g:${camera}`], false);
    await sleep(1200);
  }
  assert.equal(await B1.page.evaluate(() => [...document.querySelectorAll("audio")].filter((a) => !a.srcObject).length), 0);
  console.log(`  B1 has ${await B1.page.evaluate(() => document.querySelectorAll("audio").length)} audio elements, ${await B1.page.evaluate(() => [...document.querySelectorAll("audio")].filter((a) => a.srcObject).length)} live`);
}

if (want("control")) {
  console.log("\n== Control socket lost while latched, target changed offline");
  await talk(P, [`g:${camera}`], true);
  await sleep(500);
  await sockets.Producer.close();
  await P.page.waitForFunction(() => window.partyline.get().ws !== "open");
  await talk(P, [`d:${B1.id}`], true);
  await P.page.waitForFunction(() => window.partyline.get().ws === "open");
  await sleep(400);
  for (const c of [P, B1]) {
    const live = (await st(c)).devices[P.id].live;
    assert.equal(live.micLive, true);
    assert.deepEqual(live.talkTargets, [`d:${B1.id}`]);
    assert.equal(live.rtcConnected, true);
  }
  const continuing = await firstAudio(B1, P.id);
  assert.ok(continuing.audible, "latched producer continues sending to the selected listener");
  console.log("  mic stayed live and the new direct route was restored");
  await mic(P, false);
}

if (want("remote") || want("return")) {
  console.log("\n== Remote talk, revoke while live, confirm mic release");
  await send(P, "admin.remote.link", {});
  const token = (await st(P)).remoteLink;
  assert.ok(token);
  const page = await browser.newPage({ ignoreHTTPSErrors: true });
  await page.goto(args.url + "/#remote=" + token);
  await page.waitForFunction(() => window.partyline?.get().phase === "live");
  assert.equal((await st({ page })).rtc, "disconnected");
  if (want("return")) {
    // Switching away while live and then addressing that listener again sometimes
    // left the subscriber waiting for LiveKit's periodic reconciliation.
    for (let i = 0; i < 10; i++) {
      await talk(P, [`g:${camera}`], true);
      await sleep(500);
      const drop = i % 2 === 1;
      if (drop) {
        await sockets.Producer.close();
        await P.page.waitForFunction(() => window.partyline.get().ws !== "open");
      }
      await talk(P, [`d:${B1.id}`], true);
      if (drop) await P.page.waitForFunction(() => window.partyline.get().ws === "open");
      else await sleep(530);
      await sleep(500);
      await mic(P, false);
      await sleep(400);
      const result = await measure(`  return #${i + 1} (${drop ? "after reconnect" : "stable"})`, C1, P, () => talk({ page }, [`d:${C1.id}`], true));
      assert.ok(result.elapsed < 1000, "return to a recently removed listener stalled for at least a second");
      await sleep(600);
      await mic({ page }, false);
      await sleep(1000);
    }
    await talk(P, [`d:${B1.id}`], false);
    await sleep(1000);
  }
  await measure("  remote opens host mic to C1", C1, P, () => talk({ page }, [`d:${C1.id}`], true));
  await send(P, "admin.remote.link", { rotate: true });
  await P.page.waitForFunction(() => !window.partyline.get().devices[window.partyline.get().meId].live.micLive);
  await page.waitForFunction(() => window.partyline.get().phase === "remote-invalid");
  await page.close();
}

if (want("crew")) {
  console.log("\n== 15 participants, 210 simultaneous audio paths");
  const crew = [P, C1, C2, B1];
  for (let i = 4; i < 15; i++) crew.push(await client("Crew " + i));
  for (const c of crew.slice(1)) await send(P, "admin.device.update", { deviceId: c.id, groupId: camera });
  for (const c of crew) await talk(c, [`g:${camera}`], false);
  await Promise.all(crew.map((c) => c.page.waitForFunction((ids) => {
    const s = window.partyline.get();
    return ids.every((id) => s.devices[id]?.live.rtcConnected) && !s.micError;
  }, crew.map((c) => c.id), { timeout: 20000 })));
  const snapshot = () => Promise.all(crew.map((c) => c.page.evaluate(async () => {
    const energy = {};
    const tracks = new Map();
    for (const el of document.querySelectorAll("audio")) {
      if (!el.srcObject || el.paused || el.muted || !el.volume) continue;
      for (const t of el.srcObject.getAudioTracks()) {
        if (t.enabled && !t.muted && t.readyState === "live") tracks.set(t.id, el.dataset.identity);
      }
    }
    for (const pc of window.__connections) {
      if (pc.connectionState === "closed") continue;
      for (const report of (await pc.getStats()).values()) {
        if (report.type !== "inbound-rtp" || !tracks.has(report.trackIdentifier)) continue;
        energy[tracks.get(report.trackIdentifier)] = report.totalAudioEnergy;
      }
    }
    return { packets: await window.partyline.inboundPackets(), energy };
  })));
  const check = (before, after, sources, minimum) => {
    const counts = [];
    const missing = [];
    for (const [i, sink] of crew.entries()) {
      for (const src of sources) {
        if (src === sink) continue;
        const delta = (after[i].packets[src.id] ?? 0) - (before[i].packets[src.id] ?? 0);
        counts.push(delta);
        if (delta < minimum || !(after[i].energy[src.id] > (before[i].energy[src.id] ?? 0))) missing.push(src.name + " → " + sink.name + " (" + delta + ")");
      }
    }
    console.log(`  ${counts.length - missing.length}/${counts.length} active paths, ${Math.min(...counts)}–${Math.max(...counts)} packets per path`);
    if (missing.length) { failures++; console.error("  missing or stalled", missing.slice(0, 12)); }
  };
  await sleep(1500);
  const before = await snapshot();
  await mic(P, true);
  await sleep(2000);
  const solo = await snapshot();
  check(before, solo, [P], 40);
  await Promise.all(crew.slice(1).map((c) => mic(c, true)));
  await sleep(2000);
  let previous = await snapshot();
  for (let i = 0; i < Number(args.windows ?? 5); i++) {
    await sleep(2000);
    const current = await snapshot();
    check(previous, current, crew, 40);
    previous = current;
  }
  await Promise.all(crew.map((c) => mic(c, false)));
}

if (want("restart") && args.lkpid) {
  console.log("\n== livekit-server killed (crash / LAN IP change restart)");
  const pid = readFileSync(args.lkpid, "utf8").trim();
  assert.match(pid, /^[1-9][0-9]+$/);
  assert.ok(Number(pid) > 1);
  process.kill(Number(pid), "SIGKILL");
  const t0 = Date.now();
  await sleep(1500);
  const ok = {};
  while (Date.now() - t0 < 45000) {
    for (const c of [P, C1, C2, B1]) if (!ok[c.name] && (await st(c)).rtc === "connected") ok[c.name] = Date.now() - t0;
    if (Object.keys(ok).length === 4) break;
    await sleep(250);
  }
  assert.equal(Object.keys(ok).length, 4, "all test clients must recover");
  for (const c of [P, C1, C2, B1]) console.log(`  ${c.name}: ${ok[c.name] ? `connected again after ${ok[c.name]} ms` : `NOT connected after 45 s (${(await st(c)).rtc})`}`);
  await talk(P, [`g:${camera}`], false);
  await sleep(2000);
  await measure(`  P→camera after restart, at C1`, C1, P, () => mic(P, true));
  await mic(P, false);
  await sleep(500);
  await measure(`  C1→camera after restart, at P`, P, C1, () => mic(C1, true));
  await mic(C1, false);
}

assert.equal(failures, 0, "Reliability probe failures");
} finally {
  await browser.close();
}
