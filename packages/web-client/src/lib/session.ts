// Session controller + store: control WS → roster → routing → audio engine (PROTOCOL §6).
import { create } from "zustand";
import type { Device, Group, Message, RemoteControlPayload, RemoteMix, ServerInfo, ServerMessage, Settings, StateSetPayload, TalkMode, TargetRef, AdminNoticeKind } from "@partyline/protocol";
import * as api from "./api";
import { Control, type ControlStatus } from "./control";
import { LiveKitEngine, type AudioEngine, type NoiseState, type RtcState } from "./audio";
import { allowedListeners, listenableGroups, playback, producerTarget, talkableGroups } from "./routing";
import * as id from "./identity";
import { beep, vibrate, notify, speak } from "./alerts";
import { setHeadsetControl, updateHeadsetState } from "./headset";

export type Phase = "boot" | "join" | "live" | "kicked" | "remote-invalid";

/**
 * Remote control (PROTOCOL §3.6): `/#remote=<token>` opens the producer console as a pure
 * controller for the host's own device. No mic, no audio: every talk/listen change is relayed
 * to the host app, whose mic and speakers it drives.
 */
export const remoteToken: string | null = (() => {
  const m = /^#remote=([A-Za-z0-9_-]{20,})/.exec(location.hash);
  return m ? m[1] : null;
})();
export const isRemote = () => remoteToken !== null;

export interface Toast {
  id: number;
  text: string;
  kind: AdminNoticeKind | "info" | "error" | "signal";
}

export interface State {
  phase: Phase;
  serverId: string | null;
  info: api.ApiError | null;
  meId: string | null;
  devices: Record<string, Device>;
  groups: Group[];
  server: ServerInfo | null;
  settings: Settings | null;
  messages: Message[];
  unread: number;
  /** live messages from others waiting in the pop-up (oldest first) */
  incoming: Message[];
  msgOpen: boolean;
  /** composer target to preselect when the panel opens (Reply) */
  replyTo: TargetRef | null;
  ws: ControlStatus;
  wsDetail: string;
  rtc: RtcState;
  micError: string | null;
  noise: NoiseState;
  noiseDetail: string | null;
  playbackBlocked: boolean;
  activeSpeakers: string[];
  localMute: Record<string, boolean>;
  localVolume: Record<string, number>;
  groupVolume: Record<string, number>;
  solo: string[];
  toasts: Toast[];
  signalFlash: number;
  replyHeld: boolean;
  /** host side: remote controls connected to this device */
  remotes: number;
  /** host side: my remote-control link token (after asking for it) */
  remoteLink: string | null;
}

export const useStore = create<State>(() => ({
  phase: "boot",
  serverId: null,
  info: null,
  meId: null,
  devices: {},
  groups: [],
  server: null,
  settings: null,
  messages: [],
  unread: 0,
  incoming: [],
  msgOpen: false,
  replyTo: null,
  ws: "closed",
  wsDetail: "",
  rtc: "disconnected",
  micError: null,
  noise: id.prefs().noiseFilter ? "loading" : "off",
  noiseDetail: null,
  playbackBlocked: false,
  activeSpeakers: [],
  localMute: {},
  localVolume: {},
  groupVolume: {},
  solo: [],
  toasts: [],
  signalFlash: 0,
  replyHeld: false,
  remotes: 0,
  remoteLink: null,
}));

const set = useStore.setState;
const get = useStore.getState;

export const selectMe = (s: State): Device | null => (s.meId ? s.devices[s.meId] ?? null : null);

let toastSeq = 0;
export function toast(text: string, kind: Toast["kind"] = "info", ms = 4000) {
  const t = { id: ++toastSeq, text, kind };
  set((s) => ({ toasts: [...s.toasts, t] }));
  setTimeout(() => set((s) => ({ toasts: s.toasts.filter((x) => x.id !== t.id) })), ms);
}

// ------------------------------------------------------------------ controller

let control: Control | null = null;
let engine: AudioEngine | null = null;
let livekitToken: string | null = null;
let livekitUrl = "/rtc";
let rtcConnecting = false;
let wakeLock: any = null;
/** targets to restore after "reply to producer" is released */
let savedTargets: TargetRef[] | null = null;

