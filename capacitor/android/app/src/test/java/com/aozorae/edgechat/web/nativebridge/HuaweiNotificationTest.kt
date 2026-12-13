package com.aozorae.edgechat.web.nativebridge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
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
    fun validVoiceAndVideoCallsExpireAndCannotBeReplacedWithAnotherMediaKind() {
        val call = message + mapOf("type" to "call", "callId" to "1f30e745-8a42-4b8c-b68e-971584c8b0cd",
            "expiresAt" to "123000", "media" to "audio")
        assertEquals(18, HuaweiNotification.room(login, call, 100000))
        assertEquals(18, HuaweiNotification.room(login, call + ("media" to "video"), 100000))
        assertNull(HuaweiNotification.room(login, call, 123000))
        assertNull(HuaweiNotification.room(login, call + ("media" to "file"), 100000))
        assertNull(HuaweiNotification.room(login, call - "callId", 100000))
    }
}
