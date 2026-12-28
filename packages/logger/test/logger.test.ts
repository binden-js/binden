import { deepEqual, equal } from "node:assert/strict";
import { test } from "node:test";
import defaultLogger, {
  type LogFields,
  type LogLevel,
  Logger,
} from "../index.js";

test("writes the level, message and merged fields with the current bindings", () => {
  const entries: { level: LogLevel; message: string; fields: LogFields }[] = [];
  const levels: LogLevel[] = [
    "fatal",
    "error",
    "warn",
    "info",
    "debug",
    "trace",
  ];
  const logger = new Logger({
    level: "trace",
    write(level, message, fields): void {
      entries.push({ level, message, fields });
    },
  });
  const child = logger
    .child({ service: "test", trace_id: "trace", source: "application" })
    .child({ source: "request", middleware: "example" });

  for (const level of levels) {
    child[level]("message", { source: "entry" });
  }
  deepEqual(
    entries.map(({ level }) => level),
    levels,
  );
  for (const { message, fields } of entries) {
    equal(message, "message");
    deepEqual(fields, {
      service: "test",
      trace_id: "trace",
      middleware: "example",
      source: "entry",
    });
  }

  child.child().info("child");
  logger.info("parent");
  equal(entries.at(-2)?.fields.source, "request");
  deepEqual(entries.at(-1)?.fields, {});
});

test("reads the configured level and keeps loggers without a writer silent", (t) => {
  equal(Logger.ENV_VARIABLE_NAME, "BINDEN_LOG_LEVEL");
  const previous = process.env.BINDEN_LOG_LEVEL;
  t.after(() => {
    if (previous === undefined) {
      delete process.env.BINDEN_LOG_LEVEL;
    } else {
      process.env.BINDEN_LOG_LEVEL = previous;
    }
  });
  process.env.BINDEN_LOG_LEVEL = " WaRn ";
  equal(Logger.getLevel(), "warn");
  const entries: LogLevel[] = [];
  const logger = new Logger({
    write(level): void {
      entries.push(level);
    },
  });
  logger.info("filtered");
  logger.child().warn("writes");
  logger.fatal("writes");
  deepEqual(entries, ["warn", "fatal"]);

  process.env.BINDEN_LOG_LEVEL = "constructor";
  equal(Logger.getLevel(), "silent");
  equal(defaultLogger.child(), defaultLogger);
  // eslint-disable-next-line @typescript-eslint/no-confusing-void-expression -- Check the runtime return value.
  equal(defaultLogger.info("silent"), undefined);
});
