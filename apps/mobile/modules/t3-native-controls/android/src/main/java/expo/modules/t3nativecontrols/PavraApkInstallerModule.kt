package expo.modules.t3nativecontrols

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageInfo
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import androidx.core.content.ContextCompat
import androidx.core.content.pm.PackageInfoCompat
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

private const val MAX_APK_BYTES = 512L * 1024L * 1024L
private const val MAX_REDIRECTS = 8
private const val CONNECT_TIMEOUT_MS = 12_000
private const val READ_TIMEOUT_MS = 20_000
private const val PROGRESS_STEP_BYTES = 256L * 1024L
private const val PROGRESS_STEP_MS = 250L
private const val SLOW_WINDOW_MS = 10_000L
private const val MIN_MIRROR_BYTES_PER_SEC = 48L * 1024L

private val PART_NAME_REGEX = Regex("^[0-9]+-[0-9a-f]{64}\\.part$")
private val CONTENT_RANGE_REGEX = Regex("^bytes\\s+(\\d+)-(\\d+)/(\\d+)$", RegexOption.IGNORE_CASE)

class PavraApkInstallerModule : Module() {
  private var permission: Promise? = null
  private val downloadCancelled = AtomicBoolean(false)
  private val activeConnection = AtomicReference<HttpURLConnection?>(null)

  override fun definition() = ModuleDefinition {
    Name("PavraApkInstaller")

    Events("onDownloadProgress")

    OnCreate {
      // A successful self-update replaces the process before it can remove the downloaded APK.
      val context = appContext.reactContext ?: return@OnCreate
      val files = context.cacheDir.resolve("pavra-update").listFiles() ?: return@OnCreate
      val code = PackageInfoCompat.getLongVersionCode(
        context.packageManager.getPackageInfo(context.packageName, 0)
      )
      files.forEach {
        val targetCode = it.name.substringBefore('-').toLongOrNull()
        if (it.name == "download.part" || (targetCode != null && targetCode <= code)) it.delete()
      }
    }

    AsyncFunction("requestPermission") { promise: Promise ->
      val activity = appContext.currentActivity ?: error("No foreground activity")
      check(permission == null)
      if (canInstall(activity)) {
        promise.resolve(true)
      } else {
        val settings =
          Intent(
            Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
            Uri.parse("package:${activity.packageName}")
          )
        activity.startActivity(settings)
        permission = promise
      }
    }.runOnQueue(Queues.MAIN)

    OnActivityEntersForeground {
      val pending = permission ?: return@OnActivityEntersForeground
      permission = null
      pending.resolve(appContext.reactContext?.let(::canInstall) == true)
    }
    OnDestroy {
      downloadCancelled.set(true)
      val conn = activeConnection.getAndSet(null)
      if (conn != null) {
        Thread { runCatching { conn.disconnect() } }.start()
      }
      permission?.resolve(false)
      permission = null
    }

    AsyncFunction("cancelDownload") Coroutine { ->
      downloadCancelled.set(true)
      withContext(Dispatchers.IO) {
        runCatching { activeConnection.getAndSet(null)?.disconnect() }
      }
    }

    AsyncFunction("downloadToPart") Coroutine {
        url: String,
        partName: String,
        expectedSize: Int,
        headers: Map<String, String>,
        allowSlowBailout: Boolean ->
      val context = appContext.reactContext ?: error("No application context")
      withContext(Dispatchers.IO) {
        downloadToPart(context, url, partName, expectedSize.toLong(), headers, allowSlowBailout)
      }
    }

    AsyncFunction("verify") Coroutine { version: String, code: Int, size: Int, sha256: String ->
      val context = appContext.reactContext ?: error("No application context")
      withContext(Dispatchers.IO) {
        val apk = matchingPackage(context, version, code, size, sha256)
        apk != null && verified(apk, size.toLong(), sha256)
      }
    }

    AsyncFunction("install") Coroutine { version: String, code: Int, size: Int, sha256: String ->
      val context = appContext.reactContext ?: error("No application context")
      withContext(Dispatchers.IO) { install(context, version, code, size, sha256) }
    }
  }

