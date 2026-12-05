package org.opendm.app

import android.content.Context
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.RectF
import android.os.SystemClock
import android.util.AttributeSet
import android.view.View
import androidx.core.content.ContextCompat

/** Barre de progression : segmentée quand plusieurs connexions travaillent, animée pendant l'attente. */
class SegmentedProgressView @JvmOverloads constructor(
    context: Context, attrs: AttributeSet? = null,
) : View(context, attrs) {

    var progress: Float = 0f
        set(v) { field = v.coerceIn(0f, 100f); invalidate() }
    var indeterminate: Boolean = false
        set(v) { field = v; invalidate() }
    var segments: Int = 1
        set(v) { field = v.coerceIn(1, 16); invalidate() }

    private val track = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = ContextCompat.getColor(context, R.color.divider) }
    private val fill = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = ContextCompat.getColor(context, R.color.accent) }
    private val rect = RectF()

    override fun onDraw(canvas: Canvas) {
        val w = width.toFloat(); val h = height.toFloat(); val r = h / 2
        rect.set(0f, 0f, w, h)
        canvas.drawRoundRect(rect, r, r, track)
        if (indeterminate) {
            val t = (SystemClock.uptimeMillis() % 1400L) / 1400f
            val bw = w * 0.3f
            val x = -bw + (w + bw) * t
            rect.set(x.coerceAtLeast(0f), 0f, (x + bw).coerceAtMost(w), h)
            if (rect.width() > 0) canvas.drawRoundRect(rect, r, r, fill)
            postInvalidateOnAnimation()
            return
        }
        val fw = w * progress / 100f
        if (segments <= 1) {
            rect.set(0f, 0f, fw, h)
            if (fw > 0) canvas.drawRoundRect(rect, r, r, fill)
            return
        }
        val gap = h * 0.8f
        val segW = w / segments
        for (i in 0 until segments) {
            val left = i * segW + gap / 2
            val right = minOf((i + 1) * segW - gap / 2, fw)
            if (right > left) {
                rect.set(left, 0f, right, h)
                canvas.drawRoundRect(rect, r, r, fill)
            }
        }
    }
}
