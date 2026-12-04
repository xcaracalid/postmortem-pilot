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

  const storage = bodyMarkdown
    .split("\n")
    .map((line) => `<p>${line}</p>`)
    .join("");

  let lastStatus = null;
  for (const space of candidates) {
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
      };
    }
    lastStatus = pageRes.status;
  }
  throw new Error(`Confluence page create failed in all spaces: ${lastStatus}`);
}

// CREATE: turn action items into Jira issues linked to the incident.
export async function createActionItems(payload) {
  const { issueKey, items } = payload;
  const list = (Array.isArray(items) ? items : String(items || "").split("\n"))
    .map((s) => String(s).trim())
    .filter(Boolean);
  if (!issueKey || list.length === 0) {
    throw new Error("issueKey and a non-empty items list are required");
  }

  const issueRes = await api
    .asApp()
    .requestJira(route`/rest/api/3/issue/${issueKey}?fields=project`);
  if (!issueRes.ok) {
    throw new Error(`Jira issue fetch failed: ${issueRes.status}`);
  }
  const issue = await issueRes.json();
  const projectKey = issue.fields.project.key;

  const created = [];
  for (const summary of list) {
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
      throw new Error(`Creating action item failed: ${res.status}`);
    }
    const child = await res.json();
    await api.asApp().requestJira(route`/rest/api/3/issueLink`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: { name: "Relates" },
        inwardIssue: { key: issueKey },
        outwardIssue: { key: child.key },
      }),
    });
    created.push(child.key);
  }
  return { created };
}