  private fun downloadToPart(
    context: Context,
    rawUrl: String,
    partName: String,
    expectedSize: Long,
    headers: Map<String, String>,
    allowSlowBailout: Boolean
  ): String {
    require(
      context.packageName == "com.oldpan.pavranext" &&
        PART_NAME_REGEX.matches(partName) &&
        expectedSize in 1L..MAX_APK_BYTES
    )
    val initialUrl = runCatching { URL(rawUrl) }.getOrNull() ?: return "rejected"
    if (initialUrl.protocol != "https" || initialUrl.host.isNullOrEmpty()) return "rejected"

    downloadCancelled.set(false)
    val dir = context.cacheDir.resolve("pavra-update")
    if (!dir.exists() && !dir.mkdirs()) return "storage"
    val part = dir.resolve(partName)

    var offset = if (part.exists()) part.length() else 0L
    if (offset > expectedSize) {
      part.delete()
      offset = 0L
    }
    if (offset == expectedSize && offset > 0L) return "complete"

    var currentUrl = initialUrl
    var connection: HttpURLConnection? = null
    var startOffset = offset
    var received = offset
    try {
      var status = -1
      var redirects = 0
      while (true) {
        if (downloadCancelled.get()) return "cancelled"
        val conn = (currentUrl.openConnection() as HttpURLConnection).apply {
          requestMethod = "GET"
          instanceFollowRedirects = false
          connectTimeout = CONNECT_TIMEOUT_MS
          readTimeout = READ_TIMEOUT_MS
          useCaches = false
          setRequestProperty("Accept-Encoding", "identity")
          if (offset > 0L) {
            setRequestProperty("Range", "bytes=$offset-")
          }
          // Only forward explicit safe headers to the initial origin, never across redirects.
          if (redirects == 0) {
            headers["Accept"]?.takeIf { it.isNotBlank() }?.let { setRequestProperty("Accept", it) }
          }
        }
        connection = conn
        activeConnection.set(conn)
        status = conn.responseCode
        if (status in listOf(301, 302, 303, 307, 308)) {
          val location = conn.getHeaderField("Location")
          conn.disconnect()
          activeConnection.compareAndSet(conn, null)
          connection = null
          if (location.isNullOrBlank() || ++redirects > MAX_REDIRECTS) return "rejected"
          val nextUrl = runCatching { URL(currentUrl, location) }.getOrNull() ?: return "rejected"
          if (nextUrl.protocol != "https" || nextUrl.host.isNullOrEmpty()) return "rejected"
          currentUrl = nextUrl
          continue
        }
        break
      }

      if (downloadCancelled.get()) return "cancelled"
      val conn = connection ?: return "unreachable"

      val append: Boolean
      when (status) {
        HttpURLConnection.HTTP_PARTIAL -> {
          val contentRange = conn.getHeaderField("Content-Range")?.trim().orEmpty()
          val match = CONTENT_RANGE_REGEX.matchEntire(contentRange)
          val rangeStart = match?.groupValues?.get(1)?.toLongOrNull()
          val rangeEnd = match?.groupValues?.get(2)?.toLongOrNull()
          val rangeTotal = match?.groupValues?.get(3)?.toLongOrNull()
          if (rangeStart == null || rangeEnd == null || rangeTotal == null) {
            return "rejected"
          }
          if (rangeTotal != expectedSize || rangeEnd < rangeStart || rangeEnd >= rangeTotal) {
            return "rejected"
          }
          if (rangeStart != offset) {
            part.delete()
            return "interrupted"
          }
          append = true
        }
        HttpURLConnection.HTTP_OK -> {
          val contentLength = conn.getHeaderField("Content-Length")?.trim()?.toLongOrNull() ?: -1L
          if (contentLength > 0L && contentLength != expectedSize) {
            // Leave any valid partial download intact if this mirror returned an HTML error page.
            return if (offset == 0L) "invalid" else "rejected"
          }
          if (offset > 0L && allowSlowBailout) {
            // Preserve partial progress and try the next Range-capable mirror before restarting from 0.
            return "rejected"
          }
          offset = 0L
          startOffset = 0L
          received = 0L
          append = false
        }
        416 -> {
          if (offset == expectedSize && offset > 0L) return "complete"
          part.delete()
          return "interrupted"
        }
        else -> return "rejected"
      }

      val nowStart = SystemClock.elapsedRealtime()
      var lastReportedBytes = received
      var lastReportedAt = nowStart
      var windowStartAt = nowStart
      var windowStartBytes = received

      sendEvent(
        "onDownloadProgress",
        mapOf("bytesWritten" to received.toInt(), "totalBytes" to expectedSize.toInt())
      )

      val buffer = ByteArray(65_536)
      conn.inputStream.use { input ->
        FileOutputStream(part, append).use { output ->
          while (true) {
            if (downloadCancelled.get()) return "cancelled"
            val read = input.read(buffer)
            if (read == -1) break
            received += read
            if (received > expectedSize) {
              runCatching { output.close() }
              part.delete()
              return "invalid"
            }
            output.write(buffer, 0, read)

            val now = SystemClock.elapsedRealtime()
            if (received - lastReportedBytes >= PROGRESS_STEP_BYTES || now - lastReportedAt >= PROGRESS_STEP_MS) {
              lastReportedBytes = received
              lastReportedAt = now
              sendEvent(
                "onDownloadProgress",
                mapOf("bytesWritten" to received.toInt(), "totalBytes" to expectedSize.toInt())
              )
            }

            if (allowSlowBailout) {
              val elapsedMs = now - windowStartAt
              if (elapsedMs >= SLOW_WINDOW_MS) {
                val windowBytes = received - windowStartBytes
                val bytesPerSec = (windowBytes * 1000L) / elapsedMs
                if (bytesPerSec < MIN_MIRROR_BYTES_PER_SEC) {
                  output.flush()
                  return "slow"
                }
                windowStartAt = now
                windowStartBytes = received
              }
            }
          }
          output.flush()
        }
      }

      sendEvent(
        "onDownloadProgress",
        mapOf("bytesWritten" to received.toInt(), "totalBytes" to expectedSize.toInt())
      )

      return when {
        received == expectedSize -> "complete"
        received < expectedSize -> "interrupted"
        else -> {
          part.delete()
          "invalid"
        }
      }
    } catch (error: IOException) {
      if (downloadCancelled.get()) return "cancelled"
      val message = error.message.orEmpty()
      if (message.contains("ENOSPC", ignoreCase = true) ||
        message.contains("No space left", ignoreCase = true) ||
        dir.usableSpace < 1024L * 1024L
      ) {
        return "storage"
      }
      return if (received > startOffset) "interrupted" else "unreachable"
    } finally {
      connection?.let { conn ->
        activeConnection.compareAndSet(conn, null)
        runCatching { conn.disconnect() }
      }
    }
  }

