import api, { route } from "@forge/api";

// GET: gather everything about an incident issue for the agent.
export async function incidentContext(payload) {
  const { issueKey } = payload;
  if (!issueKey) throw new Error("issueKey is required");

  const issueRes = await api
    .asApp()
    .requestJira(
      route`/rest/api/3/issue/${issueKey}?expand=changelog&fields=summary,description,status,priority,assignee,reporter,created,updated,comment,issuelinks`
    );
  if (!issueRes.ok) {
    throw new Error(`Jira issue fetch failed: ${issueRes.status}`);
  }
  const issue = await issueRes.json();

  const comments = (issue.fields.comment?.comments || []).map((c) => ({
    author: c.author?.displayName,
    created: c.created,
    body: c.body,
  }));
  const timeline = (issue.changelog?.histories || []).map((h) => ({
    author: h.author?.displayName,
    created: h.created,
    changes: (h.items || []).map(
      (i) => `${i.field}: ${i.fromString} -> ${i.toString}`
    ),
  }));
  const linkedPages = (issue.fields.issuelinks || [])
    .map((l) => l.outwardIssue?.key || l.inwardIssue?.key)
    .filter(Boolean);

  return {
    issueKey,
    summary: issue.fields.summary,
    status: issue.fields.status?.name,
    priority: issue.fields.priority?.name,
    assignee: issue.fields.assignee?.displayName || null,
    reporter: issue.fields.reporter?.displayName || null,
    created: issue.fields.created,
    updated: issue.fields.updated,
    description: issue.fields.description || null,
    comments,
    timeline,
    linkedIssues: linkedPages,
  };
}

// Minimal markdown -> Confluence storage-format converter so published
// postmortems render as real headings, bold text and lists instead of
// literal markdown characters.
function escapeHtml(text) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function inlineFormat(text) {
  return escapeHtml(text)
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>")
    .replace(/`([^`]+)`/g, "<code>$1</code>");
}

function markdownToStorage(markdown) {
  const out = [];
  let openList = null; // "ul" | "ol" | null
  const closeList = () => {
    if (openList) {
      out.push(`</${openList}>`);
      openList = null;
    }
  };

  for (const rawLine of String(markdown).split("\n")) {
    const line = rawLine.trim();

    if (!line) {
      closeList();
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      closeList();
      const level = Math.min(heading[1].length, 4);
      out.push(`<h${level}>${inlineFormat(heading[2])}</h${level}>`);
      continue;
    }

    if (/^(-{3,}|\*{3,})$/.test(line)) {
      closeList();
      out.push("<hr/>");
      continue;
    }

    const bullet = line.match(/^[-*]\s+(.*)$/);
    if (bullet) {
      if (openList !== "ul") {
        closeList();
        out.push("<ul>");
        openList = "ul";
      }
      out.push(`<li>${inlineFormat(bullet[1])}</li>`);
      continue;
    }

    const numbered = line.match(/^\d+[.)]\s+(.*)$/);
    if (numbered) {
      if (openList !== "ol") {
        closeList();
        out.push("<ol>");
        openList = "ol";
      }
      out.push(`<li>${inlineFormat(numbered[1])}</li>`);
      continue;
    }

    closeList();
    out.push(`<p>${inlineFormat(line)}</p>`);
  }
  closeList();
  return out.join("");
}

// CREATE: publish the postmortem draft as a Confluence page.
export async function publishPostmortem(payload) {
  const { issueKey, title, bodyMarkdown } = payload;
  if (!issueKey || !title || !bodyMarkdown) {
    throw new Error("issueKey, title and bodyMarkdown are required");
  }

  // Find a Confluence space the app can write to (try the first few).
  // Uses the Confluence REST API v2 (the v1 space lookup returns 401
  // for this app on the demo site; v2 + granular scopes works).
  const spacesRes = await api
    .asApp()
    .requestConfluence(route`/wiki/api/v2/spaces?limit=10`);
  if (!spacesRes.ok) {
    throw new Error(`Confluence space lookup failed: ${spacesRes.status}`);
  }
  const spaces = await spacesRes.json();
  const candidates = spaces.results || [];
  if (candidates.length === 0) throw new Error("No Confluence space available");

  const storage = markdownToStorage(bodyMarkdown);

  let lastStatus = null;
  for (const space of candidates) {
    // Dedup (best-effort): if a page with this exact title already exists
    // in this space, return it instead of failing on duplicate title or
    // creating a second copy in another space. A failed lookup never
    // blocks publishing; we fall through to the proven create path.
    try {
      const existingRes = await api
        .asApp()
        .requestConfluence(
          route`/wiki/api/v2/pages?space-id=${space.id}&title=${title}&limit=1`
        );
      if (existingRes.ok) {
        const existing = await existingRes.json();
        const hit = (existing.results || []).find((pg) => pg.title === title);
        if (hit) {
          return {
            pageId: hit.id,
            title: hit.title,
            spaceKey: space.key,
            forIncident: issueKey,
            deduplicated: true,
            pageUrl:
              hit._links && hit._links.base && hit._links.webui
                ? hit._links.base + hit._links.webui
                : null,
          };
        }
      }
    } catch {
      // best-effort only
    }
    const pageRes = await api.asApp().requestConfluence(route`/wiki/api/v2/pages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        spaceId: space.id,
        status: "current",
        title,
        body: { representation: "storage", value: storage },
      }),
    });
    if (pageRes.ok) {
      const page = await pageRes.json();
      return {
        pageId: page.id,
        title: page.title,
        spaceKey: space.key,
        forIncident: issueKey,
        pageUrl:
          page._links && page._links.base && page._links.webui
            ? page._links.base + page._links.webui
            : null,
      };
    }
    lastStatus = pageRes.status;
  }
  throw new Error(`Confluence page create failed in all spaces: ${lastStatus}`);
}

