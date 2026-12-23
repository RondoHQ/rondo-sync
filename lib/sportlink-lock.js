const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');

async function acquireLock(file, logger) {
  await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const start = Date.now();
  const timeoutMs = 120 * 1000;
  const staleMs = 180 * 1000;
  while (Date.now() - start < timeoutMs) {
    try {
      // O_EXCL — fails atomically if the file already exists.
      const fd = fs.openSync(file, 'wx');
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        const stat = await fsp.stat(file);
        if (Date.now() - stat.mtimeMs > staleMs) {
          logger?.verbose('Removing stale Sportlink session lock');
          await fsp.unlink(file).catch(() => {});
          continue;
        }
      } catch {
        // race: file vanished while we statted it; loop and retry the openSync
      }
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  throw new Error('Timed out waiting for Sportlink session lock');
}

async function releaseLock(file) {
  await fsp.unlink(file).catch(() => {});
}

module.exports = { acquireLock, releaseLock };
