package com.privatecall.clearcall

import android.Manifest
import android.annotation.SuppressLint
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.webkit.WebViewAssetLoader
import org.json.JSONObject

class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private lateinit var audioManager: AudioManager
    private var pendingWebPermissionRequest: PermissionRequest? = null
    private var pendingDeepLinkRoom: String? = null
    private var pendingDeepLinkPass: String? = null
    private var pageLoaded = false

    private val requiredPermissions = arrayOf(
        Manifest.permission.CAMERA,
        Manifest.permission.RECORD_AUDIO
    )

    private val permissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { results ->
        val allGranted = results.values.all { it }
        if (allGranted) {
            pendingWebPermissionRequest?.let { req ->
                req.grant(req.resources)
                pendingWebPermissionRequest = null
            }
            if (webView.url == null) loadApp()
        } else {
            pendingWebPermissionRequest?.deny()
            pendingWebPermissionRequest = null
            Toast.makeText(
                this,
                "Kailangan ang Camera at Microphone permission para gumana ang ClearCall.",
                Toast.LENGTH_LONG
            ).show()
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        audioManager = getSystemService(Context.AUDIO_SERVICE) as AudioManager
        parseDeepLink(intent)

        webView = WebView(this)
        setContentView(webView)

        val assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        with(webView.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            allowContentAccess = false
            cacheMode = WebSettings.LOAD_DEFAULT
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        }

        webView.addJavascriptInterface(AndroidBridge(), "AndroidBridge")

        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                view: WebView,
                request: WebResourceRequest
            ): WebResourceResponse? {
                return assetLoader.shouldInterceptRequest(request.url)
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                pageLoaded = true
                deliverPendingDeepLink()
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onPermissionRequest(request: PermissionRequest) {
                runOnUiThread {
                    if (hasAllPermissions()) {
                        request.grant(request.resources)
                    } else {
                        pendingWebPermissionRequest = request
                        permissionLauncher.launch(requiredPermissions)
                    }
                }
            }
        }

        if (hasAllPermissions()) {
            loadApp()
        } else {
            permissionLauncher.launch(requiredPermissions)
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        parseDeepLink(intent)
        deliverPendingDeepLink()
    }

    private fun parseDeepLink(intent: Intent?) {
        val data: Uri? = intent?.data
        if (data != null && data.scheme == "clearcall" && data.host == "join") {
            pendingDeepLinkRoom = data.getQueryParameter("room")
            pendingDeepLinkPass = data.getQueryParameter("pass")
        }
    }

    private fun deliverPendingDeepLink() {
        if (!pageLoaded) return
        val r = pendingDeepLinkRoom
        val p = pendingDeepLinkPass
        if (!r.isNullOrBlank()) {
            val payload = JSONObject().apply {
                put("room", r)
                put("pass", p ?: "")
            }.toString()
            webView.evaluateJavascript("window.onClearCallDeepLink && window.onClearCallDeepLink($payload);", null)
            pendingDeepLinkRoom = null
            pendingDeepLinkPass = null
        }
    }

    private fun hasAllPermissions(): Boolean {
        return requiredPermissions.all {
            ContextCompat.checkSelfPermission(this, it) == PackageManager.PERMISSION_GRANTED
        }
    }

    private fun loadApp() {
        webView.loadUrl("https://appassets.androidplatform.net/assets/www/index.html")
    }

    inner class AndroidBridge {
        @JavascriptInterface
        fun setCallAudioMode(inCall: Boolean, speakerOn: Boolean) {
            runOnUiThread {
                if (inCall) {
                    window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                    audioManager.mode = AudioManager.MODE_IN_COMMUNICATION
                    setSpeakerphone(speakerOn)
                } else {
                    window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                    setSpeakerphone(false)
                    audioManager.mode = AudioManager.MODE_NORMAL
                }
            }
        }

        @JavascriptInterface
        fun setSpeaker(enabled: Boolean) {
            runOnUiThread { setSpeakerphone(enabled) }
        }

        @JavascriptInterface
        fun shareInvite(text: String) {
            runOnUiThread {
                val sendIntent = Intent(Intent.ACTION_SEND).apply {
                    putExtra(Intent.EXTRA_TEXT, text)
                    type = "text/plain"
                }
                startActivity(Intent.createChooser(sendIntent, "Send ClearCall Invite"))
            }
        }

        @JavascriptInterface
        fun copyText(text: String) {
            runOnUiThread {
                val clipboard = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                clipboard.setPrimaryClip(ClipData.newPlainText("ClearCall Invite", text))
            }
        }
    }

    @Suppress("DEPRECATION")
    private fun setSpeakerphone(enabled: Boolean) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val devices = audioManager.availableCommunicationDevices
            val targetType = if (enabled) {
                android.media.AudioDeviceInfo.TYPE_BUILTIN_SPEAKER
            } else {
                android.media.AudioDeviceInfo.TYPE_BUILTIN_EARPIECE
            }
            val targetDevice = devices.firstOrNull { it.type == targetType }
            if (targetDevice != null) {
                audioManager.setCommunicationDevice(targetDevice)
                return
            }
        }
        audioManager.isSpeakerphoneOn = enabled
    }

    override fun onDestroy() {
        setSpeakerphone(false)
        audioManager.mode = AudioManager.MODE_NORMAL
        webView.destroy()
        super.onDestroy()
    }
}
