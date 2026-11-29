package com.gpslib.tracker.service

import org.json.JSONObject
import java.io.BufferedWriter
import java.io.File
import java.io.FileOutputStream
import java.io.OutputStreamWriter

/**
 * Append-only, line-flushed JSONL breadcrumb log for a recording session
 * (`<files>/recording/<sessionId>/events.jsonl`).
 *
 * Every entry is flushed immediately so a sudden LMK/OEM kill still leaves
 * the last lifecycle, provider, or memory-pressure event on disk.
 */
class SessionEventLogger(private val file: File) {

    private var writer: BufferedWriter? = null

    @Synchronized
    fun open() {
        if (writer != null) return
        runCatching {
            file.parentFile?.mkdirs()
            writer = BufferedWriter(OutputStreamWriter(FileOutputStream(file, true), Charsets.UTF_8))
        }
    }

    @Synchronized
    fun log(event: String, fields: Map<String, Any?> = emptyMap()) {
        val out = writer ?: return
        runCatching {
            val json = JSONObject()
                .put("t", System.currentTimeMillis())
                .put("event", event)
            for ((key, value) in fields) {
                json.put(key, value ?: JSONObject.NULL)
            }
            out.write(json.toString())
            out.newLine()
            out.flush()
        }
    }

    @Synchronized
    fun close() {
        runCatching {
            writer?.flush()
            writer?.close()
        }
        writer = null
    }
}
