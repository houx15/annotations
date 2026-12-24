import { once } from "node:events";
import { createServer } from "node:net";

// PID arithmetic can select a port already in use by a browser connection.
// Have the kernel choose a free loopback port just before the CLI binds it.
export async function readerPort() {
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const { port } = socket.address();
  await new Promise((resolve) => socket.close(resolve));
  return port;
}
