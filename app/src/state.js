// Preparing STATE_DIR. Railway mounts the volume owned by root; the container
// runs as root, so a chmod to 0700 works there. On any host where it cannot be
// tightened, boot anyway and warn: a mounted volume is already private to the
// service, and refusing to start is worse than a wider mode.
import { chmodSync, mkdirSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';

export function prepareStateDir(dir, log, fs = { chmod: chmodSync, stat: statSync, mkdir: mkdirSync }) {
  if (!isAbsolute(dir)) throw new Error('state_dir_must_be_absolute');
  fs.mkdir(dir, { recursive: true, mode: 0o700 });
  let mode;
  try { mode = fs.stat(dir).mode; } catch { log('state_dir_unreadable', { dir }); return; }
  if ((mode & 0o077) !== 0) {
    try { fs.chmod(dir, 0o700); } catch { log('state_dir_chmod_failed', { dir }); }
    try { mode = fs.stat(dir).mode; } catch { return; }
    if ((mode & 0o077) !== 0) log('state_dir_not_private', { dir, mode: (mode & 0o777).toString(8) });
  }
}
