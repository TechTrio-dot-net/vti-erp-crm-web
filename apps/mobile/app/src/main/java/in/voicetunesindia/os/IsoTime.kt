package `in`.voicetunesindia.os

import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/** ISO 8601 in UTC, as the CRM sends and reads it (java.time needs Android 8) */
object IsoTime {
    private fun format(pattern: String) = SimpleDateFormat(pattern, Locale.US).apply { timeZone = TimeZone.getTimeZone("UTC") }

    fun of(millis: Long): String = format("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'").format(Date(millis))

    fun parse(value: String): Long? {
        val pattern = if ('.' in value) "yyyy-MM-dd'T'HH:mm:ss.SSS'Z'" else "yyyy-MM-dd'T'HH:mm:ss'Z'"
        return runCatching { format(pattern).parse(value)?.time }.getOrNull()
    }
}
