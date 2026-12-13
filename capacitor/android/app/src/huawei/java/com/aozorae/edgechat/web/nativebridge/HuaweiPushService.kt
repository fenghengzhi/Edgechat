package com.aozorae.edgechat.web.nativebridge

import android.content.Context
import android.os.Bundle
import com.huawei.hms.aaid.HmsInstanceId
import com.huawei.hms.api.ConnectionResult
import com.huawei.hms.api.HuaweiApiAvailability
import com.huawei.hms.push.HmsMessageService
import com.huawei.hms.push.RemoteMessage
import com.huawei.hms.utils.Util

internal object HuaweiSdk {
    fun appId(context: Context): String = Util.getAppId(context).orEmpty()

    fun available(context: Context) =
        HuaweiApiAvailability.getInstance().isHuaweiMobileServicesAvailable(context) == ConnectionResult.SUCCESS

    fun token(context: Context): String =
        HmsInstanceId.getInstance(context).getToken(appId(context), "HCM").orEmpty()

    fun delete(context: Context) {
        HmsInstanceId.getInstance(context).deleteToken(appId(context), "HCM")
    }
}

class HuaweiPushService : HmsMessageService() {
    override fun onNewToken(token: String) {
        HuaweiPush.onToken(applicationContext, token)
    }

    override fun onNewToken(token: String, bundle: Bundle) {
        if (bundle.getString(SUBJECT_ID).isNullOrBlank()) HuaweiPush.onToken(applicationContext, token)
    }

    override fun onTokenError(error: Exception) {
        HuaweiPush.onToken(applicationContext, "")
    }

    override fun onTokenError(error: Exception, bundle: Bundle) {
        if (bundle.getString(SUBJECT_ID).isNullOrBlank()) HuaweiPush.onToken(applicationContext, "")
    }

    override fun onMessageReceived(message: RemoteMessage) {
        // With foreground_show=false HMS delivers foreground notifications
        // to the app. In the background the system displays them itself.
        HuaweiNotification.foreground(applicationContext, message.dataOfMap.orEmpty(),
            message.notification?.title.orEmpty(), message.notification?.body.orEmpty())
    }
}
