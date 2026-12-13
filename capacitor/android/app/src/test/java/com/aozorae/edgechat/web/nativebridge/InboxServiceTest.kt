package com.aozorae.edgechat.web.nativebridge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class InboxServiceTest {
    private fun session(origin: String) = InboxSession(origin, 2, "unit-test-token", emptySet())

    @Test
    fun socketAndPendingRequestsKeepCredentialsOutOfUrls() {
        val account = session("https://chat.example.com:8443/")
        val socket = account.inboxRequest()
        val pending = account.inboxRequest(5)
        assertEquals("https://chat.example.com:8443/api/inbox/ws?native=1", socket.url.toString())
        assertEquals("https://chat.example.com:8443/api/calls/5/pending", pending.url.toString())
        for (request in listOf(socket, pending)) {
            assertEquals("Bearer unit-test-token", request.header("Authorization"))
        }
    }

    @Test
    fun attachmentDownloadsUseTheChatServerWithoutSendingTokensToTheSystemPicker() {
        val origin = "https://chat.example.com"
        val request = AttachmentDownload.request(origin, "/files/5%2Fmy.apk", "demo-token")
        assertEquals("https://chat.example.com/files/5%2Fmy.apk", request.url.toString())
        assertEquals("Bearer demo-token", request.header("Authorization"))
        for (path in listOf("//foreign.example/files/x", "/files/a?token=x", "/files/../api/site", "/api/site")) {
            assertThrows(IllegalArgumentException::class.java) { AttachmentDownload.request(origin, path, "t") }
        }
    }

    @Test
    fun onlyCleanHttpsOriginsAreAccepted() {
        for (origin in listOf(
            "http://chat.example.com", "https://user@chat.example.com", "https://chat.example.com/path",
            "https://chat.example.com?query", "https://chat.example.com/#fragment",
        )) {
            assertThrows(IllegalArgumentException::class.java) { session(origin).inboxRequest() }
        }
    }
}
