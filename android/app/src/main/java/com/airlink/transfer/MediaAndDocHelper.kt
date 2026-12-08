package com.airlink.transfer

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.ImageDecoder
import android.media.MediaMetadataRetriever
import android.os.Build
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.security.MessageDigest
import java.util.Locale
import java.util.zip.ZipInputStream

object MediaAndDocHelper {
    private const val MAX_OFFICE_BYTES = 25L * 1024L * 1024L

    fun getOrCreateThumbnail(context: Context, file: File, mime: String, maxSize: Int = 320): File? {
        if (!file.exists() || !file.isFile) return null
        val isImage = mime.startsWith("image/")
        val isVideo = mime.startsWith("video/")
        if (!isImage && !isVideo) return null

        val cacheDir = File(context.cacheDir, "airlink_thumbs").apply { mkdirs() }
        val key = sha1Hex("${file.absolutePath}|${file.length()}|${file.lastModified()}|$maxSize")
        val cached = File(cacheDir, "$key.jpg")
        if (cached.exists() && cached.length() > 0) return cached

        val bmp: Bitmap? = try {
            if (isImage) decodeImageThumb(file, maxSize) else decodeVideoThumb(file, maxSize)
        } catch (_: Exception) {
            null
        }
        if (bmp == null) return null

        return try {
            val tmp = File(cacheDir, "$key.tmp")
            FileOutputStream(tmp).use { fos ->
                bmp.compress(Bitmap.CompressFormat.JPEG, 78, fos)
            }
            bmp.recycle()
            tmp.renameTo(cached)
            cached
        } catch (_: Exception) {
            bmp.recycle()
            null
        }
    }

