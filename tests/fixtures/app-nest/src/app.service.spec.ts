import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import test from "node:test";
import { AppService } from "./app.service.js";

test("shared actions checkout is gone before tests", (t) => {
  const workspace = process.env.GITHUB_WORKSPACE;
  if (!workspace) {
    t.skip("GITHUB_WORKSPACE is not set");
    return;
  }
  assert.equal(existsSync(join(workspace, ".github-workflows-src")), false);
});

test("AppService.ping", () => {
  const service = new AppService();
  assert.equal(service.ping(), "pong");
});

// EXPECT_SERVICES (set by the test:* package scripts) makes the service
// checks strict: a listed service must be reachable through its URL, and an
// unlisted one must have no URL (DATABASE_URL unset; REDIS_URL has always
// been set to "" when off) and nothing listening on its port. Unset, a
// check only runs when its URL is set (plain "test").
const expectServices = process.env.EXPECT_SERVICES;
const expected = expectServices === undefined ? undefined : expectServices.split(",");

function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    socket.setTimeout(2000, () => {
      socket.destroy();
      resolve(false);
    });
    socket.on("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.on("error", () => resolve(false));
  });
}

async function serviceUrl(
  t: { skip: (message: string) => void },
  name: string,
  env: string,
  port: number,
  unsetWhenOff: boolean,
): Promise<string | undefined> {
  const url = process.env[env];
  if (expected === undefined) {
    if (!url) {
      t.skip(`${env} is not set`);
      return undefined;
    }
    return url;
  }
  if (expected.includes(name)) {
    assert.ok(url, `${env} must be set when EXPECT_SERVICES includes ${name}`);
    return url;
  }
  if (unsetWhenOff) {
    assert.equal(url, undefined, `${env} must be unset when ${name} is not expected`);
  } else {
    assert.equal(url ?? "", "", `${env} must be empty when ${name} is not expected`);
  }
  assert.equal(await portOpen(port), false, `nothing may listen on ${port} when ${name} is not expected`);
  return undefined;
}

test("Redis PING", async (t) => {
  const url = await serviceUrl(t, "redis", "REDIS_URL", 6379, false);
  if (!url) {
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

test("Postgres select 1", async (t) => {
  const url = await serviceUrl(t, "postgres", "DATABASE_URL", 5432, true);
  if (!url) {
    return;
  }
  // psql ships on GitHub-hosted Ubuntu runners; a missing client fails here.
  const result = spawnSync("psql", [url, "--no-psqlrc", "-tAc", "select 1"], {
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(result.error, undefined, `psql did not run: ${result.error?.message}`);
  assert.equal(result.status, 0, `psql failed: ${result.stderr}`);
  assert.equal(result.stdout.trim(), "1");
});

// engineering#150: EXPECT_NODE_AUTH_TOKEN (set by the test:* package scripts)
// says what the test step must get: "guarded" means NODE_AUTH_TOKEN is set,
// except on a fork's pull request (read here from the event payload), where
// it must be unset; "empty" means it must be unset (the workflow unsets an
// empty value). Unset, no check. The value is never printed, only its state.
test("NODE_AUTH_TOKEN on the test step", (t) => {
  const want = process.env.EXPECT_NODE_AUTH_TOKEN;
  if (want === undefined) {
    t.skip("EXPECT_NODE_AUTH_TOKEN is not set");
    return;
  }
  assert.ok(want === "guarded" || want === "empty", `EXPECT_NODE_AUTH_TOKEN is ${want}, expected guarded or empty`);
  let fork = false;
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (eventPath) {
    const event = JSON.parse(readFileSync(eventPath, "utf8"));
    const head = event.pull_request?.head?.repo?.full_name;
    fork = event.pull_request != null && head !== process.env.GITHUB_REPOSITORY;
  }
  const expected = want === "guarded" && !fork ? "set" : "unset";
  const value = process.env.NODE_AUTH_TOKEN;
  const state = value === undefined ? "unset" : value === "" ? "empty" : "set";
  assert.equal(state, expected, `NODE_AUTH_TOKEN must be ${expected} (fork pull request: ${fork})`);
});
