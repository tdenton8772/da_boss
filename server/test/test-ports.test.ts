import { describe, it, expect } from "vitest";
import express from "express";
import request from "supertest";

// test/setup.ts makes supertest listen on 127.0.0.1 rather than on every address: on
// macOS a wildcard listen(0) can be handed a port another local process holds on
// 127.0.0.1, and supertest's request to 127.0.0.1:<port> then reaches that process
// (a random 404 from a route that exists).
describe("test servers", () => {
  it("supertest's app listens on 127.0.0.1, not a wildcard address", async () => {
    const app = express();
    app.get("/where", (req, res) => { res.json({ local: req.socket.localAddress, bound: (req.socket.server?.address() as { address: string } | null)?.address }); });
    const res = await request(app).get("/where").expect(200);
    expect(res.body.bound).toBe("127.0.0.1");
    expect(res.body.local).toBe("127.0.0.1");
  });
});
