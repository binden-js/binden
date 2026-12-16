import { createServer } from "node:http";
import { hello, object } from "./scenarios.mjs";

export async function frameworkServer(name, s) {
  const post = s.method === "POST";
  const depth = s.depth ?? 0;
  const routes = Array.from({ length: s.count ?? 1 }, (_, i) =>
    s.count ? ["/route/" + i, "route " + i] : ["/", hello],
  );
  switch (name) {
    case "node":
      return createServer(async (req, res) => {
        if (req.url !== "/") {
          res.writeHead(404).end();
          return;
        }
        if (!s.json) {
          res.setHeader("content-type", "text/plain").end(hello);
          return;
        }
        let data = object;
        if (post) {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          data = JSON.parse(Buffer.concat(chunks).toString());
        }
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(data));
      });
    case "fastify": {
      const app = (await import("fastify")).default({ logger: false });
      app.setNotFoundHandler((req, reply) => reply.code(404).send(""));
      for (let i = 0; i < depth; i++)
        app.addHook("preHandler", (req, reply, done) => {
          req.steps = (req.steps ?? 0) + 1;
          done();
        });
      if (post) app.post("/", (req, reply) => reply.send(req.body));
      else
        for (const [path, value] of routes)
          app.get(path, (req, reply) =>
            reply.send(s.json ? object : depth ? String(req.steps) : value),
          );
      await app.ready();
      return app.server;
    }
    case "express": {
      const express = (await import("express")).default;
      const app = express();
      app.disable("x-powered-by");
      app.disable("etag");
      for (let i = 0; i < depth; i++)
        app.use((req, res, next) => {
          req.steps = (req.steps ?? 0) + 1;
          next();
        });
      if (post) app.post("/", express.json(), (req, res) => res.json(req.body));
      else
        for (const [path, value] of routes)
          app.get(path, (req, res) =>
            s.json
              ? res.json(object)
              : res.type("text/plain").send(depth ? String(req.steps) : value),
          );
      app.use((req, res) => res.status(404).end());
      return createServer(app);
    }
    case "koa": {
      const Koa = (await import("koa")).default;
      const Router = (await import("@koa/router")).default;
      const app = new Koa(),
        router = new Router();
      for (let i = 0; i < depth; i++)
        app.use((ctx, next) => {
          ctx.state.steps = (ctx.state.steps ?? 0) + 1;
          return next();
        });
      if (post)
        router.post(
          "/",
          (await import("@koa/bodyparser")).bodyParser(),
          (ctx) => {
            ctx.body = ctx.request.body;
          },
        );
      else
        for (const [path, value] of routes)
          router.get(path, (ctx) => {
            ctx.body = s.json
              ? object
              : depth
                ? String(ctx.state.steps)
                : value;
          });
      app.use(router.routes()).use((ctx) => {
        ctx.status = 404;
        ctx.body = "";
      });
      return createServer(app.callback());
    }
    case "hono": {
      const { Hono } = await import("hono");
      const { createAdaptorServer } = await import("@hono/node-server");
      const app = new Hono();
      app.notFound((c) => c.body("", 404));
      for (let i = 0; i < depth; i++)
        app.use("*", async (c, next) => {
          c.set("steps", (c.get("steps") ?? 0) + 1);
          await next();
        });
      if (post) app.post("/", async (c) => c.json(await c.req.json()));
      else
        for (const [path, value] of routes)
          app.get(path, (c) =>
            s.json
              ? c.json(object)
              : c.text(depth ? String(c.get("steps")) : value),
          );
      return createAdaptorServer({ fetch: app.fetch });
    }
    case "hapi": {
      const Hapi = (await import("@hapi/hapi")).default;
      const app = Hapi.server({ autoListen: false, debug: false });
      if (s.status === 404)
        app.ext("onPreResponse", (req, h) =>
          req.response.isBoom && req.response.output.statusCode === 404
            ? h.response("").code(404)
            : h.continue,
        );
      for (let i = 0; i < depth; i++)
        app.ext("onPreHandler", (req, h) => {
          req.app.steps = (req.app.steps ?? 0) + 1;
          return h.continue;
        });
      if (post)
        app.route({ method: "POST", path: "/", handler: (req) => req.payload });
      else
        for (const [path, value] of routes)
          app.route({
            method: "GET",
            path,
            handler: (req, h) =>
              s.json
                ? object
                : h
                    .response(depth ? String(req.app.steps) : value)
                    .type("text/plain"),
          });
      await app.start();
      return app.listener;
    }
    default:
      throw new Error("Unknown framework " + name);
  }
}
