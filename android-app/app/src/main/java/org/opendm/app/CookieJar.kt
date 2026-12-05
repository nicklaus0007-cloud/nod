package org.opendm.app

import android.net.Uri
import android.webkit.CookieManager
import java.io.File

/**
 * Transmet au moteur les cookies du navigateur intégré (connexion, vérification d'âge,
 * jetons anti-robot…) sous forme d'un vrai fichier cookies.txt, par domaine.
 */
object CookieJar {

    /** Lignes « hôte<TAB>nom=valeur; … » pour chaque domaine des URL données. */
    fun collect(vararg urls: String): String {
        val cm = CookieManager.getInstance()
        val seen = HashSet<String>()
        val sb = StringBuilder()
        for (u in urls) {
            val host = hostOf(u) ?: continue
            if (!seen.add(host)) continue
            val c = try { cm.getCookie(u) } catch (_: Exception) { null } ?: continue
            if (c.isNotBlank()) sb.append(host).append('\t').append(c).append('\n')
        }
        return sb.toString().trim()
    }

    fun hostOf(u: String): String? = try { Uri.parse(u).host?.lowercase() } catch (_: Exception) { null }

    private fun baseDomain(host: String): String {
        val p = host.split('.')
        if (p.size <= 2) return host
        val two = p.takeLast(2)
        return if (two[1].length == 2 && two[0].length <= 3) p.takeLast(3).joinToString(".") else two.joinToString(".")
    }

    /** Écrit un fichier cookies.txt (format Netscape). Renvoie null s'il n'y a pas de cookie. */
    fun writeFile(file: File, cookies: String, fallbackUrl: String): File? {
        if (cookies.isBlank()) return null
        val sb = StringBuilder("# Netscape HTTP Cookie File\n")
        var count = 0
        for (line in cookies.lines()) {
            if (line.isBlank()) continue
            val host: String
            val raw: String
            if (line.contains('\t')) {
                host = line.substringBefore('\t'); raw = line.substringAfter('\t')
            } else {
                host = hostOf(fallbackUrl) ?: continue; raw = line
            }
            val domain = "." + baseDomain(host)
            for (pair in raw.split(';')) {
                val kv = pair.trim()
                if (!kv.contains('=')) continue
                val name = kv.substringBefore('=').trim()
                val value = kv.substringAfter('=').trim()
                if (name.isEmpty()) continue
                sb.append(domain).append("\tTRUE\t/\tFALSE\t2147483647\t").append(name).append('\t').append(value).append('\n')
                count++
            }
        }
        if (count == 0) return null
        file.parentFile?.mkdirs()
        file.writeText(sb.toString())
        return file
    }
}
