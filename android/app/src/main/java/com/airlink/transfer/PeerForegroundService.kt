package com.airlink.transfer

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat

class PeerForegroundService : Service() {
    companion object {
        private const val CHANNEL_ID = "airlink_peer_channel"
        private const val NOTIFICATION_ID = 1001
        @Volatile var activePort: Int = PeerConfig.DEFAULT_HTTP_PORT
        @Volatile var isRunning: Boolean = false
    }

    private lateinit var config: PeerConfig
    private lateinit var discovery: UdpDiscovery
    private var httpServer: PeerHttpServer? = null

    override fun onCreate() {
        super.onCreate()
        createNotificationChannel()
        config = PeerConfig(applicationContext)
        var serverRef: PeerHttpServer? = null
        discovery = UdpDiscovery(applicationContext, config, PeerConfig.DEFAULT_HTTP_PORT) {
            serverRef?.emitEvent("peers_updated", discovery.listPeersJson())
        }
        httpServer = PeerHttpServer(
            context = applicationContext,
            config = config,
            discovery = discovery,
            port = PeerConfig.DEFAULT_HTTP_PORT,
            onOpenHotspot = { MainActivity.openHotspotSettings(applicationContext) },
            onOpenLocalFile = { file, openFile -> MainActivity.openLocalFileOrFolder(applicationContext, file, openFile) },
            onRequestStoragePerm = { MainActivity.openAllFilesPermissionSettings(applicationContext) },
            onRequestAppListPerm = { MainActivity.requestInstalledAppsPermission(applicationContext) },
            onOpenAppSettings = { MainActivity.openAppDetailsSettings(applicationContext) }
        )
        serverRef = httpServer
        ShareInboxStore.onBatchUpdated = { batch ->
            serverRef?.emitEvent("share_received", ShareInboxStore.toJson(batch))
        }
        activePort = httpServer!!.start()
        discovery.start()
        isRunning = true

        val ip = discovery.getPreferredAddress()
        startForeground(NOTIFICATION_ID, buildNotification("运行中 · $ip:$activePort · 配对码 ${config.currentPin}"))
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        return START_STICKY
    }

    override fun onDestroy() {
        isRunning = false
        ShareInboxStore.onBatchUpdated = null
        discovery.stop()
        httpServer?.stop()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                "轻传后台互传服务",
                NotificationManager.IMPORTANCE_LOW
            )
            val nm = getSystemService(NotificationManager::class.java)
            nm.createNotificationChannel(channel)
        }
    }

    private fun buildNotification(text: String): Notification {
        val openIntent = Intent(this, MainActivity::class.java)
        val pi = PendingIntent.getActivity(
            this,
            0,
            openIntent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("轻传 AirLink 正在运行")
            .setContentText(text)
            .setSmallIcon(android.R.drawable.stat_sys_upload_done)
            .setContentIntent(pi)
            .setOngoing(true)
            .build()
    }
}
