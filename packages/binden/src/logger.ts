export interface Logger {
  fatal(message: string, extra?: Record<string, unknown>): void;
  error(message: string, extra?: Record<string, unknown>): void;
  warn(message: string, extra?: Record<string, unknown>): void;
  info(message: string, extra?: Record<string, unknown>): void;
  debug(message: string, extra?: Record<string, unknown>): void;
  trace(message: string, extra?: Record<string, unknown>): void;
  child(params?: Record<string, unknown>): Logger;
}

const noop = (): void => {
  // Logging is optional.
};

export const dummyLogger: Logger = Object.freeze({
  fatal: noop,
  error: noop,
  warn: noop,
  info: noop,
  debug: noop,
  trace: noop,
  child: () => dummyLogger,
});
