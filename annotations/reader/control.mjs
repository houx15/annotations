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

const oldReader =
  "This Reader is from an older version. Close it and open again. / 阅读器版本较旧，请关闭后重新打开。";
function request(socketPath, path, file) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath,
        path,
        method: "POST",
        agent: false,
        signal: AbortSignal.timeout(
          path === "/task" ? 15000 : path === "/follow" ? 5000 : 1500,
        ),
      },
      (res) => {
        let value = "";
        res.setEncoding("utf8");
        res.on("data", (s) => (value += s));
        res.on("error", reject);
        res.on("end", () => {
          if (res.statusCode !== 200)
            return reject(
              Error(
                value ||
                  ([
                    "/task",
                    "/open-tasks",
                    "/open-comments",
                    "/follow",
                  ].includes(path)
                    ? oldReader
                    : "Reader refused " + path),
              ),
            );
          resolve(value);
        });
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
  request(
    socketName(address),
    commentsOnly ? "/open-comments" : "/open-tasks",
    file,
  );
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

// Probe capabilities without resetting idle time. Older Readers count
// heartbeat-driven page refreshes as activity and cannot safely be followed.
export function followReader(address) {
  const socket = socketName(address);
  const inode = () => fs.statSync(socket, { throwIfNoEntry: false })?.ino;
  const initial = inode();
  return async () => {
    for (let attempt = 0; ; attempt++) {
      if (initial === undefined || inode() !== initial) return false;
      try {
        const response = await request(socket, "/follow");
        if (response === null || inode() !== initial) return false;
        if (!response) throw Error(oldReader);
        return JSON.parse(response);
      } catch (error) {
        if (attempt >= 2 || !["ABORT_ERR", "ECONNRESET"].includes(error.code))
          throw error;
      }
    }
  };
}

// Match live jobs, never trust a listener address supplied by a sidecar.
export async function readyTasks(address, file, ids) {
  const dir = directory();
  const sockets = address
    ? [socketName(address)]
    : fs
        .readdirSync(dir)
        .filter((name) => name.endsWith(".sock"))
        .map((name) => dir + "/" + name);
  const matches = (
    await Promise.all(
      sockets.map(async (path) => {
        try {
          const result = await request(
            path,
            "/ready",
            JSON.stringify({ file, ids }),
          );
          if (result) return JSON.parse(result);
        } catch (error) {
          if (address) throw error;
        }
      }),
    )
  ).filter(Boolean);
  if (matches.length !== 1)
    throw Error(
      matches.length
        ? "Multiple Readers have ready tasks. Specify --host and --port."
        : "No active Reader for this task. Check --host and --port.",
    );
  return matches[0];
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
  { commentsOnly = false, task, poll } = {},
) {
  const path = socketName(address);
  // Only the process which has already bound this exact TCP endpoint gets here.
  fs.rmSync(path, { force: true });
  const control = http.createServer(async (req, res) => {
    try {
      if (
        req.method === "POST" &&
        ["/open", "/open-tasks", "/open-comments"].includes(req.url)
      ) {
        if ((req.url === "/open-comments") !== commentsOnly)
          return res
            .writeHead(409)
            .end(
              "Reader mode differs. Use another port or close this listener first.",
            );
        return res.end(open(await body(req)));
      }
      if (req.method === "POST" && req.url === "/follow")
        return res.end(JSON.stringify({ commentsOnly }));
      if (req.method === "POST" && req.url === "/ready" && poll) {
        const { file, ids } = JSON.parse(await body(req));
        const ready = await poll(file, ids);
        const { host, port } = address;
        return res.end(
          ready
            ? JSON.stringify(ready.map((task) => ({ ...task, host, port })))
            : "",
        );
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
