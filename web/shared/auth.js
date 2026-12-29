window.interactAuth = (() => {
  async function logout() {
    await fetch("/api/logout", { method: "POST", credentials: "same-origin" });
    window.location.href = "/login";
  }

  async function fetchJSON(url, options = {}) {
    const res = await fetch(url, { credentials: "same-origin", ...options });
    if (res.status === 401) {
      window.location.href = "/login";
      throw new Error("Sessão expirada");
    }
    return res.json();
  }

  function connectWS(path, onMessage, onStatus) {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(`${proto}//${location.host}${path}`);

    ws.onopen = () => onStatus && onStatus("online");
    ws.onmessage = (event) => onMessage && onMessage(JSON.parse(event.data));
    ws.onclose = (event) => {
      if (event.code === 1008) {
        window.location.href = "/login";
        return;
      }
      if (onStatus) onStatus("offline");
    };
    return ws;
  }

  document.addEventListener("DOMContentLoaded", () => {
    const logoutBtn = document.getElementById("btn-logout");
    if (logoutBtn) logoutBtn.addEventListener("click", logout);
  });

  return { logout, fetchJSON, connectWS };
})();