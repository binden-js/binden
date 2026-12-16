# @binden/logger

A structured logging facade for application-supplied backends. Use it on its
own or pass an instance to `new Binden({ logger })`.

The `write` API shown below is available from this branch. For now, build
the workspaces with `npm ci` and `npm run build` at the repository root.

## Usage

```ts check
import { Logger } from "@binden/logger";

const log = new Logger({
  level: "info",
  write(level, message, fields) {
    console.log(level, message, fields);
  },
});

log.child({ service: "api" }).info("Server started", { port: 8080 });
```

The six methods are `fatal`, `error`, `warn`, `info`, `debug`, and `trace`.
Each takes a message and optional fields. With a writer, `child(fields)`
binds fields to a new logger. For duplicate keys, fields from the individual
call take precedence over child fields, which take precedence over parent fields.

The default import and instances created without `write` are silent.
Calling `child()` on them returns the same instance.

When `level` is omitted, `Logger.getLevel()` reads `BINDEN_LOG_LEVEL`. An unset or
unrecognized value defaults to `silent`. Pass `Logger.getLevel("OTHER_ENV_NAME")`
to use a different variable. Log methods call `write` synchronously and
return `void`. Your adapter handles backend exceptions and any promise
rejections from asynchronous writes.

## Backend adapters

Install the backend in the application and configure its levels, formatting,
transports, and serialization there. Pass its calls through `write` to match
the argument order and log levels.

### Pino

```ts check
import pino from "pino";
import { Logger } from "@binden/logger";

const backend = pino();
export const logger = new Logger({
  level: "trace",
  write(level, message, fields) {
    backend[level](fields, message);
  },
});
```

Pino receives the fields first and filters them using its own configured
level. [Pino logging methods](https://github.com/pinojs/pino/blob/main/docs/api.md#logging-method-parameters)

### Winston

```ts check
import { createLogger, transports } from "winston";
import { Logger } from "@binden/logger";

const backend = createLogger({
  level: "debug",
  transports: [new transports.Console()],
});

export const logger = new Logger({
  level: "trace",
  write(level, message, fields) {
    const winstonLevel =
      level === "fatal" ? "error" : level === "trace" ? "silly" : level;
    backend.log({ ...fields, level: winstonLevel, message });
  },
});
```

This adapter maps all six levels to Winston's default levels. Configure
Winston's threshold to include `silly` entries when you want trace output.
[Winston levels](https://github.com/winstonjs/winston#logging-levels)

## Migrating from the Pino-based facade

Move the old `logger`, `destination`, `serializers`, and other Pino-specific
options to the Pino instance. Pass that instance through the adapter above.
Setting `BINDEN_LOG_LEVEL` selects the facade's level when you supply a writer.
Pass the configured facade to Binden explicitly to enable request logs.
