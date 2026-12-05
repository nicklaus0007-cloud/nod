package org.opendm.app

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

class DlItem(
    val id: String = UUID.randomUUID().toString().substring(0, 12),
    var url: String = "",
    var title: String = "",
    var mode: String = "best",
    var playlist: Boolean = false,
    var referer: String = "",
    var userAgent: String = "",
    var cookies: String = "",
    var status: String = STATUS_QUEUED,
    var progress: Float = 0f,
    var eta: Long = -1,
    var line: String = "",
    var error: String = "",
    var uris: MutableList<String> = mutableListOf(),
    var mimes: MutableList<String> = mutableListOf(),
    var created: Long = System.currentTimeMillis(),
    var thumb: String = "",
    var duration: Int = 0,
    var totalBytes: Long = 0,
    var customName: String = "",
) {
    // infos de progression en direct (non sauvegardées)
    var speed: String = ""
    var sizeText: String = ""
    var stage: String = ""
    var part: Int = 0
    var connections: Int = 1

    fun toJson(): JSONObject = JSONObject()
        .put("id", id).put("url", url).put("title", title).put("mode", mode)
        .put("playlist", playlist).put("referer", referer).put("ua", userAgent)
        .put("cookies", cookies).put("status", status).put("progress", progress.toDouble())
        .put("error", error).put("uris", JSONArray(uris)).put("mimes", JSONArray(mimes))
        .put("created", created).put("thumb", thumb).put("duration", duration)
        .put("total", totalBytes).put("customName", customName)

    companion object {
        const val STATUS_QUEUED = "queued"
        const val STATUS_RUNNING = "running"
        const val STATUS_DONE = "done"
        const val STATUS_ERROR = "error"
        const val STATUS_CANCELED = "canceled"
        const val STATUS_PAUSED = "paused"
        const val STATUS_WAITING = "waiting"

        fun fromJson(o: JSONObject): DlItem {
            val uris = mutableListOf<String>()
            val mimes = mutableListOf<String>()
            o.optJSONArray("uris")?.let { a -> for (i in 0 until a.length()) uris.add(a.getString(i)) }
            o.optJSONArray("mimes")?.let { a -> for (i in 0 until a.length()) mimes.add(a.getString(i)) }
            return DlItem(
                id = o.getString("id"),
                url = o.optString("url"),
                title = o.optString("title"),
                mode = o.optString("mode", "best"),
                playlist = o.optBoolean("playlist", false),
                referer = o.optString("referer"),
                userAgent = o.optString("ua"),
                cookies = o.optString("cookies"),
                status = o.optString("status", STATUS_DONE),
                progress = o.optDouble("progress", 0.0).toFloat(),
                error = o.optString("error"),
                uris = uris,
                mimes = mimes,
                created = o.optLong("created", System.currentTimeMillis()),
                thumb = o.optString("thumb"),
                duration = o.optInt("duration", 0),
                totalBytes = o.optLong("total", 0L),
                customName = o.optString("customName"),
            )
        }
    }
}

/** Liste des téléchargements, sauvegardée dans les préférences. */
object DownloadStore {
    private val items = mutableListOf<DlItem>()
    private val listeners = mutableListOf<() -> Unit>()
    private var ctx: Context? = null

    fun load(context: Context) {
        ctx = context.applicationContext
        val raw = context.getSharedPreferences("downloads", 0).getString("items", "[]") ?: "[]"
        synchronized(items) {
            items.clear()
            try {
                val arr = JSONArray(raw)
                for (i in 0 until arr.length()) {
                    val it = DlItem.fromJson(arr.getJSONObject(i))
                    // l'appli a été fermée pendant un téléchargement
                    if (it.status == DlItem.STATUS_RUNNING || it.status == DlItem.STATUS_QUEUED || it.status == DlItem.STATUS_WAITING) {
                        it.status = DlItem.STATUS_PAUSED
                        it.line = "Interrompu — touche ▶ pour reprendre"
                    }
                    items.add(it)
                }
            } catch (_: Exception) {
            }
        }
    }

    fun all(): List<DlItem> = synchronized(items) { items.sortedByDescending { it.created } }

    fun get(id: String): DlItem? = synchronized(items) { items.firstOrNull { it.id == id } }

    fun add(item: DlItem) {
        synchronized(items) { items.add(item) }
        save(); notifyChanged()
    }

    fun remove(id: String) {
        synchronized(items) { items.removeAll { it.id == id } }
        save(); notifyChanged()
    }

    fun clearFinished() {
        synchronized(items) {
            items.removeAll { it.status == DlItem.STATUS_DONE || it.status == DlItem.STATUS_ERROR || it.status == DlItem.STATUS_CANCELED }
        }
        save(); notifyChanged()
    }

    /** persist = false pour les simples mises à jour de progression */
    fun update(id: String, persist: Boolean = true, block: (DlItem) -> Unit) {
        synchronized(items) { items.firstOrNull { it.id == id }?.let(block) }
        if (persist) save()
        notifyChanged()
    }

    fun activeCount(): Int = synchronized(items) {
        items.count { it.status == DlItem.STATUS_RUNNING || it.status == DlItem.STATUS_QUEUED || it.status == DlItem.STATUS_WAITING }
    }

    fun addListener(l: () -> Unit) { synchronized(listeners) { listeners.add(l) } }
    fun removeListener(l: () -> Unit) { synchronized(listeners) { listeners.remove(l) } }

    private fun notifyChanged() {
        val copy = synchronized(listeners) { listeners.toList() }
        App.main.post { copy.forEach { it() } }
    }

    private fun save() {
        val c = ctx ?: return
        val arr = JSONArray()
        synchronized(items) { items.forEach { arr.put(it.toJson()) } }
        c.getSharedPreferences("downloads", 0).edit().putString("items", arr.toString()).apply()
    }
}
