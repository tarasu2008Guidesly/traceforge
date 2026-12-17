import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from '../files.js';

export interface SiteConfig {
  /** Main domain; subdomains (stage., preview., pr-12.) are accepted too. */
  domain: string;
  /** Public key put in the script tag. Not a secret: it only allows sending traces. */
  key: string;
  /** Extra allowed hosts for this key, e.g. my-app.vercel.app */
  extraHosts?: string[];
  jiraProjectKey?: string;
}

export interface JiraConfig {
  /** https://your-team.atlassian.net */
  baseUrl: string;
  email: string;
  /** Prefer the JIRA_API_TOKEN env var over writing it here. */
  apiToken?: string;
  projectKey: string;
  issueType?: string;
  /** Create a ticket automatically for each new bug. */
  autoCreate?: boolean;
  /** Transition name to use after a successful verify, e.g. "Ready for QA". Optional. */
  verifiedTransition?: string;
  labels?: string[];
}

export interface ServerConfig {
  port: number;
  /** URL people open, used in Jira links, e.g. http://localhost:4600 */
  publicUrl: string;
  /** Admin login token. Prefer the TF_ADMIN_TOKEN env var. */
  adminToken: string;
  sites: SiteConfig[];
  masking: { mode: 'denylist' | 'allowlist'; keepKeys: string[] };
  /** Days to keep traces. Incidents keep their latest sample. */
  retentionDays: number;
  /** Max traces per minute per site key and IP. */
  rateLimitPerMinute: number;
  /** API base URLs used by Verify, per environment. */
  verify: { staging?: string; preview?: string; production?: string; auth?: string };
  jira?: JiraConfig;
}

export const CONFIG_FILE = 'traceforge.config.json';

export function randomKey(prefix: string, bytes = 18) {
  return `${prefix}_${crypto.randomBytes(bytes).toString('base64url')}`;
}

export function defaultConfig(): ServerConfig {
  return {
    port: 4600,
    publicUrl: 'http://localhost:4600',
    adminToken: randomKey('tfadmin', 24),
    sites: [{ domain: 'example.com', key: randomKey('tfpub', 12) }],
    masking: { mode: 'denylist', keepKeys: [] },
    retentionDays: 30,
    rateLimitPerMinute: 30,
    verify: { staging: 'https://stage.example.com', preview: '' },
  };
}

export function initConfig(dir: string, log = console.log): ServerConfig {
  const file = path.join(dir, CONFIG_FILE);
  if (fs.existsSync(file)) {
    log(`Config already exists: ${file}`);
    return loadConfig(dir);
  }
  const cfg = defaultConfig();
  writeFileAtomic(file, JSON.stringify(cfg, null, 2));
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* Windows */
  }
  const gi = path.join(dir, '.gitignore');
  if (!fs.existsSync(gi)) writeFileAtomic(gi, '*\n');
  log(`Created ${file}
  1. Put your site's domain in "sites" (stage., preview. and pr-* subdomains are allowed automatically).
  2. Admin token for the dashboard: ${cfg.adminToken}
     Keep it private. You can also set TF_ADMIN_TOKEN instead.
  3. Optional Jira: add "jira": { "baseUrl", "email", "projectKey" } and set JIRA_API_TOKEN.
  4. Run: traceforge serve --dir ${dir}`);
  return cfg;
}

export function loadConfig(dir: string): ServerConfig {
  const file = path.join(dir, CONFIG_FILE);
  if (!fs.existsSync(file)) throw new Error(`No config in ${dir}. Run: traceforge init --dir ${dir}`);
  const cfg = { ...defaultConfig(), ...JSON.parse(fs.readFileSync(file, 'utf8')) } as ServerConfig;
  if (process.env.TF_ADMIN_TOKEN) cfg.adminToken = process.env.TF_ADMIN_TOKEN;
  if (cfg.jira && process.env.JIRA_API_TOKEN) cfg.jira.apiToken = process.env.JIRA_API_TOKEN;
  if (process.env.TF_VERIFY_AUTH) cfg.verify.auth = process.env.TF_VERIFY_AUTH;
  if (!cfg.adminToken || cfg.adminToken.length < 16) throw new Error('adminToken must be at least 16 characters.');
  for (const s of cfg.sites) {
    if (!s.domain || !s.key || s.key.length < 12) throw new Error(`Site "${s.domain}" needs a domain and a key of 12+ characters.`);
  }
  return cfg;
}
