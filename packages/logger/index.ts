const priorities = {
  silent: 0,
  fatal: 1,
  error: 2,
  warn: 3,
  info: 4,
  debug: 5,
  trace: 6,
};

export type LogLevel = Exclude<keyof typeof priorities, "silent">;
export type LogFields = Record<string, unknown>;
export type LogWriter = (
  level: LogLevel,
  message: string,
  fields: LogFields,
) => void;

export interface LoggerOptions {
  level?: LogLevel | "silent";
  write?: LogWriter;
  fields?: LogFields;
}

export class Logger {
  readonly #writer: LogWriter | undefined;
  readonly #level: LogLevel | "silent";
  readonly #fields: LogFields;

  public constructor({
    level = Logger.getLevel(),
    write,
    fields = {},
  }: LoggerOptions = {}) {
    this.#writer = write;
    this.#level = level;
    this.#fields = fields;
  }

  public child(fields?: LogFields): Logger {
    return this.#writer
      ? new Logger({
          level: this.#level,
          write: this.#writer,
          fields: { ...this.#fields, ...fields },
        })
      : this;
  }

  public fatal(message: string, fields?: LogFields): void {
    this.#write("fatal", message, fields);
  }

  public error(message: string, fields?: LogFields): void {
    this.#write("error", message, fields);
  }

  public warn(message: string, fields?: LogFields): void {
    this.#write("warn", message, fields);
  }

  public info(message: string, fields?: LogFields): void {
    this.#write("info", message, fields);
  }

  public debug(message: string, fields?: LogFields): void {
    this.#write("debug", message, fields);
  }

  public trace(message: string, fields?: LogFields): void {
    this.#write("trace", message, fields);
  }

  #write(level: LogLevel, message: string, fields?: LogFields): void {
    if (priorities[level] <= priorities[this.#level]) {
      this.#writer?.(level, message, { ...this.#fields, ...fields });
    }
  }

  public static get ENV_VARIABLE_NAME(): string {
    return "BINDEN_LOG_LEVEL";
  }

  public static getLevel(
    env_name = this.ENV_VARIABLE_NAME,
  ): LogLevel | "silent" {
    const level = process.env[env_name]?.trim().toLowerCase();
    return typeof level === "string" && Object.hasOwn(priorities, level)
      ? (level as LogLevel | "silent")
      : "silent";
  }
}

export default new Logger();
