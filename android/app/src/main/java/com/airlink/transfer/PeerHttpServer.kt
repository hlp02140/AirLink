package com.airlink.transfer

import android.content.Context
import android.media.MediaScannerConnection
import android.os.Build
import android.os.Environment
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.io.RandomAccessFile
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URL
import java.net.URLDecoder
import java.net.URLEncoder
import java.security.MessageDigest
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors

private class HttpStatusException(val status: Int, message: String) : Exception(message)

private data class HttpRequest(
    val method: String,
    val rawTarget: String,
    val path: String,
    val query: Map<String, String>,
    val headers: Map<String, String>,
    val input: BufferedInputStream,
    val remoteIp: String
)

private data class CallerAuth(
    val isLocal: Boolean,
    val permission: String,
    val client: AuthorizedClient?
)

class PeerHttpServer(
    private val context: Context,
    private val config: PeerConfig,
    private val discovery: UdpDiscovery,
    private var port: Int = PeerConfig.DEFAULT_HTTP_PORT,
    private val onOpenHotspot: () -> Unit,
    private val onOpenLocalFile: (File, Boolean) -> Boolean = { _, _ -> false },
    private val onRequestStoragePerm: () -> Unit = {},
    private val onRequestAppListPerm: () -> Boolean = { false },
    private val onOpenAppSettings: () -> Unit = {}
) {
    private val executor = Executors.newCachedThreadPool()
    private val sseClients = CopyOnWriteArrayList<OutputStream>()
    private val chatStore = ChatStore(context, config)
    private var serverSocket: ServerSocket? = null
    @Volatile private var running = false

    fun start(): Int {
        var bound: ServerSocket? = null
        var candidate = port
        for (i in 0 until 10) {
            try {
                bound = ServerSocket(candidate, 64, InetAddress.getByName("0.0.0.0"))
                port = candidate
                break
            } catch (_: IOException) {
                candidate += 1
            }
        }
        serverSocket = bound ?: throw IOException("无法绑定轻传服务端口")
        running = true
        executor.execute {
            while (running) {
                try {
                    val sock = serverSocket?.accept() ?: break
                    executor.execute { handleSocket(sock) }
                } catch (_: Exception) {
                    if (!running) break
                }
            }
        }
        return port
    }

    fun stop() {
        running = false
        for (out in sseClients) {
            try { out.close() } catch (_: Exception) {}
        }
        sseClients.clear()
        try { serverSocket?.close() } catch (_: Exception) {}
        executor.shutdownNow()
    }

    fun emitEvent(eventName: String, payload: Any) {
        val data = "event: $eventName\ndata: $payload\n\n".toByteArray(Charsets.UTF_8)
        for (out in sseClients) {
            try {
                synchronized(out) {
                    out.write(data)
                    out.flush()
                }
            } catch (_: Exception) {
                sseClients.remove(out)
            }
        }
    }

    private fun handleSocket(socket: Socket) {
        var keepOpenForSse = false
        try {
            socket.soTimeout = 0
            val input = BufferedInputStream(socket.getInputStream(), 65536)
            val output = socket.getOutputStream()
            val req = parseRequest(input, socket.inetAddress?.hostAddress ?: "") ?: return
            keepOpenForSse = dispatch(req, output)
        } catch (_: Exception) {
            // Connection dropped
        } finally {
            if (!keepOpenForSse) {
                try { socket.close() } catch (_: Exception) {}
            }
        }
    }

    private fun parseRequest(input: BufferedInputStream, remoteIp: String): HttpRequest? {
        val headerBuf = ByteArrayOutputStream()
        var matched = 0
        while (true) {
            val b = input.read()
            if (b == -1) return null
            headerBuf.write(b)
            if (headerBuf.size() > 65536) throw HttpStatusException(431, "请求头过大")
            matched = when {
                matched == 0 && b == '\r'.code -> 1
                matched == 1 && b == '\n'.code -> 2
                matched == 2 && b == '\r'.code -> 3
                matched == 3 && b == '\n'.code -> 4
                b == '\r'.code -> 1
                else -> 0
            }
            if (matched == 4) break
        }
        val headerStr = headerBuf.toString("ISO-8859-1")
        val lines = headerStr.split("\r\n").filter { it.isNotEmpty() }
        if (lines.isEmpty()) return null
        val parts = lines[0].split(" ")
        if (parts.size < 2) return null
        val method = parts[0].uppercase(Locale.ROOT)
        val rawTarget = parts[1]
        val normalizedTarget = if (rawTarget.startsWith("http://", ignoreCase = true) || rawTarget.startsWith("https://", ignoreCase = true)) {
            try {
                val u = java.net.URI(rawTarget)
                val p = u.rawPath?.ifEmpty { "/" } ?: "/"
                if (!u.rawQuery.isNullOrEmpty()) "$p?${u.rawQuery}" else p
            } catch (_: Exception) {
                rawTarget
            }
        } else {
            rawTarget
        }
        val qIdx = normalizedTarget.indexOf('?')
        val rawPath = if (qIdx >= 0) normalizedTarget.substring(0, qIdx) else normalizedTarget
        val queryStr = if (qIdx >= 0) normalizedTarget.substring(qIdx + 1) else ""
        val query = parseQuery(queryStr)
        val headers = linkedMapOf<String, String>()
        for (i in 1 until lines.size) {
            val colon = lines[i].indexOf(':')
            if (colon > 0) {
                headers[lines[i].substring(0, colon).trim().lowercase(Locale.ROOT)] =
                    lines[i].substring(colon + 1).trim()
            }
        }
        return HttpRequest(method, rawTarget, rawPath, query, headers, input, remoteIp)
    }

    private fun parseQuery(qs: String): Map<String, String> {
        if (qs.isBlank()) return emptyMap()
        val map = linkedMapOf<String, String>()
        for (pair in qs.split('&')) {
            if (pair.isEmpty()) continue
            val eq = pair.indexOf('=')
            val k = urlDecode(if (eq >= 0) pair.substring(0, eq) else pair)
            val v = urlDecode(if (eq >= 0) pair.substring(eq + 1) else "")
            map[k] = v
        }
        return map
    }

    private fun urlDecode(s: String): String = try {
        URLDecoder.decode(s, "UTF-8")
    } catch (_: Exception) {
        s
    }

    private fun isLoopback(ip: String): Boolean = ip == "127.0.0.1" || ip == "::1" || ip == "0:0:0:0:0:0:0:1"

    private fun corsHeaders(req: HttpRequest): MutableMap<String, String> {
        val origin = req.headers["origin"] ?: "*"
        return linkedMapOf(
            "Access-Control-Allow-Origin" to origin,
            "Access-Control-Allow-Methods" to "GET, POST, PUT, DELETE, OPTIONS, PROPFIND, PROPPATCH, MKCOL, MOVE, COPY, LOCK, UNLOCK",
            "Access-Control-Allow-Headers" to "Authorization, Content-Type, X-File-Mtime, X-File-Sha256, X-Pair-Pin, Depth, Destination, Lock-Token, Timeout, Overwrite",
            "Access-Control-Expose-Headers" to "X-File-Size, X-File-Mtime, X-File-Name, Content-Disposition",
            "Connection" to "close"
        )
    }

    private fun resolveCaller(req: HttpRequest): CallerAuth {
        val authHeader = req.headers["authorization"] ?: ""
        var tokenType = ""
        var tokenVal = ""
        when {
            authHeader.startsWith("Bearer ") -> {
                tokenType = "bearer"
                tokenVal = authHeader.substring(7).trim()
            }
            authHeader.startsWith("Basic ") -> {
                tokenType = "basic"
                try {
                    val decoded = String(Base64.decode(authHeader.substring(6).trim(), Base64.DEFAULT), Charsets.UTF_8)
                    val idx = decoded.indexOf(':')
                    if (idx >= 0) tokenVal = decoded.substring(idx + 1)
                } catch (_: Exception) {}
            }
            !req.query["token"].isNullOrBlank() -> {
                tokenType = "query"
                tokenVal = req.query["token"]!!
            }
        }
        if (tokenVal.isNotEmpty()) {
            if (isLoopback(req.remoteIp) && tokenVal == config.localToken) {
                return CallerAuth(true, "write", null)
            }
            config.verifyClientToken(tokenVal)?.let { client ->
                return CallerAuth(false, config.effectivePermission(client), client)
            }
            if (tokenType == "basic" && tokenVal == config.currentPin) {
                return CallerAuth(false, if (config.allowWrite) "write" else "read", null)
            }
        }
        return CallerAuth(false, "none", null)
    }

    private fun requireLocalHost(req: HttpRequest) {
        if (!isLoopback(req.remoteIp)) throw HttpStatusException(403, "仅允许本机管理此设备")
        val origin = req.headers["origin"]
        if (origin != null && origin != "http://127.0.0.1:$port" && origin != "http://localhost:$port") {
            throw HttpStatusException(403, "禁止跨源访问本机管理接口")
        }
    }

    private fun dispatch(req: HttpRequest, out: OutputStream): Boolean {
        try {
            // Windows WebClient (mrxdav.sys) root OPTIONS and parent-path PROPFIND probes
            if (req.method == "OPTIONS" && !req.path.startsWith("/api/")) {
                sendDavOptions(req, out)
                return false
            }
            if (req.method == "PROPFIND" && (req.path == "/" || req.path == "/dav" || req.path == "/dav/")) {
                drainBody(req)
                val href = if (req.path.endsWith("/")) req.path else "${req.path}/"
                val xml = "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<D:multistatus xmlns:D=\"DAV:\">\n" +
                    davProp(href, config.deviceName, true, 0L, System.currentTimeMillis()) +
                    "</D:multistatus>"
                val h = corsHeaders(req)
                h["Content-Type"] = "application/xml; charset=utf-8"
                sendRaw(out, 207, h, xml.toByteArray(Charsets.UTF_8))
                return false
            }

            // WebDAV endpoints
            if (req.path == "/webdav" || req.path.startsWith("/webdav/")) {
                if (req.method == "OPTIONS") {
                    sendDavOptions(req, out)
                    return false
                }
                val caller = resolveCaller(req)
                if (caller.permission == "none") {
                    if (req.method == "GET" && (req.headers["accept"] ?: "").contains("text/html")) {
                        sendBrowserDavHint(req, out)
                        return false
                    }
                    val h = corsHeaders(req)
                    h["WWW-Authenticate"] = "Basic realm=\"AirLink WebDAV\""
                    sendRaw(out, 401, h, ByteArray(0))
                    return false
                }
                handleWebDav(req, out, caller.permission, listOf("webdav"))
                return false
            }

            if (req.path.startsWith("/dav/")) {
                val segs = req.path.split('/').filter { it.isNotEmpty() }
                val tok = segs.getOrNull(1)?.let { urlDecode(it) } ?: ""
                if (req.method == "OPTIONS") {
                    sendDavOptions(req, out)
                    return false
                }
                val client = config.verifyClientToken(tok)
                val perm = when {
                    client != null -> config.effectivePermission(client)
                    tok == config.currentPin -> if (config.allowWrite) "write" else "read"
                    else -> "none"
                }
                if (perm == "none") throw HttpStatusException(401, "WebDAV 访问令牌无效")
                handleWebDav(req, out, perm, listOf("dav", tok))
                return false
            }

            if (req.method == "OPTIONS") {
                sendRaw(out, 204, corsHeaders(req), ByteArray(0))
                return false
            }

            // Public info
            if (req.path == "/api/v1/info" && req.method == "GET") {
                val caller = resolveCaller(req)
                val origin = req.headers["origin"]
                val sameOriginLocal = isLoopback(req.remoteIp) &&
                    (origin == null || origin == "http://127.0.0.1:$port" || origin == "http://localhost:$port")
                sendJson(req, out, 200, JSONObject().apply {
                    put("protocol", PeerConfig.PROTOCOL_VERSION)
                    put("deviceId", config.deviceId)
                    put("deviceName", config.deviceName)
                    put("platform", "android")
                    put("version", PeerConfig.APP_VERSION)
                    put("repoUrl", PeerConfig.REPO_URL)
                    put("port", port)
                    put("allowWrite", config.allowWrite)
                    put("mode", config.mode)
                    put("requiresPair", true)
                    put("isLocalHost", sameOriginLocal)
                    put("paired", caller.permission != "none")
                    put("permission", caller.permission)
                    put("timestamp", System.currentTimeMillis())
                })
                return false
            }

            // Pairing
            if (req.path == "/api/v1/pair/request" && req.method == "POST") {
                val body = readJsonBody(req)
                val pin = body.optString("pin", "").trim()
                val qrToken = body.optString("qrToken", "").trim()
                val reqPerm = if (body.optString("requestedPermission") == "read") "read" else "write"
                val devName = body.optString("deviceName", "设备 (${req.remoteIp})")
                val devId = body.optString("deviceId", "")
                val plat = body.optString("platform", "web")

                if ((pin.isNotEmpty() && pin == config.currentPin) || (qrToken.isNotEmpty() && qrToken == config.qrToken)) {
                    val client = config.authorizeClient(devId, devName, plat, reqPerm)
                    emitEvent("state_changed", JSONObject().put("reason", "client_paired"))
                    sendJson(req, out, 200, JSONObject().apply {
                        put("status", "approved")
                        put("token", client.token)
                        put("permission", config.effectivePermission(client))
                        put("deviceId", config.deviceId)
                        put("deviceName", config.deviceName)
                        put("platform", "android")
                    })
                    return false
                }
                if (pin.isNotEmpty() || qrToken.isNotEmpty()) {
                    throw HttpStatusException(401, "配对码或二维码已失效，请检查目标设备上的 6 位配对码")
                }
                val pairReq = config.createPairRequest(devId, devName, plat, req.remoteIp, reqPerm)
                emitEvent("pair_request", JSONObject().apply {
                    put("requestId", pairReq.requestId)
                    put("deviceId", pairReq.deviceId)
                    put("deviceName", pairReq.deviceName)
                    put("platform", pairReq.platform)
                    put("ip", pairReq.ip)
                })
                sendJson(req, out, 202, JSONObject().apply {
                    put("status", "pending")
                    put("requestId", pairReq.requestId)
                })
                return false
            }

            if (req.path == "/api/v1/pair/status" && req.method == "GET") {
                val reqId = req.query["requestId"] ?: ""
                val pr = config.pendingRequests[reqId]
                if (pr == null) {
                    sendJson(req, out, 200, JSONObject().put("status", "expired"))
                    return false
                }
                val obj = JSONObject().put("status", pr.status)
                if (pr.status == "approved") {
                    obj.put("token", pr.token)
                    obj.put("permission", pr.permission)
                    obj.put("deviceId", config.deviceId)
                    obj.put("deviceName", config.deviceName)
                    obj.put("platform", "android")
                }
                sendJson(req, out, 200, obj)
                return false
            }

            if (req.path == "/api/v1/pair/unpair" && req.method == "POST") {
                val caller = resolveCaller(req)
                val client = caller.client
                if (caller.permission == "none" || client == null) {
                    throw HttpStatusException(401, "未授权或凭证已失效")
                }
                config.unpairByDeviceId(client.deviceId)
                discovery.forgetPeer(client.deviceId)
                emitEvent("state_changed", JSONObject().put("reason", "peer_unpaired"))
                sendJson(req, out, 200, JSONObject().put("ok", true).put("unpaired", true))
                return false
            }

            // Local-only Admin APIs
            if (req.path.startsWith("/api/v1/local/")) {
                requireLocalHost(req)
                if (req.path == "/api/v1/local/events" && req.method == "GET") {
                    val header = "HTTP/1.1 200 OK\r\n" +
                        "Content-Type: text/event-stream; charset=utf-8\r\n" +
                        "Cache-Control: no-cache\r\n" +
                        "Connection: keep-alive\r\n\r\n" +
                        "event: connected\ndata: {\"ok\":true}\n\n"
                    out.write(header.toByteArray(Charsets.UTF_8))
                    out.flush()
                    sseClients.add(out)
                    return true
                }
                handleLocalAdmin(req, out)
                return false
            }

            // Authorized Peer APIs
            if (req.path.startsWith("/api/v1/fs/") || req.path.startsWith("/api/v1/transfer/") || req.path.startsWith("/api/v1/chat/") || req.path.startsWith("/api/v1/apps/")) {
                val caller = resolveCaller(req)
                if (caller.permission == "none") throw HttpStatusException(401, "未授权访问，请先配对")
                val canWrite = caller.permission == "write" && config.allowWrite
                when {
                    req.path.startsWith("/api/v1/chat/") -> handlePeerChatIncoming(req, out, caller)
                    req.path.startsWith("/api/v1/apps/") -> handlePeerInstalledApps(req, out)
                    else -> handlePeerFsAndTransfer(req, out, caller, canWrite)
                }
                return false
            }

            // Static Web UI from assets/web/
            if (req.method == "GET" || req.method == "HEAD") {
                serveAsset(req, out)
                return false
            }

            throw HttpStatusException(404, "未找到资源")
        } catch (e: HttpStatusException) {
            sendJson(req, out, e.status, JSONObject().put("ok", false).put("error", e.message ?: "请求失败"))
            return false
        } catch (e: Exception) {
            sendJson(req, out, 500, JSONObject().put("ok", false).put("error", e.message ?: "内部错误"))
            return false
        }
    }

    private fun handleLocalAdmin(req: HttpRequest, out: OutputStream) {
        when {
            req.path == "/api/v1/local/state" && req.method == "GET" -> {
                sendJson(req, out, 200, buildLocalState())
            }
            req.path == "/api/v1/local/discover" && req.method == "POST" -> {
                discovery.triggerActiveDiscovery()
                sendJson(req, out, 200, JSONObject().put("ok", true).put("peers", discovery.listPeersJson()))
            }
            req.path == "/api/v1/local/probe" && req.method == "POST" -> {
                val body = readJsonBody(req)
                val host = body.optString("host", "").trim()
                val p = body.optInt("port", PeerConfig.DEFAULT_HTTP_PORT)
                if (host.isEmpty()) throw HttpStatusException(400, "请输入对方 IP 地址")
                val found = discovery.probeSingle(host, p)
                    ?: throw HttpStatusException(404, "未能连接到 $host:$p")
                sendJson(req, out, 200, JSONObject().put("ok", true).put("peer", JSONObject().apply {
                    put("deviceId", found.deviceId)
                    put("deviceName", found.deviceName)
                    put("platform", found.platform)
                    put("host", found.host)
                    put("port", found.port)
                }))
            }
            req.path == "/api/v1/local/settings" && req.method == "POST" -> {
                val body = readJsonBody(req)
                if (body.has("deviceName")) body.optString("deviceName").trim().takeIf { it.isNotEmpty() }?.let { config.deviceName = it }
                if (body.has("allowWrite")) config.allowWrite = body.optBoolean("allowWrite", config.allowWrite)
                if (body.has("syncDeleteTransfers")) config.syncDeleteTransfers = body.optBoolean("syncDeleteTransfers", config.syncDeleteTransfers)
                if (body.has("mode")) {
                    val m = body.optString("mode")
                    if (m == "lan" || m == "hotspot") config.mode = m
                }
                if (body.has("hotspotSsid")) config.hotspotSsid = body.optString("hotspotSsid", "").trim()
                if (body.has("hotspotPassword")) config.hotspotPassword = body.optString("hotspotPassword", "")
                config.save()
                discovery.broadcast("announce")
                emitEvent("state_changed", JSONObject().put("reason", "settings_updated"))
                sendJson(req, out, 200, buildLocalState())
            }
            req.path == "/api/v1/local/roots/add" && req.method == "POST" -> {
                val body = readJsonBody(req)
                val root = config.addSharedFolder(body.optString("path", ""), body.optString("name", ""))
                emitEvent("state_changed", JSONObject().put("reason", "roots_updated"))
                sendJson(req, out, 200, JSONObject().put("ok", true).put("root", rootToJson(root, config.allowWrite)))
            }
            req.path == "/api/v1/local/roots/remove" && req.method == "POST" -> {
                val body = readJsonBody(req)
                config.removeSharedFolder(body.optString("id", ""))
                emitEvent("state_changed", JSONObject().put("reason", "roots_updated"))
                sendJson(req, out, 200, JSONObject().put("ok", true))
            }
            req.path == "/api/v1/local/pin/refresh" && req.method == "POST" -> {
                val (pin, qr) = config.rotatePin()
                emitEvent("state_changed", JSONObject().put("reason", "pin_rotated"))
                sendJson(req, out, 200, JSONObject().put("ok", true).put("pin", pin).put("qrToken", qr))
            }
            req.path == "/api/v1/local/pair/respond" && req.method == "POST" -> {
                val body = readJsonBody(req)
                config.respondPairRequest(
                    body.optString("requestId", ""),
                    body.optString("action", "reject"),
                    body.optString("permission", "write")
                )
                emitEvent("state_changed", JSONObject().put("reason", "pair_responded"))
                sendJson(req, out, 200, JSONObject().put("ok", true))
            }
            req.path == "/api/v1/local/clients/update" && req.method == "POST" -> {
                val body = readJsonBody(req)
                val devId = body.optString("deviceId", "")
                val entry = config.authorizedClients.entries.firstOrNull { it.value.deviceId == devId }
                    ?: throw HttpStatusException(404, "未找到该已授权设备")
                if (body.optBoolean("revoke", false)) {
                    config.authorizedClients.remove(entry.key)
                } else {
                    val perm = body.optString("permission", "")
                    if (perm == "read" || perm == "write") entry.value.permission = perm
                }
                config.save()
                emitEvent("state_changed", JSONObject().put("reason", "clients_updated"))
                sendJson(req, out, 200, JSONObject().put("ok", true))
            }
            req.path == "/api/v1/local/trusted/save" && req.method == "POST" -> {
                val body = readJsonBody(req)
                val devId = body.optString("deviceId", "")
                if (devId.isEmpty()) throw HttpStatusException(400, "缺少 deviceId")
                if (body.optBoolean("remove", false)) {
                    config.removeTrustedPeer(devId)
                    discovery.forgetPeer(devId)
                } else {
                    config.saveTrustedPeer(
                        TrustedPeer(
                            deviceId = devId,
                            deviceName = body.optString("deviceName", "已配对设备"),
                            platform = body.optString("platform", "unknown"),
                            host = body.optString("host", ""),
                            port = body.optInt("port", PeerConfig.DEFAULT_HTTP_PORT),
                            token = body.optString("token", ""),
                            permission = body.optString("permission", "write"),
                            updatedAt = System.currentTimeMillis()
                        )
                    )
                }
                emitEvent("state_changed", JSONObject().put("reason", "trusted_updated"))
                sendJson(req, out, 200, JSONObject().put("ok", true))
            }
            req.path == "/api/v1/local/peers/forget" && req.method == "POST" -> {
                val body = readJsonBody(req)
                val devId = body.optString("deviceId", "")
                if (devId.isEmpty()) throw HttpStatusException(400, "缺少 deviceId")
                config.removeTrustedPeer(devId)
                discovery.forgetPeer(devId)
                if (body.optBoolean("alsoRevokeClient", false)) {
                    val entry = config.authorizedClients.entries.firstOrNull { it.value.deviceId == devId }
                    if (entry != null) {
                        config.authorizedClients.remove(entry.key)
                        config.save()
                    }
                }
                emitEvent("state_changed", JSONObject().put("reason", "peer_forgotten"))
                sendJson(req, out, 200, JSONObject().put("ok", true))
            }
            req.path == "/api/v1/local/peers/prune-offline" && req.method == "POST" -> {
                val onlineIds = discovery.listPeers().map { it.deviceId }.toSet()
                val removed = config.pruneOfflineTrustedPeers(onlineIds)
                emitEvent("state_changed", JSONObject().put("reason", "offline_pruned"))
                sendJson(req, out, 200, JSONObject().put("ok", true).put("removed", removed))
            }
            req.path == "/api/v1/local/transfer/log" && req.method == "POST" -> {
                val rec = config.recordTransfer(readJsonBody(req))
                emitEvent("state_changed", JSONObject().put("reason", "transfer_logged"))
                sendJson(req, out, 200, JSONObject().put("ok", true).put("record", rec))
            }
            req.path == "/api/v1/local/transfer/history" && req.method == "DELETE" -> {
                val syncParam = req.query["syncPeers"]
                val syncPeers = syncParam == "1" || (syncParam != "0" && config.syncDeleteTransfers)
                config.transfers.clear()
                config.save()
                val syncedPeers = if (syncPeers) syncDeleteRecordsToPeers(emptyList(), true) else 0
                emitEvent("state_changed", JSONObject().put("reason", "transfers_cleared"))
                sendJson(req, out, 200, JSONObject().put("ok", true).put("syncedPeers", syncedPeers))
            }
            req.path == "/api/v1/local/transfer/delete" && req.method == "POST" -> {
                val body = readJsonBody(req)
                val ids = mutableListOf<String>()
                body.optJSONArray("ids")?.let { arr ->
                    for (i in 0 until arr.length()) ids.add(arr.optString(i, ""))
                }
                if (ids.isEmpty() && body.has("id")) ids.add(body.optString("id", ""))
                if (ids.isEmpty()) throw HttpStatusException(400, "请选择至少一条要删除的传输记录")
                val syncToPeers = if (body.has("syncToPeers")) body.optBoolean("syncToPeers", config.syncDeleteTransfers) else config.syncDeleteTransfers
                val (deletedCount, deletedFilesCount, removedRecords) = config.deleteTransfers(ids, body.optBoolean("deleteLocalFiles", false))
                val syncedPeers = if (syncToPeers && removedRecords.isNotEmpty()) syncDeleteRecordsToPeers(removedRecords, false) else 0
                emitEvent("state_changed", JSONObject().put("reason", "transfers_deleted").put("deletedCount", deletedCount))
                sendJson(req, out, 200, JSONObject().put("ok", true).put("deletedCount", deletedCount).put("deletedFilesCount", deletedFilesCount).put("syncedPeers", syncedPeers))
            }
            req.path == "/api/v1/local/transfer/file" && (req.method == "GET" || req.method == "HEAD") -> {
                val id = req.query["id"] ?: ""
                val rec = config.transfers.firstOrNull { it.optString("id") == id }
                    ?: throw HttpStatusException(404, "未找到该传输记录")
                val savedPath = rec.optString("savedPath", "")
                val f = File(savedPath)
                if (savedPath.isBlank() || !f.exists() || !f.isFile) throw HttpStatusException(404, "本地文件不存在或已被移动")
                streamDownload(req, out, f, req.query["download"] == "1", req.method == "HEAD")
            }
            req.path == "/api/v1/local/transfer/thumb" && req.method == "GET" -> {
                val id = req.query["id"] ?: ""
                val rec = config.transfers.firstOrNull { it.optString("id") == id }
                    ?: throw HttpStatusException(404, "未找到该传输记录")
                val f = File(rec.optString("savedPath", ""))
                serveThumbnailFile(req, out, f)
            }
            req.path == "/api/v1/local/transfer/preview-doc" && req.method == "GET" -> {
                val id = req.query["id"] ?: ""
                val rec = config.transfers.firstOrNull { it.optString("id") == id }
                    ?: throw HttpStatusException(404, "未找到该传输记录")
                val f = File(rec.optString("savedPath", ""))
                sendJson(req, out, 200, MediaAndDocHelper.buildDocumentPreview(f))
            }
            req.path == "/api/v1/local/system/open-hotspot" && req.method == "POST" -> {
                onOpenHotspot()
                sendJson(req, out, 200, JSONObject().put("ok", true).put("message", "正在打开手机热点设置"))
            }
            req.path == "/api/v1/local/system/request-storage-perm" && req.method == "POST" -> {
                onRequestStoragePerm()
                sendJson(req, out, 200, JSONObject().put("ok", true))
            }
            req.path == "/api/v1/local/system/request-app-list-perm" && req.method == "POST" -> {
                val requested = onRequestAppListPerm()
                sendJson(req, out, 200, JSONObject().put("ok", true).put("requested", requested))
            }
            req.path == "/api/v1/local/system/open-app-settings" && req.method == "POST" -> {
                onOpenAppSettings()
                sendJson(req, out, 200, JSONObject().put("ok", true))
            }
            req.path == "/api/v1/local/system/open-folder" && req.method == "POST" -> {
                val body = readJsonBody(req)
                var targetPath = body.optString("path", "")
                val transferId = body.optString("transferId", "")
                val rootId = body.optString("rootId", "")
                val relPath = body.optString("relPath", "")
                val openFileDirectly = body.optBoolean("openFile", false)
                if (targetPath.isBlank() && transferId.isNotBlank()) {
                    targetPath = config.transfers.firstOrNull { it.optString("id") == transferId }?.optString("savedPath", "") ?: ""
                }
                if (targetPath.isBlank() && rootId.isNotBlank()) {
                    config.findRoot(rootId)?.let { r ->
                        targetPath = resolveSafeFile(File(r.path), relPath).absolutePath
                    }
                }
                if (targetPath.isBlank()) targetPath = config.receiveDir
                var f = File(targetPath)
                if (!f.exists() && f.parentFile?.exists() == true) {
                    f = f.parentFile!!
                }
                val opened = f.exists() && onOpenLocalFile(f, openFileDirectly)
                sendJson(req, out, 200, JSONObject().put("ok", opened).put("path", f.absolutePath).put("fallbackInApp", !opened))
            }
            req.path == "/api/v1/local/push-to-peer" && req.method == "POST" -> {
                val body = readJsonBody(req)
                val root = config.findRoot(body.optString("rootId", "")) ?: throw HttpStatusException(404, "本机共享目录不存在")
                val pathsArr = body.optJSONArray("paths") ?: throw HttpStatusException(400, "请选择至少一个文件或文件夹")
                val targetHost = body.optString("targetHost", "").trim()
                val targetPort = body.optInt("targetPort", PeerConfig.DEFAULT_HTTP_PORT)
                val targetToken = body.optString("targetToken", "").trim()
                val targetDeviceId = body.optString("targetDeviceId", "")
                val targetName = body.optString("targetName", targetHost)
                if (targetHost.isEmpty() || targetToken.isEmpty()) throw HttpStatusException(400, "请先选择已配对的目标设备")

                val fileItems = mutableListOf<Pair<File, String>>()
                fun walk(f: File, relBase: String) {
                    if (f.isFile) {
                        if (!f.name.endsWith(".airlink.tmp")) fileItems.add(f to relBase)
                    } else if (f.isDirectory) {
                        f.listFiles()?.forEach { child -> walk(child, "$relBase/${child.name}") }
                    }
                }
                for (i in 0 until pathsArr.length()) {
                    val rp = pathsArr.optString(i, "")
                    if (rp.isBlank()) continue
                    val target = resolveSafeFile(File(root.path), rp)
                    if (target.exists()) walk(target, target.name)
                }
                if (fileItems.isEmpty()) throw HttpStatusException(400, "所选项目中没有可发送的文件")

                var sentCount = 0
                val failed = JSONArray()
                for ((f, relOut) in fileItems) {
                    try {
                        val started = System.currentTimeMillis()
                        val sha = computeFileSha256(f)
                        val syncKey = UUID.randomUUID().toString()
                        val respObj = pushFileToPeerTransfer(f, f.name, relOut, sha, targetHost, targetPort, targetToken, syncKey)
                        config.recordTransfer(JSONObject().apply {
                            put("syncKey", syncKey)
                            put("peerTransferId", respObj.optString("transferId", ""))
                            put("direction", "sent")
                            put("fileName", respObj.optString("fileName", f.name))
                            put("relPath", respObj.optString("relPath", relOut))
                            put("savedPath", f.absolutePath)
                            put("rootId", "receive")
                            put("mime", guessMime(f.name))
                            put("size", f.length())
                            put("sha256", sha)
                            put("verified", respObj.optBoolean("verified", true))
                            put("peerDeviceId", targetDeviceId)
                            put("peerName", targetName)
                            put("durationMs", maxOf(1L, System.currentTimeMillis() - started))
                        })
                        sentCount++
                    } catch (e: HttpStatusException) {
                        throw e
                    } catch (e: Exception) {
                        failed.put(JSONObject().put("file", relOut).put("error", e.message ?: "发送失败"))
                    }
                }
                emitEvent("state_changed", JSONObject().put("reason", "push_completed").put("sentCount", sentCount))
                sendJson(req, out, 200, JSONObject().put("ok", true).put("sentCount", sentCount).put("totalFiles", fileItems.size).put("failed", failed))
            }
            req.path == "/api/v1/local/pull-from-peer" && req.method == "POST" -> {
                val body = readJsonBody(req)
                val pathsArr = body.optJSONArray("paths") ?: throw HttpStatusException(400, "请选择要下载的文件")
                val srcHost = body.optString("sourceHost", "").trim()
                val srcPort = body.optInt("sourcePort", PeerConfig.DEFAULT_HTTP_PORT)
                val srcToken = body.optString("sourceToken", "").trim()
                val srcRoot = body.optString("rootId", "").trim()
                val srcDevId = body.optString("sourceDeviceId", "")
                val srcName = body.optString("sourceName", srcHost)
                if (srcHost.isEmpty() || srcToken.isEmpty() || srcRoot.isEmpty()) throw HttpStatusException(400, "缺少源设备信息")

                var receivedCount = 0
                val failed = JSONArray()
                for (i in 0 until pathsArr.length()) {
                    val rp = pathsArr.optString(i, "")
                    if (rp.isBlank()) continue
                    try {
                        val started = System.currentTimeMillis()
                        val qRoot = URLEncoder.encode(srcRoot, "UTF-8").replace("+", "%20")
                        val qPath = URLEncoder.encode(rp, "UTF-8").replace("+", "%20")
                        val url = URL("http://$srcHost:$srcPort/api/v1/fs/download?root=$qRoot&path=$qPath&download=1")
                        val conn = (url.openConnection() as HttpURLConnection).apply {
                            requestMethod = "GET"
                            connectTimeout = 10_000
                            readTimeout = 0
                            setRequestProperty("Authorization", "Bearer $srcToken")
                        }
                        val code = conn.responseCode
                        if (code == 401) {
                            conn.disconnect()
                            throw HttpStatusException(401, "与目标设备的配对凭证已失效，请重新配对")
                        }
                        if (code !in 200..299) {
                            conn.disconnect()
                            throw IOException("下载失败 ($code)")
                        }
                        val mtime = conn.getHeaderField("X-File-Mtime")?.toLongOrNull() ?: 0L
                        val fileName = rp.substringAfterLast('/')
                        val destRoot = File(config.receiveDir).apply { mkdirs() }
                        val finalFile = deduplicate(resolveSafeFile(destRoot, fileName))
                        val tmpFile = File(finalFile.parentFile, "airlink_tmp_${UUID.randomUUID().toString().take(8)}.airlink.tmp")
                        val md = MessageDigest.getInstance("SHA-256")
                        var total = 0L
                        conn.inputStream.use { ins ->
                            FileOutputStream(tmpFile).use { fos ->
                                val buf = ByteArray(65536)
                                while (true) {
                                    val n = ins.read(buf)
                                    if (n <= 0) break
                                    fos.write(buf, 0, n)
                                    md.update(buf, 0, n)
                                    total += n
                                }
                                fos.flush()
                            }
                        }
                        conn.disconnect()
                        if (!tmpFile.renameTo(finalFile)) {
                            tmpFile.copyTo(finalFile, overwrite = true)
                            tmpFile.delete()
                        }
                        if (mtime > 0L) finalFile.setLastModified(mtime)
                        val scannedMime = guessMime(finalFile.name).takeIf { it != "application/octet-stream" }
                        MediaScannerConnection.scanFile(context, arrayOf(finalFile.absolutePath), scannedMime?.let { arrayOf(it) }, null)
                        val sha = md.digest().joinToString("") { "%02x".format(it) }
                        val rec = config.recordTransfer(JSONObject().apply {
                            put("direction", "received")
                            put("fileName", finalFile.name)
                            put("relPath", finalFile.name)
                            put("savedPath", finalFile.absolutePath)
                            put("rootId", "receive")
                            put("mime", guessMime(finalFile.name))
                            put("size", total)
                            put("sha256", sha)
                            put("verified", true)
                            put("peerDeviceId", srcDevId)
                            put("peerName", srcName)
                            put("durationMs", maxOf(1L, System.currentTimeMillis() - started))
                        })
                        emitEvent("transfer_received", rec)
                        receivedCount++
                    } catch (e: HttpStatusException) {
                        throw e
                    } catch (e: Exception) {
                        failed.put(JSONObject().put("file", rp).put("error", e.message ?: "下载失败"))
                    }
                }
                sendJson(req, out, 200, JSONObject().put("ok", true).put("receivedCount", receivedCount).put("failed", failed))
            }
            req.path == "/api/v1/local/chats" && req.method == "GET" -> {
                sendJson(req, out, 200, chatStore.listDialogsJson())
            }
            req.path == "/api/v1/local/chats/create" && req.method == "POST" -> {
                val body = readJsonBody(req)
                val dialog = chatStore.createDialog(body.optString("name", ""))
                emitEvent("chat_updated", JSONObject().put("reason", "created").put("chatId", dialog.getString("id")))
                sendJson(req, out, 200, JSONObject().put("ok", true).put("dialog", dialog))
            }
            req.path == "/api/v1/local/chats/rename" && req.method == "POST" -> {
                val body = readJsonBody(req)
                val dialog = chatStore.renameDialog(body.optString("chatId", ""), body.optString("name", ""))
                emitEvent("chat_updated", JSONObject().put("reason", "renamed").put("chatId", dialog.getString("id")))
                sendJson(req, out, 200, JSONObject().put("ok", true).put("dialog", dialog))
            }
            req.path == "/api/v1/local/chats/delete" && req.method == "POST" -> {
                val body = readJsonBody(req)
                val ids = mutableListOf<String>()
                body.optJSONArray("chatIds")?.let { arr ->
                    for (i in 0 until arr.length()) ids.add(arr.optString(i, ""))
                }
                if (ids.isEmpty() && body.has("chatId")) ids.add(body.optString("chatId", ""))
                val deletedCount = chatStore.deleteDialogs(ids)
                emitEvent("chat_updated", JSONObject().put("reason", "deleted").put("deletedCount", deletedCount))
                sendJson(req, out, 200, JSONObject().put("ok", true).put("deletedCount", deletedCount))
            }
            req.path == "/api/v1/local/chats/messages" && req.method == "GET" -> {
                val chatId = req.query["chatId"] ?: ""
                sendJson(req, out, 200, chatStore.getMessagesJson(chatId))
            }
            req.path == "/api/v1/local/chats/send-text" && req.method == "POST" -> {
                val body = readJsonBody(req)
                val text = body.optString("text", "").trim()
                if (text.isEmpty()) throw HttpStatusException(400, "消息内容不能为空")
                val meta = chatStore.findDialog(body.optString("chatId", "")) ?: throw HttpStatusException(404, "未找到该对话框")
                val tp = body.optJSONObject("targetPeer")
                val (_, message) = chatStore.appendMessage(meta.id, JSONObject().apply {
                    put("kind", "text")
                    put("direction", "sent")
                    put("senderDeviceId", config.deviceId)
                    put("senderName", config.deviceName)
                    put("peerDeviceId", tp?.optString("deviceId", "") ?: "")
                    put("peerName", tp?.optString("deviceName", "") ?: "")
                    put("synced", false)
                    put("text", text)
                })
                var synced = false
                var syncError = ""
                var authExpired = false
                val tHost = tp?.optString("host", "")?.trim() ?: ""
                val tToken = tp?.optString("token", "")?.trim() ?: ""
                if (tHost.isNotEmpty() && tToken.isNotEmpty()) {
                    try {
                        postJsonToPeer(
                            tHost,
                            tp?.optInt("port", PeerConfig.DEFAULT_HTTP_PORT) ?: PeerConfig.DEFAULT_HTTP_PORT,
                            "/api/v1/chat/incoming/text",
                            tToken,
                            JSONObject().apply {
                                put("chatId", meta.id)
                                put("chatName", meta.name)
                                put("messageId", message.getString("id"))
                                put("text", text)
                                put("senderDeviceId", config.deviceId)
                                put("senderName", config.deviceName)
                                put("timestamp", message.getLong("timestamp"))
                            }
                        )
                        synced = true
                        message.put("synced", true)
                        chatStore.updateMessageSync(meta.id, message.getString("id"), true, tp?.optString("deviceId", "") ?: "", tp?.optString("deviceName", "") ?: "")
                    } catch (e: HttpStatusException) {
                        syncError = e.message ?: "同步失败"
                        if (e.status == 401) authExpired = true
                    } catch (e: Exception) {
                        syncError = e.message ?: "同步失败"
                    }
                }
                emitEvent("chat_updated", JSONObject().put("reason", "message_sent").put("chatId", meta.id).put("messageId", message.getString("id")))
                sendJson(req, out, 200, JSONObject().put("ok", true).put("message", message).put("synced", synced).put("syncError", syncError).put("authExpired", authExpired))
            }
            req.path == "/api/v1/local/chats/send-file" && (req.method == "POST" || req.method == "PUT") -> {
                val chatId = req.query["chatId"] ?: ""
                val meta = chatStore.findDialog(chatId) ?: throw HttpStatusException(404, "未找到该对话框")
                val rawName = req.query["name"] ?: "unnamed.bin"
                val expectedSha = req.query["sha256"] ?: req.headers["x-file-sha256"] ?: ""
                val mtime = (req.query["mtime"] ?: req.headers["x-file-mtime"] ?: "0").toLongOrNull() ?: 0L
                val targetHost = (req.query["targetHost"] ?: "").trim()
                val targetPort = (req.query["targetPort"] ?: "").toIntOrNull() ?: PeerConfig.DEFAULT_HTTP_PORT
                val targetToken = (req.query["targetToken"] ?: "").trim()
                val targetDeviceId = req.query["targetDeviceId"] ?: ""
                val targetName = req.query["targetName"] ?: targetHost

                val dir = chatStore.dialogDir(meta).apply { mkdirs() }
                val safeBase = File(rawName).name.ifBlank { "unnamed.bin" }
                val saved = streamUpload(req, dir, safeBase, false, expectedSha, mtime)
                val savedFile = File(saved.getString("fullPath"))
                val (_, message) = chatStore.appendMessage(meta.id, JSONObject().apply {
                    put("kind", "file")
                    put("direction", "sent")
                    put("senderDeviceId", config.deviceId)
                    put("senderName", config.deviceName)
                    put("peerDeviceId", targetDeviceId)
                    put("peerName", targetName)
                    put("synced", false)
                    put("fileName", saved.getString("name"))
                    put("size", saved.getLong("size"))
                    put("mime", guessMime(saved.getString("name")))
                    put("sha256", saved.getString("sha256"))
                    put("verified", saved.getBoolean("verified") || saved.getString("sha256").isNotEmpty())
                })
                var synced = false
                var syncError = ""
                var authExpired = false
                if (targetHost.isNotEmpty() && targetToken.isNotEmpty()) {
                    try {
                        pushChatFileToPeer(
                            savedFile,
                            saved.getString("sha256"),
                            meta.id,
                            meta.name,
                            message.getString("id"),
                            targetHost,
                            targetPort,
                            targetToken
                        )
                        synced = true
                        message.put("synced", true)
                        chatStore.updateMessageSync(meta.id, message.getString("id"), true, targetDeviceId, targetName)
                    } catch (e: HttpStatusException) {
                        syncError = e.message ?: "同步失败"
                        if (e.status == 401) authExpired = true
                    } catch (e: Exception) {
                        syncError = e.message ?: "同步失败"
                    }
                }
                emitEvent("chat_updated", JSONObject().put("reason", "file_sent").put("chatId", meta.id).put("messageId", message.getString("id")))
                sendJson(req, out, 200, JSONObject().put("ok", true).put("message", message).put("synced", synced).put("syncError", syncError).put("authExpired", authExpired))
            }
            req.path == "/api/v1/local/chats/sync-message" && req.method == "POST" -> {
                val body = readJsonBody(req)
                val chatId = body.optString("chatId", "")
                val msgId = body.optString("messageId", "")
                val tp = body.optJSONObject("targetPeer") ?: throw HttpStatusException(400, "请先选择已配对目标设备")
                val tHost = tp.optString("host", "").trim()
                val tPort = tp.optInt("port", PeerConfig.DEFAULT_HTTP_PORT)
                val tToken = tp.optString("token", "").trim()
                if (tHost.isEmpty() || tToken.isEmpty()) throw HttpStatusException(400, "请先选择已配对目标设备")
                val meta = chatStore.findDialog(chatId) ?: throw HttpStatusException(404, "未找到该对话框")
                val msgsArr = chatStore.getMessagesJson(chatId).getJSONArray("messages")
                var msg: JSONObject? = null
                for (i in 0 until msgsArr.length()) {
                    val m = msgsArr.getJSONObject(i)
                    if (m.optString("id") == msgId) { msg = m; break }
                }
                if (msg == null) throw HttpStatusException(404, "未找到该条消息")
                if (msg.optString("kind") == "text") {
                    postJsonToPeer(tHost, tPort, "/api/v1/chat/incoming/text", tToken, JSONObject().apply {
                        put("chatId", meta.id)
                        put("chatName", meta.name)
                        put("messageId", msgId)
                        put("text", msg.optString("text", ""))
                        put("senderDeviceId", config.deviceId)
                        put("senderName", config.deviceName)
                        put("timestamp", msg.optLong("timestamp", System.currentTimeMillis()))
                    })
                } else {
                    val f = chatStore.resolveDialogFile(meta, msg.optString("fileName", ""))
                    if (!f.exists()) throw HttpStatusException(404, "本地文件已被移动或删除")
                    val sha = msg.optString("sha256", "").ifBlank { computeFileSha256(f) }
                    pushChatFileToPeer(f, sha, meta.id, meta.name, msgId, tHost, tPort, tToken)
                }
                chatStore.updateMessageSync(meta.id, msgId, true, tp.optString("deviceId", ""), tp.optString("deviceName", tHost))
                emitEvent("chat_updated", JSONObject().put("reason", "message_synced").put("chatId", meta.id).put("messageId", msgId))
                sendJson(req, out, 200, JSONObject().put("ok", true).put("synced", true))
            }
            req.path == "/api/v1/local/chats/delete-message" && req.method == "POST" -> {
                val body = readJsonBody(req)
                chatStore.deleteMessage(body.optString("chatId", ""), body.optString("messageId", ""))
                emitEvent("chat_updated", JSONObject().put("reason", "message_deleted").put("chatId", body.optString("chatId", "")))
                sendJson(req, out, 200, JSONObject().put("ok", true))
            }
            req.path == "/api/v1/local/chats/open-folder" && req.method == "POST" -> {
                val body = readJsonBody(req)
                val meta = chatStore.findDialog(body.optString("chatId", "")) ?: throw HttpStatusException(404, "未找到该对话框")
                val dir = chatStore.dialogDir(meta).apply { mkdirs() }
                val fileName = body.optString("fileName", "")
                val openFileDirectly = body.optBoolean("openFile", false)
                val target = if (fileName.isNotBlank()) {
                    val f = chatStore.resolveDialogFile(meta, fileName)
                    if (f.exists()) f else dir
                } else {
                    dir
                }
                val opened = onOpenLocalFile(target, openFileDirectly)
                sendJson(req, out, 200, JSONObject().put("ok", opened).put("path", target.absolutePath))
            }
            req.path == "/api/v1/local/chats/file" && (req.method == "GET" || req.method == "HEAD") -> {
                val meta = chatStore.findDialog(req.query["chatId"] ?: "") ?: throw HttpStatusException(404, "未找到该对话框")
                val f = chatStore.resolveDialogFile(meta, req.query["fileName"] ?: "")
                streamDownload(req, out, f, req.query["download"] == "1", req.method == "HEAD")
            }
            req.path == "/api/v1/local/chats/thumb" && req.method == "GET" -> {
                val meta = chatStore.findDialog(req.query["chatId"] ?: "") ?: throw HttpStatusException(404, "未找到该对话框")
                val f = chatStore.resolveDialogFile(meta, req.query["fileName"] ?: "")
                serveThumbnailFile(req, out, f)
            }
            req.path == "/api/v1/local/chats/preview-doc" && req.method == "GET" -> {
                val meta = chatStore.findDialog(req.query["chatId"] ?: "") ?: throw HttpStatusException(404, "未找到该对话框")
                val f = chatStore.resolveDialogFile(meta, req.query["fileName"] ?: "")
                sendJson(req, out, 200, MediaAndDocHelper.buildDocumentPreview(f))
            }
            req.path == "/api/v1/local/clipboard/inspect" && req.method == "GET" -> {
                sendJson(req, out, 200, chatStore.inspectClipboardJson())
            }
            req.path == "/api/v1/local/chats/send-clipboard" && req.method == "POST" -> {
                val body = readJsonBody(req)
                val meta = chatStore.findDialog(body.optString("chatId", "")) ?: throw HttpStatusException(404, "未找到该对话框")
                val tp = body.optJSONObject("targetPeer")
                val tHost = tp?.optString("host", "")?.trim() ?: ""
                val tPort = tp?.optInt("port", PeerConfig.DEFAULT_HTTP_PORT) ?: PeerConfig.DEFAULT_HTTP_PORT
                val tToken = tp?.optString("token", "")?.trim() ?: ""
                val tDevId = tp?.optString("deviceId", "") ?: ""
                val tName = tp?.optString("deviceName", tHost) ?: ""

                val clip = chatStore.extractClipboardToDialogDir(chatStore.dialogDir(meta))
                if (clip.kind == "error") throw HttpStatusException(400, clip.error)
                if (clip.kind == "empty") throw HttpStatusException(400, "系统剪贴板为空，请先复制文字、图片、视频、音频或任意文件")

                val createdArr = JSONArray()
                val syncErrors = JSONArray()
                var syncedCount = 0
                var authExpired = false

                if (clip.kind == "text") {
                    val (_, msg) = chatStore.appendMessage(meta.id, JSONObject().apply {
                        put("kind", "text")
                        put("direction", "sent")
                        put("senderDeviceId", config.deviceId)
                        put("senderName", config.deviceName)
                        put("peerDeviceId", tDevId)
                        put("peerName", tName)
                        put("synced", false)
                        put("text", clip.text)
                    })
                    if (tHost.isNotEmpty() && tToken.isNotEmpty()) {
                        try {
                            postJsonToPeer(tHost, tPort, "/api/v1/chat/incoming/text", tToken, JSONObject().apply {
                                put("chatId", meta.id)
                                put("chatName", meta.name)
                                put("messageId", msg.getString("id"))
                                put("text", clip.text)
                                put("senderDeviceId", config.deviceId)
                                put("senderName", config.deviceName)
                                put("timestamp", msg.getLong("timestamp"))
                            })
                            msg.put("synced", true)
                            syncedCount++
                            chatStore.updateMessageSync(meta.id, msg.getString("id"), true, tDevId, tName)
                        } catch (e: HttpStatusException) {
                            syncErrors.put(e.message ?: "同步失败")
                            if (e.status == 401) authExpired = true
                        } catch (e: Exception) {
                            syncErrors.put(e.message ?: "同步失败")
                        }
                    }
                    createdArr.put(msg)
                } else {
                    for ((file, sha, mime) in clip.savedFiles) {
                        val (_, msg) = chatStore.appendMessage(meta.id, JSONObject().apply {
                            put("kind", "file")
                            put("direction", "sent")
                            put("senderDeviceId", config.deviceId)
                            put("senderName", config.deviceName)
                            put("peerDeviceId", tDevId)
                            put("peerName", tName)
                            put("synced", false)
                            put("fileName", file.name)
                            put("size", file.length())
                            put("mime", if (mime != "application/octet-stream") mime else guessMime(file.name))
                            put("sha256", sha)
                            put("verified", true)
                        })
                        if (tHost.isNotEmpty() && tToken.isNotEmpty()) {
                            try {
                                pushChatFileToPeer(file, sha, meta.id, meta.name, msg.getString("id"), tHost, tPort, tToken)
                                msg.put("synced", true)
                                syncedCount++
                                chatStore.updateMessageSync(meta.id, msg.getString("id"), true, tDevId, tName)
                            } catch (e: HttpStatusException) {
                                syncErrors.put("${file.name}: ${e.message ?: "同步失败"}")
                                if (e.status == 401) authExpired = true
                            } catch (e: Exception) {
                                syncErrors.put("${file.name}: ${e.message ?: "同步失败"}")
                            }
                        }
                        createdArr.put(msg)
                    }
                }
                emitEvent("chat_updated", JSONObject().put("reason", "clipboard_sent").put("chatId", meta.id).put("count", createdArr.length()))
                sendJson(req, out, 200, JSONObject().apply {
                    put("ok", true)
                    put("kind", clip.kind)
                    put("count", createdArr.length())
                    put("messages", createdArr)
                    put("syncedCount", syncedCount)
                    put("syncErrors", syncErrors)
                    put("authExpired", authExpired)
                })
            }
            req.path == "/api/v1/local/apps/list" && req.method == "GET" -> {
                val includeSystem = req.query["includeSystem"] == "1"
                val apps = InstalledAppsHelper.listInstalledApps(context, includeSystem)
                sendJson(req, out, 200, JSONObject().put("ok", true).put("supported", true).put("permissionLimited", apps.length() <= 1).put("apps", apps))
            }
            req.path == "/api/v1/local/apps/icon" && req.method == "GET" -> {
                val pkg = req.query["pkg"] ?: ""
                val iconFile = if (pkg.isNotBlank()) InstalledAppsHelper.getOrCreateIconFile(context, pkg) else null
                if (iconFile == null || !iconFile.exists()) {
                    sendRaw(out, 204, corsHeaders(req), ByteArray(0))
                } else {
                    val h = corsHeaders(req)
                    h["Content-Type"] = "image/png"
                    h["Cache-Control"] = "public, max-age=86400"
                    sendRaw(out, 200, h, iconFile.readBytes())
                }
            }
            req.path == "/api/v1/local/apps/send-to-peer" && req.method == "POST" -> {
                val body = readJsonBody(req)
                val pkgsArr = body.optJSONArray("packages") ?: throw HttpStatusException(400, "请选择至少一个应用")
                val targetHost = body.optString("targetHost", "").trim()
                val targetPort = body.optInt("targetPort", PeerConfig.DEFAULT_HTTP_PORT)
                val targetToken = body.optString("targetToken", "").trim()
                val targetDeviceId = body.optString("targetDeviceId", "")
                val targetName = body.optString("targetName", targetHost)
                if (targetHost.isEmpty() || targetToken.isEmpty()) throw HttpStatusException(400, "请先选择已配对的目标设备")

                var sentCount = 0
                val failed = JSONArray()
                for (i in 0 until pkgsArr.length()) {
                    val pkg = pkgsArr.optString(i, "").trim()
                    if (pkg.isEmpty()) continue
                    var prepared: InstalledAppsHelper.PreparedAppExport? = null
                    try {
                        val started = System.currentTimeMillis()
                        prepared = InstalledAppsHelper.prepareExport(context, pkg)
                        val sha = computeFileSha256(prepared.file)
                        val syncKey = UUID.randomUUID().toString()
                        val respObj = pushFileToPeerTransfer(
                            prepared.file,
                            prepared.fileName,
                            prepared.fileName,
                            sha,
                            targetHost,
                            targetPort,
                            targetToken,
                            syncKey
                        )
                        config.recordTransfer(JSONObject().apply {
                            put("syncKey", syncKey)
                            put("peerTransferId", respObj.optString("transferId", ""))
                            put("direction", "sent")
                            put("fileName", respObj.optString("fileName", prepared.fileName))
                            put("relPath", respObj.optString("relPath", prepared.fileName))
                            put("savedPath", if (!prepared.isTemporary) prepared.file.absolutePath else "")
                            put("rootId", "receive")
                            put("mime", guessMime(prepared.fileName))
                            put("size", prepared.file.length())
                            put("sha256", sha)
                            put("verified", respObj.optBoolean("verified", true))
                            put("peerDeviceId", targetDeviceId)
                            put("peerName", targetName)
                            put("durationMs", maxOf(1L, System.currentTimeMillis() - started))
                        })
                        sentCount++
                    } catch (e: HttpStatusException) {
                        throw e
                    } catch (e: Exception) {
                        failed.put(JSONObject().put("pkg", pkg).put("error", e.message ?: "发送失败"))
                    } finally {
                        if (prepared?.isTemporary == true) {
                            try { prepared.file.delete() } catch (_: Exception) {}
                        }
                    }
                }
                emitEvent("state_changed", JSONObject().put("reason", "apps_sent").put("sentCount", sentCount))
                sendJson(req, out, 200, JSONObject().put("ok", true).put("sentCount", sentCount).put("totalApps", pkgsArr.length()).put("failed", failed))
            }
            req.path == "/api/v1/local/apps/send-to-chat" && req.method == "POST" -> {
                val body = readJsonBody(req)
                val chatId = body.optString("chatId", "")
                val meta = chatStore.findDialog(chatId) ?: throw HttpStatusException(404, "未找到目标对话框")
                val pkgsArr = body.optJSONArray("packages") ?: throw HttpStatusException(400, "请选择至少一个应用")
                val tp = body.optJSONObject("targetPeer")
                val tHost = tp?.optString("host", "")?.trim() ?: ""
                val tPort = tp?.optInt("port", PeerConfig.DEFAULT_HTTP_PORT) ?: PeerConfig.DEFAULT_HTTP_PORT
                val tToken = tp?.optString("token", "")?.trim() ?: ""
                val tDevId = tp?.optString("deviceId", "") ?: ""
                val tName = tp?.optString("deviceName", tHost) ?: ""

                val dir = chatStore.dialogDir(meta).apply { mkdirs() }
                var sentCount = 0
                var syncedCount = 0
                val failed = JSONArray()
                var authExpired = false

                for (i in 0 until pkgsArr.length()) {
                    val pkg = pkgsArr.optString(i, "").trim()
                    if (pkg.isEmpty()) continue
                    var prepared: InstalledAppsHelper.PreparedAppExport? = null
                    try {
                        prepared = InstalledAppsHelper.prepareExport(context, pkg)
                        val dest = chatStore.deduplicateFile(dir, prepared.fileName)
                        if (prepared.isTemporary) {
                            if (!prepared.file.renameTo(dest)) {
                                prepared.file.copyTo(dest, overwrite = true)
                                prepared.file.delete()
                            }
                        } else {
                            prepared.file.copyTo(dest, overwrite = true)
                        }
                        val sha = computeFileSha256(dest)
                        try {
                            val scanMime = guessMime(dest.name).takeIf { it != "application/octet-stream" }
                            MediaScannerConnection.scanFile(context, arrayOf(dest.absolutePath), scanMime?.let { arrayOf(it) }, null)
                        } catch (_: Exception) {}
                        val (_, msg) = chatStore.appendMessage(meta.id, JSONObject().apply {
                            put("kind", "file")
                            put("direction", "sent")
                            put("senderDeviceId", config.deviceId)
                            put("senderName", config.deviceName)
                            put("peerDeviceId", tDevId)
                            put("peerName", tName)
                            put("synced", false)
                            put("fileName", dest.name)
                            put("size", dest.length())
                            put("mime", guessMime(dest.name))
                            put("sha256", sha)
                            put("verified", true)
                        })
                        if (tHost.isNotEmpty() && tToken.isNotEmpty()) {
                            try {
                                pushChatFileToPeer(dest, sha, meta.id, meta.name, msg.getString("id"), tHost, tPort, tToken)
                                msg.put("synced", true)
                                syncedCount++
                                chatStore.updateMessageSync(meta.id, msg.getString("id"), true, tDevId, tName)
                            } catch (e: HttpStatusException) {
                                if (e.status == 401) authExpired = true
                            } catch (_: Exception) {}
                        }
                        sentCount++
                    } catch (e: Exception) {
                        failed.put(JSONObject().put("pkg", pkg).put("error", e.message ?: "导出失败"))
                        if (prepared?.isTemporary == true && prepared.file.exists()) {
                            try { prepared.file.delete() } catch (_: Exception) {}
                        }
                    }
                }
                emitEvent("chat_updated", JSONObject().put("reason", "apps_sent_to_chat").put("chatId", meta.id).put("count", sentCount))
                sendJson(req, out, 200, JSONObject().apply {
                    put("ok", true)
                    put("sentCount", sentCount)
                    put("syncedCount", syncedCount)
                    put("authExpired", authExpired)
                    put("failed", failed)
                })
            }
            req.path == "/api/v1/local/apps/pull-from-peer" && req.method == "POST" -> {
                val body = readJsonBody(req)
                val pkgsArr = body.optJSONArray("packages") ?: throw HttpStatusException(400, "请选择至少一个手机应用")
                val srcHost = body.optString("sourceHost", "").trim()
                val srcPort = body.optInt("sourcePort", PeerConfig.DEFAULT_HTTP_PORT)
                val srcToken = body.optString("sourceToken", "").trim()
                val srcDevId = body.optString("sourceDeviceId", "")
                val srcName = body.optString("sourceName", srcHost)
                val mode = if (body.optString("mode") == "chat") "chat" else "receive"
                val chatMeta = if (mode == "chat") {
                    chatStore.findDialog(body.optString("chatId", "")) ?: throw HttpStatusException(404, "未找到目标对话框")
                } else null
                if (srcHost.isEmpty() || srcToken.isEmpty()) throw HttpStatusException(400, "缺少源设备信息")

                val destDir = if (chatMeta != null) chatStore.dialogDir(chatMeta).apply { mkdirs() } else File(config.receiveDir).apply { mkdirs() }
                var receivedCount = 0
                val failed = JSONArray()
                for (i in 0 until pkgsArr.length()) {
                    val pkg = pkgsArr.optString(i, "").trim()
                    if (pkg.isEmpty()) continue
                    try {
                        val started = System.currentTimeMillis()
                        val qPkg = URLEncoder.encode(pkg, "UTF-8").replace("+", "%20")
                        val conn = (URL("http://$srcHost:$srcPort/api/v1/apps/download?pkg=$qPkg").openConnection() as HttpURLConnection).apply {
                            requestMethod = "GET"
                            connectTimeout = 10_000
                            readTimeout = 0
                            setRequestProperty("Authorization", "Bearer $srcToken")
                            setRequestProperty("Connection", "close")
                        }
                        val code = conn.responseCode
                        if (code == 401) { conn.disconnect(); throw HttpStatusException(401, "配对凭证已失效，请重新配对") }
                        if (code !in 200..299) { conn.disconnect(); throw IOException("提取失败 ($code)") }
                        val rawName = conn.getHeaderField("X-File-Name")?.let { urlDecode(it) }?.takeIf { it.isNotBlank() } ?: "$pkg.apk"
                        val finalFile = chatStore.deduplicateFile(destDir, rawName)
                        val tmpFile = File(destDir, "airlink_tmp_${UUID.randomUUID().toString().take(8)}.airlink.tmp")
                        val md = MessageDigest.getInstance("SHA-256")
                        var total = 0L
                        conn.inputStream.use { ins ->
                            FileOutputStream(tmpFile).use { fos ->
                                val buf = ByteArray(65536)
                                while (true) {
                                    val n = ins.read(buf)
                                    if (n <= 0) break
                                    fos.write(buf, 0, n)
                                    md.update(buf, 0, n)
                                    total += n
                                }
                                fos.flush()
                            }
                        }
                        conn.disconnect()
                        if (!tmpFile.renameTo(finalFile)) { tmpFile.copyTo(finalFile, overwrite = true); tmpFile.delete() }
                        val sha = md.digest().joinToString("") { "%02x".format(it) }
                        try {
                            val scanMime = guessMime(finalFile.name).takeIf { it != "application/octet-stream" }
                            MediaScannerConnection.scanFile(context, arrayOf(finalFile.absolutePath), scanMime?.let { arrayOf(it) }, null)
                        } catch (_: Exception) {}
                        if (chatMeta != null) {
                            chatStore.appendMessage(chatMeta.id, JSONObject().apply {
                                put("kind", "file")
                                put("direction", "received")
                                put("senderDeviceId", srcDevId)
                                put("senderName", srcName)
                                put("peerDeviceId", srcDevId)
                                put("peerName", srcName)
                                put("synced", true)
                                put("fileName", finalFile.name)
                                put("size", total)
                                put("mime", guessMime(finalFile.name))
                                put("sha256", sha)
                                put("verified", true)
                            })
                        } else {
                            val rec = config.recordTransfer(JSONObject().apply {
                                put("direction", "received")
                                put("fileName", finalFile.name)
                                put("relPath", finalFile.name)
                                put("savedPath", finalFile.absolutePath)
                                put("rootId", "receive")
                                put("mime", guessMime(finalFile.name))
                                put("size", total)
                                put("sha256", sha)
                                put("verified", true)
                                put("peerDeviceId", srcDevId)
                                put("peerName", srcName)
                                put("durationMs", maxOf(1L, System.currentTimeMillis() - started))
                            })
                            emitEvent("transfer_received", rec)
                        }
                        receivedCount++
                    } catch (e: HttpStatusException) {
                        throw e
                    } catch (e: Exception) {
                        failed.put(JSONObject().put("pkg", pkg).put("error", e.message ?: "提取失败"))
                    }
                }
                if (chatMeta != null) {
                    emitEvent("chat_updated", JSONObject().put("reason", "apps_pulled").put("chatId", chatMeta.id).put("count", receivedCount))
                }
                sendJson(req, out, 200, JSONObject().put("ok", true).put("receivedCount", receivedCount).put("failed", failed))
            }
            req.path == "/api/v1/local/share/pending" && req.method == "GET" -> {
                sendJson(req, out, 200, ShareInboxStore.toJson())
            }
            req.path == "/api/v1/local/share/clear" && req.method == "POST" -> {
                ShareInboxStore.clear(context)
                sendJson(req, out, 200, JSONObject().put("ok", true))
            }
            req.path == "/api/v1/local/share/dispatch" && req.method == "POST" -> {
                val batch = ShareInboxStore.pendingBatch ?: throw HttpStatusException(404, "当前没有待发送的系统分享内容")
                val body = readJsonBody(req)
                val mode = body.optString("mode", "peer")
                val tp = body.optJSONObject("targetPeer")
                val tHost = tp?.optString("host", "")?.trim() ?: ""
                val tPort = tp?.optInt("port", PeerConfig.DEFAULT_HTTP_PORT) ?: PeerConfig.DEFAULT_HTTP_PORT
                val tToken = tp?.optString("token", "")?.trim() ?: ""
                val tDevId = tp?.optString("deviceId", "") ?: ""
                val tName = tp?.optString("deviceName", tHost) ?: ""

                var sentCount = 0
                var syncedCount = 0
                val failed = JSONArray()
                var authExpired = false

                if (mode == "chat") {
                    val chatId = body.optString("chatId", "").ifBlank { "default" }
                    val meta = chatStore.findDialog(chatId) ?: chatStore.getOrCreateDialogForIncoming("default", "文件传输助手")
                    val dir = chatStore.dialogDir(meta).apply { mkdirs() }
                    if (batch.text.isNotBlank()) {
                        val (_, msg) = chatStore.appendMessage(meta.id, JSONObject().apply {
                            put("kind", "text")
                            put("direction", "sent")
                            put("senderDeviceId", config.deviceId)
                            put("senderName", config.deviceName)
                            put("peerDeviceId", tDevId)
                            put("peerName", tName)
                            put("synced", false)
                            put("text", batch.text)
                        })
                        if (tHost.isNotEmpty() && tToken.isNotEmpty()) {
                            try {
                                postJsonToPeer(tHost, tPort, "/api/v1/chat/incoming/text", tToken, JSONObject().apply {
                                    put("chatId", meta.id)
                                    put("chatName", meta.name)
                                    put("messageId", msg.getString("id"))
                                    put("text", batch.text)
                                    put("senderDeviceId", config.deviceId)
                                    put("senderName", config.deviceName)
                                    put("timestamp", msg.getLong("timestamp"))
                                })
                                syncedCount++
                                chatStore.updateMessageSync(meta.id, msg.getString("id"), true, tDevId, tName)
                            } catch (e: HttpStatusException) {
                                if (e.status == 401) authExpired = true
                            } catch (_: Exception) {}
                        }
                        sentCount++
                    }
                    for (sf in batch.files) {
                        try {
                            val dest = chatStore.deduplicateFile(dir, sf.name)
                            if (!sf.file.renameTo(dest)) {
                                sf.file.copyTo(dest, overwrite = true)
                                sf.file.delete()
                            }
                            try {
                                val scanMime = guessMime(dest.name).takeIf { it != "application/octet-stream" }
                                MediaScannerConnection.scanFile(context, arrayOf(dest.absolutePath), scanMime?.let { arrayOf(it) }, null)
                            } catch (_: Exception) {}
                            val (_, msg) = chatStore.appendMessage(meta.id, JSONObject().apply {
                                put("kind", "file")
                                put("direction", "sent")
                                put("senderDeviceId", config.deviceId)
                                put("senderName", config.deviceName)
                                put("peerDeviceId", tDevId)
                                put("peerName", tName)
                                put("synced", false)
                                put("fileName", dest.name)
                                put("size", dest.length())
                                put("mime", if (sf.mime != "application/octet-stream") sf.mime else guessMime(dest.name))
                                put("sha256", sf.sha256)
                                put("verified", true)
                            })
                            if (tHost.isNotEmpty() && tToken.isNotEmpty()) {
                                try {
                                    pushChatFileToPeer(dest, sf.sha256, meta.id, meta.name, msg.getString("id"), tHost, tPort, tToken)
                                    syncedCount++
                                    chatStore.updateMessageSync(meta.id, msg.getString("id"), true, tDevId, tName)
                                } catch (e: HttpStatusException) {
                                    if (e.status == 401) authExpired = true
                                } catch (_: Exception) {}
                            }
                            sentCount++
                        } catch (e: Exception) {
                            failed.put(JSONObject().put("file", sf.name).put("error", e.message ?: "保存失败"))
                        }
                    }
                    emitEvent("chat_updated", JSONObject().put("reason", "share_dispatched").put("chatId", meta.id).put("count", sentCount))
                } else {
                    if (tHost.isEmpty() || tToken.isEmpty()) throw HttpStatusException(400, "请先选择已配对的目标设备")
                    if (batch.text.isNotBlank()) {
                        try {
                            postJsonToPeer(tHost, tPort, "/api/v1/chat/incoming/text", tToken, JSONObject().apply {
                                put("chatId", "default")
                                put("chatName", "文件传输助手")
                                put("messageId", UUID.randomUUID().toString())
                                put("text", batch.text)
                                put("senderDeviceId", config.deviceId)
                                put("senderName", config.deviceName)
                                put("timestamp", System.currentTimeMillis())
                            })
                            sentCount++
                            syncedCount++
                        } catch (e: HttpStatusException) {
                            throw e
                        } catch (e: Exception) {
                            failed.put(JSONObject().put("file", "分享文本").put("error", e.message ?: "发送失败"))
                        }
                    }
                    for (sf in batch.files) {
                        try {
                            val started = System.currentTimeMillis()
                            val syncKey = UUID.randomUUID().toString()
                            val respObj = pushFileToPeerTransfer(sf.file, sf.name, sf.name, sf.sha256, tHost, tPort, tToken, syncKey)
                            config.recordTransfer(JSONObject().apply {
                                put("syncKey", syncKey)
                                put("peerTransferId", respObj.optString("transferId", ""))
                                put("direction", "sent")
                                put("fileName", respObj.optString("fileName", sf.name))
                                put("relPath", respObj.optString("relPath", sf.name))
                                put("savedPath", "")
                                put("rootId", "receive")
                                put("mime", if (sf.mime != "application/octet-stream") sf.mime else guessMime(sf.name))
                                put("size", sf.size)
                                put("sha256", sf.sha256)
                                put("verified", respObj.optBoolean("verified", true))
                                put("peerDeviceId", tDevId)
                                put("peerName", tName)
                                put("durationMs", maxOf(1L, System.currentTimeMillis() - started))
                            })
                            sentCount++
                            syncedCount++
                        } catch (e: HttpStatusException) {
                            throw e
                        } catch (e: Exception) {
                            failed.put(JSONObject().put("file", sf.name).put("error", e.message ?: "发送失败"))
                        }
                    }
                    emitEvent("state_changed", JSONObject().put("reason", "share_sent").put("sentCount", sentCount))
                }
                ShareInboxStore.clear(context)
                sendJson(req, out, 200, JSONObject().apply {
                    put("ok", true)
                    put("sentCount", sentCount)
                    put("syncedCount", syncedCount)
                    put("authExpired", authExpired)
                    put("failed", failed)
                })
            }
            else -> throw HttpStatusException(404, "未知本机接口")
        }
    }

    private fun syncDeleteRecordsToPeers(removedRecords: List<JSONObject>, clearAll: Boolean): Int {
        val onlineMap = discovery.listPeers().associateBy { it.deviceId }
        val grouped = linkedMapOf<String, MutableList<JSONObject>>()
        if (clearAll) {
            for (devId in config.trustedPeers.keys) grouped[devId] = mutableListOf()
        } else {
            for (rec in removedRecords) {
                val devId = rec.optString("peerDeviceId", "")
                if (devId.isBlank()) continue
                grouped.getOrPut(devId) { mutableListOf() }.add(JSONObject().apply {
                    put("syncKey", rec.optString("syncKey", ""))
                    put("peerTransferId", rec.optString("peerTransferId", ""))
                    put("transferId", rec.optString("id", ""))
                    put("sha256", rec.optString("sha256", ""))
                    put("fileName", rec.optString("fileName", ""))
                    put("size", rec.optLong("size", 0L))
                })
            }
        }
        var syncedPeers = 0
        for ((devId, items) in grouped) {
            val tp = config.trustedPeers[devId] ?: continue
            if (tp.token.isBlank()) continue
            val live = onlineMap[devId]
            val host = live?.host?.takeIf { it.isNotBlank() } ?: tp.host
            val port = live?.port ?: tp.port
            if (host.isBlank()) continue
            try {
                val arr = JSONArray()
                for (it in items) arr.put(it)
                postJsonToPeer(
                    host,
                    port,
                    "/api/v1/transfer/sync-delete",
                    tp.token,
                    JSONObject().put("clearAll", clearAll).put("items", arr)
                )
                syncedPeers++
            } catch (_: Exception) {
                // Best-effort sync
            }
        }
        return syncedPeers
    }

    private fun pushFileToPeerTransfer(
        file: File,
        sendName: String,
        relOut: String,
        sha256: String,
        targetHost: String,
        targetPort: Int,
        targetToken: String,
        syncKey: String = ""
    ): JSONObject {
        val qName = URLEncoder.encode(sendName, "UTF-8").replace("+", "%20")
        val qRel = URLEncoder.encode(relOut, "UTF-8").replace("+", "%20")
        val qSender = URLEncoder.encode(config.deviceName, "UTF-8").replace("+", "%20")
        val qSync = if (syncKey.isNotBlank()) "&syncKey=${URLEncoder.encode(syncKey, "UTF-8")}" else ""
        val url = URL("http://$targetHost:$targetPort/api/v1/transfer/send?name=$qName&relPath=$qRel&mtime=${file.lastModified()}&sha256=$sha256&senderName=$qSender$qSync")
        val conn = (url.openConnection() as HttpURLConnection).apply {
            requestMethod = "POST"
            doOutput = true
            connectTimeout = 10_000
            readTimeout = 0
            setFixedLengthStreamingMode(file.length())
            setRequestProperty("Authorization", "Bearer $targetToken")
            setRequestProperty("Content-Type", "application/octet-stream")
            setRequestProperty("Connection", "close")
        }
        try {
            FileInputStream(file).use { fis ->
                conn.outputStream.use { os ->
                    val buf = ByteArray(65536)
                    while (true) {
                        val n = fis.read(buf)
                        if (n <= 0) break
                        os.write(buf, 0, n)
                    }
                    os.flush()
                }
            }
            val code = conn.responseCode
            val respText = (if (code in 200..299) conn.inputStream else conn.errorStream)?.bufferedReader(Charsets.UTF_8)?.readText() ?: "{}"
            if (code == 401) throw HttpStatusException(401, "与目标设备的配对凭证已失效，请重新配对")
            if (code !in 200..299) throw IOException("对方拒收 ($code)")
            return try { JSONObject(respText) } catch (_: Exception) { JSONObject() }
        } finally {
            conn.disconnect()
        }
    }

    private fun handlePeerInstalledApps(req: HttpRequest, out: OutputStream) {
        when {
            req.path == "/api/v1/apps/list" && req.method == "GET" -> {
                val includeSystem = req.query["includeSystem"] == "1"
                val apps = InstalledAppsHelper.listInstalledApps(context, includeSystem)
                sendJson(req, out, 200, JSONObject().put("ok", true).put("supported", true).put("permissionLimited", apps.length() <= 1).put("apps", apps))
            }
            req.path == "/api/v1/apps/icon" && req.method == "GET" -> {
                val pkg = req.query["pkg"] ?: ""
                val iconFile = if (pkg.isNotBlank()) InstalledAppsHelper.getOrCreateIconFile(context, pkg) else null
                if (iconFile == null || !iconFile.exists()) {
                    sendRaw(out, 204, corsHeaders(req), ByteArray(0))
                } else {
                    val h = corsHeaders(req)
                    h["Content-Type"] = "image/png"
                    h["Cache-Control"] = "public, max-age=86400"
                    sendRaw(out, 200, h, iconFile.readBytes())
                }
            }
            req.path == "/api/v1/apps/download" && (req.method == "GET" || req.method == "HEAD") -> {
                val pkg = req.query["pkg"] ?: throw HttpStatusException(400, "缺少应用包名")
                val prepared = InstalledAppsHelper.prepareExport(context, pkg)
                try {
                    val total = prepared.file.length()
                    val headers = corsHeaders(req)
                    headers["Content-Type"] = "application/octet-stream"
                    headers["Content-Encoding"] = "identity"
                    headers["Cache-Control"] = "no-store"
                    headers["X-File-Size"] = total.toString()
                    headers["X-File-Name"] = URLEncoder.encode(prepared.fileName, "UTF-8").replace("+", "%20")
                    headers["Content-Disposition"] = buildContentDisposition(prepared.fileName, false)
                    headers["Content-Length"] = total.toString()
                    writeHeaders(out, 200, headers)
                    if (req.method != "HEAD" && total > 0L) {
                        FileInputStream(prepared.file).use { fis ->
                            val buf = ByteArray(65536)
                            while (true) {
                                val n = fis.read(buf)
                                if (n <= 0) break
                                out.write(buf, 0, n)
                            }
                            out.flush()
                        }
                    } else {
                        out.flush()
                    }
                } finally {
                    if (prepared.isTemporary) {
                        try { prepared.file.delete() } catch (_: Exception) {}
                    }
                }
            }
            else -> throw HttpStatusException(404, "未知应用接口")
        }
    }

    private fun postJsonToPeer(host: String, port: Int, path: String, token: String, payload: JSONObject) {
        val bytes = payload.toString().toByteArray(Charsets.UTF_8)
        val conn = (URL("http://$host:$port$path").openConnection() as HttpURLConnection).apply {
            requestMethod = "POST"
            doOutput = true
            connectTimeout = 10_000
            readTimeout = 15_000
            setRequestProperty("Authorization", "Bearer $token")
            setRequestProperty("Content-Type", "application/json; charset=utf-8")
            setRequestProperty("Connection", "close")
            setFixedLengthStreamingMode(bytes.size)
        }
        try {
            conn.outputStream.use { it.write(bytes); it.flush() }
            val code = conn.responseCode
            if (code == 401) throw HttpStatusException(401, "与目标设备的配对凭证已失效，请重新配对")
            if (code !in 200..299) throw IOException("对方拒收 ($code)")
        } finally {
            conn.disconnect()
        }
    }

    private fun pushChatFileToPeer(
        file: File,
        sha256: String,
        chatId: String,
        chatName: String,
        messageId: String,
        targetHost: String,
        targetPort: Int,
        targetToken: String
    ) {
        val qChatId = URLEncoder.encode(chatId, "UTF-8").replace("+", "%20")
        val qChatName = URLEncoder.encode(chatName, "UTF-8").replace("+", "%20")
        val qName = URLEncoder.encode(file.name, "UTF-8").replace("+", "%20")
        val qMsgId = URLEncoder.encode(messageId, "UTF-8").replace("+", "%20")
        val qSenderId = URLEncoder.encode(config.deviceId, "UTF-8").replace("+", "%20")
        val qSenderName = URLEncoder.encode(config.deviceName, "UTF-8").replace("+", "%20")
        val url = URL("http://$targetHost:$targetPort/api/v1/chat/incoming/file?chatId=$qChatId&chatName=$qChatName&name=$qName&mtime=${file.lastModified()}&sha256=$sha256&messageId=$qMsgId&senderDeviceId=$qSenderId&senderName=$qSenderName")
        val conn = (url.openConnection() as HttpURLConnection).apply {
            requestMethod = "POST"
            doOutput = true
            connectTimeout = 10_000
            readTimeout = 0
            setFixedLengthStreamingMode(file.length())
            setRequestProperty("Authorization", "Bearer $targetToken")
            setRequestProperty("Content-Type", "application/octet-stream")
            setRequestProperty("Connection", "close")
        }
        try {
            FileInputStream(file).use { fis ->
                conn.outputStream.use { os ->
                    val buf = ByteArray(65536)
                    while (true) {
                        val n = fis.read(buf)
                        if (n <= 0) break
                        os.write(buf, 0, n)
                    }
                    os.flush()
                }
            }
            val code = conn.responseCode
            if (code == 401) throw HttpStatusException(401, "与目标设备的配对凭证已失效，请重新配对")
            if (code !in 200..299) throw IOException("对方拒收 ($code)")
        } finally {
            conn.disconnect()
        }
    }

    private fun handlePeerChatIncoming(req: HttpRequest, out: OutputStream, caller: CallerAuth) {
        when {
            req.path == "/api/v1/chat/incoming/text" && req.method == "POST" -> {
                val body = readJsonBody(req)
                val text = body.optString("text", "").trim()
                if (text.isEmpty()) throw HttpStatusException(400, "空消息")
                val meta = chatStore.getOrCreateDialogForIncoming(body.optString("chatId", ""), body.optString("chatName", "文件传输助手"))
                val senderId = body.optString("senderDeviceId", "").ifBlank { caller.client?.deviceId ?: "" }
                val senderName = body.optString("senderName", "").ifBlank { caller.client?.deviceName ?: "已配对设备" }
                val (_, msg) = chatStore.appendMessage(meta.id, JSONObject().apply {
                    put("id", body.optString("messageId", ""))
                    put("kind", "text")
                    put("direction", "received")
                    put("senderDeviceId", senderId)
                    put("senderName", senderName)
                    put("peerDeviceId", senderId)
                    put("peerName", senderName)
                    put("synced", true)
                    put("timestamp", body.optLong("timestamp", System.currentTimeMillis()))
                    put("text", text)
                })
                emitEvent("chat_updated", JSONObject().apply {
                    put("reason", "incoming_text")
                    put("chatId", meta.id)
                    put("chatName", meta.name)
                    put("senderName", senderName)
                    put("preview", text.take(48))
                })
                sendJson(req, out, 200, JSONObject().put("ok", true).put("chatId", meta.id).put("message", msg))
            }
            req.path == "/api/v1/chat/incoming/file" && (req.method == "POST" || req.method == "PUT") -> {
                val chatId = req.query["chatId"] ?: ""
                val chatName = req.query["chatName"] ?: "文件传输助手"
                val rawName = req.query["name"] ?: "unnamed.bin"
                val expectedSha = req.query["sha256"] ?: req.headers["x-file-sha256"] ?: ""
                val mtime = (req.query["mtime"] ?: req.headers["x-file-mtime"] ?: "0").toLongOrNull() ?: 0L
                val msgId = req.query["messageId"] ?: ""
                val senderId = req.query["senderDeviceId"]?.takeIf { it.isNotBlank() } ?: caller.client?.deviceId ?: ""
                val senderName = req.query["senderName"]?.takeIf { it.isNotBlank() } ?: caller.client?.deviceName ?: "已配对设备"

                val meta = chatStore.getOrCreateDialogForIncoming(chatId, chatName)
                val dir = chatStore.dialogDir(meta).apply { mkdirs() }
                val saved = streamUpload(req, dir, File(rawName).name.ifBlank { "unnamed.bin" }, false, expectedSha, mtime)
                val (_, msg) = chatStore.appendMessage(meta.id, JSONObject().apply {
                    put("id", msgId)
                    put("kind", "file")
                    put("direction", "received")
                    put("senderDeviceId", senderId)
                    put("senderName", senderName)
                    put("peerDeviceId", senderId)
                    put("peerName", senderName)
                    put("synced", true)
                    put("fileName", saved.getString("name"))
                    put("size", saved.getLong("size"))
                    put("mime", guessMime(saved.getString("name")))
                    put("sha256", saved.getString("sha256"))
                    put("verified", saved.getBoolean("verified"))
                })
                emitEvent("chat_updated", JSONObject().apply {
                    put("reason", "incoming_file")
                    put("chatId", meta.id)
                    put("chatName", meta.name)
                    put("senderName", senderName)
                    put("preview", "[文件] ${saved.getString("name")}")
                })
                sendJson(req, out, 200, JSONObject().put("ok", true).put("chatId", meta.id).put("message", msg))
            }
            else -> throw HttpStatusException(404, "未知聊天接口")
        }
    }

    private fun handlePeerFsAndTransfer(req: HttpRequest, out: OutputStream, caller: CallerAuth, canWrite: Boolean) {
        when {
            req.path == "/api/v1/fs/roots" && req.method == "GET" -> {
                val arr = JSONArray()
                for (r in config.getActiveRoots()) arr.put(rootToJson(r, canWrite))
                sendJson(req, out, 200, JSONObject().put("allowWrite", canWrite).put("roots", arr))
            }
            req.path == "/api/v1/fs/list" && req.method == "GET" -> {
                val root = config.findRoot(req.query["root"] ?: config.getActiveRoots().firstOrNull()?.id)
                    ?: throw HttpStatusException(404, "共享目录不存在")
                val rel = req.query["path"] ?: ""
                val dir = resolveSafeFile(File(root.path), rel)
                if (!dir.exists() || !dir.isDirectory) throw HttpStatusException(404, "目录不存在")
                val entries = dir.listFiles()?.filter { !it.name.endsWith(".airlink.tmp") } ?: emptyList()
                val sorted = entries.sortedWith(compareBy<File>({ !it.isDirectory }, { it.name.lowercase(Locale.ROOT) }))
                val items = JSONArray()
                val normRel = normalizeRelPath(rel)
                for (f in sorted) {
                    val childRel = if (normRel.isEmpty()) f.name else "$normRel/${f.name}"
                    items.put(JSONObject().apply {
                        put("name", f.name)
                        put("path", childRel)
                        put("isDir", f.isDirectory)
                        put("size", if (f.isDirectory) 0L else f.length())
                        put("mtimeMs", f.lastModified())
                        put("ext", if (f.isDirectory) "" else f.extension.lowercase(Locale.ROOT).let { if (it.isEmpty()) "" else ".$it" })
                        put("mime", if (f.isDirectory) "inode/directory" else guessMime(f.name))
                    })
                }
                val segs = if (normRel.isEmpty()) emptyList() else normRel.split('/')
                val parentPath = if (segs.isEmpty()) JSONObject.NULL else segs.dropLast(1).joinToString("/")
                sendJson(req, out, 200, JSONObject().apply {
                    put("root", rootToJson(root, canWrite))
                    put("path", normRel)
                    put("parentPath", parentPath)
                    put("allowWrite", canWrite)
                    put("items", items)
                })
            }
            req.path == "/api/v1/fs/stat" && req.method == "GET" -> {
                val root = config.findRoot(req.query["root"]) ?: throw HttpStatusException(404, "共享目录不存在")
                val rel = req.query["path"] ?: ""
                val f = resolveSafeFile(File(root.path), rel)
                if (!f.exists()) throw HttpStatusException(404, "文件不存在")
                val obj = JSONObject().apply {
                    put("name", f.name)
                    put("path", normalizeRelPath(rel))
                    put("isDir", f.isDirectory)
                    put("size", if (f.isDirectory) 0L else f.length())
                    put("mtimeMs", f.lastModified())
                    put("mime", if (f.isDirectory) "inode/directory" else guessMime(f.name))
                }
                if (req.query["hash"] == "1" && f.isFile) {
                    obj.put("sha256", computeFileSha256(f))
                }
                sendJson(req, out, 200, obj)
            }
            req.path == "/api/v1/fs/download" && (req.method == "GET" || req.method == "HEAD") -> {
                val root = config.findRoot(req.query["root"]) ?: throw HttpStatusException(404, "共享目录不存在")
                val f = resolveSafeFile(File(root.path), req.query["path"] ?: "")
                streamDownload(req, out, f, req.query["download"] == "1", req.method == "HEAD")
            }
            req.path == "/api/v1/fs/thumb" && req.method == "GET" -> {
                val root = config.findRoot(req.query["root"]) ?: throw HttpStatusException(404, "共享目录不存在")
                val f = resolveSafeFile(File(root.path), req.query["path"] ?: "")
                serveThumbnailFile(req, out, f)
            }
            req.path == "/api/v1/fs/preview-doc" && req.method == "GET" -> {
                val root = config.findRoot(req.query["root"]) ?: throw HttpStatusException(404, "共享目录不存在")
                val f = resolveSafeFile(File(root.path), req.query["path"] ?: "")
                try {
                    sendJson(req, out, 200, MediaAndDocHelper.buildDocumentPreview(f))
                } catch (e: Exception) {
                    throw HttpStatusException(400, e.message ?: "文档解析失败")
                }
            }
            req.path == "/api/v1/fs/upload" && (req.method == "PUT" || req.method == "POST") -> {
                if (!canWrite) throw HttpStatusException(403, "目标设备当前为只读模式")
                val root = config.findRoot(req.query["root"]) ?: throw HttpStatusException(404, "共享目录不存在")
                val rel = req.query["path"] ?: ""
                val overwrite = req.query["overwrite"] != "0"
                val expectedSha = req.query["sha256"] ?: req.headers["x-file-sha256"] ?: ""
                val mtime = (req.query["mtime"] ?: req.headers["x-file-mtime"] ?: "0").toLongOrNull() ?: 0L
                val syncKey = req.query["syncKey"] ?: ""
                val res = streamUpload(req, File(root.path), rel, overwrite, expectedSha, mtime)
                val rec = config.recordTransfer(JSONObject().apply {
                    put("syncKey", syncKey)
                    put("direction", "received")
                    put("fileName", res.getString("name"))
                    put("relPath", res.getString("path"))
                    put("savedPath", res.getString("fullPath"))
                    put("rootId", root.id)
                    put("mime", guessMime(res.getString("name")))
                    put("size", res.getLong("size"))
                    put("sha256", res.getString("sha256"))
                    put("verified", res.getBoolean("verified"))
                    put("peerDeviceId", caller.client?.deviceId ?: "")
                    put("peerName", caller.client?.deviceName ?: "已授权设备")
                    put("durationMs", res.getLong("durationMs"))
                })
                emitEvent("transfer_received", rec)
                res.put("fileName", res.getString("name"))
                res.put("relPath", res.getString("path"))
                res.put("transferId", rec.getString("id"))
                res.put("syncKey", syncKey)
                sendJson(req, out, 200, res)
            }
            req.path == "/api/v1/transfer/send" && (req.method == "POST" || req.method == "PUT") -> {
                val rel = req.query["relPath"]?.takeIf { it.isNotBlank() } ?: req.query["name"] ?: "unnamed.bin"
                val expectedSha = req.query["sha256"] ?: req.headers["x-file-sha256"] ?: ""
                val mtime = (req.query["mtime"] ?: req.headers["x-file-mtime"] ?: "0").toLongOrNull() ?: 0L
                val senderName = req.query["senderName"] ?: caller.client?.deviceName ?: "已配对设备"
                val syncKey = req.query["syncKey"] ?: ""
                val res = streamUpload(req, File(config.receiveDir), rel, false, expectedSha, mtime)
                val rec = config.recordTransfer(JSONObject().apply {
                    put("syncKey", syncKey)
                    put("direction", "received")
                    put("fileName", res.getString("name"))
                    put("relPath", res.getString("path"))
                    put("savedPath", res.getString("fullPath"))
                    put("rootId", "receive")
                    put("mime", guessMime(res.getString("name")))
                    put("size", res.getLong("size"))
                    put("sha256", res.getString("sha256"))
                    put("verified", res.getBoolean("verified"))
                    put("peerDeviceId", caller.client?.deviceId ?: "")
                    put("peerName", senderName)
                    put("durationMs", res.getLong("durationMs"))
                })
                emitEvent("transfer_received", rec)
                sendJson(req, out, 200, JSONObject().apply {
                    put("ok", true)
                    put("fileName", res.getString("name"))
                    put("savedPath", res.getString("fullPath"))
                    put("relPath", res.getString("path"))
                    put("size", res.getLong("size"))
                    put("sha256", res.getString("sha256"))
                    put("verified", res.getBoolean("verified"))
                    put("mtimeMs", res.getLong("mtimeMs"))
                    put("durationMs", res.getLong("durationMs"))
                    put("transferId", rec.getString("id"))
                    put("syncKey", syncKey)
                })
            }
            req.path == "/api/v1/transfer/sync-delete" && req.method == "POST" -> {
                val body = readJsonBody(req)
                val clearAll = body.optBoolean("clearAll", false)
                val items = mutableListOf<JSONObject>()
                body.optJSONArray("items")?.let { arr ->
                    for (i in 0 until arr.length()) items.add(arr.getJSONObject(i))
                }
                val removed = config.deleteTransfersBySyncMatch(caller.client?.deviceId ?: "", clearAll, items)
                if (removed > 0) emitEvent("state_changed", JSONObject().put("reason", "transfers_sync_deleted").put("removed", removed))
                sendJson(req, out, 200, JSONObject().put("ok", true).put("removed", removed))
            }
            req.path == "/api/v1/fs/mkdir" && req.method == "POST" -> {
                if (!canWrite) throw HttpStatusException(403, "目标设备当前为只读模式")
                val body = readJsonBody(req)
                val root = config.findRoot(body.optString("root")) ?: throw HttpStatusException(404, "共享目录不存在")
                val dir = resolveSafeFile(File(root.path), body.optString("path", ""))
                dir.mkdirs()
                sendJson(req, out, 200, JSONObject().put("ok", true).put("name", dir.name))
            }
            req.path == "/api/v1/fs/move" && req.method == "POST" -> {
                if (!canWrite) throw HttpStatusException(403, "目标设备当前为只读模式")
                val body = readJsonBody(req)
                val root = config.findRoot(body.optString("root")) ?: throw HttpStatusException(404, "共享目录不存在")
                val src = resolveSafeFile(File(root.path), body.optString("fromPath", ""))
                val dst = resolveSafeFile(File(root.path), body.optString("toPath", ""))
                if (!src.exists()) throw HttpStatusException(404, "源文件不存在")
                dst.parentFile?.mkdirs()
                if (!src.renameTo(dst)) {
                    src.copyRecursively(dst, overwrite = true)
                    src.deleteRecursively()
                }
                sendJson(req, out, 200, JSONObject().put("ok", true))
            }
            req.path == "/api/v1/fs/copy" && req.method == "POST" -> {
                if (!canWrite) throw HttpStatusException(403, "目标设备当前为只读模式")
                val body = readJsonBody(req)
                val root = config.findRoot(body.optString("root")) ?: throw HttpStatusException(404, "共享目录不存在")
                val src = resolveSafeFile(File(root.path), body.optString("fromPath", ""))
                val dst = resolveSafeFile(File(root.path), body.optString("toPath", ""))
                if (!src.exists()) throw HttpStatusException(404, "源文件不存在")
                dst.parentFile?.mkdirs()
                src.copyRecursively(dst, overwrite = true)
                sendJson(req, out, 200, JSONObject().put("ok", true))
            }
            req.path == "/api/v1/fs/delete" && req.method == "DELETE" -> {
                if (!canWrite) throw HttpStatusException(403, "目标设备当前为只读模式")
                val root = config.findRoot(req.query["root"]) ?: throw HttpStatusException(404, "共享目录不存在")
                val rel = normalizeRelPath(req.query["path"] ?: "")
                if (rel.isEmpty()) throw HttpStatusException(403, "禁止删除整个根目录")
                val target = resolveSafeFile(File(root.path), rel)
                if (!target.exists()) throw HttpStatusException(404, "目标不存在")
                target.deleteRecursively()
                sendJson(req, out, 200, JSONObject().put("ok", true))
            }
            else -> throw HttpStatusException(404, "未知接口")
        }
    }

    // ---------------- WebDAV (RFC 4918 Class 2 Subset for Windows Explorer) ----------------

    private fun drainBody(req: HttpRequest) {
        val len = req.headers["content-length"]?.toLongOrNull() ?: 0L
        if (len <= 0L) return
        val buf = ByteArray(8192)
        var rem = len
        while (rem > 0) {
            val n = req.input.read(buf, 0, minOf(buf.size.toLong(), rem).toInt())
            if (n <= 0) break
            rem -= n
        }
    }

    private fun sendDavOptions(req: HttpRequest, out: OutputStream) {
        val h = corsHeaders(req)
        h["DAV"] = "1, 2"
        h["Allow"] = "OPTIONS, PROPFIND, PROPPATCH, GET, HEAD, PUT, DELETE, MKCOL, MOVE, COPY, LOCK, UNLOCK"
        h["MS-Author-Via"] = "DAV"
        sendRaw(out, 200, h, ByteArray(0))
    }

    private fun sendBrowserDavHint(req: HttpRequest, out: OutputStream) {
        val html = "<!DOCTYPE html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>轻传 AirLink · 网络磁盘接口</title>" +
            "<style>body{font-family:system-ui,-apple-system,sans-serif;background:#f6f6f4;color:#111827;display:grid;place-items:center;min-height:100vh;margin:0;padding:20px}" +
            ".card{background:#fff;border:1px solid rgba(15,23,42,.08);border-radius:16px;padding:24px;max-width:420px;text-align:center}" +
            "a{display:inline-block;margin-top:14px;padding:10px 20px;border-radius:10px;background:#111827;color:#fff;text-decoration:none;font-weight:600}</style></head>" +
            "<body><div class=\"card\"><h2 style=\"margin:0 0 8px\">这是 WebDAV 网络磁盘挂载地址</h2>" +
            "<p style=\"margin:0;color:#5b6370;font-size:14px;line-height:1.6\">当前路径用于 Windows「此电脑」或支持 WebDAV 的文件管理器挂载「${escapeXml(config.deviceName)}」。如需在浏览器中直接管理与互传文件，请打开可视化页面：</p>" +
            "<a href=\"/\">打开轻传可视化界面</a></div></body></html>"
        val h = corsHeaders(req)
        h["Content-Type"] = "text/html; charset=utf-8"
        sendRaw(out, 200, h, html.toByteArray(Charsets.UTF_8))
    }

    private fun serveThumbnailFile(req: HttpRequest, out: OutputStream, file: File) {
        if (!file.exists() || !file.isFile) throw HttpStatusException(404, "文件不存在")
        val mime = guessMime(file.name)
        val thumb = MediaAndDocHelper.getOrCreateThumbnail(context, file, mime, 320)
        if (thumb == null || !thumb.exists()) {
            sendRaw(out, 204, corsHeaders(req), ByteArray(0))
            return
        }
        val bytes = thumb.readBytes()
        val h = corsHeaders(req)
        h["Content-Type"] = "image/jpeg"
        h["Cache-Control"] = "public, max-age=3600"
        sendRaw(out, 200, h, bytes)
    }

    private fun handleWebDav(req: HttpRequest, out: OutputStream, permission: String, baseSegs: List<String>) {
        if (req.method == "OPTIONS") {
            sendDavOptions(req, out)
            return
        }
        val rawSegs = req.path.split('/').filter { it.isNotEmpty() }.map { urlDecode(it) }
        val rest = rawSegs.drop(baseSegs.size)
        val rootId = rest.firstOrNull()
        val relPath = rest.drop(1).joinToString("/")
        val canWrite = permission == "write" && config.allowWrite

        if (req.method == "LOCK") {
            if (!canWrite) throw HttpStatusException(403, "只读模式")
            drainBody(req)
            val lockTok = "opaquelocktoken:${UUID.randomUUID()}"
            val xml = "<?xml version=\"1.0\" encoding=\"utf-8\"?><D:prop xmlns:D=\"DAV:\"><D:lockdiscovery><D:activelock>" +
                "<D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:depth>infinity</D:depth>" +
                "<D:timeout>Second-3600</D:timeout><D:locktoken><D:href>$lockTok</D:href></D:locktoken></D:activelock></D:lockdiscovery></D:prop>"
            val h = corsHeaders(req)
            h["Content-Type"] = "application/xml; charset=utf-8"
            h["Lock-Token"] = "<$lockTok>"
            sendRaw(out, 200, h, xml.toByteArray(Charsets.UTF_8))
            return
        }
        if (req.method == "UNLOCK") {
            drainBody(req)
            sendRaw(out, 204, corsHeaders(req), ByteArray(0))
            return
        }
        if (req.method == "PROPPATCH") {
            if (!canWrite) throw HttpStatusException(403, "只读模式")
            drainBody(req)
            val xml = "<?xml version=\"1.0\" encoding=\"utf-8\"?><D:multistatus xmlns:D=\"DAV:\"><D:response>" +
                "<D:href>${escapeXml(req.path)}</D:href><D:propstat><D:prop/><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>"
            val h = corsHeaders(req)
            h["Content-Type"] = "application/xml; charset=utf-8"
            sendRaw(out, 207, h, xml.toByteArray(Charsets.UTF_8))
            return
        }

        if (rootId == null) {
            if (req.method == "GET" || req.method == "HEAD") {
                if (req.method == "HEAD") {
                    val h = corsHeaders(req)
                    h["Content-Type"] = "text/html; charset=utf-8"
                    sendRaw(out, 200, h, ByteArray(0))
                } else {
                    sendBrowserDavHint(req, out)
                }
                return
            }
            if (req.method != "PROPFIND") throw HttpStatusException(405, "不支持此方法")
            drainBody(req)
            val depth = req.headers["depth"] ?: "1"
            val sb = StringBuilder("<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<D:multistatus xmlns:D=\"DAV:\">\n")
            sb.append(davProp(encodeHref(baseSegs) + "/", config.deviceName, true, 0L, System.currentTimeMillis()))
            if (depth != "0") {
                for (r in config.getActiveRoots()) {
                    sb.append(davProp(encodeHref(baseSegs + r.id) + "/", r.name, true, 0L, System.currentTimeMillis()))
                }
            }
            sb.append("</D:multistatus>")
            val bytes = sb.toString().toByteArray(Charsets.UTF_8)
            val h = corsHeaders(req)
            h["Content-Type"] = "application/xml; charset=utf-8"
            sendRaw(out, 207, h, bytes)
            return
        }

        val root = config.findRoot(rootId)
        if (root == null) {
            drainBody(req)
            sendRaw(out, 404, corsHeaders(req), ByteArray(0))
            return
        }
        val target = resolveSafeFile(File(root.path), relPath)

        when (req.method) {
            "PROPFIND" -> {
                drainBody(req)
                if (!target.exists()) {
                    sendRaw(out, 404, corsHeaders(req), ByteArray(0))
                    return
                }
                val depth = req.headers["depth"] ?: "1"
                val relSegs = normalizeRelPath(relPath).split('/').filter { it.isNotEmpty() }
                val baseHref = baseSegs + root.id + relSegs
                val sb = StringBuilder("<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<D:multistatus xmlns:D=\"DAV:\">\n")
                sb.append(davProp(encodeHref(baseHref) + if (target.isDirectory) "/" else "", if (relSegs.isEmpty()) root.name else target.name, target.isDirectory, target.length(), target.lastModified()))
                if (target.isDirectory && depth != "0") {
                    for (child in target.listFiles().orEmpty()) {
                        if (child.name.endsWith(".airlink.tmp")) continue
                        sb.append(davProp(encodeHref(baseHref + child.name) + if (child.isDirectory) "/" else "", child.name, child.isDirectory, child.length(), child.lastModified()))
                    }
                }
                sb.append("</D:multistatus>")
                val bytes = sb.toString().toByteArray(Charsets.UTF_8)
                val h = corsHeaders(req)
                h["Content-Type"] = "application/xml; charset=utf-8"
                sendRaw(out, 207, h, bytes)
            }
            "GET", "HEAD" -> {
                if (target.isDirectory) {
                    if (req.method == "HEAD") sendRaw(out, 200, corsHeaders(req), ByteArray(0))
                    else sendBrowserDavHint(req, out)
                } else {
                    streamDownload(req, out, target, false, req.method == "HEAD")
                }
            }
            "PUT" -> {
                if (!canWrite) throw HttpStatusException(403, "只读模式")
                val existed = target.exists()
                streamUpload(req, File(root.path), relPath, true, "", 0L)
                sendRaw(out, if (existed) 204 else 201, corsHeaders(req), ByteArray(0))
            }
            "MKCOL" -> {
                if (!canWrite) throw HttpStatusException(403, "只读模式")
                if (target.exists()) throw HttpStatusException(405, "目录已存在")
                target.mkdirs()
                sendRaw(out, 201, corsHeaders(req), ByteArray(0))
            }
            "DELETE" -> {
                if (!canWrite) throw HttpStatusException(403, "只读模式")
                if (normalizeRelPath(relPath).isEmpty()) throw HttpStatusException(403, "禁止删除根目录")
                target.deleteRecursively()
                sendRaw(out, 204, corsHeaders(req), ByteArray(0))
            }
            "MOVE", "COPY" -> {
                if (!canWrite) throw HttpStatusException(403, "只读模式")
                val destHdr = req.headers["destination"] ?: throw HttpStatusException(400, "缺少 Destination")
                val destPath = java.net.URI(destHdr).path
                val destRest = destPath.split('/').filter { it.isNotEmpty() }.map { urlDecode(it) }.drop(baseSegs.size)
                if (destRest.firstOrNull() != root.id) throw HttpStatusException(403, "禁止跨根目录移动")
                val dst = resolveSafeFile(File(root.path), destRest.drop(1).joinToString("/"))
                dst.parentFile?.mkdirs()
                if (req.method == "MOVE") {
                    if (!target.renameTo(dst)) {
                        target.copyRecursively(dst, overwrite = true)
                        target.deleteRecursively()
                    }
                } else {
                    target.copyRecursively(dst, overwrite = true)
                }
                sendRaw(out, 201, corsHeaders(req), ByteArray(0))
            }
            else -> throw HttpStatusException(405, "不支持的方法")
        }
    }

    // ---------------- Streaming Lossless FS Ops ----------------

    private fun normalizeRelPath(raw: String): String {
        val cleaned = raw.replace('\\', '/').trim()
        if (cleaned.contains('\u0000')) throw HttpStatusException(400, "非法路径")
        val segs = cleaned.split('/').map { it.trim() }.filter { it.isNotEmpty() && it != "." }
        for (s in segs) {
            if (s == "..") throw HttpStatusException(403, "禁止访问上级目录")
        }
        return segs.joinToString("/")
    }

    private fun resolveSafeFile(rootDir: File, relPath: String): File {
        val rootCanon = rootDir.canonicalFile
        val norm = normalizeRelPath(relPath)
        val target = if (norm.isEmpty()) rootCanon else File(rootCanon, norm)
        val canonTarget = target.canonicalFile
        val ok = canonTarget.path == rootCanon.path || canonTarget.path.startsWith(rootCanon.path + File.separator)
        if (!ok) throw HttpStatusException(403, "路径越权")
        return canonTarget
    }

    private fun deduplicate(file: File): File {
        if (!file.exists()) return file
        val parent = file.parentFile ?: return file
        val name = file.name
        val dot = name.lastIndexOf('.')
        val base = if (dot > 0) name.substring(0, dot) else name
        val ext = if (dot > 0) name.substring(dot) else ""
        for (i in 1..9999) {
            val cand = File(parent, "$base ($i)$ext")
            if (!cand.exists()) return cand
        }
        return File(parent, "$base-${System.currentTimeMillis()}$ext")
    }

    private fun streamUpload(
        req: HttpRequest,
        rootDir: File,
        relPath: String,
        overwrite: Boolean,
        expectedSha: String,
        mtimeMs: Long
    ): JSONObject {
        val norm = normalizeRelPath(relPath)
        if (norm.isEmpty()) throw HttpStatusException(400, "缺少目标文件名")
        val target = resolveSafeFile(rootDir, norm)
        target.parentFile?.mkdirs()
        val finalFile = if (overwrite) target else deduplicate(target)
        val tmpFile = File(finalFile.parentFile, "airlink_tmp_${UUID.randomUUID().toString().take(8)}.airlink.tmp")

        val digest = MessageDigest.getInstance("SHA-256")
        var totalWritten = 0L
        val started = System.currentTimeMillis()

        try {
            FileOutputStream(tmpFile).use { fos ->
                val isChunked = req.headers["transfer-encoding"]?.lowercase(Locale.ROOT)?.contains("chunked") == true
                if (isChunked) {
                    totalWritten = copyChunkedBody(req.input, fos, digest)
                } else {
                    val contentLen = req.headers["content-length"]?.toLongOrNull() ?: 0L
                    val buf = ByteArray(65536)
                    var remaining = contentLen
                    while (remaining > 0) {
                        val toRead = minOf(buf.size.toLong(), remaining).toInt()
                        val n = req.input.read(buf, 0, toRead)
                        if (n <= 0) throw HttpStatusException(400, "传输中断")
                        fos.write(buf, 0, n)
                        digest.update(buf, 0, n)
                        totalWritten += n
                        remaining -= n
                    }
                }
                fos.flush()
            }

            val actualSha = digest.digest().joinToString("") { "%02x".format(it) }
            val cleanExpected = expectedSha.trim().lowercase(Locale.ROOT)
            var verified = false
            if (cleanExpected.isNotEmpty()) {
                if (cleanExpected != actualSha) {
                    tmpFile.delete()
                    throw HttpStatusException(422, "无损校验失败：SHA-256 不一致")
                }
                verified = true
            }

            if (finalFile.exists()) finalFile.delete()
            if (!tmpFile.renameTo(finalFile)) {
                tmpFile.copyTo(finalFile, overwrite = true)
                tmpFile.delete()
            }
            if (mtimeMs > 0L) finalFile.setLastModified(mtimeMs)
            // Notify Android MediaStore immediately with explicit MIME so .docx/.pdf/.zip and media files appear instantly
            try {
                val scannedMime = guessMime(finalFile.name).takeIf { it != "application/octet-stream" }
                MediaScannerConnection.scanFile(context, arrayOf(finalFile.absolutePath), scannedMime?.let { arrayOf(it) }, null)
            } catch (_: Exception) {}

            val relFinal = finalFile.canonicalPath.removePrefix(rootDir.canonicalPath).trimStart(File.separatorChar).replace(File.separatorChar, '/')
            return JSONObject().apply {
                put("ok", true)
                put("name", finalFile.name)
                put("path", relFinal)
                put("fullPath", finalFile.absolutePath)
                put("size", totalWritten)
                put("sha256", actualSha)
                put("verified", verified)
                put("mtimeMs", finalFile.lastModified())
                put("durationMs", maxOf(1L, System.currentTimeMillis() - started))
            }
        } catch (e: Exception) {
            tmpFile.delete()
            throw e
        }
    }

    private fun copyChunkedBody(input: BufferedInputStream, out: OutputStream, digest: MessageDigest): Long {
        var total = 0L
        val buf = ByteArray(65536)
        while (true) {
            val sizeLine = readAsciiLine(input).trim()
            val chunkSize = sizeLine.substringBefore(';').trim().toLongOrNull(16)
                ?: throw HttpStatusException(400, "无效的 chunked 长度")
            if (chunkSize == 0L) {
                readAsciiLine(input)
                break
            }
            var rem = chunkSize
            while (rem > 0) {
                val n = input.read(buf, 0, minOf(buf.size.toLong(), rem).toInt())
                if (n <= 0) throw HttpStatusException(400, "分块传输中断")
                out.write(buf, 0, n)
                digest.update(buf, 0, n)
                total += n
                rem -= n
            }
            readAsciiLine(input) // trailing CRLF
        }
        return total
    }

    private fun readAsciiLine(input: InputStream): String {
        val sb = StringBuilder()
        while (true) {
            val b = input.read()
            if (b == -1 || b == '\n'.code) break
            if (b != '\r'.code) sb.append(b.toChar())
        }
        return sb.toString()
    }

    private fun streamDownload(req: HttpRequest, out: OutputStream, file: File, forceDownload: Boolean, headOnly: Boolean) {
        if (!file.exists()) throw HttpStatusException(404, "文件不存在")
        if (file.isDirectory) throw HttpStatusException(400, "不能直接下载目录")
        val total = file.length()
        val mime = if (forceDownload) "application/octet-stream" else guessMime(file.name)
        val headers = corsHeaders(req)
        headers["Content-Type"] = mime
        headers["Content-Encoding"] = "identity"
        headers["Accept-Ranges"] = "bytes"
        headers["Cache-Control"] = "no-store"
        headers["X-File-Size"] = total.toString()
        headers["X-File-Mtime"] = file.lastModified().toString()
        headers["Content-Disposition"] = buildContentDisposition(file.name, !forceDownload)

        val rangeHdr = req.headers["range"]
        var start = 0L
        var end = maxOf(0L, total - 1)
        var status = 200
        if (!rangeHdr.isNullOrBlank() && total > 0 && rangeHdr.startsWith("bytes=")) {
            val parts = rangeHdr.removePrefix("bytes=").split('-')
            if (parts.size == 2) {
                start = parts[0].toLongOrNull() ?: 0L
                end = parts[1].toLongOrNull() ?: (total - 1)
                if (parts[0].isEmpty() && parts[1].isNotEmpty()) {
                    val suffix = parts[1].toLongOrNull() ?: 0L
                    start = maxOf(0L, total - suffix)
                    end = total - 1
                }
                end = minOf(end, total - 1)
                if (start <= end && start < total) {
                    status = 206
                    headers["Content-Range"] = "bytes $start-$end/$total"
                }
            }
        }
        val length = if (total == 0L) 0L else (end - start + 1)
        headers["Content-Length"] = length.toString()
        writeHeaders(out, status, headers)
        if (headOnly || length == 0L) {
            out.flush()
            return
        }
        RandomAccessFile(file, "r").use { raf ->
            raf.seek(start)
            val buf = ByteArray(65536)
            var rem = length
            while (rem > 0) {
                val n = raf.read(buf, 0, minOf(buf.size.toLong(), rem).toInt())
                if (n <= 0) break
                out.write(buf, 0, n)
                rem -= n
            }
            out.flush()
        }
    }

    private fun computeFileSha256(file: File): String {
        val md = MessageDigest.getInstance("SHA-256")
        FileInputStream(file).use { fis ->
            val buf = ByteArray(65536)
            while (true) {
                val n = fis.read(buf)
                if (n <= 0) break
                md.update(buf, 0, n)
            }
        }
        return md.digest().joinToString("") { "%02x".format(it) }
    }

    private fun serveAsset(req: HttpRequest, out: OutputStream) {
        val clean = if (req.path == "/") "index.html" else req.path.trimStart('/')
        if (clean.contains("..")) throw HttpStatusException(403, "非法路径")
        val assetPath = "web/$clean"
        val bytes = try {
            context.assets.open(assetPath).use { it.readBytes() }
        } catch (_: Exception) {
            context.assets.open("web/index.html").use { it.readBytes() }
        }
        val h = corsHeaders(req)
        h["Content-Type"] = guessMime(clean)
        h["Cache-Control"] = "no-cache"
        sendRaw(out, 200, h, if (req.method == "HEAD") ByteArray(0) else bytes, bytes.size)
    }

    // ---------------- Builders & Helpers ----------------

    private fun buildLocalState(): JSONObject {
        val ifaces = discovery.getInterfaces()
        val prefIp = discovery.getPreferredAddress()
        val hs = ifaces.firstOrNull { it.kind == "hotspot-host" || it.kind == "hotspot-client" }
        val baseUrl = "http://$prefIp:$port"
        val pairUrl = "$baseUrl/?pair=${URLEncoder.encode(config.qrToken, "UTF-8")}"

        return JSONObject().apply {
            put("self", JSONObject().apply {
                put("deviceId", config.deviceId)
                put("deviceName", config.deviceName)
                put("platform", "android")
                put("version", PeerConfig.APP_VERSION)
                put("repoUrl", PeerConfig.REPO_URL)
                put("port", port)
                put("localToken", config.localToken)
                put("allowWrite", config.allowWrite)
                put("syncDeleteTransfers", config.syncDeleteTransfers)
                put("hasAllFilesPermission", Build.VERSION.SDK_INT < Build.VERSION_CODES.R || Environment.isExternalStorageManager())
                put("mode", config.mode)
                put("receiveDir", config.receiveDir)
                put("exposeAllDrives", false)
                put("hotspotSsid", config.hotspotSsid)
                put("hotspotPassword", config.hotspotPassword)
            })
            put("network", JSONObject().apply {
                put("preferredIp", prefIp)
                put("baseUrl", baseUrl)
                put("pairUrl", pairUrl)
                put("webdavUrl", "$baseUrl/webdav/")
                put("hotspotDetected", hs != null)
                val arr = JSONArray()
                for (i in ifaces) {
                    arr.put(JSONObject().apply {
                        put("name", i.name)
                        put("address", i.address)
                        put("broadcast", i.broadcast)
                        put("kind", i.kind)
                        put("label", i.label)
                    })
                }
                put("interfaces", arr)
            })
            put("pairing", JSONObject().apply {
                put("pin", config.currentPin)
                put("qrToken", config.qrToken)
                val pArr = JSONArray()
                for (r in config.listPendingRequests()) {
                    pArr.put(JSONObject().apply {
                        put("requestId", r.requestId)
                        put("deviceId", r.deviceId)
                        put("deviceName", r.deviceName)
                        put("platform", r.platform)
                        put("ip", r.ip)
                        put("requestedPermission", r.requestedPermission)
                    })
                }
                put("pendingRequests", pArr)
            })
            val rootsArr = JSONArray()
            for (r in config.getActiveRoots()) rootsArr.put(rootToJson(r, config.allowWrite))
            put("roots", rootsArr)
            put("discoveredPeers", discovery.listPeersJson())

            val tpArr = JSONArray()
            for (tp in config.trustedPeers.values) {
                tpArr.put(JSONObject().apply {
                    put("deviceId", tp.deviceId)
                    put("deviceName", tp.deviceName)
                    put("platform", tp.platform)
                    put("host", tp.host)
                    put("port", tp.port)
                    put("token", tp.token)
                    put("permission", tp.permission)
                })
            }
            put("trustedPeers", tpArr)

            val acArr = JSONArray()
            for (c in config.authorizedClients.values) {
                acArr.put(JSONObject().apply {
                    put("deviceId", c.deviceId)
                    put("deviceName", c.deviceName)
                    put("platform", c.platform)
                    put("permission", c.permission)
                    put("effectivePermission", config.effectivePermission(c))
                    put("token", c.token)
                    put("createdAt", c.createdAt)
                    put("lastSeenAt", c.lastSeenAt)
                })
            }
            put("authorizedClients", acArr)

            val trArr = JSONArray()
            for (t in config.transfers) trArr.put(t)
            put("transfers", trArr)
        }
    }

    private fun rootToJson(r: SharedRoot, writable: Boolean) = JSONObject().apply {
        put("id", r.id)
        put("name", r.name)
        put("path", r.path)
        put("kind", r.kind)
        put("writable", writable)
    }

    private fun readJsonBody(req: HttpRequest): JSONObject {
        val len = req.headers["content-length"]?.toIntOrNull() ?: 0
        if (len <= 0) return JSONObject()
        if (len > 1024 * 1024) throw HttpStatusException(413, "请求体过大")
        val data = ByteArray(len)
        var off = 0
        while (off < len) {
            val n = req.input.read(data, off, len - off)
            if (n <= 0) break
            off += n
        }
        val text = String(data, 0, off, Charsets.UTF_8).trim()
        return if (text.isEmpty()) JSONObject() else JSONObject(text)
    }

    private fun sendJson(req: HttpRequest, out: OutputStream, status: Int, obj: JSONObject) {
        val bytes = obj.toString().toByteArray(Charsets.UTF_8)
        val h = corsHeaders(req)
        h["Content-Type"] = "application/json; charset=utf-8"
        h["Cache-Control"] = "no-store"
        sendRaw(out, status, h, bytes)
    }

    private fun sendRaw(out: OutputStream, status: Int, headers: MutableMap<String, String>, body: ByteArray, declaredLen: Int = body.size) {
        headers["Content-Length"] = declaredLen.toString()
        writeHeaders(out, status, headers)
        if (body.isNotEmpty()) out.write(body)
        out.flush()
    }

    private fun writeHeaders(out: OutputStream, status: Int, headers: Map<String, String>) {
        val reason = when (status) {
            200 -> "OK"
            201 -> "Created"
            202 -> "Accepted"
            204 -> "No Content"
            206 -> "Partial Content"
            207 -> "Multi-Status"
            400 -> "Bad Request"
            401 -> "Unauthorized"
            403 -> "Forbidden"
            404 -> "Not Found"
            405 -> "Method Not Allowed"
            413 -> "Payload Too Large"
            422 -> "Unprocessable Entity"
            else -> "Error"
        }
        val sb = StringBuilder("HTTP/1.1 $status $reason\r\n")
        for ((k, v) in headers) sb.append("$k: $v\r\n")
        sb.append("\r\n")
        out.write(sb.toString().toByteArray(Charsets.ISO_8859_1))
    }

    private fun buildContentDisposition(fileName: String, inline: Boolean): String {
        val ascii = fileName.map { if (it.code in 32..126 && it != '"' && it != '\\') it else '_' }.joinToString("")
        val encoded = URLEncoder.encode(fileName, "UTF-8").replace("+", "%20")
        return "${if (inline) "inline" else "attachment"}; filename=\"$ascii\"; filename*=UTF-8''$encoded"
    }

    private fun encodeHref(parts: List<String>): String =
        "/" + parts.joinToString("/") { URLEncoder.encode(it, "UTF-8").replace("+", "%20") }

    private fun escapeXml(s: String): String = s
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace("\"", "&quot;")

    private fun davProp(href: String, name: String, isDir: Boolean, size: Long, mtime: Long): String {
        val df = SimpleDateFormat("EEE, dd MMM yyyy HH:mm:ss 'GMT'", Locale.US).apply { timeZone = TimeZone.getTimeZone("GMT") }
        val iso = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.US).apply { timeZone = TimeZone.getTimeZone("GMT") }
        val ts = if (mtime > 0L) mtime else System.currentTimeMillis()
        val resType = if (isDir) "<D:resourcetype><D:collection/></D:resourcetype>" else "<D:resourcetype/>"
        val sizePart = if (isDir) "<D:getcontentlength>0</D:getcontentlength>" else "<D:getcontentlength>$size</D:getcontentlength><D:getcontenttype>${escapeXml(guessMime(name))}</D:getcontenttype>"
        return "<D:response><D:href>${escapeXml(href)}</D:href><D:propstat><D:prop>" +
            "<D:displayname>${escapeXml(name)}</D:displayname>$resType$sizePart" +
            "<D:creationdate>${iso.format(Date(ts))}</D:creationdate>" +
            "<D:getlastmodified>${df.format(Date(ts))}</D:getlastmodified>" +
            "<D:getetag>\"$ts-$size\"</D:getetag>" +
            "<D:supportedlock><D:lockentry><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry></D:supportedlock>" +
            "</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>\n"
    }

    private fun guessMime(name: String): String {
        return when (name.substringAfterLast('.', "").lowercase(Locale.ROOT)) {
            "html", "htm" -> "text/html; charset=utf-8"
            "css" -> "text/css; charset=utf-8"
            "js", "mjs" -> "application/javascript; charset=utf-8"
            "json" -> "application/json; charset=utf-8"
            "txt", "md", "log", "kt", "java", "py", "ts", "xml", "yaml", "yml" -> "text/plain; charset=utf-8"
            "png" -> "image/png"
            "jpg", "jpeg" -> "image/jpeg"
            "webp" -> "image/webp"
            "gif" -> "image/gif"
            "svg" -> "image/svg+xml"
            "mp4" -> "video/mp4"
            "mov" -> "video/quicktime"
            "webm" -> "video/webm"
            "mkv" -> "video/x-matroska"
            "avi" -> "video/x-msvideo"
            "mp3" -> "audio/mpeg"
            "m4a" -> "audio/mp4"
            "aac" -> "audio/aac"
            "ogg" -> "audio/ogg"
            "wav" -> "audio/wav"
            "flac" -> "audio/flac"
            "pdf" -> "application/pdf"
            "doc" -> "application/msword"
            "docx" -> "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
            "xls" -> "application/vnd.ms-excel"
            "xlsx" -> "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            "ppt" -> "application/vnd.ms-powerpoint"
            "pptx" -> "application/vnd.openxmlformats-officedocument.presentationml.presentation"
            "csv" -> "text/csv"
            "zip" -> "application/zip"
            "rar" -> "application/vnd.rar"
            "7z" -> "application/x-7z-compressed"
            "apk" -> "application/vnd.android.package-archive"
            else -> "application/octet-stream"
        }
    }
}
