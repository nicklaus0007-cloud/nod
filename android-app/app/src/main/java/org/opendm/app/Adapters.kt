package org.opendm.app

import android.content.res.ColorStateList
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.TextView
import androidx.core.content.ContextCompat
import androidx.recyclerview.widget.RecyclerView
import com.google.android.material.card.MaterialCardView

private fun thumbFor(iv: ImageView, it: DlItem) {
    val ctx = iv.context
    if (it.status == DlItem.STATUS_DONE && it.uris.isNotEmpty()) {
        val u = it.uris.first()
        Thumbs.load(iv, "media:$u") {
            try { Thumbs.media(ctx, u) } catch (_: Exception) { if (it.thumb.isNotBlank()) Thumbs.url(it.thumb) else null }
        }
    } else if (it.thumb.isNotBlank()) {
        Thumbs.load(iv, it.thumb) { Thumbs.url(it.thumb) }
    } else {
        Thumbs.load(iv, null) { null }
    }
}

fun fmtDuration(s: Int): String = if (s <= 0) "" else if (s >= 3600)
    String.format("%d:%02d:%02d", s / 3600, (s % 3600) / 60, s % 60) else String.format("%02d:%02d", s / 60, s % 60)

/** Onglet Progression : téléchargements en cours, en pause, en attente ou en échec. */
class ProgressAdapter(
    private val onCancel: (DlItem) -> Unit,
    private val onToggle: (DlItem) -> Unit,
) : RecyclerView.Adapter<ProgressAdapter.VH>() {
    private var data: List<DlItem> = emptyList()

    init { setHasStableIds(true) }

    fun submit(list: List<DlItem>) { data = list; notifyDataSetChanged() }
    override fun getItemId(position: Int): Long = data[position].id.hashCode().toLong()

    class VH(v: View) : RecyclerView.ViewHolder(v) {
        val thumb: ImageView = v.findViewById(R.id.thumbP)
        val title: TextView = v.findViewById(R.id.titleP)
        val cancel: ImageButton = v.findViewById(R.id.btnCancelP)
        val bar: SegmentedProgressView = v.findViewById(R.id.barP)
        val size: TextView = v.findViewById(R.id.sizeP)
        val speed: TextView = v.findViewById(R.id.speedP)
        val toggle: ImageButton = v.findViewById(R.id.btnPauseP)
        val status: TextView = v.findViewById(R.id.statusP)
    }

    override fun onCreateViewHolder(parent: ViewGroup, viewType: Int) =
        VH(LayoutInflater.from(parent.context).inflate(R.layout.item_progress, parent, false))

    override fun getItemCount() = data.size

    override fun onBindViewHolder(h: VH, position: Int) {
        val it = data[position]
        val ctx = h.itemView.context
        h.title.text = (it.customName.ifBlank { it.title }).ifBlank { it.url }
        thumbFor(h.thumb, it)
        h.bar.segments = if (it.connections > 1) it.connections else 1
        h.bar.progress = it.progress
        h.status.setTextColor(ctx.nc(R.attr.nodMuted))
        h.toggle.visibility = View.VISIBLE
        when (it.status) {
            DlItem.STATUS_RUNNING, DlItem.STATUS_QUEUED, DlItem.STATUS_WAITING -> {
                h.bar.indeterminate = it.status != DlItem.STATUS_RUNNING || it.stage.isNotBlank() || it.progress <= 0f
                h.size.text = it.sizeText.ifBlank { if (it.status == DlItem.STATUS_QUEUED) "En attente…" else "" }
                val eta = if (it.eta > 0 && it.stage.isBlank()) "  ·  reste " + DownloadService.fmtEta(it.eta) else ""
                val pct = if (it.progress > 0 && it.stage.isBlank()) String.format("%.0f %%", it.progress) + "  ·  " else ""
                h.speed.text = if (it.speed.isNotBlank()) pct + it.speed + eta else pct.removeSuffix("  ·  ") + eta
                val part = if (it.part >= 2 && it.mode != "audio") "Partie 2/2 : audio" else if (it.part == 1 && it.mode != "audio" && it.stage.isBlank()) "Partie 1/2 : vidéo" else ""
                h.status.text = listOf(it.stage, part).filter { s -> s.isNotBlank() }.joinToString(" · ")
                h.toggle.setImageResource(R.drawable.ic_pause)
                h.toggle.contentDescription = "Pause"
            }
            DlItem.STATUS_PAUSED -> {
                h.bar.indeterminate = false
                h.size.text = it.sizeText.ifBlank { "En pause" }
                h.speed.text = "En pause"
                h.status.text = it.line.takeIf { s -> s != "En pause" } ?: ""
                h.toggle.setImageResource(R.drawable.ic_play)
                h.toggle.contentDescription = "Reprendre"
            }
            else -> {
                h.bar.indeterminate = false
                h.size.text = ""
                h.speed.text = "Échec"
                h.status.text = it.error
                h.status.setTextColor(ContextCompat.getColor(ctx, R.color.err))
                h.toggle.setImageResource(R.drawable.ic_refresh)
                h.toggle.contentDescription = "Réessayer"
            }
        }
        h.cancel.setOnClickListener { _ -> onCancel(it) }
        h.toggle.setOnClickListener { _ -> onToggle(it) }
    }
}

