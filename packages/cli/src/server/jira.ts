import type { JiraConfig } from './config.js';

/** Turns TraceForge's Markdown (with {code} blocks) into Atlassian Document Format. */
export function toAdf(markdown: string) {
  const content: unknown[] = [];
  const lines = markdown.split('\n');
  let i = 0;
  const text = (t: string) => {
    const nodes: unknown[] = [];
    const re = /\*([^*]+)\*|_([^_]+)_/g;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(t))) {
      if (m.index > last) nodes.push({ type: 'text', text: t.slice(last, m.index) });
      nodes.push({ type: 'text', text: m[1] ?? m[2], marks: [{ type: m[1] ? 'strong' : 'em' }] });
      last = m.index + m[0].length;
    }
    if (last < t.length) nodes.push({ type: 'text', text: t.slice(last) });
    return nodes.length ? nodes : [{ type: 'text', text: ' ' }];
  };
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '{code}') {
      const code: string[] = [];
      i++;
      while (i < lines.length && lines[i].trim() !== '{code}') code.push(lines[i++]);
      i++;
      content.push({ type: 'codeBlock', content: [{ type: 'text', text: code.join('\n') || ' ' }] });
      continue;
    }
    if (/^\d+\. /.test(line)) {
      const items: unknown[] = [];
      while (i < lines.length && /^\d+\. /.test(lines[i])) {
        items.push({ type: 'listItem', content: [{ type: 'paragraph', content: text(lines[i].replace(/^\d+\. /, '')) }] });
        i++;
      }
      content.push({ type: 'orderedList', content: items });
      continue;
    }
    if (/^- /.test(line)) {
      const items: unknown[] = [];
      while (i < lines.length && /^- /.test(lines[i])) {
        items.push({ type: 'listItem', content: [{ type: 'paragraph', content: text(lines[i].slice(2)) }] });
        i++;
      }
      content.push({ type: 'bulletList', content: items });
      continue;
    }
    if (line.trim()) content.push({ type: 'paragraph', content: text(line) });
    i++;
  }
  return { type: 'doc', version: 1, content };
}

export class JiraClient {
  constructor(private cfg: JiraConfig, private fetchImpl: typeof fetch = fetch) {}

  get ready() {
    return Boolean(this.cfg.baseUrl && this.cfg.email && this.cfg.apiToken && this.cfg.projectKey);
  }

  private async call(method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}) {
    const auth = Buffer.from(`${this.cfg.email}:${this.cfg.apiToken}`).toString('base64');
    const isForm = body instanceof FormData;
    const res = await this.fetchImpl(`${this.cfg.baseUrl.replace(/\/+$/, '')}${path}`, {
      method,
      headers: {
        authorization: `Basic ${auth}`,
        accept: 'application/json',
        ...(isForm ? {} : body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...extraHeaders,
      },
      body: isForm ? (body as FormData) : body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000),
    });
    const textBody = await res.text();
    if (!res.ok) throw new Error(`Jira ${method} ${path} failed: ${res.status} ${textBody.slice(0, 300)}`);
    return textBody ? JSON.parse(textBody) : {};
  }

  async createIssue(summary: string, markdown: string, projectKey?: string): Promise<{ key: string; url: string }> {
    const res = await this.call('POST', '/rest/api/3/issue', {
      fields: {
        project: { key: projectKey ?? this.cfg.projectKey },
        summary: summary.slice(0, 250),
        issuetype: { name: this.cfg.issueType ?? 'Bug' },
        labels: this.cfg.labels ?? ['traceforge'],
        description: toAdf(markdown),
      },
    });
    return { key: res.key, url: `${this.cfg.baseUrl.replace(/\/+$/, '')}/browse/${res.key}` };
  }

  async comment(key: string, markdown: string) {
    await this.call('POST', `/rest/api/3/issue/${encodeURIComponent(key)}/comment`, { body: toAdf(markdown) });
  }

  async attach(key: string, files: Record<string, string>) {
    const form = new FormData();
    for (const [name, content] of Object.entries(files)) form.append('file', new Blob([content], { type: 'text/plain' }), name);
    await this.call('POST', `/rest/api/3/issue/${encodeURIComponent(key)}/attachments`, form, { 'X-Atlassian-Token': 'no-check' });
  }

  async transition(key: string, name: string): Promise<boolean> {
    const res = await this.call('GET', `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`);
    const t = (res.transitions ?? []).find((x: { name: string }) => x.name.toLowerCase() === name.toLowerCase());
    if (!t) return false;
    await this.call('POST', `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`, { transition: { id: t.id } });
    return true;
  }
}

/** Comment on repeats at 2, 10, 100, 1000 ... occurrences so a busy bug does not spam the ticket. */
export function shouldCommentAt(occurrences: number): boolean {
  if (occurrences === 2) return true;
  return occurrences >= 10 && /^10*$/.test(String(occurrences));
}
