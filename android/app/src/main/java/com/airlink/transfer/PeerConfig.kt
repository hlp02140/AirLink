package com.airlink.transfer

import android.annotation.SuppressLint
import android.content.Context
import android.os.Build
import android.os.Environment
import android.provider.Settings
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.SecureRandom
import java.util.Locale
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

data class SharedRoot(
    val id: String,
    val name: String,
    val path: String,
    val kind: String = "folder"
)

data class AuthorizedClient(
    val token: String,
    val deviceId: String,
    var deviceName: String,
    var platform: String,
    var permission: String,
    val createdAt: Long,
    var lastSeenAt: Long
)

data class TrustedPeer(
    val deviceId: String,
    var deviceName: String,
    var platform: String,
    var host: String,
    var port: Int,
    var token: String,
    var permission: String,
    var updatedAt: Long
)

data class PendingPairRequest(
    val requestId: String,
    val deviceId: String,
    val deviceName: String,
    val platform: String,
    val ip: String,
    val requestedPermission: String,
    val createdAt: Long,
    var status: String = "pending",
    var token: String? = null,
    var permission: String? = null
)

class PeerConfig(private val context: Context) {
    companion object {
        const val PROTOCOL_VERSION = "airlink-v1"
        const val APP_VERSION = "1.7.0"
        const val REPO_URL = "https://github.com/hlp02140/AirLink"
        const val DEFAULT_HTTP_PORT = 52384
        const val DISCOVERY_UDP_PORT = 52385
    }

    private val random = SecureRandom()
    private val configFile = File(context.filesDir, "airlink_config.json")

    @SuppressLint("HardwareIds")
    private fun stableAndroidDeviceId(): String {
        val aid = try {
            Settings.Secure.getString(context.contentResolver, Settings.Secure.ANDROID_ID)
        } catch (_: Exception) {
            null
        }
        return if (!aid.isNullOrBlank()) {
            UUID.nameUUIDFromBytes("airlink-android-$aid".toByteArray(Charsets.UTF_8)).toString()
        } else {
            UUID.randomUUID().toString()
        }
    }

    private fun peerIdentityKey(name: String, platform: String): String =
        "${platform.trim().lowercase(Locale.ROOT)}::${name.trim().lowercase(Locale.ROOT)}"

    @Volatile var deviceId: String = stableAndroidDeviceId()
    @Volatile var deviceName: String = "${Build.MANUFACTURER} ${Build.MODEL}".trim().ifEmpty { "Android 手机" }
    @Volatile var allowWrite: Boolean = true
    @Volatile var syncDeleteTransfers: Boolean = false
    @Volatile var mode: String = "lan"
    @Volatile var receiveDir: String = ""
    @Volatile var hotspotSsid: String = ""
    @Volatile var hotspotPassword: String = ""

    val localToken: String = randomToken()
    @Volatile var currentPin: String = randomPin()
    @Volatile var qrToken: String = randomToken()

    val sharedRoots = mutableListOf<SharedRoot>()
    val authorizedClients = ConcurrentHashMap<String, AuthorizedClient>()
    val trustedPeers = ConcurrentHashMap<String, TrustedPeer>()
    val pendingRequests = ConcurrentHashMap<String, PendingPairRequest>()
    val transfers = mutableListOf<JSONObject>()

    init {
        load()
    }

    private fun randomPin(): String = (100000 + random.nextInt(900000)).toString()

    private fun randomToken(): String {
        val bytes = ByteArray(24)
        random.nextBytes(bytes)
        return android.util.Base64.encodeToString(
            bytes,
            android.util.Base64.URL_SAFE or android.util.Base64.NO_WRAP or android.util.Base64.NO_PADDING
        )
    }

    private fun defaultExternalStorage(): File {
        val ext = Environment.getExternalStorageDirectory()
        return if (ext != null && ext.exists()) ext else context.filesDir
    }

