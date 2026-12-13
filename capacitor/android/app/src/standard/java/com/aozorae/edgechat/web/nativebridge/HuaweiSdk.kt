package com.aozorae.edgechat.web.nativebridge

import android.content.Context

// Standard builds have no dependency on HMS Core or Huawei's Maven repository.
@Suppress("UNUSED_PARAMETER")
internal object HuaweiSdk {
    fun appId(context: Context) = ""
    fun available(context: Context) = false
    fun token(context: Context) = ""
    fun delete(context: Context) = Unit
}
