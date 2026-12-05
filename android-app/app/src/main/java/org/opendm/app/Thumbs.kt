package org.opendm.app

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.util.LruCache
import android.util.Size
import android.widget.ImageView
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

/** Petit chargeur d'images (miniatures, icônes de sites) avec cache mémoire. */
object Thumbs {
    private val cache = object : LruCache<String, Bitmap>(32 * 1024 * 1024) {
        override fun sizeOf(key: String, value: Bitmap): Int = value.byteCount
    }
    private val pool = Executors.newFixedThreadPool(4)

    fun load(iv: ImageView, key: String?, loader: () -> Bitmap?) {
        iv.tag = key
        if (key.isNullOrBlank()) { iv.setImageDrawable(null); return }
        val hit = cache.get(key)
        if (hit != null) { iv.setImageBitmap(hit); return }
        iv.setImageDrawable(null)
        pool.execute {
            val b = try { loader() } catch (_: Throwable) { null }
            if (b != null) cache.put(key, b)
            App.main.post { if (iv.tag == key && b != null) iv.setImageBitmap(b) }
        }
    }

    fun url(u: String): Bitmap? {
        val c = URL(u).openConnection() as HttpURLConnection
        c.connectTimeout = 8000; c.readTimeout = 8000
        c.instanceFollowRedirects = true
        val bytes = c.inputStream.use { it.readBytes() }
        val opts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)
        var sample = 1
        while (opts.outWidth / sample > 640) sample *= 2
        return BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply { inSampleSize = sample })
    }

    fun media(ctx: Context, uri: String): Bitmap? =
        ctx.contentResolver.loadThumbnail(Uri.parse(uri), Size(480, 270), null)

    fun favicon(host: String): String = "https://www.google.com/s2/favicons?domain=$host&sz=128"
}
