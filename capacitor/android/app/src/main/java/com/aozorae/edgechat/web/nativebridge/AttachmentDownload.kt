package com.aozorae.edgechat.web.nativebridge

import android.content.ContentResolver
import android.net.Uri
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request

internal object AttachmentDownload {
    private val executor = Executors.newSingleThreadExecutor()
    private val client = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
        .callTimeout(5, TimeUnit.MINUTES).build()

    fun request(origin: String, path: String, token: String): Request {
        val root = origin.toHttpUrl()
        require(root.isHttps && root.username.isEmpty() && root.password.isEmpty() && root.encodedPath == "/")
        require(root.query == null && root.fragment == null && token.isNotBlank())
        require(path.startsWith("/files/") && path.length > 7)
        val url = requireNotNull(root.resolve(path))
        require(url.encodedPath == path && url.query == null && url.fragment == null)
        return Request.Builder().url(url).header("Authorization", "Bearer $token").build()
    }

    fun save(resolver: ContentResolver, destination: Uri, request: Request, done: (Boolean) -> Unit) {
        executor.execute {
            val result = runCatching {
                client.newCall(request).execute().use { response ->
                    check(response.code == 200)
                    val body = checkNotNull(response.body)
                    checkNotNull(resolver.openOutputStream(destination, "wt")).use { output ->
                        body.byteStream().copyTo(output)
                    }
                }
            }
            done(result.isSuccess)
        }
    }
}
