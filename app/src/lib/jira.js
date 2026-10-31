// Thin helpers over the Jira Cloud REST API. Every call is made as the current user (asUser), so Jira's own
// permission checks apply: a reviewer who can't edit an issue can't confirm or reject it either.
import api, { assumeTrustedRoute, route } from '@forge/api';

export const PROPERTY_KEY = 'initiative-vision';

async function call(method, path, body) {
  const res = await api.asUser().requestJira(path, {
    method,
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Jira ${method} failed (${res.status}): ${text.slice(0, 300)}`);
  }
  return res.status === 204 ? null : res.json().catch(() => null);
}

/** Issue types usable in a project, by name: { Epic: {...}, Task: {...}, ... } */
export async function projectIssueTypes(projectKey) {
  const data = await call('GET', route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes`);
  const types = data.issueTypes || data.values || [];
  return Object.fromEntries(types.map((t) => [t.name, t]));
}

export async function createIssue(fields) {
  return call('POST', route`/rest/api/3/issue`, { fields });
}

export async function getIssue(issueKey, fields = 'summary,status,labels,parent,issuetype') {
  return call('GET', route`/rest/api/3/issue/${issueKey}?fields=${fields}`);
}

export async function issueExists(issueKey) {
  const res = await api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}?fields=summary`);
  return res.ok;
}

export async function getProperty(issueKey) {
  const res = await api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}/properties/${PROPERTY_KEY}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Reading the issue property failed (${res.status}).`);
  return (await res.json()).value;
}

export async function setProperty(issueKey, value) {
  return call('PUT', route`/rest/api/3/issue/${issueKey}/properties/${PROPERTY_KEY}`, value);
}

export async function updateLabels(issueKey, add = [], remove = []) {
  const ops = [...add.map((l) => ({ add: l })), ...remove.map((l) => ({ remove: l }))];
  if (ops.length) await call('PUT', route`/rest/api/3/issue/${issueKey}`, { update: { labels: ops } });
}

/** Add an ADF comment. `content` is a list of ADF paragraph children. */
export async function addComment(issueKey, paragraphs) {
  return call('POST', route`/rest/api/3/issue/${issueKey}/comment`, {
    body: { type: 'doc', version: 1, content: paragraphs.map((c) => ({ type: 'paragraph', content: c })) },
  });
}

/**
 * Move the issue to the first status in a status category: 'new' (To Do), 'indeterminate' (In Progress)
 * or 'done'. Works on any workflow without knowing its status names. Returns the new status name or null.
 */
export async function transitionToCategory(issueKey, categoryKey) {
  const issue = await getIssue(issueKey, 'status');
  if (issue.fields.status?.statusCategory?.key === categoryKey) return issue.fields.status.name;
  const { transitions = [] } = await call('GET', route`/rest/api/3/issue/${issueKey}/transitions`);
  const t = transitions.find((x) => x.to?.statusCategory?.key === categoryKey);
  if (!t) return null;
  await call('POST', route`/rest/api/3/issue/${issueKey}/transitions`, { transition: { id: t.id } });
  return t.to.name;
}

/**
 * Upload one file as an attachment and return Jira's attachment record ({ id, filename, ... }), or null
 * when the upload fails. Non-fatal by design: the evidence also lives in app storage.
 */
export async function attachFile(issueKey, fileName, bytes, mimeType) {
  const form = new FormData();
  form.append('file', new Blob([bytes], { type: mimeType }), fileName);
  const res = await api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}/attachments`, {
    method: 'POST',
    headers: { 'X-Atlassian-Token': 'no-check' }, // required by Jira for multipart uploads
    body: form,
  });
  if (!res.ok) return null;
  const list = await res.json().catch(() => []);
  return list[0] || null;
}

/** Upload one JPEG as an attachment. Returns true when it worked. */
export async function attachJpeg(issueKey, fileName, jpegBytes) {
  return Boolean(await attachFile(issueKey, fileName, jpegBytes, 'image/jpeg'));
}

/** File names already attached to an issue, so a re-run doesn't upload the same clip twice. */
export async function attachmentNames(issueKey) {
  const issue = await getIssue(issueKey, 'attachment');
  return new Map((issue.fields.attachment || []).map((a) => [a.filename, a]));
}

/** JQL search (new endpoint). Returns the issues with the requested fields and issue properties. */
export async function searchIssues(jql, fields = ['summary', 'status'], properties = [PROPERTY_KEY], maxResults = 100) {
  const data = await call('POST', route`/rest/api/3/search/jql`, { jql, fields, properties, maxResults });
  return data?.issues || [];
}

// Issue links. The site only has Jira's default link types, so events link to requirements with "Relates"
// (adding a dedicated "Tests" type needs Jira admin permission, which this app does not ask for).
export const LINK_TYPE = 'Relates';

/** The issue's links as [{ id, otherKey }]. */
export async function getLinks(issueKey) {
  const issue = await getIssue(issueKey, 'issuelinks');
  return (issue.fields.issuelinks || []).map((l) => ({
    id: l.id,
    type: l.type?.name,
    otherKey: (l.outwardIssue || l.inwardIssue)?.key,
  }));
}

export async function createLink(fromKey, toKey, typeName = LINK_TYPE) {
  return call('POST', route`/rest/api/3/issueLink`, {
    type: { name: typeName },
    inwardIssue: { key: fromKey },
    outwardIssue: { key: toKey },
  });
}

export async function deleteLink(linkId) {
  return call('DELETE', route`/rest/api/3/issueLink/${linkId}`);
}

/**
 * Pre-open the "Drive evidence" panel on an issue, so reviewers don't have to add it by hand from the
 * Apps menu. Jira stores an opened app panel as an issue property keyed by the module's extension id with
 * the value [{added, id, collapsed}] (observed on this site, not documented), so this is best effort.
 */
export async function openPanel(issueKey, panelExtensionKey) {
  if (!panelExtensionKey) return false;
  try {
    const id = Math.random().toString(16).slice(2, 10);
    // The key contains "/" (an ARI), which `route` refuses, so it is URL-encoded and the path built by
    // hand. Both parts are checked first: the issue key comes from our own import, the key from Forge.
    if (!/^[A-Z][A-Z0-9_]+-\d+$/.test(issueKey)) throw new Error(`bad issue key ${issueKey}`);
    if (!/^ari:cloud:ecosystem::extension\/[\w-]+\/[\w-]+\/static\/[\w-]+$/.test(panelExtensionKey)) {
      throw new Error('unexpected panel extension key');
    }
    await call('PUT', assumeTrustedRoute(`/rest/api/3/issue/${issueKey}/properties/${encodeURIComponent(panelExtensionKey)}`),
      [{ added: Date.now(), id, collapsed: false }]);
    return true;
  } catch (err) {
    console.warn(`could not pre-open the panel on ${issueKey}: ${err.message}`);
    return false;
  }
}

// ADF helpers for comments and descriptions.
export const text = (t, marks) => (marks ? { type: 'text', text: t, marks } : { type: 'text', text: t });
export const strong = (t) => text(t, [{ type: 'strong' }]);
export const code = (t) => text(t, [{ type: 'code' }]);
export const mention = (accountId) => ({ type: 'mention', attrs: { id: accountId } });