export function connection() {
  return { control, engine };
}

/** Boot: §6.1 — known token → session, else join screen. */
export async function boot() {
  if (remoteToken) return startRemote(remoteToken);
  let info;
  try {
    info = await api.getInfo();
  } catch (e) {
    set({ phase: "join", info: e as api.ApiError });
    setTimeout(boot, 3000);
    return;
  }
  set({ serverId: info.serverId, info: null });
  const t = id.tokenFor(info.serverId);
  if (!t) {
    // the host's own console (loopback) needs no code and no questions
    if (info.localHost) {
      try {
        return await doJoin("", id.savedName() || "Producer");
      } catch {}
    }
    return set({ phase: "join" });
  }
  try {
    const s = await api.session(t);
    start(t, s.livekitToken, s.livekitUrl);
  } catch (e) {
    const err = e as api.ApiError;
    if (err.code === "revoked" || err.code === "invalid_token") {
      id.forgetToken(info.serverId);
      set({ phase: "join" });
      if (err.code === "revoked") toast("This device was removed by the producer. Join again with a code.", "error", 8000);
    } else {
      // server reachable but erroring: keep trying in the background
      set({ phase: "join", info: err });
      setTimeout(boot, 3000);
    }
  }
}

export async function doJoin(joinCode: string, displayName: string) {
  const info = await api.getInfo();
  const r = await api.join({ joinCode, deviceId: id.deviceId(), displayName, platform: isTauri() ? "desktop" : "web" });
  id.saveToken(info.serverId, { token: r.deviceToken, name: info.name, fingerprint: info.fingerprint });
  id.saveName(displayName);
  set({ serverId: info.serverId });
  start(r.deviceToken, r.livekitToken, r.livekitUrl);
}

function start(t: string, lkToken: string, lkUrl: string) {
  livekitToken = lkToken;
  livekitUrl = lkUrl;
  set({ phase: "live", meId: id.deviceId() });
  connectControl({ deviceToken: t });
  watchEnvironment();
}

/** Remote control: no join, no LiveKit; the server's welcome says which device we drive. */
function startRemote(token: string) {
  set({ phase: "boot" });
  connectControl({ remoteToken: token });
  requestWakeLock(); // keep the iPad awake while it is the producer's panel
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    control?.kick();
    requestWakeLock();
  });
  window.addEventListener("online", () => control?.kick());
  // never leave the host's mic open behind a closed tab (the server also releases it if we drop)
  window.addEventListener("pagehide", () => {
    if (selectMe(get())?.live.micLive) control?.send("remote.control", { micLive: false });
  });
}

function connectControl(auth: { deviceToken?: string; remoteToken?: string }) {
  control?.stop();
  control = new Control(auth, {
    onMessage,
    onStatus: (ws, detail) => {
      if (ws !== "open" && get().ws === "open" && !wsDownSince) {
        wsDownSince = Date.now();
        // A remote may have lost its release message while our socket was down.
        if (remoteMic) setMicLive(false);
      }
      set({ ws, wsDetail: detail ?? "" });
      if (ws === "reconnecting") beep("reconnect");
    },
    onFatal: (code) => {
      if (remoteToken) {
        control = null;
        set({ phase: "remote-invalid", devices: {} });
      } else if (code === "replaced") {
        leave(false);
        set({ phase: "join" });
        toast("This device connected in another tab.", "info", 8000);
      } else if (code === "kicked") {
        leave(true);
        set({ phase: "kicked" });
      } else {
        leave(true);
        set({ phase: "join" });
        if (code === "revoked") toast("This device was removed by the producer.", "error", 8000);
      }
    },
  });
  control.start();
}

export async function leave(forget = false) {
  control?.stop();
  control = null;
  const old = engine;
  engine = null;
  livekitToken = null;
  wsDownSince = 0;
  remoteMic = false;
  pending.clear();
  savedTargets = null;
  clearTimeout(statusTimer);
  clearTimeout(mixTimer);
  setHeadsetControl(false, toggleMicFromHeadset);
  rtcConnecting = false;
  wakeLock?.release?.().catch?.(() => {});
  wakeLock = null;
  if (forget && get().serverId) id.forgetToken(get().serverId!);
  set({ rtc: "disconnected", replyHeld: false, remotes: 0, remoteLink: null, activeSpeakers: [], micError: null, devices: {}, messages: [], unread: 0, incoming: [], msgOpen: false, replyTo: null });
  await old?.disconnect().catch(() => {});
}

