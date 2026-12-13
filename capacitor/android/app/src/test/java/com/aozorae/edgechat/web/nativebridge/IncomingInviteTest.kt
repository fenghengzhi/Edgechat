package com.aozorae.edgechat.web.nativebridge

import java.util.UUID
import okio.Buffer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class IncomingInviteTest {
    private val invite = IncomingInvite("da237c27-5704-43de-8682-942b84333c1d", 19, "Alex", "audio", 50_000L)
    private val login = InboxSession("https://chat.example.com:8443/", 7, "test-session", emptySet())

    @Test
    fun onlyWellFormedUnexpiredAudioAndVideoInvitesCanRing() {
        for (media in listOf("audio", "video")) {
            val call = invite.copy(media = media)
            assertTrue(call.active(49_999L))
            assertFalse(call.active(50_000L))
            assertFalse(call.active(50_001L))
        }
        for (bad in listOf(
            invite.copy(room = 0), invite.copy(room = -1), invite.copy(title = "  "),
            invite.copy(media = "file"), invite.copy(id = "-".repeat(36)),
            invite.copy(id = invite.id.replace('-', '0')), invite.copy(id = "g" + invite.id.drop(1)),
            invite.copy(id = invite.id + "\""), invite.copy(id = invite.id.dropLast(1)),
        )) {
            assertFalse(bad.active(49_999L))
            assertThrows(IllegalArgumentException::class.java) { login.rejectRequest(bad) }
        }
    }

    @Test
    fun declineTargetsTheCorrectRoomAndKeepsNamesAndCredentialsOutOfItsBody() {
        fun clientId(media: String): String {
            val request = login.rejectRequest(invite.copy(media = media, expiresAt = System.currentTimeMillis() + 35_000L))
            assertEquals("POST", request.method)
            assertEquals("https://chat.example.com:8443/api/calls/19/action", request.url.toString())
            assertEquals("Bearer test-session", request.header("Authorization"))
            val body = requireNotNull(request.body)
            assertEquals("json", body.contentType()?.subtype)
            val json = Buffer().apply { body.writeTo(this) }.readUtf8()
            assertTrue(json.contains("\"type\":\"reject\""))
            assertTrue(json.contains("\"callId\":\"${invite.id}\""))
            assertFalse(json.contains(login.token))
            assertFalse(json.contains(invite.title))
            val id = json.substringAfter("\"clientId\":\"").substringBefore('"')
            assertEquals(id, UUID.fromString(id).toString())
            assertNotEquals(invite.id, id)
            return id
        }
        assertNotEquals(clientId("audio"), clientId("video"))
    }
}
