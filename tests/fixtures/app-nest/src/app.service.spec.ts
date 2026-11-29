import assert from "node:assert/strict";
import net from "node:net";
import test from "node:test";
import { AppService } from "./app.service.js";

test("AppService.ping", () => {
  const service = new AppService();
  assert.equal(service.ping(), "pong");
});

test("Redis PING when REDIS_URL is set", async (t) => {
  const url = process.env.REDIS_URL;
  if (!url) {
    t.skip("REDIS_URL is not set");
    return;
  }
  const parsed = new URL(url);
  const host = parsed.hostname;
  const port = Number(parsed.port || "6379");
  const reply = await new Promise<string>((resolve, reject) => {
    const socket = net.connect({ host, port });
    let data = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      socket.write("PING\r\n");
    });
    socket.on("data", (chunk) => {
      data += chunk;
      socket.end();
    });
    socket.on("end", () => resolve(data));
    socket.on("error", reject);
    socket.setTimeout(5000, () => {
      socket.destroy(new Error("Redis PING timed out"));
    });
  });
  assert.match(reply, /^\+PONG/m);
});
