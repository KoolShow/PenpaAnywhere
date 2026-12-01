package io.github.koolshow.penpaanywhere

import android.content.Context
import android.util.Log
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.ServerSocket
import java.net.SocketException
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread

object UserscriptLocalServer {
    private const val TAG = "PenpaAnywhereWeb"
    private const val ASSET_PATH = "www/penpaanywhere.user.js"

    private val lock = Any()
    private var serverSocket: ServerSocket? = null
    private var runningUrl: String? = null
    private val running = AtomicBoolean(false)

    fun getUrl(): String? = synchronized(lock) { runningUrl }

    fun start(context: Context, newTask: Boolean): String? {
        val appCtx = context.applicationContext
        val url = synchronized(lock) {
            runningUrl?.let { existing ->
                return@synchronized existing
            }
            val scriptBytes = try {
                appCtx.assets.open(ASSET_PATH).use { it.readBytes() }
            } catch (e: Exception) {
                Log.e(TAG, "Failed to read bundled userscript asset: $ASSET_PATH", e)
                return null
            }

            val socket = try {
                ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
            } catch (e: Exception) {
                Log.e(TAG, "Failed to bind local userscript ServerSocket", e)
                return null
            }

            val port = socket.localPort
            val boundUrl = "http://127.0.0.1:$port/penpaanywhere.user.js"
            serverSocket = socket
            runningUrl = boundUrl
            running.set(true)

            thread(isDaemon = true, name = "PenpaUserscriptHttp") {
                try {
                    while (running.get() && !socket.isClosed) {
                        val client = try {
                            socket.accept()
                        } catch (_: SocketException) {
                            break
                        } catch (e: Exception) {
                            Log.w(TAG, "Userscript server accept error", e)
                            continue
                        }
                        client.use { conn ->
                            try {
                                conn.soTimeout = 3000
                                val reader = BufferedReader(InputStreamReader(conn.getInputStream()))
                                val requestLine = reader.readLine() ?: ""
                                while (true) {
                                    val line = reader.readLine() ?: break
                                    if (line.isEmpty()) break
                                }
                                val path = requestLine.split(' ').getOrNull(1)?.substringBefore('?') ?: "/"
                                val out = conn.getOutputStream()
                                if (path == "/penpaanywhere.user.js" || path == "/") {
                                    val header =
                                        "HTTP/1.1 200 OK\r\n" +
                                            "Content-Type: text/javascript; charset=utf-8\r\n" +
                                            "Content-Disposition: inline; filename=\"penpaanywhere.user.js\"\r\n" +
                                            "Content-Length: ${scriptBytes.size}\r\n" +
                                            "Cache-Control: no-store\r\n" +
                                            "Connection: close\r\n\r\n"
                                    out.write(header.toByteArray(Charsets.UTF_8))
                                    out.write(scriptBytes)
                                } else {
                                    val body = "Not Found".toByteArray(Charsets.UTF_8)
                                    val header =
                                        "HTTP/1.1 404 Not Found\r\n" +
                                            "Content-Type: text/plain; charset=utf-8\r\n" +
                                            "Content-Length: ${body.size}\r\n" +
                                            "Connection: close\r\n\r\n"
                                    out.write(header.toByteArray(Charsets.UTF_8))
                                    out.write(body)
                                }
                                out.flush()
                            } catch (_: Exception) {
                            }
                        }
                    }
                } finally {
                    synchronized(lock) {
                        if (serverSocket === socket) {
                            serverSocket = null
                            runningUrl = null
                            running.set(false)
                        }
                    }
                }
            }
            boundUrl
        }

        if (url != null) {
            OverlayWebViewFactory.openExternalBrowserUrl(context, url, newTask = newTask)
        }
        return url
    }

    fun stop() {
        synchronized(lock) {
            running.set(false)
            runningUrl = null
            try {
                serverSocket?.close()
            } catch (_: Exception) {
            }
            serverSocket = null
        }
    }
}
