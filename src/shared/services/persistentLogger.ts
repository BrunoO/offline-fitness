import { Directory, File, Paths } from 'expo-file-system';
import { LogEntry, LogLevel, simpleLogger } from './SimpleLogger';

const DIAGNOSTICS_DIR_NAME = 'diagnostics';
const CURRENT_LOG_FILE = 'js-log.jsonl';
const PREVIOUS_LOG_FILE = 'js-log.prev.jsonl';
const MAX_LOG_BYTES = 256 * 1024;

let cachedDiagnosticsDir: Directory | undefined;
let currentLogBytes = -1;
let installed = false;

function getDiagnosticsDir(): Directory {
  cachedDiagnosticsDir ??= new Directory(Paths.document, DIAGNOSTICS_DIR_NAME);
  return cachedDiagnosticsDir;
}

function ensureDiagnosticsDir(): Directory {
  const dir = getDiagnosticsDir();
  if (!dir.exists) {
    dir.create({ intermediates: true, idempotent: true });
  }
  return dir;
}

function levelName(level: LogLevel): string {
  if (level === LogLevel.Error) return 'ERROR';
  if (level === LogLevel.Warning) return 'WARN';
  return 'INFO';
}

function rotateLogFiles(dir: Directory, currentFile: File): void {
  const prevFile = new File(dir, PREVIOUS_LOG_FILE);
  try {
    if (prevFile.exists) {
      prevFile.delete();
    }
    let content: Uint8Array;
    const handle = currentFile.open();
    try {
      handle.offset = 0;
      content = handle.readBytesSync(handle.size ?? 0);
    } finally {
      handle.close();
    }
    prevFile.writeSync(content);
    currentFile.delete();
  } catch {
    try {
      currentFile.delete();
    } catch {
      // Best-effort rotation.
    }
  }
  currentLogBytes = 0;
}

const textEncoder = new TextEncoder();

/**
 * Appends a single log entry to `<files>/diagnostics/js-log.jsonl`, rotating to
 * `js-log.prev.jsonl` when the current file exceeds 256 KB.
 */
export function persistLogEntry(entry: LogEntry): void {
  try {
    const dir = ensureDiagnosticsDir();
    const currentFile = new File(dir, CURRENT_LOG_FILE);
    const line = `${JSON.stringify({
      t: entry.date.getTime(),
      iso: entry.date.toISOString(),
      level: levelName(entry.level),
      text: entry.text
    })}\n`;
    const encoded = textEncoder.encode(line);

    if (currentLogBytes < 0) {
      currentLogBytes = currentFile.exists ? (currentFile.size ?? 0) : 0;
    }

    if (currentFile.exists && currentLogBytes + encoded.byteLength > MAX_LOG_BYTES) {
      rotateLogFiles(dir, currentFile);
    }

    if (currentFile.exists) {
      const handle = currentFile.open();
      try {
        handle.offset = handle.size ?? currentLogBytes;
        handle.writeBytesSync(encoded);
      } finally {
        handle.close();
      }
    } else {
      currentFile.writeSync(encoded);
    }
    currentLogBytes += encoded.byteLength;
  } catch {
    // Disk persistence must never disrupt app execution.
  }
}

/**
 * Installs the rolling file sink on `simpleLogger` (idempotent).
 */
export function installPersistentLogger(): void {
  if (installed) {
    return;
  }
  simpleLogger.setSink(persistLogEntry);
  installed = true;
}

/**
 * Reads the persisted current and previous JS log files for diagnostic export.
 */
export async function readPersistedLogs(): Promise<{
  current: string | null;
  previous: string | null;
}> {
  const dir = getDiagnosticsDir();
  const readSafe = async (name: string): Promise<string | null> => {
    try {
      const file = new File(dir, name);
      if (!file.exists) {
        return null;
      }
      return await file.text();
    } catch {
      return null;
    }
  };
  const [current, previous] = await Promise.all([
    readSafe(CURRENT_LOG_FILE),
    readSafe(PREVIOUS_LOG_FILE)
  ]);
  return { current, previous };
}

/** Removes persisted JS log files from disk. */
export function clearPersistedLogs(): void {
  const dir = getDiagnosticsDir();
  for (const name of [CURRENT_LOG_FILE, PREVIOUS_LOG_FILE]) {
    try {
      const file = new File(dir, name);
      if (file.exists) {
        file.delete();
      }
    } catch {
      // Best-effort cleanup.
    }
  }
  currentLogBytes = 0;
}

/** Test-only helper to reset cached handles and installation state. */
export function resetPersistentLoggerForTests(): void {
  simpleLogger.setSink(null);
  cachedDiagnosticsDir = undefined;
  currentLogBytes = -1;
  installed = false;
}
