package com.gpslib.tracker.diagnostics

import android.app.ActivityManager
import android.app.ApplicationExitInfo
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.Debug
import android.os.PowerManager
import android.os.Process
import android.util.Log
import com.gpslib.tracker.service.TrackingSession
import org.json.JSONObject
import java.io.BufferedReader
import java.io.File
import java.io.InputStreamReader
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * On-device forensic diagnostics for investigating crashes and OS kills without adb.
 *
 * Responsibilities:
 * - Chains a JVM [Thread.UncaughtExceptionHandler] that synchronously writes a
 *   crash report + self-PID logcat tail into `<files>/diagnostics/crashes/`.
 * - Queries Android 11+ [ApplicationExitInfo] history so native crashes, ANRs,
 *   OOM kills, and OEM background kills are visible on the next launch.
 * - Captures a device/ROM/memory/Play-Services snapshot for the diagnostic ZIP.
 */
object DiagnosticsCollector {

    private const val DIAGNOSTICS_DIR = "diagnostics"
    private const val CRASHES_DIR = "crashes"
    private const val MAX_CRASH_FILES = 20
    private const val MAX_TRACE_BYTES = 32 * 1024
    private const val MAX_LOGCAT_LINES = 200
    private const val MAX_LOGCAT_BYTES = 32 * 1024
    private const val LOGCAT_TIMEOUT_MS = 500L

    private val handlerInstalled = AtomicBoolean(false)

    fun crashesDir(context: Context): File {
        val dir = File(File(context.applicationContext.filesDir, DIAGNOSTICS_DIR), CRASHES_DIR)
        if (!dir.exists()) {
            dir.mkdirs()
        }
        return dir
    }

    /**
     * Installs a chained JVM uncaught exception handler (idempotent).
     * Safe to call from both `GpsTrackerModule` and `TrackingService.onCreate()`.
     */
    fun installCrashHandler(context: Context) {
        if (!handlerInstalled.compareAndSet(false, true)) {
            return
        }
        val appContext = context.applicationContext
        val previous = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { thread, throwable ->
            try {
                writeNativeCrashReport(appContext, thread, throwable)
            } catch (_: Throwable) {
                // Never mask or replace the original crash.
            } finally {
                previous?.uncaughtException(thread, throwable)
            }
        }
    }

    private fun writeNativeCrashReport(context: Context, thread: Thread, throwable: Throwable) {
        val now = System.currentTimeMillis()
        val dir = crashesDir(context)
        val payload = JSONObject()
            .put("source", "native")
            .put("timestampUtcMs", now)
            .put("threadName", thread.name)
            .put("threadId", thread.id)
            .put("exceptionClass", throwable.javaClass.name)
            .put("message", throwable.message ?: JSONObject.NULL)
            .put("stackTrace", Log.getStackTraceString(throwable))
            .put("recordingPhase", TrackingSession.phase.toWireValue())
            .put("activeSessionId", TrackingSession.meta?.sessionId ?: JSONObject.NULL)
            .put("memory", memorySnapshotJson(context))
            .put("logcatTail", captureSelfLogcat())

        val target = File(dir, "native-$now.json")
        target.writeText(payload.toString(2))
        pruneCrashFiles(dir)
    }

    private fun pruneCrashFiles(dir: File) {
        val files = dir.listFiles()?.filter { it.isFile }?.sortedByDescending { it.lastModified() } ?: return
        if (files.size <= MAX_CRASH_FILES) {
            return
        }
        for (old in files.drop(MAX_CRASH_FILES)) {
            runCatching { old.delete() }
        }
    }

    /**
     * Best-effort capture of the last lines of logcat for this process only.
     * Android permits an app to read its own PID's logcat without adb/root.
     */
    private fun captureSelfLogcat(): String {
        return runCatching {
            val pid = Process.myPid().toString()
            val process = ProcessBuilder(
                "logcat",
                "-d",
                "-v",
                "threadtime",
                "-t",
                MAX_LOGCAT_LINES.toString(),
                "--pid=$pid"
            ).redirectErrorStream(true).start()

            val sb = StringBuilder()
            BufferedReader(InputStreamReader(process.inputStream)).use { reader ->
                var line = reader.readLine()
                while (line != null && sb.length < MAX_LOGCAT_BYTES) {
                    sb.append(line).append('\n')
                    line = reader.readLine()
                }
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                process.waitFor(LOGCAT_TIMEOUT_MS, TimeUnit.MILLISECONDS)
            }
            process.destroy()
            sb.toString()
        }.getOrElse { "" }
    }

    fun listCrashReports(context: Context): List<Map<String, Any?>> {
        val dir = crashesDir(context)
        val files = dir.listFiles()?.filter { it.isFile }?.sortedByDescending { it.lastModified() } ?: return emptyList()
        return files.map { file ->
            mapOf(
                "name" to file.name,
                "uri" to "file://${file.absolutePath}",
                "sizeBytes" to file.length(),
                "modifiedUtcMs" to file.lastModified()
            )
        }
    }

    fun clearCrashReports(context: Context) {
        val dir = crashesDir(context)
        dir.listFiles()?.forEach { file ->
            if (file.isFile) {
                runCatching { file.delete() }
            }
        }
    }

    /**
     * Returns historical process exit reasons on Android 11+ (API 30+).
     * Returns an empty list on Android 9/10 where the API does not exist.
     */
    fun getExitReasons(context: Context, maxCount: Int): List<Map<String, Any?>> {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            return emptyList()
        }
        val am = context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager ?: return emptyList()
        val limit = maxCount.coerceIn(1, 30)
        val reasons = runCatching {
            am.getHistoricalProcessExitReasons(context.packageName, 0, limit)
        }.getOrElse { return emptyList() }

