import { recordJsCrash, resetCrashReporterForTests } from '@/shared/services/crashReporter';
import { exportDiagnosticBundle } from '@/shared/services/exportDiagnostics';
import { simpleLogger } from '@/shared/services/SimpleLogger';
import * as Sharing from 'expo-sharing';

jest.mock('expo-sharing', () => ({
  shareAsync: jest.fn(() => Promise.resolve())
}));

jest.mock('expo-application', () => ({
  nativeApplicationVersion: '1.3.0',
  nativeBuildVersion: '693'
}));

const mockGpsTracker = {
  getDeviceDiagnostics: jest.fn(),
  getCapabilities: jest.fn(),
  getExitReasons: jest.fn(),
  listCrashReports: jest.fn(),
  listSessions: jest.fn()
};

jest.mock('../../modules/gps-tracker/src', () => ({
  GpsTracker: {
    getDeviceDiagnostics: () => mockGpsTracker.getDeviceDiagnostics(),
    getCapabilities: () => mockGpsTracker.getCapabilities(),
    getExitReasons: (n?: number) => mockGpsTracker.getExitReasons(n),
    listCrashReports: () => mockGpsTracker.listCrashReports(),
    listSessions: () => mockGpsTracker.listSessions()
  }
}));

const fsMock = jest.requireMock('expo-file-system') as {
  Paths: { document: string };
  Directory: new (path: string) => { list: () => { name: string }[] };
  __setMockFiles: (files: Record<string, string>) => void;
  __clearMockFiles: () => void;
};

const shareAsyncMock = Sharing.shareAsync as jest.MockedFunction<typeof Sharing.shareAsync>;

describe('exportDiagnosticBundle', () => {
  beforeEach(() => {
    fsMock.__clearMockFiles();
    resetCrashReporterForTests();
    simpleLogger.clearLogs();
    jest.clearAllMocks();

    mockGpsTracker.getDeviceDiagnostics.mockResolvedValue({
      manufacturer: 'OPPO',
      brand: 'OPPO',
      model: 'CPH1931',
      device: 'OP4B79L1',
      display: 'CPH1931_11_C.82',
      fingerprint: 'OPPO/CPH1931/OP4B79L1:11',
      sdkInt: 30,
      release: '11',
      supportedAbis: ['arm64-v8a'],
      isIgnoringBatteryOptimizations: false,
      isPowerSaveMode: false,
      recordingPhase: 'idle'
    });
    mockGpsTracker.getCapabilities.mockResolvedValue({
      canRecord: true,
      hasBarometer: false,
      canExemptBattery: false,
      canSpeak: true,
      canVibrate: true
    });
    mockGpsTracker.getExitReasons.mockResolvedValue([
      {
        timestampUtcMs: 1700000000000,
        pid: 1234,
        processName: 'com.example.offlinefitness',
        reasonCode: 3,
        reason: 'LOW_MEMORY',
        status: 0,
        importance: 125,
        pssKb: 180000,
        rssKb: 220000,
        description: 'lmk',
        trace: null
      }
    ]);
    mockGpsTracker.listCrashReports.mockResolvedValue([]);
    mockGpsTracker.listSessions.mockResolvedValue([
      {
        sessionId: 's-1',
        profile: 'running',
        startedAtUtcMs: 1700000000000,
        deviceUtcOffsetSeconds: 0,
        capture: { intervalMs: 1000, minDistanceM: 0, accuracyCeilingM: 50, useBarometer: false },
        pauses: [],
        logUri: `${fsMock.Paths.document}recording/s-1/fixes.jsonl`,
        libraryVersion: '0.1.0'
      }
    ]);
  });

  it('packages crashes, exit reasons, sessions, and logs into a zip, shares it, and cleans up', async () => {
    fsMock.__setMockFiles({
      [`${fsMock.Paths.document}offline_fitness_diagnostics_20250101_000000.zip`]: 'stale',
      [`${fsMock.Paths.document}recording/s-1/fixes.jsonl`]: '{"t":1,"lat":45,"lon":5}\n',
      [`${fsMock.Paths.document}recording/s-1/events.jsonl`]: '{"t":1,"event":"service.create"}\n'
    });
    recordJsCrash(new Error('test crash'), { source: 'error_boundary' });
    simpleLogger.log('diagnostic test log');

    const summary = await exportDiagnosticBundle();

    expect(summary.crashReportCount).toBe(1);
    expect(summary.exitReasonCount).toBe(1);
    expect(summary.includedSessionIds).toEqual(['s-1']);
    expect(summary.warnings).toEqual([]);
    expect(shareAsyncMock).toHaveBeenCalledTimes(1);

    const remainingZips = new fsMock.Directory(fsMock.Paths.document)
      .list()
      .filter(entry => /^offline_fitness_diagnostics_.*\.zip$/.test(entry.name));
    expect(remainingZips).toEqual([]);
  });

  it('still produces a diagnostic bundle when native module calls fail', async () => {
    mockGpsTracker.getDeviceDiagnostics.mockRejectedValue(new Error('unavailable'));
    mockGpsTracker.getExitReasons.mockRejectedValue(new Error('unavailable'));
    mockGpsTracker.listCrashReports.mockRejectedValue(new Error('unavailable'));
    mockGpsTracker.listSessions.mockRejectedValue(new Error('unavailable'));

    const summary = await exportDiagnosticBundle();

    expect(summary.exitReasonCount).toBe(0);
    expect(summary.includedSessionIds).toEqual([]);
    expect(summary.warnings.length).toBeGreaterThanOrEqual(4);
    expect(shareAsyncMock).toHaveBeenCalledTimes(1);
  });
});