// CREATE: turn action items into Jira issues linked to the incident.
// Hardened: per-item error handling (one failure never loses the rest),
// dedup against already-linked postmortem-action issues and within the
// input list, and issue-link failures are reported, not silently ignored.
export async function createActionItems(payload) {
  const { issueKey, items } = payload;
  const seen = new Set();
  const list = (Array.isArray(items) ? items : String(items || "").split("\n"))
    .map((s) => String(s).trim())
    .filter(Boolean)
    .filter((s) => {
      const k = s.toLowerCase();
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  if (!issueKey || list.length === 0) {
    throw new Error("issueKey and a non-empty items list are required");
  }

  const issueRes = await api
    .asApp()
    .requestJira(route`/rest/api/3/issue/${issueKey}?fields=project,issuelinks`);
  if (!issueRes.ok) {
    throw new Error(`Jira issue fetch failed: ${issueRes.status}`);
  }
  const issue = await issueRes.json();
  const projectKey = issue.fields.project.key;

  // Dedup (best-effort): summaries of issues already linked to the incident.
  const existingBySummary = new Map();
  const linkedKeys = (issue.fields.issuelinks || [])
    .map((l) => l.outwardIssue?.key || l.inwardIssue?.key)
    .filter(Boolean);
  for (const key of linkedKeys) {
    try {
      const r = await api
        .asApp()
        .requestJira(route`/rest/api/3/issue/${key}?fields=summary,labels`);
      if (!r.ok) continue;
      const linked = await r.json();
      if ((linked.fields.labels || []).includes("postmortem-action")) {
        existingBySummary.set(
          String(linked.fields.summary || "").trim().toLowerCase(),
          key
        );
      }
    } catch {
      // best-effort only; a failed lookup must not block creation
    }
  }

  const created = [];
  const skipped = [];
  const failed = [];
  for (const summary of list) {
    const existingKey = existingBySummary.get(summary.toLowerCase());
    if (existingKey) {
      skipped.push({ summary, existingKey, reason: "already exists" });
      continue;
    }
    try {
      const res = await api.asApp().requestJira(route`/rest/api/3/issue`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fields: {
            project: { key: projectKey },
            summary: String(summary),
            issuetype: { name: "Task" },
            labels: ["postmortem-action"],
          },
        }),
      });
      if (!res.ok) {
        failed.push({ summary, error: `create failed: ${res.status}` });
        continue;
      }
      const child = await res.json();
      created.push(child.key);
      const linkRes = await api.asApp().requestJira(route`/rest/api/3/issueLink`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: { name: "Relates" },
          inwardIssue: { key: issueKey },
          outwardIssue: { key: child.key },
        }),
      });
      if (!linkRes.ok) {
        failed.push({
          summary,
          key: child.key,
          error: `created but link failed: ${linkRes.status}`,
        });
      }
    } catch (err) {
      failed.push({ summary, error: String(err?.message || err) });
    }
  }
  return { created, skipped, failed };
}
