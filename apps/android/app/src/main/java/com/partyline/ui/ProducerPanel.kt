package com.partyline.ui

import android.view.HapticFeedbackConstants
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.waitForUpOrCancellation
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.VolumeOff
import androidx.compose.material.icons.filled.Campaign
import androidx.compose.material.icons.filled.Headphones
import androidx.compose.material.icons.filled.Mic
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.partyline.call.IntercomSession
import com.partyline.call.Phase
import com.partyline.call.SessionState
import com.partyline.model.Device
import com.partyline.model.Group
import com.partyline.model.TalkMode
import com.partyline.model.Targets
import com.partyline.ui.theme.PlColors

/**
 * Producer (admin) controls on the phone, matching the desktop console and the iOS app:
 * Talk to all, a Talk and Listen button per group, and a Talk button per person.
 */
@Composable
fun ProducerPanel(state: SessionState, session: IntercomSession, modifier: Modifier = Modifier) {
    val groups = state.groups.sortedBy { it.sortOrder }
    val order = groups.withIndex().associate { (i, g) -> g.id to i }
    val people = state.roster.values
        .filter { it.id != state.myId }
        .sortedWith(compareBy<Device>({ !it.live.online }, { order[it.groupId] ?: Int.MAX_VALUE }, { it.displayName.lowercase() }))
    Column(modifier.fillMaxWidth().verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        DirectTalkButton(state, session, groups.map { Targets.group(it.id) }, "Talk to all", Icons.Default.Campaign, large = true)
        SectionTitle("Groups")
        for (g in groups) GroupRow(state, session, g)
        SectionTitle("People")
        if (people.isEmpty()) Text("Nobody else has joined yet", color = PlColors.Muted, fontSize = 14.sp)
        for (d in people) PersonRow(state, session, d)
    }
}

@Composable
private fun SectionTitle(t: String) {
    Text(t.uppercase(), color = PlColors.Muted, fontSize = 12.sp, fontWeight = FontWeight.Bold, modifier = Modifier.padding(top = 6.dp))
}

@Composable
private fun GroupRow(state: SessionState, session: IntercomSession, g: Group) {
    val online = state.roster.values.count { it.groupId == g.id && it.live.online }
    val listening = state.me?.listenGroupIds?.contains(g.id) == true
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        Box(Modifier.size(10.dp).clip(CircleShape).background(parseHex(g.color) ?: PlColors.Muted))
        Column(Modifier.weight(1f)) {
            Text(g.name, color = Color.White, fontWeight = FontWeight.SemiBold, maxLines = 1)
            Text("$online online", color = PlColors.Muted, fontSize = 12.sp)
        }
        Row(
            Modifier.heightIn(min = 44.dp).widthIn(min = 88.dp).clip(RoundedCornerShape(10.dp))
                .background(if (listening) PlColors.Ok.copy(alpha = 0.75f) else PlColors.Surface)
                .clickable { session.toggleListen(g.id) }
                .semantics { role = Role.Switch; contentDescription = "Listen to ${g.name}"; stateDescription = if (listening) "On" else "Off" }
                .padding(horizontal = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.Center,
        ) {
            Icon(if (listening) Icons.Default.Headphones else Icons.AutoMirrored.Filled.VolumeOff, null, tint = if (listening) Color.White else PlColors.Muted, modifier = Modifier.size(18.dp))
            Spacer(Modifier.width(6.dp))
            Text(if (listening) "Listen" else "Off", color = if (listening) Color.White else PlColors.Muted, fontWeight = FontWeight.SemiBold)
        }
        DirectTalkButton(state, session, listOf(Targets.group(g.id)), "Talk", Icons.Default.Mic, description = "Talk to ${g.name}")
    }
}

@Composable
private fun PersonRow(state: SessionState, session: IntercomSession, d: Device) {
    val speaking = d.live.micLive && d.live.speaking
    val group = state.groups.firstOrNull { it.id == d.groupId }
    val color = group?.color?.let(::parseHex) ?: PlColors.Muted
    Row(
        Modifier.alpha(if (d.live.online) 1f else 0.5f),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Box(
            Modifier.size(38.dp).clip(CircleShape).background(color.copy(alpha = 0.25f))
                .border(2.5.dp, if (speaking) PlColors.Ok else if (d.live.micLive) PlColors.Warn else Color.Transparent, CircleShape),
            contentAlignment = Alignment.Center,
        ) {
            Text(initials(d.displayName), color = color, fontSize = 13.sp, fontWeight = FontWeight.Bold)
        }
        Column(Modifier.weight(1f)) {
            Text(d.displayName, color = Color.White, fontWeight = FontWeight.SemiBold, maxLines = 1)
            Text(
                (group?.name ?: d.groupId) + if (!d.live.online) " · offline" else if (speaking) " · talking" else "",
                color = if (speaking) PlColors.Ok else PlColors.Muted, fontSize = 12.sp, maxLines = 1,
            )
        }
        DirectTalkButton(
            state, session, listOf(Targets.device(d.id)), "Talk", Icons.Default.Mic,
            enabled = d.live.online, description = "Talk to ${d.displayName} only",
        )
    }
}

/** Talk button bound to fixed targets: hold in hold-to-talk mode, tap in tap mode. */
@Composable
private fun DirectTalkButton(
    state: SessionState,
    session: IntercomSession,
    targets: List<String>,
    title: String,
    icon: ImageVector,
    large: Boolean = false,
    enabled: Boolean = true,
    description: String = title,
) {
    val view = LocalView.current
    val on = state.isTalkingTo(targets)
    val locked = !enabled || targets.isEmpty() || state.adminMuted || state.held || state.phase == Phase.ENDED
    val ptt by rememberUpdatedState(state.talkMode == TalkMode.PTT)
    val t by rememberUpdatedState(targets)
    Row(
        (if (large) Modifier.fillMaxWidth().heightIn(min = 56.dp) else Modifier.heightIn(min = 44.dp).widthIn(min = 88.dp))
            .clip(RoundedCornerShape(10.dp))
            .background(if (on) PlColors.Live else PlColors.Surface)
            .alpha(if (locked) 0.45f else 1f)
            .semantics { role = Role.Button; contentDescription = description; stateDescription = if (on) "Live" else "" }
            .pointerInput(locked) {
                if (locked) return@pointerInput
                awaitEachGesture {
                    awaitFirstDown(requireUnconsumed = false)
                    if (ptt) {
                        view.performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY)
                        session.directTalk(t, true)
                        try {
                            waitForUpOrCancellation()
                        } finally {
                            session.directTalk(t, false)
                            view.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_RELEASE)
                        }
                    } else if (waitForUpOrCancellation() != null) {
                        view.performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY)
                        session.directTalk(t, true)
                    }
                }
            }
            .padding(horizontal = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.Center,
    ) {
        Icon(icon, null, tint = Color.White, modifier = Modifier.size(if (large) 22.dp else 18.dp))
        Spacer(Modifier.width(6.dp))
        Text(
            if (on && large) "Live to all" else title,
            color = Color.White, fontWeight = FontWeight.Bold, fontSize = if (large) 18.sp else 15.sp,
        )
    }
}

private fun initials(name: String): String =
    name.split(" ").filter { it.isNotBlank() }.take(2).joinToString("") { it.take(1) }.uppercase()
