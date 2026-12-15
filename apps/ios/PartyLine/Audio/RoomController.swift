import Foundation
import LiveKit
import os

/// LiveKit room: one muted-by-default mic track that is always published, publisher-side
/// subscription permissions and receiver-side playback per RoutingEngine (PROTOCOL §5).
@MainActor
final class RoomController: NSObject, ObservableObject {
    enum Connection: Equatable { case disconnected, connecting, connected, reconnecting }

    @Published private(set) var connection: Connection = .disconnected
    /// Device ids LiveKit reports as speaking (voice activity), me included.
    @Published private(set) var speakingIds: Set<String> = []

    /// Participants or tracks changed: routing must be re-applied.
    var onRosterChange: (() -> Void)?
    /// rtcConnected / speaking changed: status must be reported now.
    var onStatusChange: (() -> Void)?

    private(set) var rttMs: Double?
    private let log = Logger(subsystem: "com.partyline.app", category: "room")
    private lazy var room = Room(delegate: self)
    private var micTrack: LocalAudioTrack?
    private var myId: String?
    private var lastRouting: RoutingEngine.Result?
    private var lastAllowedSids: Set<String>?
    private var permissionsTask: Task<Void, Never>?
    private var desiredSids = Set<String>()
    private var micRetry: Task<Void, Never>?

    private var micDesired = false
    /// WebRTC's own noise suppression on the mic track ("basic" voice isolation). Off while
    /// DeepFilterNet runs: stacking both smears speech.
    private(set) var noiseSuppression = true
    private var micReconciling = false

    var isConnected: Bool { connection == .connected && micTrack != nil }
    var localSpeaking: Bool { myId.map { speakingIds.contains($0) } ?? false }

    func connect(url: String, token: String, myId: String) async throws {
        self.myId = myId
        if connection == .connected || connection == .connecting || connection == .reconnecting { return }
        connection = .connecting
        // LAN only: a healthy handshake takes well under a second. Fail fast and let the
        // coordinator retry instead of waiting out the SDK's default timeouts.
        let connectOptions = ConnectOptions(autoSubscribe: true, reconnectAttempts: 30, socketConnectTimeoutInterval: 5,
                                            primaryTransportConnectTimeout: 5, publisherTransportConnectTimeout: 5,
                                            enableMicrophone: false)
        let roomOptions = RoomOptions(adaptiveStream: false, dynacast: false, stopLocalTrackOnUnpublish: true)
        do {
            try await room.connect(url: url, token: token, connectOptions: connectOptions, roomOptions: roomOptions)
        } catch {
            connection = .disconnected
            throw error
        }
        connection = .connected
        lastAllowedSids = nil
        await restoreMic()
    }

    func disconnect() async {
        resetPublication()
        lastRouting = nil
        await room.disconnect()
        connection = .disconnected
        speakingIds = []
    }

    private func resetPublication() {
        permissionsTask?.cancel()
        permissionsTask = nil
        micRetry?.cancel()
        micRetry = nil
        micTrack = nil
        lastAllowedSids = nil
    }

    /// Retain incoming audio when publication fails. A connected room alone cannot send speech.
    private func restoreMic() async {
        guard connection == .connected, micTrack == nil else { return }
        do {
            try await publishMic()
            reapply()
            onStatusChange?()
        } catch {
            log.error("Mic publication failed, retrying: \(error.localizedDescription)")
            guard connection == .connected, !Task.isCancelled else { return }
            micRetry = Task { [weak self] in
                try? await Task.sleep(nanoseconds: 2_000_000_000)
                guard !Task.isCancelled else { return }
                await self?.restoreMic()
            }
        }
    }

    /// Publish once, muted, with nobody permitted until routing runs (ARCHITECTURE §4.3).
    private func publishMic() async throws {
        let lp = room.localParticipant
        if let existing = lp.audioTracks.first(where: { $0.name == "mic" })?.track as? LocalAudioTrack {
            micTrack = existing
            return
        }
        lastAllowedSids = nil
        try await lp.setTrackSubscriptionPermissions(allParticipantsAllowed: false, trackPermissions: [])
        let track = await LocalAudioTrack.createTrack(
            name: "mic",
            options: AudioCaptureOptions(echoCancellation: true, autoGainControl: true, noiseSuppression: noiseSuppression,
                                         highpassFilter: true),
            reportStatistics: true)
        track.add(delegate: self)
        let options = AudioPublishOptions(name: "mic", encoding: AudioEncoding(maxBitrate: 48_000), dtx: true, red: true)
        _ = try await lp.publish(audioTrack: track, options: options)
        // Keep the publisher closed until the latest listener permissions are in force.
        try await track.mute()
        guard connection == .connected, !Task.isCancelled else { return }
        micTrack = track
    }

    /// Capture options are fixed per track, so a change re-publishes the mic (a ~100 ms gap).
    func setNoiseSuppression(_ on: Bool) {
        guard on != noiseSuppression else { return }
        noiseSuppression = on
        guard connection == .connected, micTrack != nil else { return }
        Task {
            resetPublication()
            if let pub = room.localParticipant.audioTracks.first(where: { $0.name == "mic" }) as? LocalTrackPublication {
                try? await room.localParticipant.unpublish(publication: pub)
            }
            await restoreMic()
        }
    }

