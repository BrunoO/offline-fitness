import {
  clearLocalCrashFiles,
  installGlobalJsErrorHandler,
  listLocalCrashFiles,
  recordJsCrash,
  resetCrashReporterForTests
} from '@/shared/services/crashReporter';

const fsMock = jest.requireMock('expo-file-system') as {
  __clearMockFiles: () => void;
};

describe('crashReporter', () => {
  const originalErrorUtils = (globalThis as { ErrorUtils?: unknown }).ErrorUtils;

  beforeEach(() => {
    fsMock.__clearMockFiles();
    resetCrashReporterForTests();
    jest.restoreAllMocks();
  });

  afterAll(() => {
    (globalThis as { ErrorUtils?: unknown }).ErrorUtils = originalErrorUtils;
  });

  it('persists JS crash reports to disk and lists them newest first', async () => {
    jest.spyOn(Date, 'now').mockReturnValueOnce(1000).mockReturnValueOnce(2000);

    const firstUri = recordJsCrash(new Error('first crash'), {
      source: 'error_boundary',
      componentStack: '\n  at RecordingScreen'
    });
    const secondUri = recordJsCrash('string throw', {
      source: 'global_handler',
      isFatal: false
    });

    expect(firstUri).toContain('js-1000.json');
    expect(secondUri).toContain('js-2000.json');

    const files = listLocalCrashFiles();
    expect(files.map(f => f.name)).toEqual(['js-2000.json', 'js-1000.json']);

    const firstPayload = JSON.parse(await files[1].text()) as {
      source: string;
      message: string;
      componentStack: string;
      isFatal: boolean;
    };
    expect(firstPayload.source).toBe('error_boundary');
    expect(firstPayload.message).toBe('first crash');
    expect(firstPayload.componentStack).toContain('RecordingScreen');
    expect(firstPayload.isFatal).toBe(true);

    const secondPayload = JSON.parse(await files[0].text()) as {
      name: string;
      message: string;
      isFatal: boolean;
    };
    expect(secondPayload.name).toBe('NonErrorThrow');
    expect(secondPayload.message).toBe('string throw');
    expect(secondPayload.isFatal).toBe(false);
  });

  it('prunes crash files beyond the retention cap and clears all files', () => {
    let ts = 10000;
    jest.spyOn(Date, 'now').mockImplementation(() => {
      ts += 1;
      return ts;
    });

    for (let i = 0; i < 25; i++) {
      recordJsCrash(new Error(`crash-${i}`), { source: 'global_handler' });
    }

    const remaining = listLocalCrashFiles();
    expect(remaining).toHaveLength(20);
    expect(remaining[0].name).toBe('js-10025.json');

    clearLocalCrashFiles();
    expect(listLocalCrashFiles()).toEqual([]);
  });

  it('chains the global ErrorUtils handler without dropping the previous handler', () => {
    const previousHandler = jest.fn();
    let installedHandler: ((error: unknown, isFatal?: boolean) => void) | undefined;

    (globalThis as { ErrorUtils?: unknown }).ErrorUtils = {
      getGlobalHandler: () => previousHandler,
      setGlobalHandler: (fn: (error: unknown, isFatal?: boolean) => void) => {
        installedHandler = fn;
      }
    };

    installGlobalJsErrorHandler();
    // Second call is a no-op (idempotent).
    installGlobalJsErrorHandler();

    expect(installedHandler).toBeDefined();
    const boom = new Error('boom');
    installedHandler?.(boom, true);

    expect(previousHandler).toHaveBeenCalledWith(boom, true);
    expect(listLocalCrashFiles()).toHaveLength(1);
  });
});