function sameAssignment(a: Device, b: Device) {
  return a.id === b.id && a.groupId === b.groupId && a.isAdmin === b.isAdmin &&
    a.canTalkGroupIds.length === b.canTalkGroupIds.length && a.canTalkGroupIds.every((g) => b.canTalkGroupIds.includes(g));
}

function onMessage(m: ServerMessage) {
  switch (m.type) {
    case "welcome": {
      const p = m.payload;
      livekitToken = p.livekitToken;
      const devices: Record<string, Device> = {};
      for (const d of p.devices) devices[d.id] = d;
      devices[p.me.id] = { ...p.me, ...(devices[p.me.id] ?? {}) };
      const prevMe = selectMe(get());
      set({ meId: p.me.id, devices, groups: p.groups, server: p.server, settings: p.settings, messages: p.messages });
      if (p.remote) {
        // a remote mirrors the host's state; it must not reset the host's mic or join audio
        set({ phase: "live" });
        return;
      }
      // The server starts my live state blank on every (re)connect: re-assert my own (RELIABILITY R3).
      // A short blip keeps the mic and where it goes, so a latched producer isn't silently cut off;
      // after a long outage the mic comes back off. Targets/listen groups changed while offline are
      // resent, limited to what the server allows me now so one stale group can't reject it all.
      const downFor = wsDownSince ? Date.now() - wsDownSince : Infinity;
      wsDownSince = 0;
      const restoredMode = id.savedTalkMode();
      const me = devices[p.me.id];
      const restore = prevMe && sameAssignment(prevMe, me);
      const patch: StateSetPayload = {
        micLive: false,
        speakerMuted: prevMe?.live.speakerMuted ?? me.live.speakerMuted,
      };
      if (restoredMode && !me.forcedTalkMode && restoredMode !== me.live.talkMode) patch.talkMode = restoredMode;
      if (restore) {
        const groupIds = p.groups.map((g) => g.id);
        const talkable = new Set(talkableGroups(me, groupIds));
        const targets = prevMe.live.talkTargets.filter((t) =>
          t.startsWith("g:") ? talkable.has(t.slice(2)) : t.startsWith("d:") ? !!devices[t.slice(2)] && (me.isAdmin || devices[t.slice(2)].isAdmin || talkable.has(devices[t.slice(2)].groupId)) : false,
        );
        if (targets.length === prevMe.live.talkTargets.length) {
          patch.talkTargets = targets;
          patch.micLive = targets.length > 0 && prevMe.live.micLive && !me.adminMuted && downFor < 5000 &&
            !(me.forcedTalkMode === "ptt" && prevMe.forcedTalkMode !== "ptt");
        }
        const listenable = new Set(listenableGroups(me, groupIds));
        const listen = prevMe.listenGroupIds.filter((g) => listenable.has(g));
        if (pending.has("listenGroupIds")) patch.listenGroupIds = listen;
      }
      pending.clear();
      if (!patch.micLive) {
        engine?.setMicLive(false);
        if (get().replyHeld) {
          set({ replyHeld: false });
          savedTargets = null;
        }
      }
      stateSet(patch);
      lastSent = "";
      sendStatus(true);
      if (patch.micLive) toast("Line reconnected. Your mic stayed on.", "info", 3000);
      ensureRtc();
      reroute();
      return;
    }
    case "device.upsert": {
      const d = m.payload;
      const prev = get().devices[d.id];
      const meId = get().meId;
      if (d.id === meId && prev) {
        // keep my optimistic local mic/targets; the server echo can lag a held PTT
        const merged = { ...d, live: { ...d.live } };
        const reassigned = !sameAssignment(prev, d);
        const stop = d.adminMuted || reassigned || (d.forcedTalkMode === "ptt" && prev.forcedTalkMode !== "ptt");
        if (reassigned) pending.clear();
        if (stop) {
          merged.live.micLive = false;
          if (get().replyHeld) set({ replyHeld: false });
          engine?.setMicLive(false);
          remoteMic = false;
        } else if (pending.has("micLive")) merged.live.micLive = prev.live.micLive;
        if (get().replyHeld || pending.has("talkTargets")) merged.live.talkTargets = prev.live.talkTargets;
        if (pending.has("listenGroupIds")) merged.listenGroupIds = prev.listenGroupIds;
        if (pending.has("speakerMuted")) merged.live.speakerMuted = prev.live.speakerMuted;
        set((s) => ({ devices: { ...s.devices, [d.id]: merged } }));
        if (stop && d.live.micLive && !remoteToken) stateSet({ micLive: false });
      } else {
        set((s) => ({ devices: { ...s.devices, [d.id]: d } }));
      }
      reroute();
      return;
    }
    case "device.removed":
      set((s) => {
        const devices = { ...s.devices };
        delete devices[m.payload.deviceId];
        return { devices };
      });
      reroute();
      return;
    case "groups.updated":
      set({ groups: m.payload.groups });
      reroute();
      return;
    case "server.updated":
      set({ server: m.payload });
      return;
    case "settings.updated":
      set({ settings: m.payload });
      reroute();
      return;
    case "message": {
      const msg = m.payload;
      const mine = msg.from === get().meId;
      const seen = mine || get().msgOpen;
      set((s) => ({
        messages: [...s.messages.filter((x) => x.id !== msg.id), msg].slice(-300),
        unread: seen ? s.unread : s.unread + 1,
        incoming: seen ? s.incoming : [...s.incoming.filter((x) => x.id !== msg.id), msg],
      }));
      if (!mine && seen) ackMessages([msg]);
      if (!mine) {
        beep("message");
        vibrate([80, 60, 80]);
        const from = get().devices[msg.from]?.displayName ?? "Producer";
        notify(`${from}`, msg.text);
        if (id.prefs().tts) speak(`${from} says ${msg.text}`);
      }
      return;
    }
    case "message.acked":
      set((s) => ({
        messages: s.messages.map((x) => (x.id === m.payload.messageId ? { ...x, ackedBy: [...new Set([...(x.ackedBy ?? []), m.payload.deviceId])] } : x)),
      }));
      return;
    case "signal": {
      const from = get().devices[m.payload.from]?.displayName ?? "Someone";
      beep("signal");
      vibrate([200, 100, 200, 100, 200]);
      set({ signalFlash: Date.now() });
      toast(`${from} is calling you`, "signal", 5000);
      notify("PartyLine", `${from} is calling you`);
      return;
    }
    case "token.refreshed":
      livekitToken = m.payload.livekitToken;
      return;
    case "remote.control":
      applyRemoteControl(m.payload);
      return;
    case "remote.mix":
      if (remoteToken) set({ ...m.payload });
      return;
    case "remote.link":
      set({ remoteLink: m.payload.token, remotes: m.payload.count });
      return;
    case "remote.attached": {
      const before = get().remotes;
      set({ remotes: m.payload.count });
      pushMix();
      if (m.payload.count > before) toast("A remote control connected", "info", 3000);
      return;
    }
    case "admin.notice":
      toast(m.payload.text, m.payload.kind, 6000);
      notify("PartyLine", m.payload.text);
      beep("message");
      return;
    case "kicked":
      toast("You were removed by the producer.", "error", 10000);
      return;
    case "server.shutdown":
      toast("The host is restarting. Reconnecting…", "info", 5000);
      return;
    case "error":
      toast(m.payload.message, "error");
      return;
    default:
      return;
  }
}

