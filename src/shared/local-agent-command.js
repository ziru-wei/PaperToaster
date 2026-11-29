import { DEFAULT_LOCAL_AGENT_REPO_PATH, DEFAULT_LOCAL_AUTH_TOKEN } from "../storage/ai-settings-store.js";

// Terminal command that starts the local Agent bridge from the PaperToaster
// folder on this computer, with the given bearer token.
export function buildLocalAgentCommand({ authToken, repoPath } = {}) {
  const token = String(authToken || "").trim() || DEFAULT_LOCAL_AUTH_TOKEN;
  const folder = String(repoPath || "").trim() || DEFAULT_LOCAL_AGENT_REPO_PATH;
  return `cd ${quoteShellPath(folder)} && PAPER_CHAT_LOCAL_AGENT_TOKEN=${quoteShellValue(token)} node scripts/local-agent-server.js`;
}

// Keeps a leading ~ outside the quotes so the shell expands it to the home folder.
function quoteShellPath(path) {
  if (path === "~") return "~";
  if (path.startsWith("~/")) return `~/${quoteShellValue(path.slice(2))}`;
  return quoteShellValue(path);
}

function quoteShellValue(value) {
  return `"${value.replace(/["\\$`]/g, "\\$&")}"`;
}
