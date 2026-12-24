// The browser only sends the fragment to this script. Strip it immediately,
// including when a phone reuses the same tab for a new link.
(() => {
  const storage = "annotations.reader.key";
  const mapStorage = "annotations.reader.keys";
  const nonce = document.currentScript.nonce;
  const message = document.querySelector("#ended");
  message.remove();
  let attempt = 0;

  function readMap() {
    try {
      const parsed = JSON.parse(sessionStorage.getItem(mapStorage) || "{}");
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed
        : {};
    } catch {
      return {};
    }
  }

  function writeMap(map) {
    if (Object.keys(map).length)
      sessionStorage.setItem(mapStorage, JSON.stringify(map));
    else sessionStorage.removeItem(mapStorage);
  }

  function candidates(file) {
    const map = readMap();
    if (!file) {
      const last = sessionStorage.getItem(storage);
      return last ? [last] : [];
    }
    const list = [];
    if (typeof map[file] === "string") list.push(map[file]);
    const dirs = Object.keys(map)
      .filter((dir) => file.startsWith(dir.endsWith("/") ? dir : dir + "/"))
      .sort((a, b) => b.length - a.length);
    for (const dir of dirs)
      if (typeof map[dir] === "string" && !list.includes(map[dir]))
        list.push(map[dir]);
    if (!list.length && !Object.keys(map).length) {
      const legacy = sessionStorage.getItem(storage);
      if (legacy) list.push(legacy);
    }
    return list;
  }

  function saveKey(file, key) {
    sessionStorage.setItem(storage, key);
    if (file) {
      const map = readMap();
      map[file] = key;
      writeMap(map);
    }
  }

  function retireKey(key) {
    if (!key || sessionStorage.getItem(storage) === key)
      sessionStorage.removeItem(storage);
    if (key) {
      const map = readMap();
      for (const [k, v] of Object.entries(map)) if (v === key) delete map[k];
      writeMap(map);
    }
  }

  function ended(invalid, failedKey) {
    retireKey(failedKey);
    message.querySelector("h1").textContent = invalid
      ? "Invalid link"
      : "Session ended";
    message.querySelector("[lang=zh]").textContent =
      (invalid ? "链接无效。" : "阅读已结束。") +
      "请让智能体重新打开报告，发送新的私密链接。";
    document.body.replaceChildren(message);
    message.hidden = false;
    document.body.hidden = false;
    document.title = "Annotations";
  }

  function request(key, path, options = {}) {
    const url = new URL(path, location.origin);
    if (url.origin !== location.origin) throw Error("Invalid Reader address");
    return fetch(url, {
      ...options,
      headers: { ...options.headers, "X-Annotations-Key": key },
      credentials: "omit",
      // Keep the browser-generated Origin on writes even with no Referer.
      mode: "cors",
      redirect: "error",
      referrerPolicy: "no-referrer",
    });
  }

  async function start(retry) {
    const candidate = new URLSearchParams(location.hash.slice(1)).get("k");
    if (candidate === null && retry) return;
    if (candidate !== null)
      history.replaceState(null, "", location.pathname + location.search);
    const current = ++attempt;
    const file = new URLSearchParams(location.search).get("file");
    const keys = candidate !== null ? [candidate] : candidates(file);
    if (!keys.length) return ended(candidate !== null);

    let activeKey = null,
      bundle = null;
    for (const key of keys) {
      try {
        const response = await request(key, "/client" + location.search);
        if (current !== attempt) return;
        if (response.ok) {
          bundle = await response.json();
          if (current !== attempt) return;
          activeKey = key;
          break;
        }
        if (response.status === 403) retireKey(key);
      } catch {
        /* Try next stored key or fail below. */
      }
    }
    if (!activeKey || !bundle) return ended(candidate !== null, candidate);

    saveKey(file, activeKey);
    if (retry) return location.reload();

    // Only an opening failure gets the full-page message. A loaded
    // document stays readable after an explicit shutdown or revocation.
    let revoked = false;
    addEventListener("pageshow", (e) => {
      if (e.persisted && !revoked) sessionStorage.setItem(storage, activeKey);
    });
    window.readerEnded = () => {
      if (current !== attempt || revoked) return;
      revoked = true;
      retireKey(activeKey);
      window.dispatchEvent(new Event("reader-ended"));
    };
    window.readerFetch = async (path, options) => {
      if (revoked) throw Error("Session ended");
      const res = await request(activeKey, path, options);
      if (res.status === 403 && res.headers.has("X-Annotations-Expired")) {
        if (current === attempt) window.readerEnded();
        throw Error("Session ended");
      }
      return res;
    };
    const style = document.createElement("style");
    style.textContent = bundle.styles;
    document.head.append(style);
    document.body.hidden = false;
    for (const source of bundle.scripts) {
      const script = document.createElement("script");
      script.nonce = nonce;
      script.textContent = source;
      document.head.append(script);
    }
  }
  addEventListener("hashchange", () => start(true));
  start(false);
})();