async function ensureRtc() {
  if (engine || rtcConnecting || !livekitToken || get().phase !== "live" || remoteToken) return;
  rtcConnecting = true;
  const p = id.prefs();
  const e = new LiveKitEngine(
    {
      state: (rtc) => {
        if (engine !== e) return;
        set({ rtc });
        sendStatus(true);
      },
      localSpeaking: (speaking) => {
        localSpeaking = speaking;
        sendStatus(true);
      },
      activeSpeakers: (ids) => set({ activeSpeakers: ids }),
      tracksChanged: () => applyPlayback(),
      playbackBlocked: (b) => set({ playbackBlocked: b }),
      micError: (msg) => {
        if (engine !== e) return;
        set({ micError: msg });
        if (msg) toast(`Microphone: ${msg}`, "error", 8000);
      },
      noiseState: (noise, detail) => {
        if (detail && detail !== get().noiseDetail) toast(detail, "info", 6000);
        set({ noise, noiseDetail: detail ?? null });
      },
    },
    p.inputDeviceId,
    p.outputDeviceId,
    p.noiseFilter,
  );
  if (isTauri()) e.setIsolationStrength(p.isolationStrength);
  engine = e;
  reroute();
  void e.setMicLive(selectMe(get())?.live.micLive ?? false);
  try {
    await e.connect(livekitUrl, livekitToken);
    if (e !== engine) return;
    reroute();
    requestWakeLock();
    setHeadsetControl(id.prefs().headsetButton, toggleMicFromHeadset);
    refreshHeadsetCard(true);
  } catch (err: any) {
    if (e !== engine) return;
    toast(`Audio connection failed: ${err?.message ?? err}`, "error", 6000);
    // a half-connected room must not keep our identity and fight the next engine (RELIABILITY R3)
    await e.disconnect().catch(() => {});
    if (e !== engine) return;
    engine = null;
    setTimeout(ensureRtc, 3000);
  } finally {
    if (!engine || engine === e) rtcConnecting = false;
  }
}