        return reasons.map { info ->
            val trace = readTraceExcerpt(info)
            mapOf(
                "timestampUtcMs" to info.timestamp,
                "pid" to info.pid,
                "processName" to info.processName,
                "reasonCode" to info.reason,
                "reason" to exitReasonLabel(info.reason),
                "status" to info.status,
                "importance" to info.importance,
                "pssKb" to info.pss,
                "rssKb" to info.rss,
                "description" to info.description,
                "trace" to trace
            )
        }
    }

    private fun readTraceExcerpt(info: ApplicationExitInfo): String? {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            return null
        }
        return runCatching {
            val stream = info.traceInputStream ?: return@runCatching null
            stream.use { input ->
                val buffer = ByteArray(MAX_TRACE_BYTES)
                var totalRead = 0
                while (totalRead < buffer.size) {
                    val read = input.read(buffer, totalRead, buffer.size - totalRead)
                    if (read <= 0) break
                    totalRead += read
                }
                if (totalRead == 0) null else String(buffer, 0, totalRead, Charsets.UTF_8)
            }
        }.getOrNull()
    }

    private fun exitReasonLabel(reason: Int): String {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            return "UNKNOWN($reason)"
        }
        return when (reason) {
            ApplicationExitInfo.REASON_EXIT_SELF -> "EXIT_SELF"
            ApplicationExitInfo.REASON_SIGNALED -> "SIGNALED"
            ApplicationExitInfo.REASON_LOW_MEMORY -> "LOW_MEMORY"
            ApplicationExitInfo.REASON_CRASH -> "CRASH"
            ApplicationExitInfo.REASON_CRASH_NATIVE -> "CRASH_NATIVE"
            ApplicationExitInfo.REASON_ANR -> "ANR"
            ApplicationExitInfo.REASON_INITIALIZATION_FAILURE -> "INITIALIZATION_FAILURE"
            ApplicationExitInfo.REASON_PERMISSION_CHANGE -> "PERMISSION_CHANGE"
            ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE -> "EXCESSIVE_RESOURCE_USAGE"
            ApplicationExitInfo.REASON_USER_REQUESTED -> "USER_REQUESTED"
            ApplicationExitInfo.REASON_USER_STOPPED -> "USER_STOPPED"
            ApplicationExitInfo.REASON_DEPENDENCY_DIED -> "DEPENDENCY_DIED"
            ApplicationExitInfo.REASON_OTHER -> "OTHER"
            else -> "REASON_$reason"
        }
    }

    fun getDeviceDiagnostics(context: Context): Map<String, Any?> {
        val pm = context.packageManager
        val appInfo = getPackageVersion(pm, context.packageName)
        val gmsInfo = getPackageVersion(pm, "com.google.android.gms")
        val powerManager = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
        val isIgnoringBattery = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && powerManager != null) {
            powerManager.isIgnoringBatteryOptimizations(context.packageName)
        } else {
            false
        }
        val isPowerSaveMode = powerManager?.isPowerSaveMode ?: false

        return mapOf(
            "manufacturer" to Build.MANUFACTURER,
            "brand" to Build.BRAND,
            "model" to Build.MODEL,
            "device" to Build.DEVICE,
            "display" to Build.DISPLAY,
            "fingerprint" to Build.FINGERPRINT,
            "sdkInt" to Build.VERSION.SDK_INT,
            "release" to Build.VERSION.RELEASE,
            "supportedAbis" to Build.SUPPORTED_ABIS.toList(),
            "appVersionName" to appInfo.first,
            "appVersionCode" to appInfo.second,
            "playServicesVersionName" to gmsInfo.first,
            "playServicesVersionCode" to gmsInfo.second,
            "isIgnoringBatteryOptimizations" to isIgnoringBattery,
            "isPowerSaveMode" to isPowerSaveMode,
            "recordingPhase" to TrackingSession.phase.toWireValue(),
            "activeSessionId" to TrackingSession.meta?.sessionId,
            "memory" to memorySnapshotMap(context)
        )
    }

    fun memorySnapshotMap(context: Context): Map<String, Any?> {
        val am = context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
        val memInfo = ActivityManager.MemoryInfo()
        val hasSystemMem = am != null && runCatching { am.getMemoryInfo(memInfo); true }.getOrDefault(false)
        val runtime = Runtime.getRuntime()
        val jvmUsed = runtime.totalMemory() - runtime.freeMemory()

        return mapOf(
            "availMemBytes" to if (hasSystemMem) memInfo.availMem else null,
            "totalMemBytes" to if (hasSystemMem) memInfo.totalMem else null,
            "thresholdBytes" to if (hasSystemMem) memInfo.threshold else null,
            "lowMemory" to if (hasSystemMem) memInfo.lowMemory else null,
            "nativeHeapAllocatedBytes" to Debug.getNativeHeapAllocatedSize(),
            "jvmUsedBytes" to jvmUsed,
            "jvmMaxBytes" to runtime.maxMemory()
        )
    }

    fun memorySnapshotJson(context: Context): JSONObject {
        val map = memorySnapshotMap(context)
        val json = JSONObject()
        for ((key, value) in map) {
            json.put(key, value ?: JSONObject.NULL)
        }
        return json
    }

    @Suppress("DEPRECATION")
    private fun getPackageVersion(pm: PackageManager, pkg: String): Pair<String?, Long?> {
        return runCatching {
            val info = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                pm.getPackageInfo(pkg, PackageManager.PackageInfoFlags.of(0))
            } else {
                pm.getPackageInfo(pkg, 0)
            }
            val code = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                info.longVersionCode
            } else {
                info.versionCode.toLong()
            }
            Pair(info.versionName, code)
        }.getOrElse { Pair(null, null) }
    }
}
