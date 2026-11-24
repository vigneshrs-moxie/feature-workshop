// Awake: an open Mac does not idle-sleep while an Auto job works (hands-off Auto, section 3). It runs
// macOS's own `caffeinate -i`, which stops idle sleep only: closing the lid still sleeps the Mac, and the
// screen may go dark. `-w <this pid>` ends it when Starbase does, however Starbase ends.
//
// The runner calls set(true) while any open job's Auto record is working (lib/auto.js isWorking) and
// set(false) otherwise and at its stop. Not in the demo. Nothing on another system, and a Mac without
// caffeinate is left as it is, silently: this is a convenience, never a reason to stop a job.

import { spawn as nodeSpawn } from 'node:child_process';

export class Awake {
  constructor({ spawn = nodeSpawn, platform = process.platform } = {}) {
    Object.assign(this, { spawn, platform });
    this.child = null;
    this.missing = false; // there is no caffeinate here: not looked for again
  }

  set(on) {
    if (this.platform !== 'darwin' || this.missing) return;
    if (!on) {
      const child = this.child;
      this.child = null;
      try { child?.kill(); } catch { /* it has ended */ }
      return;
    }
    if (this.child) return;
    let child;
    try { child = this.spawn('caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' }); } catch { return; }
    this.child = child;
    const ended = () => { if (this.child === child) this.child = null; };
    child.on('error', (err) => { if (err?.code === 'ENOENT') this.missing = true; ended(); });
    child.on('exit', ended); // ended by itself: the next set(true) starts it again
    child.unref?.();
  }
}