/** Recompute publisher permissions and receiver playback (PROTOCOL §5.1). */
export function reroute() {
  const s = get();
  const me = selectMe(s);
  if (!me || !engine) return;
  engine.setAllowedListeners(allowedListeners(me, Object.values(s.devices), s.settings ?? undefined));
  applyPlayback();
}
function applyPlayback() {
  const s = get();
  const me = selectMe(s);
  if (!me || !engine) return;
  const mix = { speakerMuted: me.live.speakerMuted, localMute: s.localMute, localVolume: s.localVolume, solo: s.solo, groupVolume: s.groupVolume };
  for (const ident of engine.remoteIdentities()) {
    const p = playback(me, s.devices[ident], mix);
    engine.setPlayback(ident, p.enabled, p.volume);
  }
}

// ------------------------------------------------------------------ actions

// An older ack or roster echo must not undo a newer button press on the same field.
const pending = new Map<keyof StateSetPayload, StateSetPayload>();
let remoteMic = false;
/** when the control socket last dropped (0 = up); a short blip keeps the mic as it was */
let wsDownSince = 0;

/** Optimistic local update + state.set (PROTOCOL §6.3: do not wait for the ack). */
function stateSet(patch: StateSetPayload) {
  const s = get();
  const me = selectMe(s);
  if (!me) return;
  const { listenGroupIds, ...livePatch } = patch;
  const next: Device = { ...me, ...(listenGroupIds ? { listenGroupIds } : {}), live: { ...me.live, ...livePatch } };
  set({ devices: { ...s.devices, [me.id]: next } });
  reroute();
  const keys = Object.keys(patch) as (keyof StateSetPayload)[];
  for (const k of keys) pending.set(k, patch);
  const clear = () => {
    for (const k of keys) if (pending.get(k) === patch) pending.delete(k);
  };
  const ws = control;
  ws?.send("state.set", patch, true).then(clear, (e) => {
    if (control !== ws) return;
    if (e.code === "timeout" || (e.code === "offline" && !remoteToken)) {
      // Preserve the latest local state until welcome. Force a resync if an ack was lost.
      if (e.code === "timeout") ws.reconnect();
      if (selectMe(get())?.live.micLive && !remoteToken) toast("Control link down. Your mic is still on.", "error", 3000);
      return;
    }
    const rejectedRoute = pending.get("talkTargets") === patch;
    clear();
    if (rejectedRoute && !remoteToken) setMicLive(false);
    if (remoteToken && e.code === "offline") {
      const current = selectMe(get());
      if (current) set((s) => ({ devices: { ...s.devices, [current.id]: { ...current, live: { ...current.live, micLive: false } } } }));
    }
    toast(e.message, "error");
  });
}

