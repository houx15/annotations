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
        signal: AbortSignal.timeout(path === "/task" ? 15000 : 1500),
      },
      (res) => {
        let value = "";
        res.setEncoding("utf8");
        res.on("data", (s) => (value += s));
        res.on("error", reject);
        res.on("end", () =>
          res.statusCode === 200
            ? resolve(value)
            : reject(Error(value || "Reader refused " + path)),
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
export const register = (address, file, commentsOnly = false) =>
  request(socketName(address), commentsOnly ? "/open-comments" : "/open", file);
export async function taskRequest(address, payload) {
  const result = await request(
    socketName(address),
    "/task",
    JSON.stringify(payload),
  );
  if (!result)
    throw Error(
      "No active Reader here. Use the same --host and --port as open.",
    );
  return JSON.parse(result);
}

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

export function listenControl(
  address,
  open,
  close,
  body,
  { commentsOnly = false, task } = {},
) {
  const path = socketName(address);
  // Only the process which has already bound this exact TCP endpoint gets here.
  fs.rmSync(path, { force: true });
  const control = http.createServer(async (req, res) => {
    try {
      if (
        req.method === "POST" &&
        ["/open", "/open-comments"].includes(req.url)
      ) {
        if ((req.url === "/open-comments") !== commentsOnly)
          return res
            .writeHead(409)
            .end(
              "Reader mode differs. Use another port or close this listener first.",
            );
        return res.end(open(await body(req)));
      }
      if (req.method === "POST" && req.url === "/task" && task) {
        try {
          return res.end(
            JSON.stringify(await task(JSON.parse(await body(req)))),
          );
        } catch (error) {
          return res.writeHead(400).end(error.message);
        }
      }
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
