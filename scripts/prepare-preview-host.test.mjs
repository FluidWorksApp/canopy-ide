import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectPreviewHostFiles, stagePreviewHost } from './prepare-preview-host.mjs';

test('collectPreviewHostFiles discovers transitive local imports including paths.mjs', async () => {
  const files = await collectPreviewHostFiles();
  assert.ok(files.includes('preview-host.mjs'));
  assert.ok(files.includes('agent-browser.mjs'));
  assert.ok(files.includes('paths.mjs'), 'transitive import from agent-browser.mjs must be staged');
  assert.ok(files.includes('browser-contexts.mjs'));
  assert.ok(files.includes('browser-stream.mjs'));
  assert.ok(files.includes('browser-install.mjs'));
  assert.ok(files.includes('browser-pins.json'));
  assert.ok(files.includes('session-control.mjs'));
});

test('staged preview-host boots in isolation outside the repository and answers /health and /browser', async () => {
  const work = await mkdtemp(join(tmpdir(), 'canopy-staged-preview-host-'));
  const staged = join(work, 'preview-host');
  const profiles = join(work, 'profiles');
  let child;
  try {
    await stagePreviewHost({ targetDir: staged });
    child = spawn(process.execPath, [join(staged, 'preview-host.mjs')], {
      cwd: work,
      env: {
        ...process.env,
        CANOPY_PREVIEW_PROFILES: profiles,
        CANOPY_PREVIEW_PICKER: join(staged, 'preview_picker.js'),
        CANOPY_PREVIEW_ORIGINS: 'tauri://localhost',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stderr = '';
    child.stderr.on('data', chunk => {
      stderr += chunk.toString('utf8');
    });

    const firstLine = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error(`preview-host timed out. stderr:\n${stderr}`)), 15_000);
      child.stdout.on('data', chunk => {
        buf += chunk.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl !== -1) {
          clearTimeout(timer);
          resolve(buf.slice(0, nl));
        }
      });
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        reject(new Error(`preview-host exited early (code=${code}, signal=${signal}). stderr:\n${stderr}`));
      });
    });

    const started = JSON.parse(firstLine);
    assert.equal(typeof started.port, 'number');
    assert.ok(started.port > 0 && started.port < 65536);
    assert.equal(typeof started.token, 'string');
    assert.ok(started.token.length >= 16);

    const headers = {
      authorization: `Bearer ${started.token}`,
      origin: 'tauri://localhost',
    };
    const health = await fetch(`http://127.0.0.1:${started.port}/health`, { headers });
    assert.equal(health.status, 200);
    assert.equal((await health.json()).ok, true);

    const browser = await fetch(`http://127.0.0.1:${started.port}/browser`, { headers });
    assert.equal(browser.status, 200);
    const browserBody = await browser.json();
    assert.equal(typeof browserBody.executable, 'string');
    assert.ok(browserBody.installer && typeof browserBody.installer.state === 'string');

    // Closing stdin must trigger a clean shutdown.
    const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
    child.stdin.end();
    const { code } = await exited;
    assert.equal(code, 0, `expected clean exit on stdin EOF, got ${code}. stderr:\n${stderr}`);
  } finally {
    if (child && child.exitCode === null) child.kill('SIGKILL');
    await rm(work, { recursive: true, force: true });
  }
});