export function setMicLive(live: boolean) {
  const me = selectMe(get());
  if (!me) return;
  if (live && me.adminMuted) {
    toast("The producer muted your mic", "muted");
    return;
  }
  if (me.live.micLive === live) return;
  remoteMic = false;
  engine?.setMicLive(live);
  stateSet({ micLive: live });
  vibrate(live ? 25 : 15);
}

/** Headset / lock-screen button: tap to talk, tap again to stop (whatever the talk mode). */
export function toggleMicFromHeadset() {
  const me = selectMe(get());
  if (!me) return;
  const live = !me.live.micLive;
  if (live && me.adminMuted) {
    beep("denied");
    return toast("The producer muted your mic", "muted");
  }
  if (live && me.isAdmin && !me.live.talkTargets.length) {
    beep("denied");
    return toast("Pick who to talk to first", "error");
  }
  setMicLive(live);
  beep(live ? "micOn" : "micOff");
}
export function setHeadsetButton(on: boolean) {
  id.savePrefs({ headsetButton: on });
  setHeadsetControl(on, toggleMicFromHeadset);
  if (on) refreshHeadsetCard(true);
}

// keep the lock-screen card in step with the mic and group
let headsetCard = "";
function refreshHeadsetCard(force = false) {
  const s = get();
  const me = selectMe(s);
  if (!me) return;
  const group = s.groups.find((g) => g.id === me.groupId)?.name ?? "";
  const key = `${me.live.micLive}|${group}|${s.server?.name}`;
  if (!force && key === headsetCard) return;
  headsetCard = key;
  updateHeadsetState(me.live.micLive, group, s.server?.name ?? "");
}
useStore.subscribe(() => refreshHeadsetCard());

export function setTalkTargets(targets: TargetRef[], micLive?: boolean) {
  const me = selectMe(get());
  if (!me) return;
  const patch: StateSetPayload = { talkTargets: targets };
  if (micLive !== undefined && !(micLive && me.adminMuted)) {
    patch.micLive = micLive;
    remoteMic = false;
    if (!micLive) engine?.setMicLive(false);
  }
  // Update publisher permissions before opening the mic to a different audience.
  stateSet(patch);
  if (patch.micLive) engine?.setMicLive(true);
}

export function setSpeakerMuted(muted: boolean) {
  stateSet({ speakerMuted: muted });
}
export function setTalkMode(mode: TalkMode) {
  id.saveTalkMode(mode);
  const me = selectMe(get());
  if (me?.live.micLive) setMicLive(false);
  stateSet({ talkMode: mode });
}
export function setListenGroups(groupIds: string[]) {
  stateSet({ listenGroupIds: groupIds });
}

/** "Reply to producer" (§6.4): hold → talk only to the first online admin; release → restore. */
export function replyToProducer(held: boolean) {
  const s = get();
  const me = selectMe(s);
  if (!me) return;
  if (held) {
    const t = producerTarget(me, Object.values(s.devices));
    if (!t) return toast("No producer online", "error");
    savedTargets = me.live.talkTargets;
    set({ replyHeld: true });
    setTalkTargets([t], true);
  } else if (s.replyHeld) {
    set({ replyHeld: false });
    setTalkTargets(savedTargets ?? [`g:${me.groupId}` as TargetRef], false);
    savedTargets = null;
  }
}

export function defaultTargets(me: Device, groups: Group[]): TargetRef[] {
  const ok = talkableGroups(me, groups.map((g) => g.id));
  return ok.includes(me.groupId) ? [`g:${me.groupId}`] : ok.slice(0, 1).map((g) => `g:${g}` as TargetRef);
}

export const send = <T extends Parameters<Control["send"]>[0]>(type: T, payload: Parameters<Control["send"]>[1] & {}, wantAck = true) =>
  (control?.send(type, payload as any, wantAck) ?? Promise.reject(new Error("Not connected"))).catch((e) => {
    toast(e.message, "error");
    throw e;
  });

