'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const workflow = fs.readFileSync(path.join(__dirname, '../.github/workflows/robotic-services.yml'), 'utf8');

function stepScript(name, key, indentation) {
  const step = workflow.split(`      - name: ${name}\n`)[1];
  assert.ok(step, `missing step: ${name}`);
  const lines = step.split(`        ${key}: |\n`)[1].split('\n');
  const prefix = ' '.repeat(indentation);
  const end = lines.findIndex((line) => line && !line.startsWith(prefix));
  return lines.slice(0, end < 0 ? undefined : end).map((line) => line.slice(indentation)).join('\n');
}

function runBash(script, cwd, env) {
  const result = spawnSync('bash', ['-e', '-c', script], {
    cwd, env: { ...process.env, ...env }, encoding: 'utf8'
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test('link checker trims punctuation, deduplicates URLs, and summarizes broken links', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'link-health-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const output = path.join(dir, 'output');
  const summary = path.join(dir, 'summary');
  const brokenFile = path.join(dir, 'broken');
  const requests = path.join(dir, 'requests');
  fs.writeFileSync(path.join(dir, 'fixture.md'), [
    'https://example.test/healthy.',
    'https://example.test/healthy,',
    'https://example.test/broken!).'
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'curl'), [
    '#!/bin/bash',
    'url="${@: -1}"',
    'echo "$url" >> "$REQUESTS"',
    'if [[ "$url" == */broken ]]; then echo -n 404; else echo -n 200; fi'
  ].join('\n'), { mode: 0o755 });
  const env = {
    PATH: `${dir}:${process.env.PATH}`, REQUESTS: requests,
    GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary
  };
  const extract = stepScript('Extract and check external URLs', 'run', 10)
    .replaceAll('/tmp/broken_links.txt', brokenFile);
  runBash(extract, dir, env);
  assert.deepEqual(fs.readFileSync(requests, 'utf8').trim().split('\n'), [
    'https://example.test/healthy', 'https://example.test/broken'
  ]);
  assert.match(fs.readFileSync(output, 'utf8'), /checked=2\nbroken=1\n/);
  assert.match(fs.readFileSync(brokenFile, 'utf8'), /https:\/\/example\.test\/broken` — HTTP 404/);

  const publish = stepScript('Publish health check summary', 'run', 10)
    .replaceAll('/tmp/broken_links.txt', brokenFile);
  runBash(publish, dir, { ...env, CHECKED: '2', BROKEN: '1' });
  assert.match(fs.readFileSync(summary, 'utf8'), /https:\/\/example\.test\/broken` — HTTP 404/);
  fs.writeFileSync(summary, '');
  runBash(publish, dir, { ...env, CHECKED: '2', BROKEN: '0' });
  assert.match(fs.readFileSync(summary, 'utf8'), /All external links healthy/);
});

test('issue reporting skips disabled issues and preserves enabled issue behavior', async () => {
  const script = stepScript('Report broken links as GitHub Issue', 'script', 12);
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const report = new AsyncFunction('require', 'context', 'github', 'core', 'process', script);
  const context = { repo: { owner: 'owner', repo: 'repo' }, serverUrl: 'https://github.com', runId: 1 };
  const fakeRequire = () => ({ readFileSync: () => '- broken link' });
  const env = { env: { CHECKED: '2', BROKEN: '1' } };
  const calls = [];
  let hasIssues = false;
  let items = [];
  const github = { rest: {
    repos: { get: async () => ({ data: { has_issues: hasIssues } }) },
    search: { issuesAndPullRequests: async () => { calls.push('search'); return { data: { items } }; } },
    issues: {
      create: async () => calls.push('create'),
      createComment: async () => calls.push('comment')
    }
  } };
  const core = { notice: () => calls.push('notice') };
  await report(fakeRequire, context, github, core, env);
  assert.deepEqual(calls, ['notice']);
  calls.length = 0;
  hasIssues = true;
  await report(fakeRequire, context, github, core, env);
  assert.deepEqual(calls, ['search', 'create']);
  calls.length = 0;
  items = [{ title: 'PANORAFUS.AI Link Health Monitor — Broken Links Detected', number: 42 }];
  await report(fakeRequire, context, github, core, env);
  assert.deepEqual(calls, ['search', 'comment']);
});