  private fun canInstall(context: Context) =
    Build.VERSION.SDK_INT < Build.VERSION_CODES.O ||
      context.packageManager.canRequestPackageInstalls()

  @Suppress("DEPRECATION")
  private fun signers(info: PackageInfo) = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
    (info.signingInfo?.apkContentsSigners ?: info.signatures).orEmpty().toSet()
  } else {
    info.signatures.orEmpty().toSet()
  }

  @Suppress("DEPRECATION")
  private fun matches(context: Context, apk: File, version: String, code: Int): Boolean {
    val pm = context.packageManager
    // Some Android 9 builds only populate the legacy signatures field for archives.
    val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      PackageManager.GET_SIGNING_CERTIFICATES or PackageManager.GET_SIGNATURES
    } else {
      PackageManager.GET_SIGNATURES
    }
    val installed = pm.getPackageInfo(context.packageName, flags)
    val archive = pm.getPackageArchiveInfo(apk.path, flags) ?: return false
    val expected = signers(installed)
    return archive.packageName == context.packageName && archive.versionName == version &&
      PackageInfoCompat.getLongVersionCode(archive) == code.toLong() &&
      PackageInfoCompat.getLongVersionCode(installed) < code &&
      expected.isNotEmpty() && signers(archive) == expected
  }

  private fun matchingPackage(
    context: Context,
    version: String,
    code: Int,
    size: Int,
    sha256: String
  ): File? {
    require(context.packageName == "com.oldpan.pavranext" && sha256.matches(Regex("[0-9a-f]{64}")))
    val apk = context.cacheDir.resolve("pavra-update/$code-$sha256.apk")
    if (size !in 1..(512 * 1024 * 1024) || apk.length() != size.toLong()) return null
    return apk.takeIf { matches(context, it, version, code) }
  }

  private suspend fun install(
    context: Context,
    version: String,
    code: Int,
    size: Int,
    sha256: String
  ): String {
    val apk = matchingPackage(context, version, code, size, sha256) ?: return "invalid"
    return when {
      !canInstall(context) -> "permission"
      apk.usableSpace < size -> "storage"
      else -> stage(context, apk, size.toLong(), sha256)
    }
  }

  private suspend fun stage(context: Context, apk: File, size: Long, sha256: String): String {
    val installer = context.packageManager.packageInstaller
    val params = PackageInstaller.SessionParams(
      PackageInstaller.SessionParams.MODE_FULL_INSTALL
    ).apply {
      setAppPackageName(context.packageName)
      setSize(size)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_REQUIRED)
      }
    }
    val id = installer.createSession(params)
    var finished = false
    try {
      installer.openSession(id).use { session ->
        val valid = session.openWrite("base.apk", 0, size).use { output ->
          val matches = verified(apk, size, sha256, output)
          session.fsync(output)
          matches
        }
        if (!valid) return "invalid"
        val status = commit(context, session, id)
        finished = status != null
        return status ?: "ready"
      }
    } finally {
      // A terminal callback (including user cancellation) already releases the session.
      if (!finished) abandon(installer, id)
    }
  }

  // Verify before asking for install permission, then hash the bytes staged on every attempt.
  private fun verified(
    apk: File,
    size: Long,
    sha256: String,
    output: OutputStream? = null
  ): Boolean {
    val digest = MessageDigest.getInstance("SHA-256")
    val buffer = ByteArray(65536)
    var count = 0L
    apk.inputStream().use { input ->
      while (true) {
        val read = input.read(buffer)
        if (read == -1) break
        count += read
        if (count > size) return false
        digest.update(buffer, 0, read)
        output?.write(buffer, 0, read)
      }
    }
    return count == size && digest.digest().toHexString() == sha256
  }

  private fun abandon(installer: PackageInstaller, id: Int) {
    try {
      installer.abandonSession(id)
    } catch (_: SecurityException) {
      // The system may have closed the session as the request timed out.
    }
  }

  private suspend fun commit(
    context: Context,
    session: PackageInstaller.Session,
    id: Int
  ): String? {
    val result = CompletableDeferred<String?>()
    val action = "${context.packageName}.INSTALL_RESULT.$id"
    val receiver = object : BroadcastReceiver() {
      override fun onReceive(context: Context, intent: Intent) {
        if (intent.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -1) != id ||
          result.isCompleted
        ) {
          return
        }
        when (intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)) {
          PackageInstaller.STATUS_PENDING_USER_ACTION -> {
            @Suppress("DEPRECATION")
            val dialog = intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)
            val activity = appContext.currentActivity
            if (dialog == null || activity == null || !activity.hasWindowFocus()) {
              result.complete(null)
            } else {
              runCatching {
                activity.startActivity(dialog)
              }.onFailure { result.complete(null) }
            }
          }
          PackageInstaller.STATUS_SUCCESS -> result.complete("current")
          PackageInstaller.STATUS_FAILURE_ABORTED -> result.complete("ready")
          PackageInstaller.STATUS_FAILURE_STORAGE -> result.complete("storage")
          PackageInstaller.STATUS_FAILURE_INVALID -> result.complete("invalid")
          else -> result.complete("installFailed")
        }
      }
    }
    // PackageInstaller fills in status extras. Scope the mutable intent to one private receiver.
    val flags = PendingIntent.FLAG_CANCEL_CURRENT or
      (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0)
    val pending = PendingIntent.getBroadcast(
      context,
      id,
      Intent(action).setPackage(context.packageName),
      flags
    )
    ContextCompat.registerReceiver(
      context,
      receiver,
      IntentFilter(action),
      ContextCompat.RECEIVER_NOT_EXPORTED
    )
    try {
      session.commit(pending.intentSender)
      return withTimeoutOrNull(300_000L) { result.await() }
    } finally {
      context.unregisterReceiver(receiver)
      pending.cancel()
    }
  }
}
