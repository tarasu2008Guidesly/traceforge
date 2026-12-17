import type { Environment } from './types.js';

const PREVIEW = /^(preview|pr-[a-z0-9-]+|deploy-preview-[a-z0-9-]+|canary)\./i;
const STAGING = /^(stage|staging|stg|qa|uat|test|dev)\./i;

export function detectEnvironment(host: string): Environment {
  const h = host.toLowerCase();
  if (h === 'localhost' || h === '127.0.0.1' || h.endsWith('.localhost') || h.endsWith('.test')) return 'local';
  if (PREVIEW.test(h) || /\.(vercel\.app|netlify\.app|pages\.dev)$/.test(h)) return 'preview';
  if (STAGING.test(h)) return 'staging';
  return 'production';
}

/** stage.shop.example.com -> shop.example.com, www.example.com -> example.com */
export function siteDomainFromHost(host: string): string {
  return host.toLowerCase().replace(/^www\./, '').replace(PREVIEW, '').replace(STAGING, '');
}

/** Hostname is allowed if it equals a listed domain or is a subdomain of one. */
export function hostAllowed(host: string, allowed: string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  return allowed.some((d) => {
    const dom = d.toLowerCase().replace(/^\*\./, '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    return h === dom || h.endsWith(`.${dom}`);
  });
}
