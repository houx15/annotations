// The browser only sends the fragment to this script. Strip it immediately,
// including when a phone reuses the same tab for a new link.
(() => {
  const storage = "annotations.reader.key";
  const nonce = document.currentScript.nonce;
  const message = document.querySelector("#ended");
  message.remove();
  let attempt = 0;

  function ended(invalid) {
    sessionStorage.removeItem(storage);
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
    try {
      const key = candidate ?? sessionStorage.getItem(storage);
      if (!key) return ended(candidate !== null);
      const response = await request(key, "/client");
      if (!response.ok) throw Error("Unable to open Reader");
      const { styles, scripts } = await response.json();
      if (current !== attempt) return;
      sessionStorage.setItem(storage, key);
      if (retry) return location.reload();
      // Only an opening failure gets the full-page message. A loaded
      // document stays readable after an explicit shutdown or revocation.
      let revoked = false;
      window.readerEnded = () => {
        if (current !== attempt || revoked) return;
        revoked = true;
        sessionStorage.removeItem(storage);
        window.dispatchEvent(new Event("reader-ended"));
      };
      window.readerFetch = async (path, options) => {
        if (revoked) throw Error("Session ended");
        const res = await request(key, path, options);
        if (res.status === 403 && res.headers.has("X-Annotations-Expired")) {
          if (current === attempt) window.readerEnded();
          throw Error("Session ended");
        }
        return res;
      };
      const style = document.createElement("style");
      style.textContent = styles;
      document.head.append(style);
      document.body.hidden = false;
      for (const source of scripts) {
        const script = document.createElement("script");
        script.nonce = nonce;
        script.textContent = source;
        document.head.append(script);
      }
    } catch {
      if (current === attempt) ended(candidate !== null);
    }
  }
  addEventListener("hashchange", () => start(true));
  start(false);
})();
