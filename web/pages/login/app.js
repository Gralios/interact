document.addEventListener("DOMContentLoaded", () => {
  const form = document.getElementById("login-form");
  const errorBox = document.getElementById("login-error");

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    errorBox.classList.remove("visible");

    const username = document.getElementById("username").value;
    const password = document.getElementById("password").value;

    try {
      const res = await fetch("/api/login", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password }),
      });
      const data = await res.json();
      if (!res.ok) {
        errorBox.textContent = data.detail || "Falha ao autenticar.";
        errorBox.classList.add("visible");
        return;
      }
      window.location.href = data.redirect || "/parque";
    } catch {
      errorBox.textContent = "Erro de comunicação com o servidor.";
      errorBox.classList.add("visible");
    }
  });
});