/** Onglet Terminé. */
class DoneAdapter(
    private val onOpen: (DlItem) -> Unit,
    private val onMore: (DlItem, View) -> Unit,
) : RecyclerView.Adapter<DoneAdapter.VH>() {
    private var data: List<DlItem> = emptyList()

    init { setHasStableIds(true) }

    fun submit(list: List<DlItem>) { data = list; notifyDataSetChanged() }
    override fun getItemId(position: Int): Long = data[position].id.hashCode().toLong()

    class VH(v: View) : RecyclerView.ViewHolder(v) {
        val thumb: ImageView = v.findViewById(R.id.thumbD)
        val dur: TextView = v.findViewById(R.id.durD)
        val title: TextView = v.findViewById(R.id.titleD)
        val type: ImageView = v.findViewById(R.id.typeD)
        val size: TextView = v.findViewById(R.id.sizeD)
        val more: ImageButton = v.findViewById(R.id.btnMoreD)
    }

    override fun onCreateViewHolder(parent: ViewGroup, viewType: Int) =
        VH(LayoutInflater.from(parent.context).inflate(R.layout.item_done, parent, false))

    override fun getItemCount() = data.size

    override fun onBindViewHolder(h: VH, position: Int) {
        val it = data[position]
        h.title.text = it.title.ifBlank { it.url }
        thumbFor(h.thumb, it)
        val d = fmtDuration(it.duration)
        h.dur.text = d
        h.dur.visibility = if (d.isBlank()) View.GONE else View.VISIBLE
        val mime = it.mimes.firstOrNull() ?: ""
        h.type.setImageResource(
            when {
                mime.startsWith("audio") -> R.drawable.ic_music
                mime.startsWith("image") -> R.drawable.ic_image
                else -> R.drawable.ic_movie
            }
        )
        h.size.text = Probe.fmtSize(it.totalBytes).ifBlank { "—" } + if (it.uris.size > 1) "  ·  ${it.uris.size} fichiers" else ""
        h.itemView.setOnClickListener { _ -> onOpen(it) }
        h.more.setOnClickListener { v -> onMore(it, v) }
    }
}

/** Grille des qualités dans la fenêtre de téléchargement. */
class QualityAdapter(
    private val opts: List<Probe.Opt>,
    var selected: Int,
    private val onSelect: (Int) -> Unit,
) : RecyclerView.Adapter<QualityAdapter.VH>() {

    class VH(v: View) : RecyclerView.ViewHolder(v) {
        val card: MaterialCardView = v.findViewById(R.id.qCard)
        val label: TextView = v.findViewById(R.id.qLabel)
        val size: TextView = v.findViewById(R.id.qSize)
        val check: ImageView = v.findViewById(R.id.qCheck)
    }

    override fun onCreateViewHolder(parent: ViewGroup, viewType: Int) =
        VH(LayoutInflater.from(parent.context).inflate(R.layout.item_quality, parent, false))

    override fun getItemCount() = opts.size

    override fun onBindViewHolder(h: VH, position: Int) {
        val o = opts[position]
        val ctx = h.itemView.context
        h.label.text = o.label
        h.size.text = Probe.fmtSize(o.size).ifBlank {
            when (o.mode) { "audio", "m4a" -> "Audio"; "gif" -> "Animé"; "file" -> "Image"; else -> "Taille ?" }
        }
        val sel = position == selected
        h.check.visibility = if (sel) View.VISIBLE else View.GONE
        h.card.strokeColor = ctx.nc(if (sel) R.attr.nodAccent else R.attr.nodDivider)
        h.card.setOnClickListener {
            val old = selected
            selected = h.bindingAdapterPosition
            notifyItemChanged(old); notifyItemChanged(selected)
            onSelect(selected)
        }
    }
}
