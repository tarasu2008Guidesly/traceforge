import fs from 'node:fs';
import path from 'node:path';

/** Write a file atomically: write a temp file, then rename over the target. */
export function writeFileAtomic(file: string, content: string | Buffer) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

export function writeBundle(dir: string, files: Record<string, string>) {
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    writeFileAtomic(path.join(dir, name), content);
    if (name.endsWith('.sh')) fs.chmodSync(path.join(dir, name), 0o755);
  }
}

/** Minimal .env reader (KEY=value, # comments, optional quotes). Does not override existing env. */
export function loadDotEnv(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(file)) return out;
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, '').trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (/^(['"]).*\1$/.test(val)) val = val.slice(1, -1);
    if (val !== '') out[key] = val;
  }
  return out;
}