    private fun defaultRoots(recv: File): List<SharedRoot> {
        val ext = defaultExternalStorage()
        val list = mutableListOf(
            SharedRoot("storage", "手机内部存储", ext.absolutePath, "drive"),
            SharedRoot("receive", "轻传接收文件夹", recv.absolutePath, "folder")
        )
        val extra = listOf(
            Triple("dcim", "相册 (DCIM)", File(ext, "DCIM")),
            Triple("download", "下载 (Download)", File(ext, "Download")),
            Triple("documents", "文档 (Documents)", File(ext, "Documents")),
            Triple("pictures", "图片 (Pictures)", File(ext, "Pictures"))
        )
        for ((id, label, dir) in extra) {
            if (dir.exists() && dir.isDirectory) {
                list.add(SharedRoot(id, label, dir.absolutePath, "folder"))
            }
        }
        return list
    }

    @Synchronized
    private fun load() {
        val ext = defaultExternalStorage()
        val defaultRecv = File(File(ext, "Download"), "AirLink")
        defaultRecv.mkdirs()
        receiveDir = defaultRecv.absolutePath

        if (configFile.exists()) {
            try {
                val obj = JSONObject(configFile.readText(Charsets.UTF_8))
                deviceId = obj.optString("deviceId", deviceId).ifBlank { deviceId }
                deviceName = obj.optString("deviceName", deviceName).ifBlank { deviceName }
                allowWrite = obj.optBoolean("allowWrite", true)
                syncDeleteTransfers = obj.optBoolean("syncDeleteTransfers", false)
                mode = if (obj.optString("mode") == "hotspot") "hotspot" else "lan"
                receiveDir = obj.optString("receiveDir", receiveDir).ifBlank { receiveDir }
                hotspotSsid = obj.optString("hotspotSsid", "")
                hotspotPassword = obj.optString("hotspotPassword", "")

                obj.optJSONArray("sharedRoots")?.let { arr ->
                    sharedRoots.clear()
                    for (i in 0 until arr.length()) {
                        val r = arr.getJSONObject(i)
                        sharedRoots.add(
                            SharedRoot(
                                r.getString("id"),
                                r.getString("name"),
                                r.getString("path"),
                                r.optString("kind", "folder")
                            )
                        )
                    }
                }

                obj.optJSONObject("authorizedClients")?.let { map ->
                    val keys = map.keys()
                    while (keys.hasNext()) {
                        val tok = keys.next()
                        val c = map.getJSONObject(tok)
                        authorizedClients[tok] = AuthorizedClient(
                            token = tok,
                            deviceId = c.getString("deviceId"),
                            deviceName = c.optString("deviceName", "已授权设备"),
                            platform = c.optString("platform", "unknown"),
                            permission = c.optString("permission", "write"),
                            createdAt = c.optLong("createdAt", System.currentTimeMillis()),
                            lastSeenAt = c.optLong("lastSeenAt", System.currentTimeMillis())
                        )
                    }
                }

                obj.optJSONObject("trustedPeers")?.let { map ->
                    val keys = map.keys()
                    while (keys.hasNext()) {
                        val id = keys.next()
                        val p = map.getJSONObject(id)
                        trustedPeers[id] = TrustedPeer(
                            deviceId = id,
                            deviceName = p.optString("deviceName", "已配对设备"),
                            platform = p.optString("platform", "unknown"),
                            host = p.optString("host", ""),
                            port = p.optInt("port", DEFAULT_HTTP_PORT),
                            token = p.optString("token", ""),
                            permission = p.optString("permission", "write"),
                            updatedAt = p.optLong("updatedAt", System.currentTimeMillis())
                        )
                    }
                }

                obj.optJSONArray("transfers")?.let { arr ->
                    transfers.clear()
                    for (i in 0 until minOf(arr.length(), 200)) {
                        transfers.add(arr.getJSONObject(i))
                    }
                }
            } catch (_: Exception) {
                // Fall back to fresh defaults if config file was corrupted
            }
        }

        File(receiveDir).mkdirs()
        if (sharedRoots.isEmpty()) {
            sharedRoots.addAll(defaultRoots(File(receiveDir)))
        }
        dedupeLoadedMaps()
        save()
    }

