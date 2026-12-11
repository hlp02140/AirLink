package com.airlink.transfer

import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.LauncherApps
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.drawable.BitmapDrawable
import android.graphics.drawable.Drawable
import android.os.Build
import android.os.Process
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.util.UUID
import java.util.zip.CRC32
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

object InstalledAppsHelper {
    private fun sanitizeFileBase(raw: String): String {
        val cleaned = raw.replace(Regex("[\\x00-\\x1f<>:\"/\\\\|?*]"), "_")
            .trimEnd(' ', '.')
            .trim()
        return cleaned.ifEmpty { "App" }.take(48)
    }

    private fun getInstalledPackagesCompat(pm: PackageManager): List<PackageInfo> {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            pm.getInstalledPackages(PackageManager.PackageInfoFlags.of(0L))
        } else {
            @Suppress("DEPRECATION")
            pm.getInstalledPackages(0)
        }
    }

    private fun getPackageInfoCompat(pm: PackageManager, packageName: String): PackageInfo {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            pm.getPackageInfo(packageName, PackageManager.PackageInfoFlags.of(0L))
        } else {
            @Suppress("DEPRECATION")
            pm.getPackageInfo(packageName, 0)
        }
    }

    private fun apkFilesFor(appInfo: ApplicationInfo): List<File> {
        val list = mutableListOf<File>()
        appInfo.publicSourceDir?.let { p ->
            val f = File(p)
            if (f.exists() && f.isFile) list.add(f)
        }
        appInfo.splitPublicSourceDirs?.forEach { p ->
            val f = File(p)
            if (f.exists() && f.isFile) list.add(f)
        }
        return list
    }

    fun listInstalledApps(context: Context, includeSystem: Boolean = false): JSONArray {
        val pm = context.packageManager
        val pkgMap = LinkedHashMap<String, PackageInfo>()
        try {
            for (pi in getInstalledPackagesCompat(pm)) {
                pkgMap[pi.packageName] = pi
            }
        } catch (_: Exception) {}

        // Merge LauncherApps & queryIntentActivities for OEM ROMs (vivo/MIUI/ColorOS) where getInstalledPackages may be filtered
        try {
            val launcherIntent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
            val activities = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                pm.queryIntentActivities(launcherIntent, PackageManager.ResolveInfoFlags.of(PackageManager.MATCH_ALL.toLong()))
            } else {
                @Suppress("DEPRECATION")
                pm.queryIntentActivities(launcherIntent, PackageManager.MATCH_ALL)
            }
            for (ri in activities) {
                val pkg = ri.activityInfo?.packageName ?: continue
                if (!pkgMap.containsKey(pkg)) {
                    try { pkgMap[pkg] = getPackageInfoCompat(pm, pkg) } catch (_: Exception) {}
                }
            }
        } catch (_: Exception) {}

        try {
            val la = context.getSystemService(Context.LAUNCHER_APPS_SERVICE) as? LauncherApps
            la?.getActivityList(null, Process.myUserHandle())?.forEach { info ->
                val pkg = info.applicationInfo?.packageName ?: return@forEach
                if (!pkgMap.containsKey(pkg)) {
                    try { pkgMap[pkg] = getPackageInfoCompat(pm, pkg) } catch (_: Exception) {}
                }
            }
        } catch (_: Exception) {}

        data class Entry(
            val pkg: String,
            val name: String,
            val versionName: String,
            val size: Long,
            val lastUpdateTime: Long,
            val isSystem: Boolean,
            val isSplit: Boolean,
            val exportFileName: String
        )

        val entries = mutableListOf<Entry>()
        for (pi in pkgMap.values) {
            val ai = pi.applicationInfo ?: continue
            val isSystem = (ai.flags and ApplicationInfo.FLAG_SYSTEM) != 0 &&
                (ai.flags and ApplicationInfo.FLAG_UPDATED_SYSTEM_APP) == 0
            if (isSystem && !includeSystem) continue

            val files = apkFilesFor(ai)
            if (files.isEmpty()) continue
            val totalSize = files.sumOf { it.length() }
            if (totalSize <= 0L) continue

            val label = try {
                pm.getApplicationLabel(ai)?.toString()?.trim().orEmpty()
            } catch (_: Exception) {
                ""
            }.ifEmpty { pi.packageName }
            val ver = (pi.versionName ?: "").trim()
            val isSplit = files.size > 1
            val verSuffix = if (ver.isNotEmpty()) "_v${sanitizeFileBase(ver).take(20)}" else ""
            val ext = if (isSplit) ".apks" else ".apk"
            val exportName = "${sanitizeFileBase(label)}$verSuffix$ext"

            entries.add(
                Entry(
                    pkg = pi.packageName,
                    name = label,
                    versionName = ver,
                    size = totalSize,
                    lastUpdateTime = pi.lastUpdateTime,
                    isSystem = isSystem,
                    isSplit = isSplit,
                    exportFileName = exportName
                )
            )
        }

        entries.sortWith(compareByDescending<Entry> { it.lastUpdateTime }.thenBy { it.name.lowercase() })

        val arr = JSONArray()
        for (e in entries) {
            arr.put(JSONObject().apply {
                put("packageName", e.pkg)
                put("name", e.name)
                put("versionName", e.versionName)
                put("size", e.size)
                put("lastUpdateTime", e.lastUpdateTime)
                put("isSystem", e.isSystem)
                put("isSplit", e.isSplit)
                put("fileName", e.exportFileName)
            })
        }
        return arr
    }

    fun getOrCreateIconFile(context: Context, packageName: String): File? {
        return try {
            val pm = context.packageManager
            val pi = getPackageInfoCompat(pm, packageName)
            val cacheDir = File(context.cacheDir, "app_icons").apply { mkdirs() }
            val safePkg = packageName.replace(Regex("[^a-zA-Z0-9._-]"), "_")
            val outFile = File(cacheDir, "${safePkg}_${pi.lastUpdateTime}.png")
            if (outFile.exists() && outFile.length() > 0L) return outFile

            val drawable: Drawable = pm.getApplicationIcon(packageName)
            val bmp = drawableToBitmap(drawable, 96)
            val tmp = File(cacheDir, "${safePkg}_${UUID.randomUUID().toString().take(6)}.tmp")
            FileOutputStream(tmp).use { fos ->
                bmp.compress(Bitmap.CompressFormat.PNG, 100, fos)
                fos.flush()
            }
            if (!tmp.renameTo(outFile)) {
                tmp.copyTo(outFile, overwrite = true)
                tmp.delete()
            }
            outFile
        } catch (_: Exception) {
            null
        }
    }

    private fun drawableToBitmap(drawable: Drawable, sizePx: Int): Bitmap {
        if (drawable is BitmapDrawable && drawable.bitmap != null) {
            return Bitmap.createScaledBitmap(drawable.bitmap, sizePx, sizePx, true)
        }
        val bmp = Bitmap.createBitmap(sizePx, sizePx, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bmp)
        drawable.setBounds(0, 0, sizePx, sizePx)
        drawable.draw(canvas)
        return bmp
    }

    data class PreparedAppExport(
        val file: File,
        val fileName: String,
        val isSplit: Boolean,
        val isTemporary: Boolean,
        val appName: String
    )

    fun prepareExport(context: Context, packageName: String): PreparedAppExport {
        val pm = context.packageManager
        val pi = getPackageInfoCompat(pm, packageName)
        val ai = pi.applicationInfo ?: throw IllegalArgumentException("无法读取该应用信息")
        val files = apkFilesFor(ai)
        if (files.isEmpty()) throw IllegalArgumentException("无法读取该应用的安装包文件")

        val label = try {
            pm.getApplicationLabel(ai)?.toString()?.trim().orEmpty()
        } catch (_: Exception) {
            ""
        }.ifEmpty { packageName }
        val ver = (pi.versionName ?: "").trim()
        val verSuffix = if (ver.isNotEmpty()) "_v${sanitizeFileBase(ver).take(20)}" else ""

        if (files.size == 1) {
            val name = "${sanitizeFileBase(label)}$verSuffix.apk"
            return PreparedAppExport(files[0], name, false, false, label)
        }

        // Split APKs -> package all APK splits using zero-compression STORED ZIP (.apks)
        val exportName = "${sanitizeFileBase(label)}$verSuffix.apks"
        val tmpDir = File(context.cacheDir, "apk_exports").apply { mkdirs() }
        val tmpZip = File(tmpDir, "airlink_split_${UUID.randomUUID().toString().take(8)}.apks")
        ZipOutputStream(BufferedOutputStream(FileOutputStream(tmpZip), 65536)).use { zos ->
            zos.setLevel(0)
            val usedNames = hashSetOf<String>()
            for ((idx, src) in files.withIndex()) {
                var entryName = src.name.ifBlank { if (idx == 0) "base.apk" else "split_$idx.apk" }
                if (!usedNames.add(entryName)) entryName = "split_${idx}_$entryName"

                val crc = computeCrc32(src)
                val entry = ZipEntry(entryName).apply {
                    method = ZipEntry.STORED
                    size = src.length()
                    compressedSize = src.length()
                    this.crc = crc
                }
                zos.putNextEntry(entry)
                FileInputStream(src).use { fis ->
                    val buf = ByteArray(65536)
                    while (true) {
                        val n = fis.read(buf)
                        if (n <= 0) break
                        zos.write(buf, 0, n)
                    }
                }
                zos.closeEntry()
            }
            zos.flush()
        }
        return PreparedAppExport(tmpZip, exportName, true, true, label)
    }

    private fun computeCrc32(file: File): Long {
        val crc = CRC32()
        FileInputStream(file).use { fis ->
            val buf = ByteArray(65536)
            while (true) {
                val n = fis.read(buf)
                if (n <= 0) break
                crc.update(buf, 0, n)
            }
        }
        return crc.value
    }
}
