import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createLogger,
  describeError,
  parseLogLevel,
  type LogLevel
} from '../src/logger.js';

function capture(level: LogLevel) {
  const calls: Array<{ level: LogLevel; line: string; args: unknown[] }> = [];
  const logger = createLogger(level, (l, line, args) => {
    calls.push({ level: l, line, args });
  });
  const logAll = () => {
    logger.error('e');
    logger.warn('w');
    logger.info('i');
    logger.debug('d');
  };
  return { logger, calls, logAll };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  vi.restoreAllMocks();
});

describe('parseLogLevel', () => {
  it('accepts known levels case-insensitively', () => {
    expect(parseLogLevel('DEBUG')).toBe('debug');
    expect(parseLogLevel(' Warn ')).toBe('warn');
    expect(parseLogLevel('info')).toBe('info');
    expect(parseLogLevel('ERROR')).toBe('error');
  });

  it('returns null for empty or unknown values', () => {
    expect(parseLogLevel(undefined)).toBeNull();
    expect(parseLogLevel('')).toBeNull();
    expect(parseLogLevel('   ')).toBeNull();
    expect(parseLogLevel('verbose')).toBeNull();
  });
});

describe('createLogger level filtering', () => {
  it.each([
    ['error', ['error']],
    ['warn', ['error', 'warn']],
    ['info', ['error', 'warn', 'info']],
    ['debug', ['error', 'warn', 'info', 'debug']]
  ] as Array<[LogLevel, LogLevel[]]>)(
    'at %s emits only %j',
    (level, expected) => {
      const { calls, logAll } = capture(level);
      logAll();
      expect(calls.map((c) => c.level)).toEqual(expected);
    }
  );

  it('defaults to info', () => {
    const logger = createLogger();
    expect(logger.level).toBe('info');
    expect(logger.isLevelEnabled('debug')).toBe(false);
    expect(logger.isLevelEnabled('info')).toBe(true);
  });

  it('formats the line with timestamp and level and forwards extra args', () => {
    const { logger, calls } = capture('debug');
    const err = new Error('boom');
    logger.debug('hello', err);
    expect(calls[0].line).toMatch(
      /^\d{4}-\d{2}-\d{2}T\S+Z \[DEBUG\] hello$/
    );
    expect(calls[0].args).toEqual([err]);
  });
});

describe('describeError', () => {
  it('renders only the stack/message of an error, not attached properties', () => {
    const err = Object.assign(new Error('nope'), {
      options: { headers: { authorization: 'Bearer secret-token' } }
    });
    const out = describeError(err);
    expect(out).toContain('nope');
    expect(out).not.toContain('secret-token');
  });

  it('stringifies non-error values', () => {
    expect(describeError('plain')).toBe('plain');
  });
});

describe('logger from LOG_LEVEL env', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('reads LOG_LEVEL case-insensitively', async () => {
    vi.stubEnv('LOG_LEVEL', 'DeBuG');
    const { logger } = await import('../src/logger.js');
    expect(logger.level).toBe('debug');
  });

  it('falls back to info and warns on an invalid LOG_LEVEL', async () => {
    vi.stubEnv('LOG_LEVEL', 'loud');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { logger } = await import('../src/logger.js');
    expect(logger.level).toBe('info');
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Invalid LOG_LEVEL "loud"')
    );
  });

  it('uses info when LOG_LEVEL is unset', async () => {
    vi.stubEnv('LOG_LEVEL', '');
    const { logger } = await import('../src/logger.js');
    expect(logger.level).toBe('info');
  });
});