export function setLocalMute(deviceId: string, muted: boolean) {
  set((s) => ({ localMute: { ...s.localMute, [deviceId]: muted } }));
  mixChanged();
}
export function setLocalVolume(deviceId: string, v: number) {
  set((s) => ({ localVolume: { ...s.localVolume, [deviceId]: v } }));
  mixChanged();
}
export function setGroupVolume(groupId: string, v: number) {
  set((s) => ({ groupVolume: { ...s.groupVolume, [groupId]: v } }));
  mixChanged();
}
export function toggleSolo(deviceId: string) {
  set((s) => ({ solo: s.solo.includes(deviceId) ? s.solo.filter((x) => x !== deviceId) : [...s.solo, deviceId] }));
  mixChanged();
}

// ------------------------------------------------------------------ remote control (§3.6)

function currentMix(): RemoteMix {
  const { solo, localMute, localVolume, groupVolume } = get();
  return { solo, localMute, localVolume, groupVolume };
}
/** The listening mix lives on the host (it plays the audio); a remote edits it there. */
function mixChanged() {
  if (remoteToken) {
    control?.send("remote.control", { mix: currentMix() });
    return;
  }
  applyPlayback();
  pushMix();
}
let mixTimer = 0;
function pushMix() {
  if (remoteToken || !get().remotes) return;
  clearTimeout(mixTimer);
  mixTimer = window.setTimeout(() => control?.send("remote.mix", currentMix()), 80);
}

/** Host side: a remote control asked this device to change what it says and hears. */
function applyRemoteControl(c: RemoteControlPayload) {
  if (remoteToken) return;
  const me = selectMe(get());
  if (!me) return;
  if (c.mix) {
    set({ ...c.mix });
    applyPlayback();
    pushMix();
  }
  if (c.talkMode && c.talkMode !== me.live.talkMode) setTalkMode(c.talkMode);
  if (c.listenGroupIds) setListenGroups(c.listenGroupIds);
  if (c.speakerMuted !== undefined && c.speakerMuted !== me.live.speakerMuted) setSpeakerMuted(c.speakerMuted);
  if (c.talkTargets) setTalkTargets(c.talkTargets, c.micLive);
  else if (c.micLive !== undefined) setMicLive(c.micLive);
  if (c.micLive !== undefined) remoteMic = c.micLive;
}

/** Host side: fetch (or replace) this device's remote-control link. */
export function requestRemoteLink(rotate = false) {
  return send("admin.remote.link", rotate ? { rotate: true } : {});
}
export function markRead() {
  set({ unread: 0 });
}

/** Read receipts (ARCHITECTURE §7): sent once a message has actually been shown and dismissed/opened. */
function ackMessages(msgs: Message[]) {
  const me = get().meId;
  for (const m of msgs) if (m.from !== me && !m.ackedBy?.includes(me ?? "")) send("message.ack", { messageId: m.id }, false).catch(() => {});
}

/** Who a reply goes to, within what this device may message (PROTOCOL §3 message.send). */
export function replyTarget(m: Message): TargetRef {
  const s = get();
  const me = selectMe(s);
  const from = s.devices[m.from];
  if (me?.isAdmin || from?.isAdmin) return `d:${m.from}` as TargetRef;
  if (m.to.startsWith("g:")) return m.to as TargetRef;
  if (m.to === "all" && s.settings?.crewCanBroadcast) return "all";
  return (me && producerTarget(me, Object.values(s.devices))) ?? (`g:${me?.groupId}` as TargetRef);
}

