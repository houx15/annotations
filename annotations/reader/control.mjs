// Local CLI control for all listeners. Socket files contain no credentials.
// The per-user directory keeps other local users out, even before accept().
import fs from "node:fs";
import http from "node:http";

function directory() {
  const dir = "/tmp/annotations-" + process.getuid();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || stat.mode & 0o077)
    throw Error("Unsafe Reader socket directory");
  return dir;
}
function socketName({ host, port }) {
  return directory() + "/" + port + "-" + host + ".sock";
}

function request(socketPath, path, file) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath,
        path,
        method: "POST",
        agent: false,
        signal: AbortSignal.timeout(1500),
      },
      (res) => {
        let value = "";
        res.setEncoding("utf8");
        res.on("data", (s) => (value += s));
        res.on("error", reject);
        res.on("end", () =>
          res.statusCode === 200
            ? resolve(value)
            : reject(Error("Reader refused " + path)),
        );
      },
    );
    req.on("error", (e) => {
      if (["ENOENT", "ECONNREFUSED"].includes(e.code)) resolve(null);
      else reject(e);
    });
    req.end(file);
  });
}
export const register = (address, file) =>
  request(socketName(address), "/open", file);

export async function closeReaders(host, port) {
  const dir = directory();
  const sockets = fs
    .readdirSync(dir)
    .filter(
      (name) =>
        name.endsWith(".sock") &&
        (!port || name.startsWith(port + "-")) &&
        (!host || name.endsWith("-" + host + ".sock")),
    );
  let count = 0;
  for (const name of sockets)
    if (await request(dir + "/" + name, "/close")) count++;
  return count;
}

export function listenControl(address, open, close, body) {
  const path = socketName(address);
  // Only the process which has already bound this exact TCP endpoint gets here.
  fs.rmSync(path, { force: true });
  const control = http.createServer(async (req, res) => {
    try {
      if (req.method === "POST" && req.url === "/open")
        return res.end(open(await body(req)));
      if (req.method === "POST" && req.url === "/close") {
        close();
        return res.end("closed");
      }
    } catch {
      /* Send no paths or secrets on failure. */
    }
    res.writeHead(400).end();
  });
  return control.listen(path);
}
