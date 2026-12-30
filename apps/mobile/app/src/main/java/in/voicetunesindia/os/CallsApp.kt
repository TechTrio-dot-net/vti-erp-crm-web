package `in`.voicetunesindia.os

import android.os.Build
import org.conscrypt.Conscrypt
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import android.app.Application

class CallsApp : Application() {
    override fun onCreate() {
        super.onCreate()
        // Before any request: Android 4.4 can't connect to the CRM with its own TLS ciphers
        if (Build.VERSION.SDK_INT < 21) {
            val tls = SSLContext.getInstance("TLS", Conscrypt.newProvider()).apply { init(null, null, null) }
            HttpsURLConnection.setDefaultSSLSocketFactory(tls.socketFactory)
        }
        if (Prefs(this).isSignedIn) {
            SyncWorker.schedulePeriodic(this)
            DialerService.start(this)
        }
    }
}
