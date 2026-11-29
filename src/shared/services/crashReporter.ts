import { Directory, File, Paths } from 'expo-file-system';
import { simpleLogger } from './SimpleLogger';

const DIAGNOSTICS_DIR_NAME = 'diagnostics';
const CRASHES_DIR_NAME = 'crashes';
const MAX_LOCAL_CRASH_FILES = 20;

export type JsCrashSource = 'global_handler' | 'error_boundary';

export interface JsCrashContext {
  readonly source: JsCrashSource;
  readonly isFatal?: boolean;
  readonly componentStack?: string;
}

interface JsCrashPayload {
  readonly source: JsCrashSource;
  readonly isFatal: boolean;
  readonly timestampUtcMs: number;
  readonly timestampIso: string;
  readonly name: string;
  readonly message: string;
  readonly stack: string | null;
  readonly componentStack: string | null;
}

interface ErrorUtilsLike {
  getGlobalHandler?: () => ((error: unknown, isFatal?: boolean) => void) | undefined;
  setGlobalHandler?: (handler: (error: unknown, isFatal?: boolean) => void) => void;
}

let cachedCrashesDir: Directory | undefined;
let globalHandlerInstalled = false;

/**
 * Lazy directory accessor — never construct `new Directory(...)` at module load
 * time so importing the shared barrel remains harmless (ONT-ARCH).
 */
export function getCrashesDirectory(): Directory {
  cachedCrashesDir ??= new Directory(Paths.document, DIAGNOSTICS_DIR_NAME, CRASHES_DIR_NAME);
  return cachedCrashesDir;
}

function ensureCrashesDirectory(): Directory {
  const dir = getCrashesDirectory();
  if (!dir.exists) {
    dir.create({ intermediates: true, idempotent: true });
  }
  return dir;
}

function normaliseError(error: unknown): { name: string; message: string; stack: string | null } {
  if (error instanceof Error) {
    return {
      name: error.name || 'Error',
      message: error.message || '(no message)',
      stack: error.stack ?? null
    };
  }
  return {
    name: 'NonErrorThrow',
    message: String(error),
    stack: null
  };
}

function pruneOldCrashFiles(dir: Directory): void {
  try {
    const files = dir.list().filter((entry): entry is File => entry instanceof File);
    if (files.length <= MAX_LOCAL_CRASH_FILES) {
      return;
    }
    // Filenames contain epoch timestamps (`js-<ms>.json`, `native-<ms>.json`);
    // sorting descending by name keeps the newest files cleanly without stat calls.
    const sorted = [...files].sort((a, b) => b.name.localeCompare(a.name));
    for (const stale of sorted.slice(MAX_LOCAL_CRASH_FILES)) {
      try {
        stale.delete();
      } catch {
        // Best-effort pruning; ignore deletion failure.
      }
    }
  } catch {
    // Ignore directory listing failure during crash handling.
  }
}

/**
 * Synchronously persists a JS crash report to `<files>/diagnostics/crashes/`
 * so it survives process termination. Returns the written file URI or null.
 */
export function recordJsCrash(error: unknown, context: JsCrashContext): string | null {
  const now = Date.now();
  const normalised = normaliseError(error);
  const payload: JsCrashPayload = {
    source: context.source,
    isFatal: context.isFatal ?? true,
    timestampUtcMs: now,
    timestampIso: new Date(now).toISOString(),
    name: normalised.name,
    message: normalised.message,
    stack: normalised.stack,
    componentStack: context.componentStack ?? null
  };

  simpleLogger.error(`JS crash (${context.source})`, {
    name: payload.name,
    message: payload.message,
    isFatal: payload.isFatal
  });

  try {
    const dir = ensureCrashesDirectory();
    const file = new File(dir, `js-${now}.json`);
    file.writeSync(JSON.stringify(payload, null, 2));
    pruneOldCrashFiles(dir);
    return file.uri;
  } catch {
    return null;
  }
}

/**
 * Installs a chained React Native `ErrorUtils` global error handler (idempotent).
 * Persists uncaught JS exceptions synchronously before delegating to the default handler.
 */
export function installGlobalJsErrorHandler(): void {
  if (globalHandlerInstalled) {
    return;
  }
  const errorUtils = (globalThis as { ErrorUtils?: ErrorUtilsLike }).ErrorUtils;
  if (!errorUtils?.setGlobalHandler) {
    return;
  }

  const previous = errorUtils.getGlobalHandler?.();
  errorUtils.setGlobalHandler((error: unknown, isFatal?: boolean) => {
    recordJsCrash(error, { source: 'global_handler', isFatal: isFatal ?? true });
    previous?.(error, isFatal);
  });
  globalHandlerInstalled = true;
}

/** Lists all persisted crash report files (both native and JS) newest first. */
export function listLocalCrashFiles(): File[] {
  try {
    const dir = getCrashesDirectory();
    if (!dir.exists) {
      return [];
    }
    return dir
      .list()
      .filter((entry): entry is File => entry instanceof File)
      .sort((a, b) => b.name.localeCompare(a.name));
  } catch {
    return [];
  }
}

/** Deletes all persisted crash reports on disk. */
export function clearLocalCrashFiles(): void {
  for (const file of listLocalCrashFiles()) {
    try {
      file.delete();
    } catch {
      // Best-effort cleanup.
    }
  }
}

/** Test-only helper to reset installation/cache state between unit tests. */
export function resetCrashReporterForTests(): void {
  cachedCrashesDir = undefined;
  globalHandlerInstalled = false;
}
