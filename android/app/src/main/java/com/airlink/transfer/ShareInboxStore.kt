package com.airlink.transfer

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.security.MessageDigest
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.UUID

data class StagedShareFile(
    val id: String,
    val name: String,
    val file: File,
    val size: Long,
    val mime: String,
    val sha256: String
)

data class PendingShareBatch(
    val batchId: String,
    val text: String,
    val files: List<StagedShareFile>,
    val createdAt: Long
)

object ShareInboxStore {
    @Volatile var pendingBatch: PendingShareBatch? = null
        private set

    @Volatile var onBatchUpdated: ((PendingShareBatch) -> Unit)? = null

    private fun sanitizeName(raw: String): String {
        val cleaned = raw.replace(Regex("[\\x00-\\x1f<>:\"/\\\\|?*]"), "_")
            .trimEnd(' ', '.')
            .trim()
        return cleaned.ifEmpty { "分享文件_${System.currentTimeMillis()}" }
    }

    private fun extractUris(intent: Intent): List<Uri> {
        val uris = linkedSetOf<Uri>()
        when (intent.action) {
            Intent.ACTION_SEND -> {
                val single: Uri? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
                } else {
                    @Suppress("DEPRECATION")
                    intent.getParcelableExtra(Intent.EXTRA_STREAM)
                }
                if (single != null) uris.add(single)
            }
            Intent.ACTION_SEND_MULTIPLE -> {
                val list: ArrayList<Uri>? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)
                } else {
                    @Suppress("DEPRECATION")
                    intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM)
                }
                list?.forEach { uris.add(it) }
            }
        }
        intent.clipData?.let { clip ->
            for (i in 0 until clip.itemCount) {
                clip.getItemAt(i).uri?.let { uris.add(it) }
            }
        }
        return uris.toList()
    }

    private fun resolveUriNameAndMime(context: Context, uri: Uri, fallbackMime: String?): Pair<String, String> {
        val mime = try {
            context.contentResolver.getType(uri) ?: fallbackMime ?: "application/octet-stream"
        } catch (_: Exception) {
            fallbackMime ?: "application/octet-stream"
        }
        if (uri.scheme == "file" && !uri.path.isNullOrBlank()) {
            return File(uri.path!!).name to mime
        }
        var displayName = ""
        try {
            context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
                if (c.moveToFirst()) {
                    val idx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    if (idx >= 0) displayName = c.getString(idx) ?: ""
                }
            }
        } catch (_: Exception) {}

        if (displayName.isBlank()) {
            displayName = uri.lastPathSegment?.substringAfterLast('/')?.substringAfterLast(':') ?: ""
        }
        if (displayName.isBlank()) {
            val ext = MimeTypeMap.getSingleton().getExtensionFromMimeType(mime)?.let { ".$it" } ?: ".bin"
            val ts = SimpleDateFormat("yyyyMMdd_HHmmss", Locale.US).format(Date())
            displayName = "分享文件_$ts$ext"
        } else if (!displayName.contains('.')) {
            val ext = MimeTypeMap.getSingleton().getExtensionFromMimeType(mime)
            if (!ext.isNullOrBlank()) displayName = "$displayName.$ext"
        }
        return sanitizeName(displayName) to mime
    }

    private fun deduplicateIn(dir: File, desired: String): File {
        val first = File(dir, desired)
        if (!first.exists()) return first
        val dot = desired.lastIndexOf('.')
        val base = if (dot > 0) desired.substring(0, dot) else desired
        val ext = if (dot > 0) desired.substring(dot) else ""
        for (i in 1..9999) {
            val cand = File(dir, "$base ($i)$ext")
            if (!cand.exists()) return cand
        }
        return File(dir, "$base-${System.currentTimeMillis()}$ext")
    }

    @Synchronized
    fun ingestShareIntent(context: Context, intent: Intent): PendingShareBatch? {
        val action = intent.action
        if (action != Intent.ACTION_SEND && action != Intent.ACTION_SEND_MULTIPLE) return null

        val sharedText = (intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString() ?: "").trim()
        val uris = extractUris(intent)
        if (sharedText.isEmpty() && uris.isEmpty()) return null

        val batchId = UUID.randomUUID().toString()
        val baseCache = File(context.cacheDir, "incoming_share")
        // Clean previous staged batches to avoid cache buildup
        baseCache.listFiles()?.forEach { old ->
            try { old.deleteRecursively() } catch (_: Exception) {}
        }
        val batchDir = File(baseCache, batchId).apply { mkdirs() }

        val staged = mutableListOf<StagedShareFile>()
        for (uri in uris) {
            try {
                val (name, mime) = resolveUriNameAndMime(context, uri, intent.type)
                val dest = deduplicateIn(batchDir, name)
                val md = MessageDigest.getInstance("SHA-256")
                var total = 0L
                val ins = if (uri.scheme == "file" && !uri.path.isNullOrBlank()) {
                    FileInputStream(File(uri.path!!))
                } else {
                    context.contentResolver.openInputStream(uri)
                } ?: continue

                ins.use { input ->
                    FileOutputStream(dest).use { fos ->
                        val buf = ByteArray(65536)
                        while (true) {
                            val n = input.read(buf)
                            if (n <= 0) break
                            fos.write(buf, 0, n)
                            md.update(buf, 0, n)
                            total += n
                        }
                        fos.flush()
                    }
                }
                val sha = md.digest().joinToString("") { "%02x".format(it) }
                staged.add(StagedShareFile(UUID.randomUUID().toString(), dest.name, dest, total, mime, sha))
            } catch (_: Exception) {
                // Skip unreadable URI and continue remaining shared items
            }
        }

        if (staged.isEmpty() && sharedText.isEmpty()) {
            batchDir.deleteRecursively()
            return null
        }

        val batch = PendingShareBatch(batchId, sharedText, staged, System.currentTimeMillis())
        pendingBatch = batch
        onBatchUpdated?.invoke(batch)
        return batch
    }

    @Synchronized
    fun toJson(batch: PendingShareBatch? = pendingBatch): JSONObject {
        if (batch == null) return JSONObject().put("ok", true).put("pending", JSONObject.NULL)
        val arr = JSONArray()
        for (f in batch.files) {
            arr.put(JSONObject().apply {
                put("id", f.id)
                put("name", f.name)
                put("size", f.size)
                put("mime", f.mime)
                put("sha256", f.sha256)
            })
        }
        return JSONObject().put(
            "ok", true
        ).put(
            "pending",
            JSONObject().apply {
                put("batchId", batch.batchId)
                put("text", batch.text)
                put("files", arr)
                put("createdAt", batch.createdAt)
            }
        )
    }

    @Synchronized
    fun clear(context: Context) {
        pendingBatch = null
        try {
            File(context.cacheDir, "incoming_share").deleteRecursively()
        } catch (_: Exception) {}
    }
}
