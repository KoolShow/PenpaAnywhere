package io.github.koolshow.penpaanywhere

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Typeface
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings
import android.util.Base64
import android.util.Log
import android.util.TypedValue
import android.view.Gravity
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import com.google.android.material.R as MaterialR
import com.google.android.material.button.MaterialButton
import com.google.android.material.color.DynamicColors
import org.json.JSONObject

class MainActivity : AppCompatActivity() {

    companion object {
        const val EXTRA_OPEN_IMAGE_MODE = "io.github.koolshow.penpaanywhere.EXTRA_OPEN_IMAGE_MODE"
        const val EXTRA_REQUEST_NOTIFICATION_PERMISSION =
            "io.github.koolshow.penpaanywhere.EXTRA_REQUEST_NOTIFICATION_PERMISSION"
    }

    private var inAppWebView: WebView? = null
    private var inAppContainer: FrameLayout? = null
    private var filePathCallback: ValueCallback<Array<Uri>>? = null
    private var overlayToggleBtn: MaterialButton? = null
    private var lastImageModeBackPressMs: Long = 0L
    private val flushHandler = Handler(Looper.getMainLooper())
    private var flushSeq: Long = 0L
    private var pendingFlushToken: String? = null
    private var pendingFlushRunnable: Runnable? = null
    @Volatile
    private var lastSafeInsetsJson: String = "{\"top\":0,\"right\":0,\"bottom\":0,\"left\":0}"

    private val fileChooserLauncher =
        registerForActivityResult(ActivityResultContracts.GetContent()) { uri: Uri? ->
            filePathCallback?.onReceiveValue(if (uri != null) arrayOf(uri) else null)
            filePathCallback = null
        }

    private val directImageLauncher =
        registerForActivityResult(ActivityResultContracts.GetContent()) { uri: Uri? ->
            if (uri != null) {
                try {
                    val mime = contentResolver.getType(uri) ?: "image/png"
                    val bytes = contentResolver.openInputStream(uri)?.use { it.readBytes() }
                    if (bytes != null && bytes.isNotEmpty()) {
                        val b64 = Base64.encodeToString(bytes, Base64.NO_WRAP)
                        val quoted = JSONObject.quote("data:$mime;base64,$b64")
                        inAppWebView?.evaluateJavascript(
                            "window.__PENPAANYWHERE_ON_ANDROID_IMAGE__ && window.__PENPAANYWHERE_ON_ANDROID_IMAGE__($quoted);",
                            null,
                        )
                    }
                } catch (e: Exception) {
                    Log.w("PenpaAnywhereWeb", "Failed to read selected image in MainActivity", e)
                    Toast.makeText(this, getString(R.string.toast_image_load_failed), Toast.LENGTH_SHORT).show()
                }
            }
        }

