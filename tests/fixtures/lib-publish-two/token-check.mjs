// lib-publish self-test (engineering#150): with test_node_auth_token: true
// the test step gets NODE_AUTH_TOKEN (node_auth_token, default GITHUB_TOKEN),
// except on a fork's pull request, where it must be unset (not empty).
// EXPECT_NODE_AUTH_TOKEN=unset (not opted in): it must be unset. Fork status comes from the event payload. The
// value is never printed, only whether it is set.
import { readFileSync } from "node:fs";

let fork = false;
const eventPath = process.env.GITHUB_EVENT_PATH;
if (eventPath) {
  const event = JSON.parse(readFileSync(eventPath, "utf8"));
  const head = event.pull_request?.head?.repo?.full_name;
  fork = event.pull_request != null && head !== process.env.GITHUB_REPOSITORY;
}
const value = process.env.NODE_AUTH_TOKEN;
const state = value === undefined ? "unset" : value === "" ? "empty" : "set";
const want = fork || process.env.EXPECT_NODE_AUTH_TOKEN === "unset" ? "unset" : "set";
if (state !== want) {
  console.error(`NODE_AUTH_TOKEN is ${state} on the test step; expected ${want} (fork pull request: ${fork})`);
  process.exit(1);
}
console.log(`OK NODE_AUTH_TOKEN is ${state} on the test step (fork pull request: ${fork})`);