    private fun dedupeLoadedMaps() {
        // Keep newest entry when duplicate (deviceName, platform) exist from older reinstalls
        val seenPeers = hashSetOf<String>()
        val sortedPeers = trustedPeers.entries.sortedByDescending { it.value.updatedAt }
        for ((id, peer) in sortedPeers) {
            val k = peerIdentityKey(peer.deviceName, peer.platform)
            if (peer.deviceName.isNotBlank() && !seenPeers.add(k)) {
                trustedPeers.remove(id)
            }
        }
        val seenClients = hashSetOf<String>()
        val sortedClients = authorizedClients.entries.sortedByDescending { it.value.lastSeenAt }
        for ((tok, client) in sortedClients) {
            val k = peerIdentityKey(client.deviceName, client.platform)
            if (client.deviceName.isNotBlank() && !seenClients.add(k)) {
                authorizedClients.remove(tok)
            }
        }
    }

    @Synchronized
    fun save() {
        val rootObj = JSONObject().apply {
            put("deviceId", deviceId)
            put("deviceName", deviceName)
            put("allowWrite", allowWrite)
            put("syncDeleteTransfers", syncDeleteTransfers)
            put("mode", mode)
            put("receiveDir", receiveDir)
            put("hotspotSsid", hotspotSsid)
            put("hotspotPassword", hotspotPassword)

            val rootsArr = JSONArray()
            for (r in sharedRoots) {
                rootsArr.put(JSONObject().apply {
                    put("id", r.id)
                    put("name", r.name)
                    put("path", r.path)
                    put("kind", r.kind)
                })
            }
            put("sharedRoots", rootsArr)

            val clientsObj = JSONObject()
            for ((tok, c) in authorizedClients) {
                clientsObj.put(tok, JSONObject().apply {
                    put("token", c.token)
                    put("deviceId", c.deviceId)
                    put("deviceName", c.deviceName)
                    put("platform", c.platform)
                    put("permission", c.permission)
                    put("createdAt", c.createdAt)
                    put("lastSeenAt", c.lastSeenAt)
                })
            }
            put("authorizedClients", clientsObj)

            val peersObj = JSONObject()
            for ((id, p) in trustedPeers) {
                peersObj.put(id, JSONObject().apply {
                    put("deviceId", p.deviceId)
                    put("deviceName", p.deviceName)
                    put("platform", p.platform)
                    put("host", p.host)
                    put("port", p.port)
                    put("token", p.token)
                    put("permission", p.permission)
                    put("updatedAt", p.updatedAt)
                })
            }
            put("trustedPeers", peersObj)

            val trArr = JSONArray()
            for (t in transfers.take(200)) trArr.put(t)
            put("transfers", trArr)
        }
        val tmp = File(configFile.parentFile, "airlink_config.json.tmp")
        tmp.writeText(rootObj.toString(2), Charsets.UTF_8)
        tmp.renameTo(configFile)
    }

    @Synchronized
    fun rotatePin(): Pair<String, String> {
        currentPin = randomPin()
        qrToken = randomToken()
        return currentPin to qrToken
    }

    @Synchronized
    fun getActiveRoots(): List<SharedRoot> {
        File(receiveDir).mkdirs()
        return sharedRoots.filter { File(it.path).exists() }
    }

    fun findRoot(id: String?): SharedRoot? = getActiveRoots().firstOrNull { it.id == id }

    @Synchronized
    fun addSharedFolder(folderPath: String, customName: String? = null): SharedRoot {
        val dir = File(folderPath).canonicalFile
        require(dir.exists() && dir.isDirectory) { "目录不存在或不是文件夹" }
        val existing = sharedRoots.firstOrNull { File(it.path).canonicalPath == dir.canonicalPath }
        if (existing != null) return existing
        val item = SharedRoot(
            id = "folder-${UUID.randomUUID().toString().take(8)}",
            name = customName?.takeIf { it.isNotBlank() } ?: dir.name.ifBlank { dir.absolutePath },
            path = dir.absolutePath,
            kind = "folder"
        )
        sharedRoots.add(item)
        save()
        return item
    }