    private fun decodeImageThumb(file: File, maxSize: Int): Bitmap? {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            val source = ImageDecoder.createSource(file)
            return ImageDecoder.decodeBitmap(source) { decoder, info, _ ->
                val w = info.size.width
                val h = info.size.height
                if (w > 0 && h > 0) {
                    val scale = minOf(1.0, maxSize.toDouble() / maxOf(w, h).toDouble())
                    val tw = maxOf(1, (w * scale).toInt())
                    val th = maxOf(1, (h * scale).toInt())
                    decoder.setTargetSize(tw, th)
                }
                decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
            }
        }
        val opts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(file.absolutePath, opts)
        var sample = 1
        val maxDim = maxOf(opts.outWidth, opts.outHeight)
        while (maxDim / sample > maxSize * 2) sample *= 2
        val decodeOpts = BitmapFactory.Options().apply { inSampleSize = sample }
        val raw = BitmapFactory.decodeFile(file.absolutePath, decodeOpts) ?: return null
        return scaleDown(raw, maxSize)
    }

    private fun decodeVideoThumb(file: File, maxSize: Int): Bitmap? {
        val mmr = MediaMetadataRetriever()
        return try {
            mmr.setDataSource(file.absolutePath)
            val bmp = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
                mmr.getScaledFrameAtTime(1_000_000L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC, maxSize, maxSize)
                    ?: mmr.getScaledFrameAtTime(0L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC, maxSize, maxSize)
            } else {
                val frame = mmr.getFrameAtTime(1_000_000L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
                    ?: mmr.getFrameAtTime(0L)
                frame?.let { scaleDown(it, maxSize) }
            }
            bmp
        } finally {
            try { mmr.release() } catch (_: Exception) {}
        }
    }

    private fun scaleDown(src: Bitmap, maxSize: Int): Bitmap {
        val maxDim = maxOf(src.width, src.height)
        if (maxDim <= maxSize) return src
        val ratio = maxSize.toFloat() / maxDim.toFloat()
        val w = maxOf(1, (src.width * ratio).toInt())
        val h = maxOf(1, (src.height * ratio).toInt())
        val scaled = Bitmap.createScaledBitmap(src, w, h, true)
        if (scaled != src) src.recycle()
        return scaled
    }

    private fun sha1Hex(s: String): String =
        MessageDigest.getInstance("SHA-1").digest(s.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }

    // ---------------- Offline Office Document Parser (.docx / .xlsx / .pptx / .csv) ----------------

    fun buildDocumentPreview(file: File): JSONObject {
        if (!file.exists() || !file.isFile) throw IllegalArgumentException("文档不存在")
        if (file.length() > MAX_OFFICE_BYTES) throw IllegalArgumentException("文档体积超过 25 MB，建议直接无损下载后查看")
        val ext = file.extension.lowercase(Locale.ROOT)
        if (ext == "csv") {
            val lines = file.readText(Charsets.UTF_8).split(Regex("\\r?\\n")).filter { it.isNotEmpty() }.take(400)
            val rows = JSONArray()
            for (line in lines) {
                val row = JSONArray()
                for (cell in line.split(',')) row.put(cell.trim().removeSurrounding("\""))
                rows.put(row)
            }
            val sheet = JSONObject().put("name", file.name).put("rows", rows)
            return JSONObject().put("ok", true).put("kind", "xlsx").put("sheets", JSONArray().put(sheet))
        }

        val entries = readZipTextEntries(file)
        return when (ext) {
            "docx" -> parseDocx(entries)
            "xlsx" -> parseXlsx(entries)
            "pptx" -> parsePptx(entries)
            else -> throw IllegalArgumentException("暂不支持在线解析此文档格式 (.$ext)")
        }
    }

    private fun readZipTextEntries(file: File): Map<String, String> {
        val map = linkedMapOf<String, String>()
        ZipInputStream(FileInputStream(file)).use { zis ->
            val buf = ByteArray(16384)
            while (true) {
                val entry = zis.nextEntry ?: break
                val name = entry.name
                if (!entry.isDirectory && (name.endsWith(".xml", ignoreCase = true))) {
                    val baos = ByteArrayOutputStream()
                    var total = 0
                    while (true) {
                        val n = zis.read(buf)
                        if (n <= 0) break
                        total += n
                        if (total > 8 * 1024 * 1024) break
                        baos.write(buf, 0, n)
                    }
                    map[name] = baos.toString("UTF-8")
                }
                zis.closeEntry()
            }
        }
        return map
    }

    private fun decodeXml(s: String): String = s
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")

    private fun extractTagText(xml: String, tag: String): String {
        val regex = Regex("<$tag(?:\\s[^>]*)?>([\\s\\S]*?)</$tag>")
        val sb = StringBuilder()
        for (m in regex.findAll(xml)) sb.append(decodeXml(m.groupValues[1]))
        return sb.toString()
    }

    private fun parseDocx(entries: Map<String, String>): JSONObject {
        val xml = entries["word/document.xml"] ?: throw IllegalArgumentException("未找到 Word 正文内容")
        val blocks = JSONArray()
        val tokenRe = Regex("<w:tbl\\b[\\s\\S]*?</w:tbl>|<w:p\\b[\\s\\S]*?</w:p>")
        val rowRe = Regex("<w:tr\\b[\\s\\S]*?</w:tr>")
        val cellRe = Regex("<w:tc\\b[\\s\\S]*?</w:tc>")
        val pRe = Regex("<w:p\\b[\\s\\S]*?</w:p>")
        val headingRe = Regex("<w:pStyle\\s+[^>]*w:val=\"(Heading|Title|\\d)", RegexOption.IGNORE_CASE)

        for (m in tokenRe.findAll(xml)) {
            if (blocks.length() >= 1500) break
            val chunk = m.value
            if (chunk.startsWith("<w:tbl")) {
                val rows = JSONArray()
                for (rm in rowRe.findAll(chunk)) {
                    if (rows.length() >= 200) break
                    val cells = JSONArray()
                    for (cm in cellRe.findAll(rm.value)) {
                        val pTexts = pRe.findAll(cm.value).map { extractTagText(it.value, "w:t").trim() }.filter { it.isNotEmpty() }.toList()
                        cells.put(pTexts.joinToString("\n"))
                    }
                    if (cells.length() > 0) rows.put(cells)
                }
                if (rows.length() > 0) blocks.put(JSONObject().put("type", "table").put("rows", rows))
            } else {
                val text = extractTagText(chunk, "w:t").trim()
                if (text.isNotEmpty()) {
                    val isHead = headingRe.containsMatchIn(chunk)
                    blocks.put(JSONObject().put("type", if (isHead) "heading" else "p").put("text", text))
                }
            }
        }
        return JSONObject().put("ok", true).put("kind", "docx").put("blocks", blocks)
    }

    private fun colToIndex(letters: String): Int {
        var idx = 0
        for (ch in letters) idx = idx * 26 + (ch.code - 64)
        return idx - 1
    }

    private fun parseXlsx(entries: Map<String, String>): JSONObject {
        val shared = mutableListOf<String>()
        entries["xl/sharedStrings.xml"]?.let { ss ->
            for (m in Regex("<si\\b[\\s\\S]*?</si>").findAll(ss)) {
                shared.add(extractTagText(m.value, "t"))
            }
        }
        val names = mutableListOf<String>()
        entries["xl/workbook.xml"]?.let { wb ->
            for (m in Regex("<sheet\\s+[^>]*name=\"([^\"]+)\"").findAll(wb)) {
                names.add(decodeXml(m.groupValues[1]))
            }
        }
        val sheetPaths = entries.keys
            .filter { Regex("^xl/worksheets/sheet\\d+\\.xml$", RegexOption.IGNORE_CASE).matches(it) }
            .sortedBy { Regex("\\d+").find(it)?.value?.toIntOrNull() ?: 0 }

        val sheets = JSONArray()
        val rowRe = Regex("<row\\b[\\s\\S]*?</row>")
        val cellRe = Regex("<c\\b([^>]*)>([\\s\\S]*?)</c>")
        val refRe = Regex("\\br=\"([A-Z]+)\\d+\"", RegexOption.IGNORE_CASE)
        val typeRe = Regex("\\bt=\"([^\"]+)\"")
        val vRe = Regex("<v>([\\s\\S]*?)</v>")

        sheetPaths.take(12).forEachIndexed { idx, sp ->
            val xml = entries[sp] ?: return@forEachIndexed
            val rows = JSONArray()
            for (rm in rowRe.findAll(xml)) {
                if (rows.length() >= 400) break
                val rowList = mutableListOf<String>()
                for (cm in cellRe.findAll(rm.value)) {
                    val attrs = cm.groupValues[1]
                    val inner = cm.groupValues[2]
                    val colIdx = refRe.find(attrs)?.groupValues?.get(1)?.uppercase(Locale.ROOT)?.let { colToIndex(it) } ?: rowList.size
                    val t = typeRe.find(attrs)?.groupValues?.get(1) ?: ""
                    val value = when (t) {
                        "s" -> vRe.find(inner)?.groupValues?.get(1)?.toIntOrNull()?.let { shared.getOrNull(it) } ?: ""
                        "inlineStr" -> extractTagText(inner, "t")
                        else -> vRe.find(inner)?.groupValues?.get(1)?.let { decodeXml(it) } ?: ""
                    }
                    while (rowList.size < minOf(colIdx, 60)) rowList.add("")
                    if (colIdx < 60) {
                        if (colIdx < rowList.size) rowList[colIdx] = value else rowList.add(value)
                    }
                }
                if (rowList.any { it.isNotEmpty() }) {
                    val arr = JSONArray()
                    for (c in rowList) arr.put(c)
                    rows.put(arr)
                }
            }
            sheets.put(JSONObject().put("name", names.getOrElse(idx) { "工作表 ${idx + 1}" }).put("rows", rows))
        }
        return JSONObject().put("ok", true).put("kind", "xlsx").put("sheets", sheets)
    }

    private fun parsePptx(entries: Map<String, String>): JSONObject {
        val slidePaths = entries.keys
            .filter { Regex("^ppt/slides/slide\\d+\\.xml$", RegexOption.IGNORE_CASE).matches(it) }
            .sortedBy { Regex("\\d+").find(it)?.value?.toIntOrNull() ?: 0 }

        val slides = JSONArray()
        val pRe = Regex("<a:p\\b[\\s\\S]*?</a:p>")
        slidePaths.take(100).forEachIndexed { idx, sp ->
            val xml = entries[sp] ?: return@forEachIndexed
            val lines = JSONArray()
            for (pm in pRe.findAll(xml)) {
                val txt = extractTagText(pm.value, "a:t").trim()
                if (txt.isNotEmpty()) lines.put(txt)
            }
            slides.put(JSONObject().put("index", idx + 1).put("lines", lines))
        }
        return JSONObject().put("ok", true).put("kind", "pptx").put("slides", slides)
    }
}
