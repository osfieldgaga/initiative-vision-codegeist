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

/** Upload one JPEG as an attachment. Non-fatal: the evidence also lives in app storage. */
export async function attachJpeg(issueKey, fileName, jpegBytes) {
  const form = new FormData();
  form.append('file', new Blob([jpegBytes], { type: 'image/jpeg' }), fileName);
  const res = await api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}/attachments`, {
    method: 'POST',
    headers: { 'X-Atlassian-Token': 'no-check' },
    body: form,
  });
  return res.ok;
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
