import {
  clearPersistedLogs,
  installPersistentLogger,
  readPersistedLogs,
  resetPersistentLoggerForTests
} from '@/shared/services/persistentLogger';
import { simpleLogger } from '@/shared/services/SimpleLogger';

const fsMock = jest.requireMock('expo-file-system') as {
  __clearMockFiles: () => void;
};

describe('persistentLogger', () => {
  beforeEach(() => {
    fsMock.__clearMockFiles();
    resetPersistentLoggerForTests();
    simpleLogger.clearLogs();
  });

  afterEach(() => {
    resetPersistentLoggerForTests();
  });

  it('persists simpleLogger entries to js-log.jsonl and reads them back', async () => {
    installPersistentLogger();
    // Second call is idempotent.
    installPersistentLogger();

    simpleLogger.log('started recording');
    simpleLogger.warn('weak gps');
    simpleLogger.error('provider failed');

    const { current, previous } = await readPersistedLogs();
    expect(previous).toBeNull();
    expect(current).not.toBeNull();

    const lines = (current ?? '')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as { level: string; text: string });
    expect(lines).toHaveLength(3);
    expect(lines.map(l => l.level)).toEqual(['INFO', 'WARN', 'ERROR']);
    expect(lines[0].text).toContain('started recording');
  });

  it('rotates js-log.jsonl to js-log.prev.jsonl once size exceeds 256 KB', async () => {
    installPersistentLogger();

    const chunk = 'x'.repeat(20_000);
    for (let i = 0; i < 15; i++) {
      simpleLogger.log(`entry-${i}`, chunk);
    }

    const { current, previous } = await readPersistedLogs();
    expect(previous).not.toBeNull();
    expect(current).not.toBeNull();
    expect(previous).toContain('entry-0');
    expect(current).toContain('entry-14');

    clearPersistedLogs();
    const afterClear = await readPersistedLogs();
    expect(afterClear.current).toBeNull();
    expect(afterClear.previous).toBeNull();
  });

  it('never throws from simpleLogger when the sink throws', () => {
    simpleLogger.setSink(() => {
      throw new Error('disk full');
    });

    expect(() => simpleLogger.log('should not crash')).not.toThrow();
    expect(simpleLogger.logs).toHaveLength(1);
  });
});
