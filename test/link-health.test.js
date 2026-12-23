'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const workflow = fs.readFileSync(path.join(__dirname, '../.github/workflows/robotic-services.yml'), 'utf8');

function stepScript(name, key) {
  const step = workflow.split(`      - name: ${name}\n`)[1].split('\n      - name: ')[0];
  const block = step.split(`          ${key}: |\n`)[1] || step.split(`        ${key}: |\n`)[1];
  assert.ok(block, `Missing ${key} block for ${name}`);
  const indent = key === 'script' ? 12 : 10;
  return block.split('\n').map((line) => line.slice(indent)).join('\n');
}

test('link checker trims punctuation and summarizes real broken links', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'link-health-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.writeFileSync(path.join(dir, 'links.md'),
    'https://example.test/healthy. https://example.test/healthy!\nhttps://example.test/broken.\n');
  fs.writeFileSync(path.join(dir, 'bin/curl'), '#!/bin/sh\ncase "$*" in *broken*) printf 404;; *) printf 200;; esac\n', { mode: 0o755 });
  const output = path.join(dir, 'output');
  const summary = path.join(dir, 'summary');
  const brokenFile = path.join(dir, 'broken_links.txt');
  const script = stepScript('Extract and check external URLs', 'run').replaceAll('/tmp/broken_links.txt', brokenFile);
  execFileSync('bash', ['-c', script], {
    cwd: dir, env: { ...process.env, PATH: `${dir}/bin:${process.env.PATH}`, GITHUB_OUTPUT: output }
  });
  assert.equal(fs.readFileSync(output, 'utf8'), 'checked=2\nbroken=1\n');
  assert.match(fs.readFileSync(brokenFile, 'utf8'), /`https:\/\/example\.test\/broken` — HTTP 404/);
  const summaryScript = stepScript('Publish health check summary', 'run').replaceAll('/tmp/broken_links.txt', brokenFile);
  execFileSync('bash', ['-c', summaryScript], {
    env: { ...process.env, CHECKED: '2', BROKEN: '1', GITHUB_STEP_SUMMARY: summary }
  });
  assert.match(fs.readFileSync(summary, 'utf8'), /`https:\/\/example\.test\/broken` — HTTP 404/);
});

test('issue reporting handles disabled issues but propagates other failures', async () => {
  const script = stepScript('Report broken links as GitHub Issue', 'script');
  const run = new (Object.getPrototypeOf(async function () {}).constructor)('require', 'process', 'context', 'github', 'core', script);
  const warnings = [];
  const context = { repo: { owner: 'owner', repo: 'repo' }, serverUrl: 'https://github.com', runId: 1 };
  const requireStub = () => ({ readFileSync: () => '- broken link' });
  const processStub = { env: { CHECKED: '2', BROKEN: '1' } };
  const core = { warning: (message) => warnings.push(message) };
  let created;
  let commented;
  const github = { rest: {
    search: { issuesAndPullRequests: async () => ({ data: { items: [] } }) },
    issues: {
      create: async (params) => { created = params; },
      createComment: async (params) => { commented = params; }
    }
  } };
  await run(requireStub, processStub, context, github, core);
  assert.match(created.body, /broken link/);
  github.rest.issues.create = async () => { throw Object.assign(new Error('Issues has been disabled in this repository.'), { status: 410 }); };
  await run(requireStub, processStub, context, github, core);
  assert.match(warnings[0], /job summary/);
  github.rest.search.issuesAndPullRequests = async () => ({ data: { items: [{ title: created.title, number: 7 }] } });
  await run(requireStub, processStub, context, github, core);
  assert.equal(commented.issue_number, 7);
  github.rest.issues.createComment = async () => { throw Object.assign(new Error('Issues has been disabled in this repository.'), { status: 410 }); };
  await run(requireStub, processStub, context, github, core);
  assert.equal(warnings.length, 2);
  github.rest.issues.createComment = async () => { throw Object.assign(new Error('Forbidden'), { status: 403 }); };
  await assert.rejects(run(requireStub, processStub, context, github, core), /Forbidden/);
});
