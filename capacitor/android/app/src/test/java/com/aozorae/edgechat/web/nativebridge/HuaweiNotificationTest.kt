package com.aozorae.edgechat.web.nativebridge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class HuaweiNotificationTest {
    private val binding = HuaweiSubscription(token = "test-device-token")
    private val login = InboxSession("https://chat.example", 5, "test-session", setOf("dm:15"), huawei = binding)
    private val message = mapOf("type" to "message", "instance" to binding.instance, "recipientId" to "5",
        "roomId" to "18", "messageId" to "23")

    @Test
    fun onlyTheActiveRecipientAndSubscriptionCanOpenAnUnmutedConversation() {
        assertEquals(18, HuaweiNotification.room(login, message))
        assertNull(HuaweiNotification.room(login.copy(huawei = null), message))
        assertNull(HuaweiNotification.room(login.copy(huawei = binding.copy(token = "")), message))
        for ((field, value) in mapOf("roomId" to "15", "recipientId" to "4", "instance" to "old",
            "messageId" to "0", "type" to "group")) {
            assertNull(HuaweiNotification.room(login, message + (field to value)))
        }
        assertFalse(binding.preview)
        assertFalse(binding.toString().contains(binding.token))
    }

    @Test
    fun groupPreviewsNeedTheirOwnConsent() {
        assertFalse(binding.groupPreview)
        val dmOnly = login.copy(huawei = binding.copy(preview = true))
        val groupOnly = login.copy(huawei = binding.copy(groupPreview = true))
        assertTrue(dmOnly.canPreview("dm"))
        assertFalse(groupOnly.canPreview("dm"))
        for (kind in listOf("public", "private")) {
            assertFalse(dmOnly.canPreview(kind))
            assertTrue(groupOnly.canPreview(kind))
            assertTrue(login.copy(huawei = null).canPreview(kind))
        }
    }

    @Test
    fun mutedGroupsKeepMentionsAndRepliesUnlessSilencedAndNeverOverrideDirectMessageSettings() {
        assertEquals(emptyMap<String, String>(), login.groupModes())
        val filtered = login.copy(
            mutedRooms = setOf("dm:15", "public:18", "private:8", "invalid", "public:0"),
            silentRooms = setOf("private:8", "public:22", "dm:18"),
        )
        assertEquals(mapOf("public:18" to "mentions", "private:8" to "none", "public:22" to "none"),
            filtered.groupModes())
        val group = message + mapOf("roomKind" to "public", "attention" to "0")
        val mention = group + ("attention" to "1")
        assertEquals(18, HuaweiNotification.room(login, group))
        assertNull(HuaweiNotification.room(filtered, group))
        assertEquals(18, HuaweiNotification.room(filtered, mention))
        assertNull(HuaweiNotification.room(filtered, mention + ("roomId" to "22")))
        assertNull(HuaweiNotification.room(filtered, mention + mapOf("roomKind" to "private", "roomId" to "8")))
        assertEquals(18, HuaweiNotification.room(filtered, group + ("roomKind" to "private")))
        assertEquals(18, HuaweiNotification.room(filtered, message))
        assertNull(HuaweiNotification.room(filtered, message + mapOf("roomId" to "15", "attention" to "1")))
        assertNull(HuaweiNotification.room(login, group - "attention"))
        assertNull(HuaweiNotification.room(login, group + ("attention" to "yes")))
        assertNull(HuaweiNotification.room(login, group + ("roomKind" to "channel")))
    }

    @Test
    fun validVoiceAndVideoCallsExpireAndCannotBeReplacedWithAnotherMediaKind() {
        val call = message + mapOf("type" to "call", "callId" to "1f30e745-8a42-4b8c-b68e-971584c8b0cd",
            "expiresAt" to "123000", "media" to "audio")
        assertEquals(18, HuaweiNotification.room(login, call, 100000))
        assertEquals(18, HuaweiNotification.room(login, call + ("media" to "video"), 100000))
        assertNull(HuaweiNotification.room(login, call, 123000))
        assertNull(HuaweiNotification.room(login, call + ("media" to "file"), 100000))
        assertNull(HuaweiNotification.room(login, call - "callId", 100000))
        assertNull(HuaweiNotification.room(login, call + ("roomKind" to "public"), 100000))
    }
}
