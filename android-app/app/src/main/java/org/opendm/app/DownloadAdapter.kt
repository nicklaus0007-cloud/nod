package org.opendm.app

import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.ProgressBar
import android.widget.TextView
import androidx.core.content.ContextCompat
import androidx.recyclerview.widget.RecyclerView
import com.google.android.material.button.MaterialButton

class DownloadAdapter(
    private val onMain: (DlItem) -> Unit,
    private val onShare: (DlItem) -> Unit,
    private val onDelete: (DlItem) -> Unit,
) : RecyclerView.Adapter<DownloadAdapter.VH>() {

    private var data: List<DlItem> = emptyList()

    fun submit(list: List<DlItem>) {
        data = list
        notifyDataSetChanged()
    }

    class VH(v: View) : RecyclerView.ViewHolder(v) {
        val title: TextView = v.findViewById(R.id.itemTitle)
        val progress: ProgressBar = v.findViewById(R.id.itemProgress)
        val status: TextView = v.findViewById(R.id.itemStatus)
        val statsRow: View = v.findViewById(R.id.itemStatsRow)
        val percent: TextView = v.findViewById(R.id.itemPercent)
        val speed: TextView = v.findViewById(R.id.itemSpeed)
        val eta: TextView = v.findViewById(R.id.itemEta)
        val main: MaterialButton = v.findViewById(R.id.itemMain)
        val share: MaterialButton = v.findViewById(R.id.itemShare)
        val delete: MaterialButton = v.findViewById(R.id.itemDelete)
    }

    override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): VH =
        VH(LayoutInflater.from(parent.context).inflate(R.layout.item_download, parent, false))

    override fun getItemCount(): Int = data.size

    override fun onBindViewHolder(h: VH, position: Int) {
        val it = data[position]
        val ctx = h.itemView.context
        h.title.text = it.title.ifBlank { it.url }
        h.progress.progress = (it.progress * 10).toInt().coerceIn(0, 1000)
        h.progress.isIndeterminate = it.status == DlItem.STATUS_RUNNING && it.progress <= 0f
        h.share.visibility = View.GONE
        h.statsRow.visibility = View.GONE
        h.status.setTextColor(ContextCompat.getColor(ctx, R.color.muted))

        when (it.status) {
            DlItem.STATUS_QUEUED -> {
                h.status.text = "En attente…"
                h.main.text = "Annuler"
                h.progress.visibility = View.VISIBLE
            }
            DlItem.STATUS_RUNNING -> {
                h.statsRow.visibility = View.VISIBLE
                h.percent.text = if (it.progress > 0) String.format("%.1f %%", it.progress).replace('.', ',') else "0 %"
                h.speed.text = it.speed
                h.eta.text = if (it.eta > 0 && it.stage.isBlank()) "reste " + DownloadService.fmtEta(it.eta) else ""
                val partTxt = if (it.part > 1) "Partie ${it.part} (audio) · " else if (it.part == 1 && it.mode != "audio") "Partie 1 (vidéo) · " else ""
                h.status.text = when {
                    it.stage.isNotBlank() -> it.stage
                    it.sizeText.isNotBlank() -> partTxt + it.sizeText
                    else -> it.line.ifBlank { "Connexion…" }
                }
                h.main.text = "Annuler"
                h.progress.visibility = View.VISIBLE
                h.progress.isIndeterminate = it.stage.isNotBlank() || it.progress <= 0f
            }
            DlItem.STATUS_DONE -> {
                h.status.text = it.line.ifBlank { "Terminé" }
                h.status.setTextColor(ContextCompat.getColor(ctx, R.color.ok))
                h.main.text = "Ouvrir"
                h.share.visibility = View.VISIBLE
                h.progress.visibility = View.GONE
            }
            DlItem.STATUS_CANCELED -> {
                h.status.text = "Annulé"
                h.main.text = "Réessayer"
                h.progress.visibility = View.GONE
            }
            else -> {
                h.status.text = it.error.ifBlank { "Échec" }
                h.status.setTextColor(ContextCompat.getColor(ctx, R.color.err))
                h.main.text = "Réessayer"
                h.progress.visibility = View.GONE
            }
        }
        h.main.setOnClickListener { _ -> onMain(it) }
        h.share.setOnClickListener { _ -> onShare(it) }
        h.delete.setOnClickListener { _ -> onDelete(it) }
    }

    private fun fmtEta(s: Long): String = if (s >= 3600) "${s / 3600} h ${(s % 3600) / 60} min"
        else if (s >= 60) "${s / 60} min ${s % 60} s" else "$s s"
}