/** Open the in-place messages panel; everything shown counts as read. */
export function openMessages(replyTo: TargetRef | null = null) {
  ackMessages(get().messages);
  set({ msgOpen: true, replyTo, unread: 0, incoming: [] });
}
export function closeMessages() {
  set({ msgOpen: false, replyTo: null });
}
/** Close the pop-up for the front message (or all of them). */
export function dismissIncoming(all = false) {
  const q = get().incoming;
  const gone = all ? q : q.slice(0, 1);
  ackMessages(gone);
  set((s) => ({ incoming: s.incoming.slice(gone.length), unread: Math.max(0, s.unread - gone.length) }));
}
export async function startAudio() {
  await engine?.startAudio();
}
/** Voice isolation button. Remembered per device; applies to the live mic immediately. */
export function setNoiseFilter(on: boolean) {
  id.savePrefs({ noiseFilter: on });
  set({ noise: on ? "loading" : "off", noiseDetail: null });
  void engine?.setNoiseFilter(on);
}
export function setIsolationStrength(strength: id.Prefs["isolationStrength"]) {
  id.savePrefs({ isolationStrength: strength });
  engine?.setIsolationStrength(strength);
}
export async function switchDevice(kind: "audioinput" | "audiooutput", deviceId: string) {
  id.savePrefs(kind === "audioinput" ? { inputDeviceId: deviceId } : { outputDeviceId: deviceId });
  if (kind === "audioinput") await engine?.setInputDevice(deviceId);
  else await engine?.setOutputDevice(deviceId);
  detectHeadset();
}
export async function inboundPackets() {
  return (await engine?.inboundPackets()) ?? {};
}

// ------------------------------------------------------------------ status reporting (§6.8)

let localSpeaking = false;
let battery: { level: number; charging: boolean } | null = null;
let headset: boolean | null = null;
let lastStatus = 0;
let statusTimer = 0;
let lastSent = "";

function sendStatus(immediate = false) {
  const payload = {
    rtcConnected: get().rtc === "connected",
    speaking: localSpeaking && !!selectMe(get())?.live.micLive,
    ...(battery ? { battery: Math.round(battery.level * 100), charging: battery.charging } : {}),
    ...(headset !== null ? { headset } : {}),
    ...(engine?.rttMs() != null ? { rttMs: engine!.rttMs()! } : {}),
  };
  const key = JSON.stringify(payload);
  if (key === lastSent) {
    clearTimeout(statusTimer);
    return;
  }
  const wait = immediate ? 0 : Math.max(0, 2000 - (Date.now() - lastStatus));
  clearTimeout(statusTimer);
  statusTimer = window.setTimeout(() => {
    if (!control?.isOpen) return;
    lastStatus = Date.now();
    lastSent = key;
    control.send("status", payload);
  }, wait);
}

let watching = false;
function watchEnvironment() {
  if (watching) return;
  watching = true;
  (navigator as any).getBattery?.().then((b: any) => {
    const upd = () => {
      battery = { level: b.level, charging: b.charging };
      sendStatus();
    };
    upd();
    b.addEventListener("levelchange", upd);
    b.addEventListener("chargingchange", upd);
  });
  navigator.mediaDevices?.addEventListener?.("devicechange", detectHeadset);
  detectHeadset();
  setInterval(() => sendStatus(), 10_000); // rtt refresh
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      control?.kick();
      requestWakeLock();
    }
  });
  window.addEventListener("online", () => control?.kick());
}

/** Best-effort headset detection from the output device label (ARCHITECTURE §4.4). */
async function detectHeadset() {
  try {
    const devs = await navigator.mediaDevices.enumerateDevices();
    const outId = id.prefs().outputDeviceId ?? "default";
    const out = devs.find((d) => d.kind === "audiooutput" && d.deviceId === outId) ?? devs.find((d) => d.kind === "audiooutput");
    const label = (out?.label ?? "").toLowerCase();
    if (!label) return;
    headset = /head|ear|airpod|buds|bluetooth|usb|jabra|plantronics|poly|sennheiser|bose|sony wh|beats/.test(label) && !/speaker/.test(label);
    sendStatus();
  } catch {}
}

async function requestWakeLock() {
  try {
    if (document.visibilityState !== "visible" || wakeLock) return;
    wakeLock = await (navigator as any).wakeLock?.request("screen");
    wakeLock?.addEventListener?.("release", () => (wakeLock = null));
  } catch {
    wakeLock = null;
  }
}

// ------------------------------------------------------------------ Tauri

export function isTauri() {
  return typeof (window as any).__TAURI_INTERNALS__ !== "undefined";
}
export async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  return (window as any).__TAURI_INTERNALS__.invoke(cmd, args);
}

// debugging handle for acceptance tests (getStats inbound packets)
(window as any).partyline = { get: () => get(), inboundPackets, reroute, send: (t: any, p: any) => control?.send(t, p, true), setMicLive, setNoiseFilter, setTalkTargets };