    @Synchronized
    fun removeSharedFolder(id: String) {
        require(id != "receive") { "默认接收目录不可移除" }
        sharedRoots.removeAll { it.id == id }
        save()
    }

    fun verifyClientToken(token: String?): AuthorizedClient? {
        if (token.isNullOrBlank()) return null
        val client = authorizedClients[token] ?: return null
        client.lastSeenAt = System.currentTimeMillis()
        return client
    }

    fun effectivePermission(client: AuthorizedClient?): String {
        if (client == null) return "none"
        return if (client.permission == "write" && allowWrite) "write" else "read"
    }

    @Synchronized
    fun authorizeClient(deviceId: String, deviceName: String, platform: String, permission: String): AuthorizedClient {
        val granted = if (permission == "read") "read" else "write"
        val idKey = if (deviceName.isNotBlank()) peerIdentityKey(deviceName, platform) else ""
        var existing = authorizedClients.values.firstOrNull { it.deviceId == deviceId }
        if (existing == null && idKey.isNotEmpty()) {
            existing = authorizedClients.values.firstOrNull { peerIdentityKey(it.deviceName, it.platform) == idKey }
        }
        if (existing != null) {
            existing.deviceName = deviceName
            existing.platform = platform
            existing.permission = granted
            existing.lastSeenAt = System.currentTimeMillis()
            if (deviceId.isNotBlank() && existing.deviceId != deviceId) {
                val updated = existing.copy(deviceId = deviceId)
                authorizedClients[existing.token] = updated
                save()
                return updated
            }
            save()
            return existing
        }
        val tok = randomToken()
        val now = System.currentTimeMillis()
        val rec = AuthorizedClient(tok, deviceId.ifBlank { "client-${UUID.randomUUID().toString().take(8)}" }, deviceName, platform, granted, now, now)
        authorizedClients[tok] = rec
        save()
        return rec
    }

    @Synchronized
    fun saveTrustedPeer(peer: TrustedPeer) {
        val newKey = peerIdentityKey(peer.deviceName, peer.platform)
        if (peer.deviceName.isNotBlank()) {
            val staleIds = trustedPeers.entries
                .filter { it.key != peer.deviceId && peerIdentityKey(it.value.deviceName, it.value.platform) == newKey }
                .map { it.key }
            for (oldId in staleIds) trustedPeers.remove(oldId)
        }
        trustedPeers[peer.deviceId] = peer
        save()
    }

    @Synchronized
    fun removeTrustedPeer(devId: String) {
        trustedPeers.remove(devId)
        save()
    }

    @Synchronized
    fun unpairByDeviceId(devId: String) {
        if (devId.isBlank()) return
        trustedPeers.remove(devId)
        val tokensToRemove = authorizedClients.entries.filter { it.value.deviceId == devId }.map { it.key }
        for (t in tokensToRemove) authorizedClients.remove(t)
        save()
    }

    @Synchronized
    fun pruneOfflineTrustedPeers(onlineIds: Set<String>): Int {
        val toRemove = trustedPeers.keys.filter { it !in onlineIds }
        for (id in toRemove) trustedPeers.remove(id)
        if (toRemove.isNotEmpty()) save()
        return toRemove.size
    }

    fun createPairRequest(deviceId: String, deviceName: String, platform: String, ip: String, requestedPermission: String): PendingPairRequest {
        pruneRequests()
        val req = PendingPairRequest(
            requestId = UUID.randomUUID().toString(),
            deviceId = deviceId.ifBlank { "peer-${UUID.randomUUID().toString().take(8)}" },
            deviceName = deviceName.ifBlank { "未知设备" },
            platform = platform.ifBlank { "web" },
            ip = ip,
            requestedPermission = if (requestedPermission == "read") "read" else "write",
            createdAt = System.currentTimeMillis()
        )
        pendingRequests[req.requestId] = req
        return req
    }

