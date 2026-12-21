import dotenv from 'dotenv';

dotenv.config();

export const LOG_LEVELS = ['error', 'warn', 'info', 'debug'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

const LEVEL_RANK: Record<LogLevel, number> = {
  error: 0,
  warn: 1,
  info: 2,
  debug: 3
};

export const DEFAULT_LOG_LEVEL: LogLevel = 'info';

export type LogSink = (level: LogLevel, line: string, args: unknown[]) => void;

export type Logger = {
  readonly level: LogLevel;
  isLevelEnabled(level: LogLevel): boolean;
  error(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  debug(message: string, ...args: unknown[]): void;
};

/**
 * Parse a LOG_LEVEL value (case-insensitive, surrounding whitespace ignored).
 * Returns null for unknown values so callers can decide how to fall back.
 */
export function parseLogLevel(value: string | undefined | null): LogLevel | null {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return null;
  return (LOG_LEVELS as readonly string[]).includes(normalized)
    ? (normalized as LogLevel)
    : null;
}

/**
 * Render an error as its message/stack only. Avoids dumping whole error
 * objects, which for HTTP client errors can carry request headers (tokens).
 */
export function describeError(err: unknown): string {
  if (err instanceof Error) return err.stack ?? `${err.name}: ${err.message}`;
  return String(err);
}

const consoleSink: LogSink = (level, line, args) => {
  const write =
    level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
  write(line, ...args);
};

export function createLogger(
  level: LogLevel = DEFAULT_LOG_LEVEL,
  sink: LogSink = consoleSink
): Logger {
  const threshold = LEVEL_RANK[level];
  const isLevelEnabled = (l: LogLevel) => LEVEL_RANK[l] <= threshold;
  const emit = (l: LogLevel, message: string, args: unknown[]) => {
    if (!isLevelEnabled(l)) return;
    sink(l, `${new Date().toISOString()} [${l.toUpperCase()}] ${message}`, args);
  };
  return {
    level,
    isLevelEnabled,
    error: (message, ...args) => emit('error', message, args),
    warn: (message, ...args) => emit('warn', message, args),
    info: (message, ...args) => emit('info', message, args),
    debug: (message, ...args) => emit('debug', message, args)
  };
}

const rawLevel = process.env.LOG_LEVEL;
const parsedLevel = parseLogLevel(rawLevel);

export const logger = createLogger(parsedLevel ?? DEFAULT_LOG_LEVEL);

if (rawLevel?.trim() && !parsedLevel) {
  logger.warn(
    `Invalid LOG_LEVEL "${rawLevel}"; expected one of ${LOG_LEVELS.join(', ')}. Using "${DEFAULT_LOG_LEVEL}".`
  );
}
