package com.airlink.transfer

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.media.MediaScannerConnection
import android.net.Uri
import android.os.Handler
import android.os.Looper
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
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

data class ChatDialogMeta(
    val id: String,
    var name: String,
    var folderName: String,
    val createdAt: Long,
    var updatedAt: Long,
    var messageCount: Int,
    var lastPreview: String
)

class ChatStore(
    private val context: Context,
    private val config: PeerConfig
) {
    companion object {
        private const val MESSAGES_FILE = "messages.json"
        private const val TRANSCRIPT_FILE = "聊天记录.txt"
        private const val REGISTRY_FILE = ".airlink-chats.json"
    }

    fun getBaseDir(): File {
        val base = File(config.receiveDir, "传输助手")
        base.mkdirs()
        return base
    }

    private fun registryFile(): File = File(getBaseDir(), REGISTRY_FILE)

    fun sanitizeFolderName(raw: String): String {
        var clean = raw.replace(Regex("[\\x00-\\x1f<>:\"/\\\\|?*]"), "_")
            .trimEnd(' ', '.')
            .trim()
        if (clean.isEmpty()) clean = "未命名对话"
        if (clean.length > 60) clean = clean.substring(0, 60).trimEnd(' ', '.').ifEmpty { "未命名对话" }
        return clean
    }

    private fun writeTextAtomic(file: File, text: String) {
        file.parentFile?.mkdirs()
        val tmp = File(file.parentFile, "airlink_tmp_${UUID.randomUUID().toString().take(8)}.airlink.tmp")
        tmp.writeText(text, Charsets.UTF_8)
        if (file.exists()) file.delete()
        if (!tmp.renameTo(file)) {
            tmp.copyTo(file, overwrite = true)
            tmp.delete()
        }
    }

    private fun pickUniqueFolderName(desired: String, excludeId: String, existing: List<ChatDialogMeta>): String {
        val base = sanitizeFolderName(desired)
        val baseDir = getBaseDir()
        val used = existing.filter { it.id != excludeId }.map { it.folderName.lowercase(Locale.ROOT) }.toSet()
        fun isFree(cand: String): Boolean = cand.lowercase(Locale.ROOT) !in used && !File(baseDir, cand).exists()
        if (isFree(base)) return base
        for (i in 1..999) {
            val cand = "$base ($i)"
            if (isFree(cand)) return cand
        }
        return "$base-${System.currentTimeMillis()}"
    }

    fun deduplicateFile(dir: File, rawName: String): File {
        val safeName = sanitizeFolderName(File(rawName.ifBlank { "file.bin" }).name)
        val first = File(dir, safeName)
        if (!first.exists()) return first
        val dot = safeName.lastIndexOf('.')
        val base = if (dot > 0) safeName.substring(0, dot) else safeName
        val ext = if (dot > 0) safeName.substring(dot) else ""
        for (i in 1..9999) {
            val cand = File(dir, "$base ($i)$ext")
            if (!cand.exists()) return cand
        }
        return File(dir, "$base-${System.currentTimeMillis()}$ext")
    }

    @Synchronized
    private fun loadRegistry(): MutableList<ChatDialogMeta> {
        val regFile = registryFile()
        if (!regFile.exists()) {
            val now = System.currentTimeMillis()
            val folder = pickUniqueFolderName("文件传输助手", "", emptyList())
            val def = ChatDialogMeta(
                id = "default",
                name = "文件传输助手",
                folderName = folder,
                createdAt = now,
                updatedAt = now,
                messageCount = 0,
                lastPreview = "像微信文件传输助手一样，自由发送文字、图片、视频与任意文件"
            )
            val dir = File(getBaseDir(), folder).apply { mkdirs() }
            writeTextAtomic(File(dir, MESSAGES_FILE), "[]")
            writeTranscript(dir, def.name, emptyList())
            val list = mutableListOf(def)
            saveRegistry(list)
            return list
        }
        return try {
            val obj = JSONObject(regFile.readText(Charsets.UTF_8))
            val arr = obj.optJSONArray("dialogs") ?: JSONArray()
            val list = mutableListOf<ChatDialogMeta>()
            for (i in 0 until arr.length()) {
                val d = arr.getJSONObject(i)
                list.add(
                    ChatDialogMeta(
                        id = d.getString("id"),
                        name = d.optString("name", "未命名对话"),
                        folderName = d.optString("folderName", "未命名对话"),
                        createdAt = d.optLong("createdAt", System.currentTimeMillis()),
                        updatedAt = d.optLong("updatedAt", System.currentTimeMillis()),
                        messageCount = d.optInt("messageCount", 0),
                        lastPreview = d.optString("lastPreview", "")
                    )
                )
            }
            list
        } catch (_: Exception) {
            mutableListOf()
        }
    }

    @Synchronized
    private fun saveRegistry(dialogs: List<ChatDialogMeta>) {
        val arr = JSONArray()
        for (d in dialogs) {
            arr.put(JSONObject().apply {
                put("id", d.id)
                put("name", d.name)
                put("folderName", d.folderName)
                put("createdAt", d.createdAt)
                put("updatedAt", d.updatedAt)
                put("messageCount", d.messageCount)
                put("lastPreview", d.lastPreview)
            })
        }
        writeTextAtomic(registryFile(), JSONObject().put("initialized", true).put("dialogs", arr).toString(2))
    }

    fun dialogDir(meta: ChatDialogMeta): File = File(getBaseDir(), meta.folderName)

    private fun metaToJson(meta: ChatDialogMeta): JSONObject = JSONObject().apply {
        put("id", meta.id)
        put("name", meta.name)
        put("folderName", meta.folderName)
        put("folderPath", dialogDir(meta).absolutePath)
        put("createdAt", meta.createdAt)
        put("updatedAt", meta.updatedAt)
        put("messageCount", meta.messageCount)
        put("lastPreview", meta.lastPreview)
    }

    private fun readMessagesRaw(meta: ChatDialogMeta): MutableList<JSONObject> {
        val file = File(dialogDir(meta), MESSAGES_FILE)
        if (!file.exists()) return mutableListOf()
        return try {
            val arr = JSONArray(file.readText(Charsets.UTF_8))
            val out = mutableListOf<JSONObject>()
            for (i in 0 until arr.length()) out.add(arr.getJSONObject(i))
            out
        } catch (_: Exception) {
            mutableListOf()
        }
    }

    private fun writeMessagesRaw(meta: ChatDialogMeta, msgs: List<JSONObject>) {
        val arr = JSONArray()
        for (m in msgs) arr.put(m)
        writeTextAtomic(File(dialogDir(meta), MESSAGES_FILE), arr.toString(2))
    }

    private fun writeTranscript(dir: File, dialogName: String, msgs: List<JSONObject>) {
        val df = SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.CHINA)
        val sb = StringBuilder()
        sb.append("=== 轻传 AirLink · ").append(dialogName).append(" ===\n")
        sb.append("独立目录：").append(dir.absolutePath).append("\n")
        sb.append("共 ").append(msgs.size).append(" 条记录\n\n")
        for (m in msgs) {
            val dirTag = if (m.optString("direction") == "received") "接收" else "发送"
            val who = m.optString("senderName", if (dirTag == "接收") "对方设备" else "本机")
            val timeStr = df.format(Date(m.optLong("timestamp", System.currentTimeMillis())))
            if (m.optString("kind") == "file") {
                val sha = m.optString("sha256", "")
                val shaSuffix = if (sha.isNotEmpty()) " SHA-256:${sha.take(12)}" else ""
                sb.append("[$timeStr] [$dirTag] $who：[文件] ${m.optString("fileName")} (${m.optLong("size")} B)$shaSuffix\n")
            } else {
                sb.append("[$timeStr] [$dirTag] $who：${m.optString("text")}\n")
            }
        }
        val transcriptFile = File(dir, TRANSCRIPT_FILE)
        transcriptFile.writeText(sb.toString(), Charsets.UTF_8)
        try {
            MediaScannerConnection.scanFile(context, arrayOf(transcriptFile.absolutePath), arrayOf("text/plain"), null)
        } catch (_: Exception) {}
    }

    private fun buildPreview(msg: JSONObject?): String {
        if (msg == null) return "暂无消息"
        if (msg.optString("kind") == "file") return "[文件] ${msg.optString("fileName")}"
        val s = msg.optString("text", "").replace(Regex("\\s+"), " ").trim()
        return if (s.length > 64) "${s.substring(0, 64)}…" else s.ifEmpty { "空消息" }
    }

    @Synchronized
    fun listDialogsJson(): JSONObject {
        val dialogs = loadRegistry().sortedByDescending { it.updatedAt }
        val arr = JSONArray()
        for (d in dialogs) arr.put(metaToJson(d))
        return JSONObject().put("ok", true).put("baseDir", getBaseDir().absolutePath).put("dialogs", arr)
    }

    @Synchronized
    fun findDialog(chatId: String): ChatDialogMeta? = loadRegistry().firstOrNull { it.id == chatId }

    @Synchronized
    fun createDialog(rawName: String, preferredId: String = ""): JSONObject {
        val name = rawName.trim()
        require(name.isNotEmpty()) { "请输入对话框名称" }
        val list = loadRegistry()
        val now = System.currentTimeMillis()
        val id = if (preferredId.isNotBlank() && list.none { it.id == preferredId }) preferredId else UUID.randomUUID().toString()
        val folder = pickUniqueFolderName(name, "", list)
        val meta = ChatDialogMeta(
            id = id,
            name = name,
            folderName = folder,
            createdAt = now,
            updatedAt = now,
            messageCount = 0,
            lastPreview = "新建对话，可发送文字、图片、视频、音频及任意文件"
        )
        val dir = dialogDir(meta).apply { mkdirs() }
        writeMessagesRaw(meta, emptyList())
        writeTranscript(dir, meta.name, emptyList())
        list.add(0, meta)
        saveRegistry(list)
        return metaToJson(meta)
    }

    @Synchronized
    fun renameDialog(chatId: String, rawNewName: String): JSONObject {
        val newName = rawNewName.trim()
        require(newName.isNotEmpty()) { "对话框名称不能为空" }
        val list = loadRegistry()
        val meta = list.firstOrNull { it.id == chatId } ?: throw IllegalArgumentException("未找到该对话框")
        val oldDir = dialogDir(meta)
        val desired = sanitizeFolderName(newName)
        if (!desired.equals(meta.folderName, ignoreCase = true)) {
            val nextFolder = pickUniqueFolderName(newName, meta.id, list)
            val newDir = File(getBaseDir(), nextFolder)
            if (oldDir.exists()) {
                if (!oldDir.renameTo(newDir)) {
                    oldDir.copyRecursively(newDir, overwrite = true)
                    oldDir.deleteRecursively()
                }
            } else {
                newDir.mkdirs()
            }
            meta.folderName = nextFolder
        }
        meta.name = newName
        meta.updatedAt = System.currentTimeMillis()
        val newDir = dialogDir(meta)
        val msgs = readMessagesRaw(meta)
        var changed = false
        for (m in msgs) {
            if (m.optString("kind") == "file" && m.optString("fileName").isNotBlank()) {
                m.put("savedPath", File(newDir, m.getString("fileName")).absolutePath)
                changed = true
            }
        }
        if (changed) writeMessagesRaw(meta, msgs)
        writeTranscript(newDir, meta.name, msgs)
        saveRegistry(list)
        return metaToJson(meta)
    }

    @Synchronized
    fun deleteDialogs(chatIds: List<String>): Int {
        val idSet = chatIds.filter { it.isNotBlank() }.toSet()
        require(idSet.isNotEmpty()) { "请选择至少一个要删除的对话框" }
        val list = loadRegistry()
        var deleted = 0
        val kept = mutableListOf<ChatDialogMeta>()
        for (d in list) {
            if (d.id in idSet) {
                try {
                    dialogDir(d).deleteRecursively()
                } catch (_: Exception) {}
                deleted++
            } else {
                kept.add(d)
            }
        }
        saveRegistry(kept)
        return deleted
    }

    @Synchronized
    fun getOrCreateDialogForIncoming(chatId: String, chatName: String): ChatDialogMeta {
        val cleanName = chatName.trim().ifEmpty { "文件传输助手" }
        val list = loadRegistry()
        val found = (if (chatId.isNotBlank()) list.firstOrNull { it.id == chatId } else null)
            ?: list.firstOrNull { it.name == cleanName }
        if (found != null) {
            dialogDir(found).mkdirs()
            return found
        }
        val created = createDialog(cleanName, chatId)
        return findDialog(created.getString("id"))!!
    }

    @Synchronized
    fun getMessagesJson(chatId: String): JSONObject {
        val meta = findDialog(chatId) ?: throw IllegalArgumentException("未找到该对话框")
        val dir = dialogDir(meta).apply { mkdirs() }
        val msgs = readMessagesRaw(meta)
        val arr = JSONArray()
        for (m in msgs) arr.put(m)
        return JSONObject()
            .put("ok", true)
            .put("dialog", metaToJson(meta))
            .put("folderPath", dir.absolutePath)
            .put("messages", arr)
    }

    @Synchronized
    fun appendMessage(chatId: String, raw: JSONObject): Pair<ChatDialogMeta, JSONObject> {
        val list = loadRegistry()
        val meta = list.firstOrNull { it.id == chatId } ?: throw IllegalArgumentException("未找到该对话框")
        val dir = dialogDir(meta).apply { mkdirs() }
        val msgs = readMessagesRaw(meta)
        val msgId = raw.optString("id").ifBlank { UUID.randomUUID().toString() }
        msgs.firstOrNull { it.optString("id") == msgId }?.let { return meta to it }

        val kind = if (raw.optString("kind") == "file") "file" else "text"
        val fileName = if (kind == "file") raw.optString("fileName", "") else ""
        val message = JSONObject().apply {
            put("id", msgId)
            put("kind", kind)
            put("direction", if (raw.optString("direction") == "received") "received" else "sent")
            put("senderDeviceId", raw.optString("senderDeviceId", ""))
            put("senderName", raw.optString("senderName", "本机"))
            put("peerDeviceId", raw.optString("peerDeviceId", ""))
            put("peerName", raw.optString("peerName", ""))
            put("synced", raw.optBoolean("synced", false))
            put("timestamp", raw.optLong("timestamp", System.currentTimeMillis()))
            put("text", if (kind == "file") "" else raw.optString("text", ""))
            put("fileName", fileName)
            put("savedPath", if (kind == "file" && fileName.isNotBlank()) File(dir, fileName).absolutePath else "")
            put("size", if (kind == "file") raw.optLong("size", 0L) else 0L)
            put("mime", if (kind == "file") raw.optString("mime", "application/octet-stream") else "text/plain")
            put("sha256", raw.optString("sha256", ""))
            put("verified", raw.optBoolean("verified", false))
        }

        msgs.add(message)
        writeMessagesRaw(meta, msgs)
        writeTranscript(dir, meta.name, msgs)
        meta.updatedAt = message.getLong("timestamp")
        meta.messageCount = msgs.size
        meta.lastPreview = buildPreview(message)
        saveRegistry(list)
        return meta to message
    }

    @Synchronized
    fun updateMessageSync(chatId: String, messageId: String, synced: Boolean, peerDeviceId: String, peerName: String) {
        val meta = findDialog(chatId) ?: return
        val msgs = readMessagesRaw(meta)
        val m = msgs.firstOrNull { it.optString("id") == messageId } ?: return
        m.put("synced", synced)
        if (peerDeviceId.isNotBlank()) m.put("peerDeviceId", peerDeviceId)
        if (peerName.isNotBlank()) m.put("peerName", peerName)
        writeMessagesRaw(meta, msgs)
    }

    @Synchronized
    fun deleteMessage(chatId: String, messageId: String) {
        val list = loadRegistry()
        val meta = list.firstOrNull { it.id == chatId } ?: throw IllegalArgumentException("未找到该对话框")
        val dir = dialogDir(meta)
        val msgs = readMessagesRaw(meta)
        val idx = msgs.indexOfFirst { it.optString("id") == messageId }
        if (idx < 0) throw IllegalArgumentException("未找到该条消息")
        val removed = msgs.removeAt(idx)
        if (removed.optString("kind") == "file") {
            val fn = removed.optString("fileName", "")
            if (fn.isNotBlank()) {
                val target = resolveDialogFile(meta, fn)
                if (target.exists()) target.delete()
            }
        }
        writeMessagesRaw(meta, msgs)
        writeTranscript(dir, meta.name, msgs)
        meta.messageCount = msgs.size
        meta.lastPreview = buildPreview(msgs.lastOrNull())
        meta.updatedAt = System.currentTimeMillis()
        saveRegistry(list)
    }

    fun resolveDialogFile(meta: ChatDialogMeta, fileName: String): File {
        val rootCanon = dialogDir(meta).canonicalFile
        val clean = fileName.replace('\\', '/').trim()
        if (clean.isEmpty() || clean.contains("..") || clean.contains('/')) {
            throw SecurityException("非法文件名")
        }
        val target = File(rootCanon, clean).canonicalFile
        if (target.parentFile?.path != rootCanon.path) throw SecurityException("路径越权")
        return target
    }

    // ---------------- Android Native Clipboard Reader (Text / Images / Videos / Audio / Any URI) ----------------

    private fun readPrimaryClipOnMain(): ClipData? {
        var clip: ClipData? = null
        val latch = CountDownLatch(1)
        val run = Runnable {
            try {
                val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                if (cm != null && cm.hasPrimaryClip()) {
                    clip = cm.primaryClip
                }
            } catch (_: Exception) {
            } finally {
                latch.countDown()
            }
        }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            run.run()
        } else {
            Handler(Looper.getMainLooper()).post(run)
            latch.await(2, TimeUnit.SECONDS)
        }
        return clip
    }

    private fun queryUriMeta(uri: Uri): Triple<String, Long, String> {
        var name = ""
        var size = 0L
        val mime = try {
            context.contentResolver.getType(uri) ?: "application/octet-stream"
        } catch (_: Exception) {
            "application/octet-stream"
        }
        if (uri.scheme == "file" && !uri.path.isNullOrBlank()) {
            val f = File(uri.path!!)
            return Triple(f.name, f.length(), mime)
        }
        try {
            context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { c ->
                if (c.moveToFirst()) {
                    val nameIdx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    val sizeIdx = c.getColumnIndex(OpenableColumns.SIZE)
                    if (nameIdx >= 0) name = c.getString(nameIdx) ?: ""
                    if (sizeIdx >= 0 && !c.isNull(sizeIdx)) size = c.getLong(sizeIdx)
                }
            }
        } catch (_: Exception) {}
        if (name.isBlank()) {
            val ext = MimeTypeMap.getSingleton().getExtensionFromMimeType(mime)?.let { ".$it" } ?: ".bin"
            val ts = SimpleDateFormat("yyyyMMdd_HHmmss", Locale.US).format(Date())
            val prefix = when {
                mime.startsWith("image/") -> "剪贴板图片_"
                mime.startsWith("video/") -> "剪贴板视频_"
                mime.startsWith("audio/") -> "剪贴板音频_"
                else -> "剪贴板文件_"
            }
            name = "$prefix$ts$ext"
        }
        return Triple(name, size, mime)
    }

    fun inspectClipboardJson(): JSONObject {
        val clip = readPrimaryClipOnMain() ?: return JSONObject().put("ok", true).put("kind", "empty")
        val uriItems = JSONArray()
        val textParts = mutableListOf<String>()
        for (i in 0 until clip.itemCount) {
            val item = clip.getItemAt(i)
            val uri = item.uri
            if (uri != null) {
                val (name, size, mime) = queryUriMeta(uri)
                uriItems.put(JSONObject().apply {
                    put("name", name)
                    put("size", size)
                    put("mime", mime)
                    put("isDir", false)
                })
            } else {
                val t = item.coerceToText(context)?.toString() ?: ""
                if (t.isNotBlank()) textParts.add(t)
            }
        }
        if (uriItems.length() > 0) {
            return JSONObject().put("ok", true).put("kind", "files").put("items", uriItems)
        }
        val combinedText = textParts.joinToString("\n").trim()
        if (combinedText.isNotEmpty()) {
            return JSONObject().put("ok", true).put("kind", "text").put("text", combinedText)
        }
        return JSONObject().put("ok", true).put("kind", "empty")
    }

    data class ExtractedClipResult(
        val kind: String,
        val text: String = "",
        val savedFiles: List<Triple<File, String, String>> = emptyList(), // (file, sha256, mime)
        val error: String = ""
    )

    fun extractClipboardToDialogDir(destDir: File): ExtractedClipResult {
        destDir.mkdirs()
        val clip = readPrimaryClipOnMain() ?: return ExtractedClipResult("empty")
        val saved = mutableListOf<Triple<File, String, String>>()
        val textParts = mutableListOf<String>()
        var lastUriError = ""

        for (i in 0 until clip.itemCount) {
            val item = clip.getItemAt(i)
            val uri = item.uri
            if (uri != null) {
                try {
                    val (name, _, mime) = queryUriMeta(uri)
                    val target = deduplicateFile(destDir, name)
                    val tmp = File(destDir, "airlink_tmp_${UUID.randomUUID().toString().take(8)}.airlink.tmp")
                    val md = MessageDigest.getInstance("SHA-256")
                    val input = if (uri.scheme == "file" && !uri.path.isNullOrBlank()) {
                        FileInputStream(File(uri.path!!))
                    } else {
                        context.contentResolver.openInputStream(uri)
                    } ?: throw SecurityException("无法打开剪贴板文件流")

                    input.use { ins ->
                        FileOutputStream(tmp).use { fos ->
                            val buf = ByteArray(65536)
                            while (true) {
                                val n = ins.read(buf)
                                if (n <= 0) break
                                fos.write(buf, 0, n)
                                md.update(buf, 0, n)
                            }
                            fos.flush()
                        }
                    }
                    if (!tmp.renameTo(target)) {
                        tmp.copyTo(target, overwrite = true)
                        tmp.delete()
                    }
                    val sha = md.digest().joinToString("") { "%02x".format(it) }
                    try {
                        val scanMime = mime.takeIf { it != "application/octet-stream" }
                        MediaScannerConnection.scanFile(context, arrayOf(target.absolutePath), scanMime?.let { arrayOf(it) }, null)
                    } catch (_: Exception) {}
                    saved.add(Triple(target, sha, mime))
                } catch (e: Exception) {
                    lastUriError = e.message ?: "剪贴板文件读取失败"
                }
            } else {
                val t = item.coerceToText(context)?.toString() ?: ""
                if (t.isNotBlank()) textParts.add(t)
            }
        }

        if (saved.isNotEmpty()) return ExtractedClipResult("files", savedFiles = saved)
        val combinedText = textParts.joinToString("\n").trim()
        if (combinedText.isNotEmpty()) return ExtractedClipResult("text", text = combinedText)
        if (lastUriError.isNotBlank()) {
            return ExtractedClipResult("error", error = "剪贴板文件授权已过期或不支持直接读取（$lastUriError），请使用下方“发送文件”按钮选择")
        }
        return ExtractedClipResult("empty")
    }
}
