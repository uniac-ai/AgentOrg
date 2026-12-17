// A browser link keeps its code in a fragment. The app passes its ticket once, directly
// into this page. Only the page sees the resulting session, kept in this origin's storage.
const status = document.getElementById("status");
const again = "Open the dashboard again from AgentOrg.";
async function exchange(code) {
  try {
    const response = await fetch("/api/session", {
      method: "POST",
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code }),
    });
    if (!response.ok) {
      status.textContent = `This sign-in link was used already or has expired. ${again}`;
      return false;
    }
    const { session } = await response.json();
    if (typeof session !== "string" || !session) return false;
    localStorage.setItem("agentorg.session", session);
    location.replace("/");
    return true;
  } catch {
    status.textContent = "AgentOrg isn't answering. Is it still running?";
    return false;
  }
}

const code = location.hash.slice(1);
const bare = () =>
  window === top &&
  location.protocol === "http:" &&
  location.hostname === "127.0.0.1" &&
  location.port !== "" &&
  location.href === `${location.origin}/signin`;

if (code) {
  history.replaceState(null, "", "/signin");
  void exchange(code);
} else if (bare()) {
  let used = false;
  window.agentorgSignIn = async (ticket) => {
    if (used) return false;
    used = true;
    delete window.agentorgSignIn;
    if (!bare() || typeof ticket !== "string" || !/^[\w-]{43}$/.test(ticket)) return false;
    return exchange(ticket);
  };
} else {
  status.textContent = `This link has no sign-in code. ${again}`;
}