    @Synchronized
    fun respondPairRequest(requestId: String, action: String, permission: String): PendingPairRequest {
        pruneRequests()
        val req = pendingRequests[requestId] ?: throw IllegalArgumentException("配对请求已过期或不存在")
        if (action == "approve") {
            val client = authorizeClient(req.deviceId, req.deviceName, req.platform, permission)
            req.status = "approved"
            req.token = client.token
            req.permission = effectivePermission(client)
        } else {
            req.status = "rejected"
        }
        return req
    }

    fun listPendingRequests(): List<PendingPairRequest> {
        pruneRequests()
        return pendingRequests.values.filter { it.status == "pending" }
    }

    private fun pruneRequests() {
        val now = System.currentTimeMillis()
        val it = pendingRequests.entries.iterator()
        while (it.hasNext()) {
            val req = it.next().value
            val ttl = if (req.status == "pending") 120_000L else 60_000L
            if (now - req.createdAt > ttl) it.remove()
        }
    }

    @Synchronized
    fun recordTransfer(entry: JSONObject): JSONObject {
        if (!entry.has("id")) entry.put("id", UUID.randomUUID().toString())
        if (!entry.has("timestamp")) entry.put("timestamp", System.currentTimeMillis())
        transfers.add(0, entry)
        while (transfers.size > 200) transfers.removeAt(transfers.lastIndex)
        save()
        return entry
    }

    @Synchronized
    fun deleteTransfers(ids: List<String>, deleteLocalFiles: Boolean = false): Triple<Int, Int, List<JSONObject>> {
        val idSet = ids.filter { it.isNotBlank() }.toSet()
        if (idSet.isEmpty()) return Triple(0, 0, emptyList())
        var deletedCount = 0
        var deletedFilesCount = 0
        val removedRecords = mutableListOf<JSONObject>()
        val it = transfers.iterator()
        while (it.hasNext()) {
            val rec = it.next()
            if (rec.optString("id") in idSet) {
                it.remove()
                removedRecords.add(rec)
                deletedCount++
                if (deleteLocalFiles && rec.optString("direction") == "received") {
                    val savedPath = rec.optString("savedPath", "")
                    if (savedPath.isNotBlank()) {
                        try {
                            val f = File(savedPath)
                            if (f.exists() && f.isFile && f.delete()) deletedFilesCount++
                        } catch (_: Exception) {}
                    }
                }
            }
        }
        if (deletedCount > 0) save()
        return Triple(deletedCount, deletedFilesCount, removedRecords)
    }

    @Synchronized
    fun deleteTransfersBySyncMatch(callerDeviceId: String, clearAll: Boolean, items: List<JSONObject>): Int {
        var removed = 0
        val it = transfers.iterator()
        while (it.hasNext()) {
            val rec = it.next()
            if (clearAll) {
                if (callerDeviceId.isNotBlank() && rec.optString("peerDeviceId") == callerDeviceId) {
                    it.remove()
                    removed++
                }
                continue
            }
            val recId = rec.optString("id", "")
            val recSyncKey = rec.optString("syncKey", "")
            val recPeerTid = rec.optString("peerTransferId", "")
            val recSha = rec.optString("sha256", "")
            val recName = rec.optString("fileName", "")
            val recSize = rec.optLong("size", -1L)
            val recPeerId = rec.optString("peerDeviceId", "")
            if (callerDeviceId.isNotBlank() && recPeerId.isNotBlank() && recPeerId != callerDeviceId) continue

            val matched = items.any { q ->
                val qSync = q.optString("syncKey", "")
                val qPeerTid = q.optString("peerTransferId", "")
                val qTid = q.optString("transferId", "")
                val qSha = q.optString("sha256", "")
                val qName = q.optString("fileName", "")
                val qSize = q.optLong("size", -2L)
                (qSync.isNotBlank() && recSyncKey.isNotBlank() && qSync == recSyncKey) ||
                    (qPeerTid.isNotBlank() && recId == qPeerTid) ||
                    (qTid.isNotBlank() && recPeerTid == qTid) ||
                    (qSync.isBlank() && qSha.isNotBlank() && recSha == qSha && qName.isNotBlank() && recName == qName && recSize == qSize)
            }
            if (matched) {
                it.remove()
                removed++
            }
        }
        if (removed > 0) save()
        return removed
    }
}
