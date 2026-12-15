// PROTOCOL.md §5.1 — the routing rule, identical on every client. Pure functions only.
import type { Device, Settings, TargetRef } from "@partyline/protocol";

/** Publisher side: identities allowed to receive my audio (LiveKit subscription permissions). */
export function allowedListeners(me: Device, roster: Iterable<Device>, settings?: Pick<Settings, "adminsHearEverything">): string[] {
  const targets = new Set<string>(me.live.talkTargets);
  const allowed: string[] = [];
  for (const d of roster) {
    if (d.id === me.id) continue;
    if (
      d.listenGroupIds.some((g) => targets.has(`g:${g}`)) ||
      targets.has(`d:${d.id}`) ||
      (d.isAdmin && targets.size > 0 && settings?.adminsHearEverything === true)
    ) {
      allowed.push(d.id);
    }
  }
  return allowed.sort();
}

/** Receiver side: does `speaker`'s routing say I should hear them (before local mutes)? */
export function routedToMe(me: Device, speaker: Device | undefined): boolean {
  if (!speaker || speaker.adminMuted) return false;
  const t = speaker.live.talkTargets;
  return t.includes(`d:${me.id}` as TargetRef) || me.listenGroupIds.some((g) => t.includes(`g:${g}` as TargetRef));
}

export interface LocalMix {
  speakerMuted: boolean;
  localMute: Record<string, boolean>;
  localVolume: Record<string, number>;
  /** when non-empty, only these device ids are played ("solo") */
  solo: string[];
  /** per-group listen volume (admin); applied to a speaker's loudest matching group */
  groupVolume: Record<string, number>;
}

/**
 * Final playback decision for one remote participant whose track LiveKit delivered to me.
 *
 * Who hears whom is decided on the publisher side: LiveKit only forwards a track to the
 * identities its publisher allowed. The receiver does not re-check the speaker's talkTargets,
 * because its copy of them arrives by a different path (control WS) and can be stale: a speaker
 * whose state.set was lost, or a listener whose socket is reconnecting, would otherwise get the
 * packets and play them at volume 0 (docs/RELIABILITY.md R1). The roster still picks the group
 * volume when it knows the route; local mutes, solo and volumes apply as before.
 */
export function playback(me: Device, speaker: Device | undefined, mix: LocalMix): { enabled: boolean; volume: number } {
  if (!speaker || speaker.adminMuted || mix.speakerMuted || mix.localMute[speaker.id]) return { enabled: false, volume: 0 };
  if (mix.solo.length > 0 && !mix.solo.includes(speaker.id)) return { enabled: false, volume: 0 };
  const targets = speaker.live.talkTargets;
  let gv = 0;
  for (const g of me.listenGroupIds) if (targets.includes(`g:${g}` as TargetRef)) gv = Math.max(gv, mix.groupVolume[g] ?? 1);
  // direct to me, or delivered without a route my roster knows about (stale): full volume
  if (targets.includes(`d:${me.id}` as TargetRef) || !routedToMe(me, speaker)) gv = Math.max(gv, 1);
  const volume = (mix.localVolume[speaker.id] ?? 1) * gv;
  return { enabled: volume > 0, volume: Math.min(1, volume) };
}

/** PROTOCOL §6.4: reply-to-producer target = first online admin other than me. */
export function producerTarget(me: Device, roster: Iterable<Device>): TargetRef | null {
  const admins = [...roster].filter((d) => d.isAdmin && d.id !== me.id);
  const online = admins.find((d) => d.live.online) ?? admins[0];
  return online ? `d:${online.id}` : null;
}

/** Groups a device may talk to (PROTOCOL §4). */
export function talkableGroups(me: Device, allGroupIds: string[]): string[] {
  return me.isAdmin ? allGroupIds : me.canTalkGroupIds.filter((g) => allGroupIds.includes(g));
}

/** Groups a device may listen to (PROTOCOL §4). */
export function listenableGroups(me: Device, allGroupIds: string[]): string[] {
  return me.isAdmin ? allGroupIds : [...new Set([me.groupId, ...me.canTalkGroupIds])].filter((g) => allGroupIds.includes(g));
}
