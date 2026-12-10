import { beforeEach, afterEach } from "vitest";
import { newDb } from "pg-mem";
import type { Pool } from "pg";
import { runMigrations } from "../src/db/migrations.js";
import { resetDb } from "../src/db/index.js";
import { resetLoginRateLimit } from "../src/api/auth.js";
import supertest from "supertest";
import type { Server } from "node:http";

// supertest starts each app with a wildcard listen(0) and then requests
// 127.0.0.1:<port>. On macOS a wildcard bind succeeds on a port another local
// process already holds on 127.0.0.1 (editors, other dev servers), and the request
// then goes to THAT process: a random 404 from a route that exists. Listening on
// 127.0.0.1 itself makes the OS pick a port nobody holds there.
// Binding to an address is asynchronous, so the URL is fixed up in end(), once the
// server is listening.
type TestProto = {
  serverAddress(app: Server, path: string): string;
  end(fn?: unknown): unknown;
  _server?: Server;
  url: string;
};
const testProto = (supertest as unknown as { Test: { prototype: TestProto } }).Test.prototype;
const PENDING_PORT = ":0/";
testProto.serverAddress = function (this: TestProto, app: Server, path: string): string {
  const addr = app.address() as { port: number } | null;
  if (addr) return `http://127.0.0.1:${addr.port}${path}`;
  this._server = app.listen(0, "127.0.0.1");
  return `http://127.0.0.1${PENDING_PORT}${path.replace(/^\//, "")}`;
};
const originalEnd = testProto.end;
testProto.end = function (this: TestProto, fn?: unknown) {
  const server = this._server;
  if (!server || server.listening) return originalEnd.call(this, fn);
  server.once("listening", () => {
    this.url = this.url.replace(PENDING_PORT, `:${(server.address() as { port: number }).port}/`);
    originalEnd.call(this, fn);
  });
  server.once("error", (err) => (fn as ((e: unknown) => void) | undefined)?.(err));
  return this;
};

beforeEach(async () => {
  // Fresh in-memory Postgres (pg-mem) for each test
  const mem = newDb();
  const { Pool: MemPool } = mem.adapters.createPg();
  const pool = new MemPool() as unknown as Pool;
  await runMigrations(pool);
  resetDb(pool);
  // Login rate-limit state is module-level; clear it so api tests don't leak counts
  resetLoginRateLimit();
});

afterEach(() => {
  resetDb();
});
