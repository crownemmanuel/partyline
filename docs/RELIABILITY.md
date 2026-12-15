# PartyLine audio reliability

## Rapid listener changes in 0.2.2

When a producer switched away from a group while speaking, then immediately called a
member of that group, the receiver sometimes waited for LiveKit's next subscription
check. In ten local trials, the longest wait was 2.4 seconds. The host now asks
LiveKit to retry the subscription once after 140 ms for newly addressed listeners.
It combines rapid changes, rechecks the current audience and skips disconnected or
revoked devices. Publisher permissions still control who receives packets. A normal
mic press on an unchanged route creates no extra requests.

The host handles this for all clients, including iOS 0.2.1. The `return` probe alternates
between a steady connection and dropping the producer's control socket between
target changes. It fails if the first packet on a playing element takes a second or longer.

## What changed in 0.2.1

- **R1. Missing cues with a stale roster.** LiveKit enforces the publisher's listener list.
  All clients play delivered tracks from known, unmuted devices even when the roster's
  copy of the speaker's targets is late. Receiver mute, solo and volume still apply.
  A producer switching to a direct reply during a control outage can now be heard.
  This makes correct publisher permissions essential. The acceptance suite checks that
  a different group receives zero packets. The web client applies permissions before
  opening the mic and deduplicates identical permission updates.
- **R2. Browser freeze and mic recovery.** After a page freeze or an unexpected room exit,
  the web client gets a fresh token, rejoins and republishes. Explicit leave, removal
  and duplicate identity stop recovery. A failed initial connection gets cleaned up.
  A transient mic publication failure retries without requiring a reload. Removed
  audio tracks no longer leave empty playback elements.
- **R3. Control connection loss.** Web, iOS and Android check for an actual pong every
  five seconds. Other devices' roster traffic cannot mask a broken uplink. The web
  handshake has an eight-second limit. A short reconnect preserves a locally latched
  web mic, while a long outage (five seconds or more) returns it muted at reconnect.
  The clients reconcile talk targets and pending listen changes against the new roster.
  A stale echo no longer overrides the latest press, and a rejected change gets a
  corrective roster update. The server gets a fresh audio status on reconnect.
- **R4. Phone interruptions.** On iOS, when an interruption ends the app tries to
  reactivate audio even without a resume hint. It retries while another app holds
  the session. A media services reset also triggers reactivation. On Android, forcing
  push-to-talk stops a previously latched mic once, instead of ending every subsequent
  press on the next roster update. Cancelled gestures release the microphone.
- **R5. Mic publication and routing.** iOS serializes permission updates, retries
  transient failures and keeps listening while restoring the mic. Speaker mute is
  local, so quick toggles cannot leave a delayed server-side disable behind.
  Android checks publication success and retries a failed connection. Both phone
  apps check for a missing mic after a full reconnect.
- **R6. Host network changes.** The host prefers the default route when it selects
  a private LAN address. Stable ordering prevents spurious restarts when the system
  reports interfaces in a different order. Secondary address changes refresh discovery
  without restarting LiveKit. Moving the host to a new primary IP still interrupts
  media, but does not replace a valid pinned certificate. A browser may show a warning
  at a new address. iOS updates the local signaling proxy when it rediscovers the host.
- **Remote control.** Rotating the link, losing admin status or removing the device
  invalidates the old link. Dropping or revoking a remote that opened the mic
  requests a release even if the mic-on echo has not arrived yet.

## Reproducing the checks

Use a separate headless host with its own data directory and spare ports. Build the web
client first. These commands assume the repository root, the desktop dependencies, a
LiveKit sidecar, Chrome and the dependencies in `scripts/e2e`.

```sh
npm --prefix packages/web-client run build
PARTYLINE_DATA="$(mktemp -d)" PARTYLINE_NO_MDNS=1 \
  PARTYLINE_PORT=9443 PARTYLINE_LOOPBACK_PORT=9442 \
  PARTYLINE_LIVEKIT_PORT=9880 PARTYLINE_LIVEKIT_TCP_PORT=9881 \
  PARTYLINE_UDP_START=51000 PARTYLINE_UDP_END=51200 \
  cargo run --manifest-path apps/desktop/src-tauri/Cargo.toml --bin partyline-host
```

In another terminal, use the code printed by that test host.

```sh
node scripts/e2e/acceptance.mjs --url=https://127.0.0.1:9443 --admin-url=http://127.0.0.1:9442 --code=123456
node scripts/e2e/reliability.mjs --url=https://127.0.0.1:9443 --admin-url=http://127.0.0.1:9442 --only=crew --windows=30
node scripts/e2e/reliability.mjs --url=https://127.0.0.1:9443 --admin-url=http://127.0.0.1:9442 --only=ptt,switch,control,stale,freeze,leak,remote,return
```

The optional `--only=restart --lkpid=<test-data-directory>/livekit.pid` case
terminates the test media server and checks that both directions recover. Use only
the disposable host's PID file. Never run this during a show.

The crew test uses 15 separate Chrome contexts and synthetic microphone tones.
It checks a producer speaking to 14 listeners, then all 210 directed audio paths.
For each two-second window it checks for growing decoded audio energy on a playing,
unmuted element and at least 40 new packets per path. Voice isolation is disabled
because it filters out synthetic tones. The separate `noise.mjs` suite tests it.

In the December 15 local run, five push-to-talk presses reached the first packet on
a playing audio element in 52–156 ms. Eight switches to a group or person took
50–156 ms. All four clients in the forced restart test reconnected within 3.9 s.
Chrome caches statistics, so these estimates have about 50 ms of uncertainty.
They measure packet arrival and player state, not acoustic mouth-to-ear delay.

## Before a show

Keep the LiveKit forwarding server. Each phone then uploads one voice stream even
when the producer addresses everyone. Connect the host by Ethernet when possible,
keep it awake, and avoid changing networks or installing an update during the show.
Use the native apps for locked phones. Rehearse with the actual headsets and
access point, including a locked screen, a direct reply and a normal phone call.
Local tests cannot establish Wi-Fi coverage, radio congestion, headset latency or
background behavior on every phone.
