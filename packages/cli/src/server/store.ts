import fs from 'node:fs';
import path from 'node:path';
import { describeFailure, failureTitle, type FailureInfo, type Har, type Trace, type VerifyResult } from '@traceforge/core';
import { writeFileAtomic } from '../files.js';

export type IncidentStatus = 'open' | 'fixed' | 'regressed' | 'ignored';

export interface Incident {
  fingerprint: string;
  title: string;
  siteDomain: string;
  failure: FailureInfo;
  status: IncidentStatus;
  occurrences: number;
  firstSeen: string;
  lastSeen: string;
  environments: string[];
  /** Latest trace ids, newest first (max 5). */
  traceIds: string[];
  /** Trace used for tests and verify (the first one). */
  sampleTraceId: string;
  hasHar: boolean;
  jira?: { key: string; url: string; createdAt: string; lastCommentAtOccurrence?: number };
  verifyRuns: Array<VerifyResult & { by: string }>;
}

export interface UpsertResult {
  incident: Incident;
  isNew: boolean;
  regressed: boolean;
}

/** File-based store: one JSON file per incident and per trace. Good for a team on one machine. */
export class Store {
  readonly incidents = new Map<string, Incident>();
  constructor(readonly dir: string) {
    fs.mkdirSync(this.p('incidents'), { recursive: true });
    fs.mkdirSync(this.p('traces'), { recursive: true });
    for (const f of fs.readdirSync(this.p('incidents'))) {
      if (!f.endsWith('.json')) continue;
      try {
        const inc = JSON.parse(fs.readFileSync(this.p('incidents', f), 'utf8')) as Incident;
        this.incidents.set(inc.fingerprint, inc);
      } catch {
        /* skip a broken file */
      }
    }
  }

  private p(...parts: string[]) {
    return path.join(this.dir, ...parts);
  }

  private safeId(id: string) {
    if (!/^[a-zA-Z0-9-]{8,64}$/.test(id)) throw new Error('bad id');
    return id;
  }

  saveIncident(inc: Incident) {
    writeFileAtomic(this.p('incidents', `${this.safeId(inc.fingerprint)}.json`), JSON.stringify(inc, null, 2));
    this.incidents.set(inc.fingerprint, inc);
  }

  saveTrace(trace: Trace, har?: Har) {
    writeFileAtomic(this.p('traces', `${this.safeId(trace.id)}.json`), JSON.stringify(trace));
    if (har) writeFileAtomic(this.p('traces', `${this.safeId(trace.id)}.har`), JSON.stringify(har));
  }

  getTrace(id: string): Trace | undefined {
    const f = this.p('traces', `${this.safeId(id)}.json`);
    return fs.existsSync(f) ? (JSON.parse(fs.readFileSync(f, 'utf8')) as Trace) : undefined;
  }

  getHar(id: string): Har | undefined {
    const f = this.p('traces', `${this.safeId(id)}.har`);
    return fs.existsSync(f) ? (JSON.parse(fs.readFileSync(f, 'utf8')) as Har) : undefined;
  }

  /** Real dedup: one incident per fingerprint; repeats raise the count; a fixed bug that returns is reopened. */
  record(trace: Trace, har?: Har): UpsertResult {
    const failure = describeFailure(trace);
    this.saveTrace(trace, har);
    const existing = this.incidents.get(failure.fingerprint);
    if (!existing) {
      const inc: Incident = {
        fingerprint: failure.fingerprint,
        title: failureTitle(failure, trace.siteDomain),
        siteDomain: trace.siteDomain,
        failure,
        status: 'open',
        occurrences: 1,
        firstSeen: trace.createdAt,
        lastSeen: trace.createdAt,
        environments: [trace.environment],
        traceIds: [trace.id],
        sampleTraceId: trace.id,
        hasHar: Boolean(har),
        verifyRuns: [],
      };
      this.saveIncident(inc);
      return { incident: inc, isNew: true, regressed: false };
    }
    existing.occurrences += 1;
    existing.lastSeen = trace.createdAt;
    if (!existing.environments.includes(trace.environment)) existing.environments.push(trace.environment);
    existing.traceIds = [trace.id, ...existing.traceIds].slice(0, 5);
    const regressed = existing.status === 'fixed';
    if (regressed) existing.status = 'regressed';
    this.saveIncident(existing);
    return { incident: existing, isNew: false, regressed };
  }

  list(): Incident[] {
    return [...this.incidents.values()].sort((a, b) => b.lastSeen.localeCompare(a.lastSeen));
  }

  /** Deletes trace files older than the retention window, except each incident's sample trace. */
  purge(retentionDays: number, now = Date.now()): number {
    const keep = new Set([...this.incidents.values()].map((i) => i.sampleTraceId));
    const cutoff = now - retentionDays * 86400_000;
    let removed = 0;
    for (const f of fs.readdirSync(this.p('traces'))) {
      const id = f.replace(/\.(json|har)$/, '');
      if (keep.has(id)) continue;
      const full = this.p('traces', f);
      if (fs.statSync(full).mtimeMs < cutoff) {
        fs.rmSync(full);
        removed++;
      }
    }
    return removed;
  }
}
