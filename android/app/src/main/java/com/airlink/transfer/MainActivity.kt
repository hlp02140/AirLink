package com.airlink.transfer

import android.Manifest
import android.annotation.SuppressLint
import android.app.DownloadManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.MediaScannerConnection
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.provider.DocumentsContract
import android.provider.Settings
import android.view.View
import android.view.ViewGroup
import android.webkit.MimeTypeMap
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import java.io.File
import java.lang.ref.WeakReference

class MainActivity : AppCompatActivity() {
    companion object {
        private const val REQ_GET_INSTALLED_APPS = 1002
        private var currentActivityRef: WeakReference<MainActivity>? = null

        fun openAppDetailsSettings(context: Context) {
            try {
                val intent = Intent(
                    Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.parse("package:${context.packageName}")
                ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                context.startActivity(intent)
            } catch (_: Exception) {}
        }

        fun requestInstalledAppsPermission(context: Context): Boolean {
            val act = currentActivityRef?.get()
            if (act != null && !act.isFinishing && !act.isDestroyed) {
                Handler(Looper.getMainLooper()).post {
                    try {
                        ActivityCompat.requestPermissions(
                            act,
                            arrayOf("com.android.permission.GET_INSTALLED_APPS"),
                            REQ_GET_INSTALLED_APPS
                        )
                    } catch (_: Exception) {
                        openAppDetailsSettings(context)
                    }
                }
                return true
            }
            openAppDetailsSettings(context)
            return false
        }
        fun openHotspotSettings(context: Context) {
            val intents = listOf(
                Intent().apply {
                    component = ComponentName("com.android.settings", "com.android.settings.TetherSettings")
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                },
                Intent(Settings.ACTION_WIRELESS_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            )
            for (intent in intents) {
                try {
                    context.startActivity(intent)
                    return
                } catch (_: Exception) {
                    // try fallback
                }
            }
        }

        fun openAllFilesPermissionSettings(context: Context) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return
            try {
                val intent = Intent(
                    Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
                    Uri.parse("package:${context.packageName}")
                ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                context.startActivity(intent)
            } catch (_: Exception) {
                try {
                    context.startActivity(
                        Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION)
                            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    )
                } catch (_: Exception) {}
            }
        }

        fun openLocalFileOrFolder(context: Context, target: File, openFileDirectly: Boolean = false): Boolean {
            try {
                val scanDir = if (target.isFile) (target.parentFile ?: target) else target
                val toScan = mutableListOf<String>()
                if (target.isFile && target.exists()) toScan.add(target.absolutePath)
                if (scanDir.isDirectory) {
                    scanDir.listFiles()
                        ?.filter { it.isFile && !it.name.endsWith(".airlink.tmp") }
                        ?.sortedByDescending { it.lastModified() }
                        ?.take(60)
                        ?.forEach { toScan.add(it.absolutePath) }
                }
                if (toScan.isNotEmpty()) {
                    MediaScannerConnection.scanFile(context, toScan.distinct().toTypedArray(), null, null)
                }
                if (openFileDirectly && target.isFile) {
                    val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", target)
                    val ext = target.extension.lowercase()
                    val mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) ?: "*/*"
                    val intent = Intent(Intent.ACTION_VIEW).apply {
                        setDataAndType(uri, mime)
                        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                    context.startActivity(Intent.createChooser(intent, "选择应用打开").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                    return true
                }

                // Open the real Android System File Manager to the exact containing folder (showing ALL file types, not media-only)
                val dir = if (target.isFile) (target.parentFile ?: target) else target
                val extRoot = Environment.getExternalStorageDirectory().absolutePath
                val relDir = dir.absolutePath.removePrefix(extRoot).trimStart('/')
                val docUri = DocumentsContract.buildDocumentUri(
                    "com.android.externalstorage.documents",
                    "primary:$relDir"
                )
                val toastText = if (target.isFile) {
                    "已打开系统文件管理：/$relDir（文件：${target.name}）"
                } else {
                    "已打开系统文件管理：/${relDir.ifEmpty { "内部存储" }}"
                }

                // 1. Prefer Android DocumentsUI / Files directly (displays ALL documents, apk, zip, images, videos)
                val docUiPackages = listOf("com.google.android.documentsui", "com.android.documentsui")
                for (pkg in docUiPackages) {
                    try {
                        val i = Intent(Intent.ACTION_VIEW).apply {
                            setPackage(pkg)
                            setDataAndType(docUri, "vnd.android.document/directory")
                            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                        }
                        context.startActivity(i)
                        Handler(Looper.getMainLooper()).post {
                            Toast.makeText(context, toastText, Toast.LENGTH_LONG).show()
                        }
                        return true
                    } catch (_: Exception) {}
                }

                // 2. Generic DocumentsContract directory intent
                try {
                    val i = Intent(Intent.ACTION_VIEW).apply {
                        setDataAndType(docUri, "vnd.android.document/directory")
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                    context.startActivity(i)
                    Handler(Looper.getMainLooper()).post {
                        Toast.makeText(context, toastText, Toast.LENGTH_LONG).show()
                    }
                    return true
                } catch (_: Exception) {}

                // 3. OEM File Manager packages (vivo / MIUI / ColorOS / Huawei)
                val oemFileManagers = listOf(
                    "com.android.filemanager",
                    "com.vivo.filemanager",
                    "com.coloros.filemanager",
                    "com.mi.android.globalFileexplorer",
                    "com.huawei.filemanager"
                )
                for (pkg in oemFileManagers) {
                    try {
                        val launch = context.packageManager.getLaunchIntentForPackage(pkg)
                        if (launch != null) {
                            launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                            context.startActivity(launch)
                            Handler(Looper.getMainLooper()).post {
                                Toast.makeText(context, toastText, Toast.LENGTH_LONG).show()
                            }
                            return true
                        }
                    } catch (_: Exception) {}
                }

                // 4. Fallback to system Downloads viewer
                try {
                    context.startActivity(
                        Intent(DownloadManager.ACTION_VIEW_DOWNLOADS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    )
                    return true
                } catch (_: Exception) {}

                return false
            } catch (_: Exception) {
                return false
            }
        }
    }

    private lateinit var rootContainer: FrameLayout
    private lateinit var webView: WebView
    private var filePathCallback: ValueCallback<Array<Uri>>? = null
    private var customFullscreenView: View? = null
    private var customViewCallback: WebChromeClient.CustomViewCallback? = null
    private var lastBackPressMs: Long = 0L

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val callback = filePathCallback
        filePathCallback = null
        if (callback == null) return@registerForActivityResult
        val data = result.data
        if (result.resultCode != RESULT_OK || data == null) {
            callback.onReceiveValue(null)
            return@registerForActivityResult
        }
        val uris = mutableListOf<Uri>()
        data.clipData?.let { clip ->
            for (i in 0 until clip.itemCount) {
                clip.getItemAt(i).uri?.let { uris.add(it) }
            }
        } ?: data.data?.let { uris.add(it) }
        callback.onReceiveValue(if (uris.isEmpty()) null else uris.toTypedArray())
    }

    private val legacyPermLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { /* handled lazily */ }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        currentActivityRef = WeakReference(this)

        startPeerService()
        ensurePermissions()

        rootContainer = FrameLayout(this)
        webView = WebView(this).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.allowFileAccess = true
            settings.mediaPlaybackRequiresUserGesture = false
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView?, request: android.webkit.WebResourceRequest?): Boolean {
                    val uri = request?.url ?: return false
                    val host = uri.host ?: ""
                    if (host != "127.0.0.1" && host != "localhost") {
                        try {
                            startActivity(Intent(Intent.ACTION_VIEW, uri))
                            return true
                        } catch (_: Exception) {
                            return false
                        }
                    }
                    return false
                }
            }
            webChromeClient = object : WebChromeClient() {
                override fun onShowFileChooser(
                    webView: WebView?,
                    filePathCallback: ValueCallback<Array<Uri>>?,
                    fileChooserParams: FileChooserParams?
                ): Boolean {
                    this@MainActivity.filePathCallback?.onReceiveValue(null)
                    this@MainActivity.filePathCallback = filePathCallback
                    val intent = Intent(Intent.ACTION_GET_CONTENT).apply {
                        addCategory(Intent.CATEGORY_OPENABLE)
                        type = "*/*"
                        putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                    }
                    fileChooserLauncher.launch(Intent.createChooser(intent, "选择要无损传输的文件"))
                    return true
                }

                override fun onShowCustomView(view: View?, callback: CustomViewCallback?) {
                    if (view == null) return
                    if (customFullscreenView != null) {
                        callback?.onCustomViewHidden()
                        return
                    }
                    customFullscreenView = view
                    customViewCallback = callback
                    rootContainer.addView(
                        view,
                        FrameLayout.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT,
                            ViewGroup.LayoutParams.MATCH_PARENT
                        )
                    )
                    webView.visibility = View.GONE
                    setImmersiveFullscreen(true)
                }

                override fun onHideCustomView() {
                    exitCustomFullscreen()
                }
            }
            setDownloadListener { url, _, contentDisposition, mimeType, _ ->
                try {
                    val fileName = URLUtil.guessFileName(url, contentDisposition, mimeType)
                    val req = DownloadManager.Request(Uri.parse(url)).apply {
                        setMimeType(mimeType)
                        setTitle(fileName)
                        setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                        setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, "AirLink/$fileName")
                    }
                    val dm = getSystemService(DOWNLOAD_SERVICE) as DownloadManager
                    dm.enqueue(req)
                    Toast.makeText(this@MainActivity, "开始无损下载：$fileName", Toast.LENGTH_SHORT).show()
                } catch (e: Exception) {
                    Toast.makeText(this@MainActivity, "下载失败：${e.message}", Toast.LENGTH_SHORT).show()
                }
            }
        }

        rootContainer.addView(
            webView,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        )
        setContentView(rootContainer)

        webView.postDelayed({
            webView.loadUrl("http://127.0.0.1:${PeerForegroundService.activePort}/")
        }, 250)

        handleIncomingShareIntent(intent)

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (customFullscreenView != null) {
                    exitCustomFullscreen()
                    return
                }
                webView.evaluateJavascript("(window.__airlinkHandleBack ? window.__airlinkHandleBack() : 'exit')") { raw ->
                    val cleaned = raw?.trim('"') ?: "exit"
                    if (cleaned == "handled") return@evaluateJavascript
                    val now = System.currentTimeMillis()
                    if (now - lastBackPressMs < 2000L) {
                        finish()
                    } else {
                        lastBackPressMs = now
                        Toast.makeText(this@MainActivity, "再按一次返回键退出轻传", Toast.LENGTH_SHORT).show()
                    }
                }
            }
        })
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIncomingShareIntent(intent)
    }

    private fun handleIncomingShareIntent(intent: Intent?) {
        val act = intent?.action ?: return
        if (act != Intent.ACTION_SEND && act != Intent.ACTION_SEND_MULTIPLE) return
        Toast.makeText(this, "正在准备分享内容到轻传 AirLink...", Toast.LENGTH_SHORT).show()
        Thread {
            val batch = ShareInboxStore.ingestShareIntent(applicationContext, intent)
            if (batch != null) {
                runOnUiThread {
                    if (::webView.isInitialized) {
                        webView.postDelayed({
                            webView.evaluateJavascript("window.__airlinkOnShareReceived && window.__airlinkOnShareReceived()", null)
                        }, 350)
                    }
                }
            }
        }.start()
    }

    override fun onResume() {
        super.onResume()
        currentActivityRef = WeakReference(this)
        if (::webView.isInitialized) {
            webView.post {
                webView.evaluateJavascript("window.__airlinkOnResume && window.__airlinkOnResume()", null)
            }
        }
    }

    override fun onDestroy() {
        if (currentActivityRef?.get() === this) currentActivityRef = null
        super.onDestroy()
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == REQ_GET_INSTALLED_APPS && ::webView.isInitialized) {
            webView.postDelayed({
                webView.evaluateJavascript("window.__airlinkOnAppListPermResult && window.__airlinkOnAppListPermResult()", null)
            }, 250)
        }
    }

    private fun exitCustomFullscreen() {
        customFullscreenView?.let { v ->
            rootContainer.removeView(v)
        }
        customFullscreenView = null
        customViewCallback?.onCustomViewHidden()
        customViewCallback = null
        webView.visibility = View.VISIBLE
        setImmersiveFullscreen(false)
    }

    private fun setImmersiveFullscreen(enabled: Boolean) {
        val controller = WindowCompat.getInsetsController(window, window.decorView)
        if (enabled) {
            controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            controller.hide(WindowInsetsCompat.Type.systemBars())
        } else {
            controller.show(WindowInsetsCompat.Type.systemBars())
        }
    }

    private fun startPeerService() {
        val intent = Intent(this, PeerForegroundService::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            startForegroundService(intent)
        } else {
            startService(intent)
        }
    }

    private fun ensurePermissions() {
        val runtimePerms = mutableListOf<String>()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            runtimePerms.add(Manifest.permission.POST_NOTIFICATIONS)
        }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.WRITE_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED) {
                runtimePerms.add(Manifest.permission.READ_EXTERNAL_STORAGE)
                runtimePerms.add(Manifest.permission.WRITE_EXTERNAL_STORAGE)
            }
        }
        if (runtimePerms.isNotEmpty()) {
            legacyPermLauncher.launch(runtimePerms.toTypedArray())
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && !Environment.isExternalStorageManager()) {
            AlertDialog.Builder(this)
                .setTitle("授予所有文件访问权限")
                .setMessage("为了让电脑或另一台手机无线浏览和修改本机文件，请授予轻传「所有文件访问权限」。")
                .setPositiveButton("前往授权") { _, _ ->
                    try {
                        val intent = Intent(
                            Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
                            Uri.parse("package:$packageName")
                        )
                        startActivity(intent)
                    } catch (_: Exception) {
                        startActivity(Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION))
                    }
                }
                .setNegativeButton("稍后再说", null)
                .show()
        }
    }
}
