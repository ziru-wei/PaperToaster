import { DEFAULT_LOCAL_AUTH_TOKEN } from "../storage/ai-settings-store.js";

const LOCAL_AGENT_REPO_PATH = "/Users/ziru/Documents/GitHub/PaperToaster";

// Terminal command that starts the local Agent bridge with the given bearer token.
export function buildLocalAgentCommand(authToken = DEFAULT_LOCAL_AUTH_TOKEN) {
  const token = String(authToken || "").trim() || DEFAULT_LOCAL_AUTH_TOKEN;
  return `cd "${LOCAL_AGENT_REPO_PATH}" && PAPER_CHAT_LOCAL_AGENT_TOKEN="${token.replace(/["\\$`]/g, "\\$&")}" node scripts/local-agent-server.js`;
}