    /// PTT: called on button down/up at the same time as `state.set` (PROTOCOL §6.3).
    func setMicLive(_ live: Bool) {
        micDesired = live
        reconcileMic()
    }

    private func reconcileMic() {
        guard !micReconciling, let track = micTrack, track.isMuted == micDesired else { return }
        if micDesired && lastAllowedSids != desiredSids { return }
        micReconciling = true
        Task {
            while let t = micTrack, t === track, t.isMuted == micDesired {
                if micDesired && lastAllowedSids != desiredSids { break }
                do {
                    if micDesired { try await t.unmute() } else { try await t.mute() }
                } catch {
                    log.error("mic \(self.micDesired ? "unmute" : "mute") failed: \(error.localizedDescription)")
                    try? await Task.sleep(nanoseconds: 250_000_000)
                }
            }
            micReconciling = false
            if micTrack !== track { reconcileMic() }
        }
    }

    func apply(_ routing: RoutingEngine.Result) {
        lastRouting = routing
        guard connection == .connected else { return }
        let remotes = room.remoteParticipants.values

        var allowedSids = Set<String>()
        for p in remotes {
            if let id = p.identity?.stringValue, routing.allowedSubscribers.contains(id), let sid = p.sid?.stringValue {
                allowedSids.insert(sid)
            }
        }
        desiredSids = allowedSids
        updatePermissions()

        for p in remotes {
            guard let id = p.identity?.stringValue else { continue }
            let play = routing.playback[id] ?? RoutingEngine.Playback(enabled: false, volume: 1)
            for pub in p.audioTracks {
                guard let rpub = pub as? RemoteTrackPublication else { continue }
                if let track = rpub.track as? RemoteAudioTrack { track.volume = play.enabled ? play.volume : 0 }
                // Keep subscription settings alone. A delayed disable can race a quick unmute
                // and leave the SFU sending no audio even after local volume is restored.
            }
        }
    }

    /// Serialize SDK calls. An old route must never win a race with a newer press or release.
    private func updatePermissions() {
        guard isConnected, permissionsTask == nil else { return }
        guard desiredSids != lastAllowedSids else { reconcileMic(); return }
        permissionsTask = Task {
            while !Task.isCancelled, isConnected, lastAllowedSids != desiredSids {
                let next = desiredSids
                let permissions = next.map { ParticipantTrackPermission(participantSid: $0, allTracksAllowed: true) }
                do {
                    try await room.localParticipant.setTrackSubscriptionPermissions(allParticipantsAllowed: false, trackPermissions: permissions)
                    guard !Task.isCancelled else { return }
                    lastAllowedSids = next
                } catch {
                    log.error("Permissions failed: \(error.localizedDescription)")
                    try? await Task.sleep(nanoseconds: 500_000_000)
                }
            }
            guard !Task.isCancelled else { return }
            permissionsTask = nil
            reconcileMic()
        }
    }

    private func reapply() {
        if let lastRouting { apply(lastRouting) }
        onRosterChange?()
    }

    private func setConnection(_ c: Connection) {
        guard c != connection else { return }
        connection = c
        onStatusChange?()
    }
}

extension RoomController: RoomDelegate {
    nonisolated func room(_ room: Room, didUpdateConnectionState connectionState: ConnectionState, from oldConnectionState: ConnectionState) {
        Task { @MainActor in
            switch connectionState {
            case .connected: self.setConnection(.connected)
            case .reconnecting: self.setConnection(.reconnecting)
            case .connecting: self.setConnection(.connecting)
            case .disconnected: self.resetPublication(); self.setConnection(.disconnected)
            default: break
            }
        }
    }

    nonisolated func room(_ room: Room, didCompleteReconnectWithMode reconnectMode: ReconnectMode) {
        Task { @MainActor in
            // A full reconnect re-publishes only unmuted tracks; the mic must always be published.
            self.resetPublication()
            self.setConnection(.connected)
            await self.restoreMic()
        }
    }

    nonisolated func room(_ room: Room, participantDidConnect participant: RemoteParticipant) {
        Task { @MainActor in self.lastAllowedSids = nil; self.reapply() }
    }

    nonisolated func room(_ room: Room, participantDidDisconnect participant: RemoteParticipant) {
        Task { @MainActor in self.reapply() }
    }

    nonisolated func room(_ room: Room, participant: RemoteParticipant, didSubscribeTrack publication: RemoteTrackPublication) {
        Task { @MainActor in self.reapply() }
    }

    nonisolated func room(_ room: Room, participant: RemoteParticipant, didPublishTrack publication: RemoteTrackPublication) {
        Task { @MainActor in self.reapply() }
    }

    nonisolated func room(_ room: Room, didUpdateSpeakingParticipants participants: [Participant]) {
        let ids = Set(participants.compactMap { $0.identity?.stringValue })
        Task { @MainActor in
            let wasSpeaking = self.localSpeaking
            self.speakingIds = ids
            if wasSpeaking != self.localSpeaking { self.onStatusChange?() }
        }
    }
}

extension RoomController: TrackDelegate {
    nonisolated func track(_ track: Track, didUpdateStatistics statistics: TrackStatistics, simulcastStatistics: [VideoCodec: TrackStatistics]) {
        let rtt = statistics.iceCandidatePair.compactMap(\.currentRoundTripTime).first
        Task { @MainActor in self.rttMs = rtt.map { ($0 * 1000).rounded() } }
    }
}
