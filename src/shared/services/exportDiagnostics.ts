import * as Application from 'expo-application';
import { Directory, File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import JSZip from 'jszip';
import { Platform } from 'react-native';
import { GpsTracker } from '../../../modules/gps-tracker/src';
import type {
  CrashReportFile,
  DeviceDiagnostics,
  GpsTrackerCapabilities,
  ProcessExitReason,
  RecordingMeta
} from '../../../modules/gps-tracker/src';
import { listLocalCrashFiles } from './crashReporter';
import { readPersistedLogs } from './persistentLogger';
import { LogLevel, simpleLogger } from './SimpleLogger';

const DIAGNOSTICS_ZIP_PATTERN = /^offline_fitness_diagnostics_\d{8}_\d{6}\.zip$/;
const MAX_SESSIONS_INCLUDED = 3;
const MAX_EXIT_REASONS = 15;

export interface DiagnosticBundleSummary {
  readonly exportedAtIso: string;
  readonly platform: string;
  readonly osVersion: string | number;
  readonly appVersion: string | null;
  readonly buildVersion: string | null;
  readonly crashReportCount: number;
  readonly exitReasonCount: number;
  readonly includedSessionIds: string[];
  readonly warnings: string[];
}

let cachedDocumentsDir: Directory | undefined;
function documentsDir(): Directory {
  cachedDocumentsDir ??= new Directory(Paths.document);
  return cachedDocumentsDir;
}

function formatZipTimestamp(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  const y = date.getFullYear();
  const m = pad(date.getMonth() + 1);
  const d = pad(date.getDate());
  const hh = pad(date.getHours());
  const mm = pad(date.getMinutes());
  const ss = pad(date.getSeconds());
  return `${y}${m}${d}_${hh}${mm}${ss}`;
}

function levelLabel(level: LogLevel): string {
  if (level === LogLevel.Error) return 'ERROR';
  if (level === LogLevel.Warning) return 'WARN';
  return 'INFO';
}

function formatInMemoryLogs(): string {
  if (simpleLogger.logs.length === 0) {
    return '(no in-memory logs)\n';
  }
  return (
    simpleLogger.logs
      .map(entry => `[${entry.date.toISOString()}] ${levelLabel(entry.level)}: ${entry.text}`)
      .join('\n') + '\n'
  );
}

function removeStaleDiagnosticZips(): void {
  try {
    for (const entry of documentsDir().list()) {
      if (entry instanceof File && DIAGNOSTICS_ZIP_PATTERN.test(entry.name)) {
        try {
          entry.delete();
        } catch {
          // Best-effort cleanup.
        }
      }
    }
  } catch {
    // Ignore sweep errors.
  }
}

async function readFileTextSafe(file: File): Promise<string | null> {
  try {
    if (!file.exists) {
      return null;
    }
    return await file.text();
  } catch {
    return null;
  }
}

async function collectDeviceInfo(warnings: string[]): Promise<{
  device: DeviceDiagnostics | null;
  capabilities: GpsTrackerCapabilities | null;
}> {
  let device: DeviceDiagnostics | null = null;
  let capabilities: GpsTrackerCapabilities | null = null;

  try {
    device = await GpsTracker.getDeviceDiagnostics();
  } catch (error) {
    warnings.push(`getDeviceDiagnostics failed: ${String(error)}`);
  }

  try {
    capabilities = await GpsTracker.getCapabilities();
  } catch (error) {
    warnings.push(`getCapabilities failed: ${String(error)}`);
  }

  return { device, capabilities };
}

async function collectExitReasons(warnings: string[]): Promise<ProcessExitReason[]> {
  try {
    return await GpsTracker.getExitReasons(MAX_EXIT_REASONS);
  } catch (error) {
    warnings.push(`getExitReasons failed: ${String(error)}`);
    return [];
  }
}

async function addCrashReportsToZip(zip: JSZip, warnings: string[]): Promise<number> {
  const seenNames = new Set<string>();
  const localFiles = listLocalCrashFiles();
  const localContents = await Promise.all(
    localFiles.map(async file => ({ name: file.name, content: await readFileTextSafe(file) }))
  );

  let count = 0;
  for (const { name, content } of localContents) {
    if (content !== null) {
      zip.file(`crashes/${name}`, content);
      seenNames.add(name);
      count += 1;
    }
  }

  let nativeReports: CrashReportFile[] = [];
  try {
    nativeReports = await GpsTracker.listCrashReports();
  } catch (error) {
    warnings.push(`listCrashReports failed: ${String(error)}`);
  }

  const unseenNative = nativeReports.filter(report => !seenNames.has(report.name));
  const nativeContents = await Promise.all(
    unseenNative.map(async report => ({
      name: report.name,
      content: await readFileTextSafe(new File(report.uri))
    }))
  );

  for (const { name, content } of nativeContents) {
    if (content !== null) {
      zip.file(`crashes/${name}`, content);
      seenNames.add(name);
      count += 1;
    }
  }

  return count;
}

function sessionSiblingUri(logUri: string, filename: string): string {
  const lastSlash = logUri.lastIndexOf('/');
  if (lastSlash === -1) {
    return filename;
  }
  return `${logUri.slice(0, lastSlash + 1)}${filename}`;
}

async function addRecentSessionsToZip(zip: JSZip, warnings: string[]): Promise<string[]> {
  let sessions: RecordingMeta[] = [];
  try {
    sessions = await GpsTracker.listSessions();
  } catch (error) {
    warnings.push(`listSessions failed: ${String(error)}`);
    return [];
  }

  const included: string[] = [];
  for (const meta of sessions.slice(0, MAX_SESSIONS_INCLUDED)) {
    const prefix = `sessions/${meta.sessionId}`;
    zip.file(`${prefix}/meta.json`, JSON.stringify(meta, null, 2));
    included.push(meta.sessionId);

    const siblingFiles: readonly { zipName: string; uri: string }[] = [
      { zipName: 'fixes.jsonl', uri: meta.logUri },
      { zipName: 'events.jsonl', uri: sessionSiblingUri(meta.logUri, 'events.jsonl') },
      { zipName: 'heartrate.jsonl', uri: sessionSiblingUri(meta.logUri, 'heartrate.jsonl') }
    ];

    for (const item of siblingFiles) {
      if (!item.uri) continue;
      // eslint-disable-next-line no-await-in-loop -- sequential file reads bound peak memory on low-RAM Android devices
      const content = await readFileTextSafe(new File(item.uri)); // NOSONAR - sequential file reads bound peak memory
      if (content !== null) {
        zip.file(`${prefix}/${item.zipName}`, content);
      }
    }
  }

  return included;
}

/**
 * Packages device diagnostics, Android ApplicationExitInfo history, persisted
 * native/JS crash reports, JS logs, and the latest recording sessions into a
 * ZIP archive and opens the system share sheet.
 */
export async function exportDiagnosticBundle(): Promise<DiagnosticBundleSummary> {
  removeStaleDiagnosticZips();

  const warnings: string[] = [];
  const zip = new JSZip();

  const [
    { device, capabilities },
    exitReasons,
    crashReportCount,
    includedSessionIds,
    persistedLogs
  ] = await Promise.all([
    collectDeviceInfo(warnings),
    collectExitReasons(warnings),
    addCrashReportsToZip(zip, warnings),
    addRecentSessionsToZip(zip, warnings),
    readPersistedLogs()
  ]);

  const now = new Date();
  const summary: DiagnosticBundleSummary = {
    exportedAtIso: now.toISOString(),
    platform: Platform.OS,
    osVersion: Platform.Version,
    appVersion: Application.nativeApplicationVersion ?? null,
    buildVersion: Application.nativeBuildVersion ?? null,
    crashReportCount,
    exitReasonCount: exitReasons.length,
    includedSessionIds,
    warnings
  };

  zip.file('summary.json', JSON.stringify(summary, null, 2));
  zip.file('device.json', JSON.stringify({ device, capabilities }, null, 2));
  zip.file('exit-reasons.json', JSON.stringify(exitReasons, null, 2));
  zip.file('js-logs.txt', formatInMemoryLogs());
  if (persistedLogs.current !== null) {
    zip.file('js-log.jsonl', persistedLogs.current);
  }
  if (persistedLogs.previous !== null) {
    zip.file('js-log.prev.jsonl', persistedLogs.previous);
  }

  const fileName = `offline_fitness_diagnostics_${formatZipTimestamp(now)}.zip`;
  const zipFile = new File(Paths.document, fileName);
  const bytes = await zip.generateAsync({
    type: 'uint8array',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 }
  });
  zipFile.writeSync(bytes);

  simpleLogger.log(`Created diagnostic bundle ${fileName}`, {
    crashReportCount,
    exitReasonCount: exitReasons.length,
    sessions: includedSessionIds.length
  });

  try {
    await Sharing.shareAsync(zipFile.uri, {
      mimeType: 'application/zip',
      dialogTitle: 'Export Offline Fitness Diagnostics'
    });
  } finally {
    try {
      zipFile.delete();
    } catch {
      // Stale sweep will catch it next run.
    }
  }

  return summary;
}
