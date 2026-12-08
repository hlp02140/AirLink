package com.airlink.transfer

import android.content.Context
import android.net.wifi.WifiManager
import org.json.JSONArray
import org.json.JSONObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.URL
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit

data class InterfaceInfo(
    val name: String,
    val address: String,
    val broadcast: String,
    val gatewayGuess: String?,
    val kind: String,
    val label: String,
    val priority: Int
)

data class DiscoveredPeer(
    val deviceId: String,
    val deviceName: String,
    val platform: String,
    val host: String,
    val port: Int,
    val version: String,
    val allowWrite: Boolean,
    val mode: String,
    val via: String,
    val lastSeenAt: Long
)

class UdpDiscovery(
    private val context: Context,
    private val config: PeerConfig,
    private val httpPort: Int,
    private val onPeersChanged: () -> Unit
) {
    private val peers = ConcurrentHashMap<String, DiscoveredPeer>()
    private var socket: DatagramSocket? = null
    private var multicastLock: WifiManager.MulticastLock? = null
    private var scheduler: ScheduledExecutorService? = null
    @Volatile private var running = false

    fun getInterfaces(): List<InterfaceInfo> {
        val list = mutableListOf<InterfaceInfo>()
        try {
            val ifaces = NetworkInterface.getNetworkInterfaces() ?: return list
            while (ifaces.hasMoreElements()) {
                val nif = ifaces.nextElement()
                if (!nif.isUp || nif.isLoopback) continue
                for (ia in nif.interfaceAddresses) {
                    val addr = ia.address
                    if (addr !is Inet4Address || addr.isLoopbackAddress) continue
                    val ip = addr.hostAddress ?: continue
                    if (ip.startsWith("169.254.")) continue
                    val broadcast = ia.broadcast?.hostAddress ?: guessBroadcast(ip)
                    val lower = nif.name.lowercase()
                    val (kind, label, prio) = when {
                        lower.startsWith("ap") || lower.startsWith("swlan") || lower.contains("softap") || ip.endsWith(".1") && (ip.startsWith("192.168.43.") || ip.startsWith("192.168.")) ->
                            Triple("hotspot-host", "本机手机热点 (${nif.name})", 100)
                        ip.startsWith("192.168.137.") ->
                            Triple("hotspot-client", "已连入 Windows 热点", 95)
                        lower.startsWith("wlan") ->
                            Triple("wifi", "Wi-Fi (${nif.name})", 85)
                        lower.startsWith("rmnet") || lower.startsWith("ccmni") || lower.startsWith("tun") ->
                            Triple("virtual", "移动网络/VPN (${nif.name})", 10)
                        else ->
                            Triple("lan", nif.name, 60)
                    }
                    list.add(InterfaceInfo(nif.name, ip, broadcast, guessGateway(ip), kind, label, prio))
                }
            }
        } catch (_: Exception) {
            // ignore
        }
        return list.sortedByDescending { it.priority }
    }

    fun getPreferredAddress(): String {
        val list = getInterfaces()
        if (list.isEmpty()) return "127.0.0.1"
        if (config.mode == "hotspot") {
            list.firstOrNull { it.kind == "hotspot-host" || it.kind == "hotspot-client" }?.let { return it.address }
        }
        return (list.firstOrNull { it.kind != "virtual" } ?: list.first()).address
    }

    private fun guessBroadcast(ip: String): String {
        val p = ip.split(".")
        return if (p.size == 4) "${p[0]}.${p[1]}.${p[2]}.255" else "255.255.255.255"
    }

    private fun guessGateway(ip: String): String? {
        val p = ip.split(".")
        if (p.size != 4 || p[3] == "1") return null
        return "${p[0]}.${p[1]}.${p[2]}.1"
    }

    fun start() {
        running = true
        try {
            val wm = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
            multicastLock = wm?.createMulticastLock("airlink_discovery")?.apply {
                setReferenceCounted(false)
                acquire()
            }
        } catch (_: Exception) {
            // ignore
        }

        try {
            socket = DatagramSocket(null).apply {
                reuseAddress = true
                broadcast = true
                bind(InetSocketAddress(PeerConfig.DISCOVERY_UDP_PORT))
                soTimeout = 1500
            }
        } catch (_: Exception) {
            socket = null
        }

        Thread({ listenLoop() }, "AirLink-UDP-Listen").start()

        scheduler = Executors.newSingleThreadScheduledExecutor().apply {
            scheduleWithFixedDelay({ broadcast("announce") }, 0, 3, TimeUnit.SECONDS)
            scheduleWithFixedDelay({ pruneStale() }, 5, 5, TimeUnit.SECONDS)
        }
        broadcast("discover")
    }

    fun stop() {
        running = false
        scheduler?.shutdownNow()
        try { socket?.close() } catch (_: Exception) {}
        try {
            if (multicastLock?.isHeld == true) multicastLock?.release()
        } catch (_: Exception) {}
    }

    private fun buildBeacon(type: String): ByteArray {
        val obj = JSONObject().apply {
            put("protocol", PeerConfig.PROTOCOL_VERSION)
            put("type", type)
            put("deviceId", config.deviceId)
            put("deviceName", config.deviceName)
            put("platform", "android")
            put("port", httpPort)
            put("version", PeerConfig.APP_VERSION)
            put("allowWrite", config.allowWrite)
            put("mode", config.mode)
        }
        return obj.toString().toByteArray(Charsets.UTF_8)
    }

    fun broadcast(type: String = "announce") {
        val sock = socket ?: return
        val data = buildBeacon(type)
        val targets = linkedSetOf("255.255.255.255")
        for (iface in getInterfaces()) {
            if (iface.kind != "virtual") targets.add(iface.broadcast)
        }
        for (host in targets) {
            try {
                val packet = DatagramPacket(data, data.size, InetAddress.getByName(host), PeerConfig.DISCOVERY_UDP_PORT)
                sock.send(packet)
            } catch (_: Exception) {
                // ignore
            }
        }
    }

    private fun listenLoop() {
        val buf = ByteArray(4096)
        while (running) {
            val sock = socket ?: break
            try {
                val pkt = DatagramPacket(buf, buf.size)
                sock.receive(pkt)
                val msg = String(pkt.data, 0, pkt.length, Charsets.UTF_8)
                val obj = JSONObject(msg)
                if (obj.optString("protocol") != PeerConfig.PROTOCOL_VERSION) continue
                val id = obj.optString("deviceId")
                if (id.isBlank() || id == config.deviceId) continue
                val host = pkt.address.hostAddress ?: continue
                upsertPeer(
                    DiscoveredPeer(
                        deviceId = id,
                        deviceName = obj.optString("deviceName", host),
                        platform = obj.optString("platform", "unknown"),
                        host = host,
                        port = obj.optInt("port", PeerConfig.DEFAULT_HTTP_PORT),
                        version = obj.optString("version", PeerConfig.APP_VERSION),
                        allowWrite = obj.optBoolean("allowWrite", true),
                        mode = obj.optString("mode", "lan"),
                        via = "udp",
                        lastSeenAt = System.currentTimeMillis()
                    )
                )
                if (obj.optString("type") == "discover") {
                    val reply = buildBeacon("announce")
                    sock.send(DatagramPacket(reply, reply.size, pkt.address, pkt.port))
                }
            } catch (_: Exception) {
                // Timeout or transient error
            }
        }
    }

    fun upsertPeer(peer: DiscoveredPeer): DiscoveredPeer {
        val prev = peers.put(peer.deviceId, peer)
        config.trustedPeers[peer.deviceId]?.let { tp ->
            if (tp.host != peer.host || tp.port != peer.port || tp.deviceName != peer.deviceName) {
                tp.host = peer.host
                tp.port = peer.port
                tp.deviceName = peer.deviceName
                tp.updatedAt = System.currentTimeMillis()
                config.save()
            }
        }
        if (prev == null || prev.host != peer.host || prev.port != peer.port || prev.deviceName != peer.deviceName || prev.allowWrite != peer.allowWrite) {
            onPeersChanged()
        }
        return peer
    }

    private fun pruneStale() {
        val now = System.currentTimeMillis()
        var removed = false
        val it = peers.entries.iterator()
        while (it.hasNext()) {
            val p = it.next().value
            val ttl = if (p.via == "udp") 15_000L else 120_000L
            if (now - p.lastSeenAt > ttl) {
                it.remove()
                removed = true
            }
        }
        if (removed) onPeersChanged()
    }

    fun probeSingle(host: String, port: Int = PeerConfig.DEFAULT_HTTP_PORT): DiscoveredPeer? {
        return try {
            val conn = (URL("http://$host:$port/api/v1/info").openConnection() as HttpURLConnection).apply {
                connectTimeout = 2000
                readTimeout = 2000
                requestMethod = "GET"
            }
            if (conn.responseCode != 200) return null
            val body = conn.inputStream.bufferedReader(Charsets.UTF_8).readText()
            val obj = JSONObject(body)
            if (obj.optString("protocol") != PeerConfig.PROTOCOL_VERSION) return null
            val id = obj.optString("deviceId")
            if (id.isBlank() || id == config.deviceId) return null
            upsertPeer(
                DiscoveredPeer(
                    deviceId = id,
                    deviceName = obj.optString("deviceName", host),
                    platform = obj.optString("platform", "unknown"),
                    host = host,
                    port = obj.optInt("port", port),
                    version = obj.optString("version", PeerConfig.APP_VERSION),
                    allowWrite = obj.optBoolean("allowWrite", true),
                    mode = obj.optString("mode", "lan"),
                    via = "manual",
                    lastSeenAt = System.currentTimeMillis()
                )
            )
        } catch (_: Exception) {
            null
        }
    }

    fun triggerActiveDiscovery(): List<DiscoveredPeer> {
        broadcast("discover")
        broadcast("announce")
        val targets = linkedSetOf<Pair<String, Int>>()
        for (iface in getInterfaces()) {
            if (iface.kind != "virtual" && iface.gatewayGuess != null) {
                targets.add(iface.gatewayGuess to PeerConfig.DEFAULT_HTTP_PORT)
            }
        }
        for (tp in config.trustedPeers.values) {
            if (tp.host.isNotBlank()) targets.add(tp.host to tp.port)
        }
        for ((h, p) in targets) {
            probeSingle(h, p)
        }
        return listPeers()
    }

    fun forgetPeer(deviceId: String): Boolean {
        val removed = peers.remove(deviceId) != null
        if (removed) onPeersChanged()
        return removed
    }

    fun listPeers(): List<DiscoveredPeer> = peers.values.sortedByDescending { it.lastSeenAt }

    fun listPeersJson(): JSONArray {
        val arr = JSONArray()
        for (p in listPeers()) {
            arr.put(JSONObject().apply {
                put("deviceId", p.deviceId)
                put("deviceName", p.deviceName)
                put("platform", p.platform)
                put("host", p.host)
                put("port", p.port)
                put("version", p.version)
                put("allowWrite", p.allowWrite)
                put("mode", p.mode)
                put("via", p.via)
                put("lastSeenAt", p.lastSeenAt)
            })
        }
        return arr
    }
}