    private val overlayPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) {
            if (Settings.canDrawOverlays(this)) {
                requestNotificationPermissionFlow(allowOpenSettings = false) {
                    startOverlayAndMinimize()
                }
            } else {
                Toast.makeText(this, getString(R.string.toast_overlay_permission_required), Toast.LENGTH_SHORT).show()
            }
        }

    private var pendingNotificationAction: (() -> Unit)? = null
    private var pendingNotificationAllowSettings: Boolean = false

    private val notificationPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            val action = pendingNotificationAction
            val allowSettings = pendingNotificationAllowSettings
            pendingNotificationAction = null
            pendingNotificationAllowSettings = false
            if (!granted && allowSettings && !NotificationManagerCompat.from(this).areNotificationsEnabled()) {
                openAppNotificationSettings()
            }
            action?.invoke()
        }

    private fun openAppNotificationSettings() {
        try {
            val intent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
                    putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
                }
            } else {
                Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName"))
            }
            startActivity(intent)
        } catch (e: Exception) {
            Log.w("PenpaAnywhereWeb", "Failed to open app notification settings", e)
        }
    }

    private fun requestNotificationPermissionFlow(allowOpenSettings: Boolean, onDone: () -> Unit) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            pendingNotificationAction = onDone
            pendingNotificationAllowSettings = allowOpenSettings
            notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            return
        }
        if (allowOpenSettings && !NotificationManagerCompat.from(this).areNotificationsEnabled()) {
            openAppNotificationSettings()
        }
        onDone()
    }

    private fun dp(v: Int): Int =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), resources.displayMetrics).toInt()

    private fun extractIncomingLink(intent: Intent?): String? {
        if (intent == null) return null
        return when (intent.action) {
            Intent.ACTION_VIEW -> intent.dataString?.takeIf { it.isNotBlank() }
            Intent.ACTION_SEND -> intent.getStringExtra(Intent.EXTRA_TEXT)?.takeIf { it.isNotBlank() }
            else -> null
        }
    }

    private fun deliverLinkToInAppWebView(rawUrl: String, delayMs: Long = 0L) {
        val quoted = JSONObject.quote(rawUrl)
        val js =
            "(function(u){if(typeof window.__PENPAANYWHERE_OPEN_LINK__==='function'){window.__PENPAANYWHERE_OPEN_LINK__(u);}else{(window.__PENPAANYWHERE_PENDING_LINKS__=window.__PENPAANYWHERE_PENDING_LINKS__||[]).push(u);}})($quoted);"
        val runnable = Runnable {
            inAppWebView?.evaluateJavascript(js, null)
        }
        if (delayMs > 0L) {
            flushHandler.postDelayed(runnable, delayMs)
        } else {
            inAppWebView?.post(runnable)
        }
    }

    private fun handleIncomingLink(rawUrl: String): Boolean {
        if (OverlayService.isRunning) {
            val svcIntent = Intent(this, OverlayService::class.java).apply {
                action = OverlayService.ACTION_OPEN_DEEP_LINK
                putExtra(OverlayService.EXTRA_DEEP_LINK_URL, rawUrl)
            }
            startService(svcIntent)
            moveTaskToBack(true)
            return true
        }
        val wasClosed = inAppWebView == null
        if (wasClosed) {
            openInAppWebView()
        }
        deliverLinkToInAppWebView(rawUrl, if (wasClosed) 800L else 0L)
        return true
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        DynamicColors.applyToActivityIfAvailable(this)
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.isNavigationBarContrastEnforced = false
            window.isStatusBarContrastEnforced = false
        }
        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    if (inAppWebView != null) {
                        val now = SystemClock.uptimeMillis()
                        if (now - lastImageModeBackPressMs <= 2000L) {
                            lastImageModeBackPressMs = 0L
                            closeInAppWebView()
                        } else {
                            lastImageModeBackPressMs = now
                            Toast.makeText(
                                this@MainActivity,
                                getString(R.string.toast_press_back_again_exit_image_mode),
                                Toast.LENGTH_SHORT,
                            ).show()
                        }
                    } else {
                        isEnabled = false
                        onBackPressedDispatcher.onBackPressed()
                        isEnabled = true
                    }
                }
            },
        )
        val incomingLink = extractIncomingLink(intent)
        if (incomingLink != null) {
            handleIncomingLink(incomingLink)
        } else if (intent?.getBooleanExtra(EXTRA_REQUEST_NOTIFICATION_PERMISSION, false) == true) {
            showLauncherUi()
            requestNotificationPermissionFlow(allowOpenSettings = true) {
                if (OverlayService.isRunning) moveTaskToBack(true)
            }
        } else if (intent?.getBooleanExtra(EXTRA_OPEN_IMAGE_MODE, false) == true) {
            openInAppWebView()
        } else {
            showLauncherUi()
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val incomingLink = extractIncomingLink(intent)
        if (incomingLink != null) {
            handleIncomingLink(incomingLink)
            return
        }
        if (intent.getBooleanExtra(EXTRA_REQUEST_NOTIFICATION_PERMISSION, false)) {
            requestNotificationPermissionFlow(allowOpenSettings = true) {
                if (OverlayService.isRunning) moveTaskToBack(true)
            }
            return
        }
        if (intent.getBooleanExtra(EXTRA_OPEN_IMAGE_MODE, false) && inAppWebView == null) {
            openInAppWebView()
        }
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        val bundleJson = Md3DynamicColorProvider.exportDualTokensJson(this, newConfig)
        if (inAppWebView != null) {
            inAppContainer?.let { ViewCompat.requestApplyInsets(it) }
            inAppWebView?.post {
                inAppWebView?.evaluateJavascript(
                    "window.__PENPAANYWHERE_APPLY_ANDROID_THEME_BUNDLE__ && window.__PENPAANYWHERE_APPLY_ANDROID_THEME_BUNDLE__($bundleJson);",
                    null,
                )
            }
        } else {
            showLauncherUi()
        }
    }

    override fun onResume() {
        super.onResume()
        updateOverlayButtonStyle()
    }

    private fun updateOverlayButtonStyle() {
        val btn = overlayToggleBtn ?: return
        val running = OverlayService.isRunning
        if (running) {
            val bg = Md3DynamicColorProvider.resolveColor(this, MaterialR.attr.colorErrorContainer, "#8C1D18")
            val fg = Md3DynamicColorProvider.resolveColor(this, MaterialR.attr.colorOnErrorContainer, "#F9DEDC")
            btn.text = getString(R.string.launcher_stop_overlay)
            btn.backgroundTintList = ColorStateList.valueOf(bg)
            btn.setTextColor(fg)
        } else {
            val bg = Md3DynamicColorProvider.resolveColor(this, MaterialR.attr.colorPrimary, "#A8C7FA")
            val fg = Md3DynamicColorProvider.resolveColor(this, MaterialR.attr.colorOnPrimary, "#062E6F")
            btn.text = getString(R.string.launcher_start_overlay)
            btn.backgroundTintList = ColorStateList.valueOf(bg)
            btn.setTextColor(fg)
        }
    }

    private fun showLauncherUi() {
        val surface = Md3DynamicColorProvider.resolveColor(this, MaterialR.attr.colorSurface, "#111318")
        val onSurface = Md3DynamicColorProvider.resolveColor(this, MaterialR.attr.colorOnSurface, "#E2E2E9")
        val secondaryContainer = Md3DynamicColorProvider.resolveColor(this, MaterialR.attr.colorSecondaryContainer, "#004A77")
        val onSecondaryContainer = Md3DynamicColorProvider.resolveColor(this, MaterialR.attr.colorOnSecondaryContainer, "#C2E7FF")

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(surface)
            setPadding(dp(32), dp(32), dp(32), dp(32))
        }

        ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
            val sys = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(),
            )
            v.setPadding(
                sys.left + dp(32),
                sys.top + dp(32),
                sys.right + dp(32),
                sys.bottom + dp(32),
            )
            insets
        }

        val title = TextView(this).apply {
            text = "PenpaAnywhere"
            textSize = 28f
            typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            setTextColor(onSurface)
            gravity = Gravity.CENTER
            setPadding(0, 0, 0, dp(32))
        }

        val btnOverlay = MaterialButton(this).apply {
            isAllCaps = false
            textSize = 15f
            cornerRadius = dp(28)
            minHeight = dp(56)
            insetTop = 0
            insetBottom = 0
            elevation = 0f
            stateListAnimator = null
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            )
            setOnClickListener {
                if (OverlayService.isRunning) {
                    val stopIntent = Intent(this@MainActivity, OverlayService::class.java).apply {
                        action = OverlayService.ACTION_STOP
                    }
                    startService(stopIntent)
                    overlayToggleBtn?.postDelayed({ updateOverlayButtonStyle() }, 220)
                } else {
                    requestOrStartOverlay()
                }
            }
        }
        overlayToggleBtn = btnOverlay
        updateOverlayButtonStyle()

        val btnImage = MaterialButton(this).apply {
            text = getString(R.string.launcher_image_mode)
            isAllCaps = false
            textSize = 15f
            cornerRadius = dp(28)
            minHeight = dp(56)
            insetTop = 0
            insetBottom = 0
            elevation = 0f
            stateListAnimator = null
            backgroundTintList = ColorStateList.valueOf(secondaryContainer)
            setTextColor(onSecondaryContainer)
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply {
                topMargin = dp(12)
            }
            setOnClickListener { openInAppWebView() }
        }

        root.addView(title)
        root.addView(btnOverlay)
        root.addView(btnImage)
        setContentView(root)
    }

    private fun requestOrStartOverlay() {
        if (!Settings.canDrawOverlays(this)) {
            val intent = Intent(
                Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                Uri.parse("package:$packageName"),
            )
            overlayPermissionLauncher.launch(intent)
            return
        }
        requestNotificationPermissionFlow(allowOpenSettings = false) {
            startOverlayAndMinimize()
        }
    }


    private fun startOverlayAndMinimize() {
        val intent = Intent(this, OverlayService::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            ContextCompat.startForegroundService(this, intent)
        } else {
            startService(intent)
        }
        moveTaskToBack(true)
    }

    private fun completePendingFlush(token: String) {
        if (pendingFlushToken != token) return
        val action = pendingFlushRunnable ?: return
        pendingFlushToken = null
        pendingFlushRunnable = null
        flushHandler.removeCallbacks(action)
        action.run()
    }

    private fun openInAppWebView() {
        lastImageModeBackPressMs = 0L
        val surface = Md3DynamicColorProvider.resolveColor(this, MaterialR.attr.colorSurface, "#111318")
        val container = FrameLayout(this).apply {
            setBackgroundColor(surface)
        }
        inAppContainer = container
        val bridge = OverlayWebViewFactory.JsBridge(
            overlayMode = false,
            onClickThrough = {},
            onFocusable = {},
            onUpdateHitRegions = { payloadJson ->
                runOnUiThread {
                    val activeContainer = inAppContainer ?: return@runOnUiThread
                    val wv = inAppWebView ?: return@runOnUiThread
                    try {
                        val json = JSONObject(payloadJson)
                        val rawVw = json.optDouble("viewportW", 0.0)
                        val rawVh = json.optDouble("viewportH", 0.0)
                        val density = resources.displayMetrics.density.takeIf { it > 0f } ?: 1f
                        val sx = if (wv.width > 0 && rawVw > 1.0) (wv.width.toDouble() / rawVw).toFloat() else density
                        val sy = if (wv.height > 0 && rawVh > 1.0) (wv.height.toDouble() / rawVh).toFloat() else density
                        OverlayWebViewFactory.applySystemGestureExclusions(
                            activeContainer,
                            json.optJSONArray("systemGestureExclusions"),
                            sx,
                            sy,
                        )
                    } catch (_: Exception) {
                    }
                }
            },
            onGetDynamicColorTokens = { Md3DynamicColorProvider.exportCssTokensJson(this) },
            onGetDynamicColorBundle = { Md3DynamicColorProvider.exportDualTokensJson(this) },
            onGetSafeAreaInsets = { lastSafeInsetsJson },
            onSwitchToOverlayService = { runOnUiThread { closeInAppWebView(thenLaunchOverlay = true) } },
            onOpenExternalUrl = { url ->
                runOnUiThread { OverlayWebViewFactory.openExternalBrowserUrl(this, url, newTask = false) }
            },
            onSaveDownloadFile = { filename, mimeType, base64Data ->
                OverlayWebViewFactory.saveDownloadFile(this, filename, mimeType, base64Data)
            },
            onCopyText = { text ->
                OverlayWebViewFactory.copyTextToClipboard(this, text)
            },
            onClose = { runOnUiThread { closeInAppWebView() } },
            onPickImage = { runOnUiThread { directImageLauncher.launch("image/*") } },
            onNotifyFlushComplete = { token -> runOnUiThread { completePendingFlush(token) } },
            onRequestNotificationPermission = {
                runOnUiThread { requestNotificationPermissionFlow(allowOpenSettings = true) {} }
            },
            onGetUserscriptServerUrl = {
                UserscriptLocalServer.getUrl() ?: ""
            },
            onStartUserscriptServer = {
                UserscriptLocalServer.start(this, newTask = false) ?: ""
            },
            onStopUserscriptServer = {
                UserscriptLocalServer.stop()
            },
        )
        val wv = OverlayWebViewFactory.create(
            context = this,
            bridge = bridge,
            onShowFileChooserCallback = { filePathCallback, _ ->
                this@MainActivity.filePathCallback?.onReceiveValue(null)
                this@MainActivity.filePathCallback = filePathCallback
                fileChooserLauncher.launch("image/*")
                true
            },
        )
        inAppWebView = wv
        container.addView(
            wv,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            ),
        )
        ViewCompat.setOnApplyWindowInsetsListener(container) { _, insets ->
            val sys = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or
                    WindowInsetsCompat.Type.displayCutout() or
                    WindowInsetsCompat.Type.ime(),
            )
            val density = resources.displayMetrics.density.takeIf { it > 0f } ?: 1f
            val topCss = Math.round(sys.top / density).coerceAtLeast(0)
            val rightCss = Math.round(sys.right / density).coerceAtLeast(0)
            val bottomCss = Math.round(sys.bottom / density).coerceAtLeast(0)
            val leftCss = Math.round(sys.left / density).coerceAtLeast(0)
            val json = "{\"top\":$topCss,\"right\":$rightCss,\"bottom\":$bottomCss,\"left\":$leftCss}"
            if (json != lastSafeInsetsJson) {
                lastSafeInsetsJson = json
                wv.post {
                    inAppWebView?.evaluateJavascript(
                        "window.__PENPAANYWHERE_APPLY_SAFE_INSETS__ && window.__PENPAANYWHERE_APPLY_SAFE_INSETS__($json);",
                        null,
                    )
                }
            }
            insets
        }
        setContentView(container)
        ViewCompat.requestApplyInsets(container)
        wv.loadUrl(OverlayWebViewFactory.ENTRY_URL)
    }

    private fun closeInAppWebView(thenLaunchOverlay: Boolean = false) {
        lastImageModeBackPressMs = 0L
        val wv = inAppWebView
        if (wv == null) {
            inAppContainer = null
            showLauncherUi()
            if (thenLaunchOverlay) requestOrStartOverlay()
            return
        }
        inAppWebView = null
        inAppContainer = null
        val token = "ma_${++flushSeq}"
        var closed = false
        val finishClose = Runnable {
            if (!closed) {
                closed = true
                if (pendingFlushToken == token) {
                    pendingFlushToken = null
                    pendingFlushRunnable = null
                }
                try {
                    CookieManager.getInstance().flush()
                } catch (e: Exception) {
                    Log.w("PenpaAnywhereWeb", "Failed to flush cookies before closing in-app WebView", e)
                }
                wv.onPause()
                wv.destroy()
                showLauncherUi()
                if (thenLaunchOverlay) {
                    requestOrStartOverlay()
                }
            }
        }
        pendingFlushToken = token
        pendingFlushRunnable = finishClose
        // Generous failsafe only if JS engine is unresponsive; normal path completes deterministically via notifyFlushComplete
        flushHandler.postDelayed(finishClose, 2500)
        val quoted = JSONObject.quote(token)
        try {
            wv.evaluateJavascript(
                "if (window.__PENPAANYWHERE_FLUSH_ALL_ASYNC__) { window.__PENPAANYWHERE_FLUSH_ALL_ASYNC__($quoted); } else { window.__PENPAANYWHERE_FLUSH_STORAGE__ && window.__PENPAANYWHERE_FLUSH_STORAGE__(); window.AndroidOverlay && window.AndroidOverlay.notifyFlushComplete && window.AndroidOverlay.notifyFlushComplete($quoted); }",
                null,
            )
        } catch (_: Exception) {
            flushHandler.removeCallbacks(finishClose)
            finishClose.run()
        }
    }

    override fun onPause() {
        inAppWebView?.evaluateJavascript(
            "window.__PENPAANYWHERE_FLUSH_ALL_ASYNC__ ? window.__PENPAANYWHERE_FLUSH_ALL_ASYNC__() : (window.__PENPAANYWHERE_FLUSH_STORAGE__ && window.__PENPAANYWHERE_FLUSH_STORAGE__());",
            null,
        )
        try {
            CookieManager.getInstance().flush()
        } catch (_: Exception) {
        }
        super.onPause()
    }

    override fun onDestroy() {
        pendingFlushRunnable?.let { flushHandler.removeCallbacks(it) }
        pendingFlushRunnable = null
        pendingFlushToken = null
        inAppWebView?.evaluateJavascript(
            "window.__PENPAANYWHERE_FLUSH_STORAGE__ && window.__PENPAANYWHERE_FLUSH_STORAGE__();",
            null,
        )
        inAppWebView?.destroy()
        inAppWebView = null
        inAppContainer = null
        super.onDestroy()
    }
}
