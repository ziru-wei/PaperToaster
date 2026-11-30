// A paper's video link (a YouTube talk or demo, usually), shown as an
// embedded player in the note panel and on the map canvas.

const YOUTUBE_HOSTS = new Set(["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be", "www.youtube-nocookie.com", "youtube-nocookie.com"]);
const REFERER_RULE_ID = 9301;

export function normalizePaperVideoUrl(value) {
  const text = String(value || "").trim().slice(0, 2000);
  if (!text) return "";
  try {
    const url = new URL(/^[a-z][\w+.-]*:/i.test(text) ? text : `https://${text}`);
    return /^https?:$/.test(url.protocol) ? url.href : "";
  } catch {
    return "";
  }
}

// "1h2m3s", "90s" or "90" → seconds.
function parseStart(value) {
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Number(value);
  const match = String(value).match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/);
  return match ? (Number(match[1] || 0) * 3600) + (Number(match[2] || 0) * 60) + Number(match[3] || 0) : 0;
}

// → { provider, id, start, embedUrl, watchUrl } for a YouTube link, else null.
export function parseVideoUrl(value) {
  const href = normalizePaperVideoUrl(value);
  if (!href) return null;
  const url = new URL(href);
  if (!YOUTUBE_HOSTS.has(url.hostname)) return null;
  let id = "";
  if (url.hostname === "youtu.be") id = url.pathname.slice(1).split("/")[0];
  else if (url.pathname === "/watch") id = url.searchParams.get("v") || "";
  else id = url.pathname.match(/^\/(?:embed|shorts|live|v)\/([^/?#]+)/)?.[1] || "";
  if (!/^[\w-]{6,20}$/.test(id)) return null;
  const start = parseStart(url.searchParams.get("t") || url.searchParams.get("start") || "");
  const embed = new URL(`https://www.youtube-nocookie.com/embed/${id}`);
  embed.searchParams.set("rel", "0");
  if (start) embed.searchParams.set("start", String(start));
  return {
    provider: "youtube",
    id,
    start,
    embedUrl: embed.href,
    watchUrl: `https://www.youtube.com/watch?v=${id}${start ? `&t=${start}s` : ""}`
  };
}

// A 16:9 player for a YouTube link, or a plain link for any other address.
export function createVideoEmbed(value, { className = "" } = {}) {
  const href = normalizePaperVideoUrl(value);
  if (!href) return null;
  const video = parseVideoUrl(href);
  const wrap = document.createElement("div");
  wrap.className = ["paper-video-embed", className].filter(Boolean).join(" ");
  if (!video) {
    const link = document.createElement("a");
    link.className = "paper-video-link";
    link.href = href;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = href;
    wrap.append(link);
    return wrap;
  }
  const frame = document.createElement("iframe");
  frame.src = video.embedUrl;
  frame.title = "Paper video";
  frame.loading = "lazy";
  frame.allow = "accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share";
  frame.allowFullscreen = true;
  frame.referrerPolicy = "strict-origin-when-cross-origin";
  Object.assign(wrap.style, { position: "relative", width: "100%", aspectRatio: "16 / 9" });
  Object.assign(frame.style, { position: "absolute", inset: "0", width: "100%", height: "100%", border: "0", borderRadius: "6px" });
  wrap.append(frame);
  return wrap;
}

// YouTube refuses to play an embed whose request carries no Referer (error
// 153), and extension pages send none. This rule gives the player frames
// opened by this extension a YouTube Referer. Called once by the service worker.
export async function registerVideoEmbedReferer() {
  if (!globalThis.chrome?.declarativeNetRequest) return;
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [REFERER_RULE_ID],
    addRules: [{
      id: REFERER_RULE_ID,
      priority: 1,
      action: {
        type: "modifyHeaders",
        requestHeaders: [{ header: "referer", operation: "set", value: "https://www.youtube-nocookie.com/" }]
      },
      condition: {
        requestDomains: ["youtube-nocookie.com", "youtube.com", "googlevideo.com", "ytimg.com"],
        initiatorDomains: [chrome.runtime.id],
        resourceTypes: ["sub_frame"]
      }
    }]
  }).catch((error) => console.debug("[Paper Toaster] Could not set the video embed rule", error));
}
