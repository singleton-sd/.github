// lib-publish self-test (#42): fails unless REDIS_URL points at a Redis
// that answers PING. Node built-ins only, so the fixture needs no install.
import net from "node:net";

const url = process.env.REDIS_URL;
if (!url) {
  console.error("REDIS_URL is not set");
  process.exit(1);
}
const { hostname, port } = new URL(url);
const socket = net.connect({ host: hostname, port: Number(port || 6379) });
const timer = setTimeout(() => {
  console.error(`no PONG from ${hostname}:${port} within 5 seconds`);
  process.exit(1);
}, 5000);
let reply = "";
socket.on("connect", () => socket.write("PING\r\n"));
socket.on("data", (chunk) => {
  reply += chunk.toString();
  if (reply.includes("\r\n")) {
    clearTimeout(timer);
    socket.end();
    if (reply.startsWith("+PONG")) {
      console.log(`OK Redis at ${hostname}:${port} answered PONG`);
    } else {
      console.error(`unexpected reply: ${JSON.stringify(reply.trim())}`);
      process.exitCode = 1;
    }
  }
});
socket.on("error", (err) => {
  clearTimeout(timer);
  console.error(`cannot reach Redis at ${hostname}:${port}: ${err.message}`);
  process.exit(1);
});
