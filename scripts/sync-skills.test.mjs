import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  findPublicSkillPaths,
  loadPublicSkills,
  parseSkillFrontmatter,
  renderSkillCards,
  replaceGeneratedSkills,
  syncSkills
} from './sync-skills.mjs';

test('every currently reviewed skill has a distinct local, accessible infographic', async () => {
  const catalogue = JSON.parse(await readFile(new URL('../skills.json', import.meta.url), 'utf8'));
  const html = renderSkillCards(catalogue.skills, catalogue.branch);
  const paths = [...html.matchAll(/class="skill-infographic" src="(brand\/skills\/[a-z0-9-]+\.svg)" alt="" width="144" height="112"/g)].map(m => m[1]);
  assert.equal(paths.length, catalogue.skills.length);
  assert.equal(new Set(paths).size, paths.length);
  for (const skill of catalogue.skills) assert.ok(paths.includes(`brand/skills/${skill.id}.svg`));
  for (const path of paths) {
    const svg = await readFile(new URL(`../${path}`, import.meta.url), 'utf8');
    assert.match(svg, /viewBox="0 0 144 112"/);
    assert.doesNotMatch(svg, /<script|<foreignObject|\bon\w+=|\bhref=/i);
  }
  const index = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  assert.equal(replaceGeneratedSkills(index, html), index, 'checked-in HTML must match generated cards');
});

test('infographic selection uses only reviewed stable IDs; unknown or malicious IDs stay text-only', () => {
  const base = { name: 'renamed-skill', summary: 'Same summary', repo: 'https://example.com' };
  assert.match(renderSkillCards([{ ...base, id: 'adhd-hebrew' }], 'main'), /brand\/skills\/adhd-hebrew\.svg/);
  assert.doesNotMatch(renderSkillCards([{ ...base, id: '../../secret' }, { ...base, id: '__proto__' }], 'main'), /skill-infographic|secret|__proto__/);
});

test('findPublicSkillPaths includes only top-level skill manifests', () => {
  const paths = findPublicSkillPaths([
    { path: 'alpha/SKILL.md', type: 'blob' },
    { path: 'nested/codex/SKILL.md', type: 'blob' },
    { path: 'README.md', type: 'blob' },
    { path: 'folder/SKILL.md', type: 'tree' }
  ]);

  assert.deepEqual(paths, ['alpha/SKILL.md']);
});

test('parseSkillFrontmatter reads quoted and folded descriptions', () => {
  assert.deepEqual(
    parseSkillFrontmatter('---\nname: "demo"\ndescription: "A \\"quoted\\" description"\n---\n', 'folder'),
    { name: 'demo', description: 'A "quoted" description' }
  );
  assert.deepEqual(
    parseSkillFrontmatter('---\nname: folded\ndescription: >\n  First line\n  second line\n---\n', 'folder'),
    { name: 'folded', description: 'First line second line' }
  );
});

test('parseSkillFrontmatter rejects a missing description', () => {
  assert.throws(
    () => parseSkillFrontmatter('---\nname: incomplete\n---\n', 'incomplete'),
    /has no description/
  );
});

test('renderSkillCards escapes remote content', () => {
  const html = renderSkillCards([{
    name: '<unsafe>',
    description: 'A & B',
    repo: 'https://example.com/?a=1&b=2'
  }], '<branch>');

  assert.match(html, /&lt;unsafe&gt;/);
  assert.match(html, /A &amp; B/);
  assert.doesNotMatch(html, /<unsafe>/);
  assert.match(html, /<b>&lt;branch&gt;<\/b>/);
});

test('renderSkillCards prefers a reviewed summary over the agent-facing description', () => {
  const html = renderSkillCards([{
    name: 'demo',
    description: 'Use this skill for ANY task',
    summary: 'Human summary & more',
    repo: 'https://example.com/demo'
  }], 'main');

  assert.match(html, /Human summary &amp; more/);
  assert.doesNotMatch(html, /Use this skill for ANY task/);
});

test('replaceGeneratedSkills replaces only the marked region', () => {
  const original = `before ${'<!-- skills:auto:start -->'}\nold\n${'<!-- skills:auto:end -->'} after`;
  const updated = replaceGeneratedSkills(original, 'new');

  assert.equal(updated, `before ${'<!-- skills:auto:start -->'}\nnew\n      ${'<!-- skills:auto:end -->'} after`);
});

test('syncSkills reads the requested main branch and pins one commit for HTML and JSON', async () => {
  const rootDir = await mkdtemp(join(tmpdir(), 'skills-sync-'));
  await writeFile(
    join(rootDir, 'index.html'),
    '<main><!-- skills:auto:start -->\nold\n    <!-- skills:auto:end --></main>',
    'utf8'
  );

  await writeFile(join(rootDir, 'skills-reviewed.json'), JSON.stringify({ skills: ['demo'] }));
  const commitSha = 'a'.repeat(40);
  const responses = new Map([
    ['https://api.github.com/repos/amitkuzi/skills/commits/main', {
      ok: true,
      json: async () => ({ sha: commitSha })
    }],
    [`https://api.github.com/repos/amitkuzi/skills/git/trees/${commitSha}?recursive=1`, {
      ok: true,
      json: async () => ({
        sha: 'b'.repeat(40),
        truncated: false,
        tree: ['demo', 'grill-me', 'unreviewed'].map((name) => ({ path: `${name}/SKILL.md`, type: 'blob' }))
      })
    }],
    [`https://raw.githubusercontent.com/amitkuzi/skills/${commitSha}/demo/SKILL.md`, {
      ok: true,
      text: async () => '---\nname: demo\ndescription: Demo description\n---\n'
    }]
  ]);

  try {
    const options = {
      rootDir,
      fetchImpl: async (url) => responses.get(url) || { ok: false, status: 404 }
    };
    await syncSkills(options);
    const index = await readFile(join(rootDir, 'index.html'), 'utf8');
    const catalogue = JSON.parse(await readFile(join(rootDir, 'skills.json'), 'utf8'));

    await syncSkills(options);
    const repeatedIndex = await readFile(join(rootDir, 'index.html'), 'utf8');

    assert.match(index, /Demo description/);
    assert.equal(repeatedIndex, index);
    assert.equal(catalogue.sourceCommit, commitSha);
    assert.equal(catalogue.branch, 'main');
    assert.deepEqual(catalogue.skills.map((skill) => skill.id), ['demo']);
    assert.doesNotMatch(index, /grill-me|unreviewed/);
    assert.equal(catalogue.skills[0].repo, 'https://github.com/amitkuzi/skills/tree/main/demo');
    assert.match(index, /<b>main<\/b>/);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('loadPublicSkills rejects an invalid commit before fetching a tree', async () => {
  const urls = [];
  await assert.rejects(loadPublicSkills(async (url) => {
    urls.push(url);
    return { ok: true, json: async () => ({}) };
  }, ['demo']), /no valid commit SHA/);
  assert.deepEqual(urls, ['https://api.github.com/repos/amitkuzi/skills/commits/main']);
});


test('missing or invalid review fails closed', async () => {
  for (const reviewed of [undefined, [], ['demo', 'demo'], ['../unsafe']]) {
    await assert.rejects(loadPublicSkills(() => { throw new Error('must not fetch'); }, reviewed), /reviewed skill/);
  }
});

test('a missing reviewed skill preserves existing HTML and JSON', async () => {
  const rootDir = await mkdtemp(join(tmpdir(), 'missing-skill-'));
  try {
    await writeFile(join(rootDir, 'index.html'), 'existing page');
    await writeFile(join(rootDir, 'skills.json'), 'existing catalogue');
    await writeFile(join(rootDir, 'skills-reviewed.json'), JSON.stringify({ skills: ['missing'] }));
    await assert.rejects(syncSkills({ rootDir, fetchImpl: async (url) => ({
      ok: true, json: async () => url.includes('/commits/') ? { sha: 'a'.repeat(40) } : { tree: [] }
    }) }), /Reviewed skills are missing/);
    assert.equal(await readFile(join(rootDir, 'index.html'), 'utf8'), 'existing page');
    assert.equal(await readFile(join(rootDir, 'skills.json'), 'utf8'), 'existing catalogue');
  } finally { await rm(rootDir, { recursive: true, force: true }); }
});

test('the token goes to the GitHub API only, and a rate-limited request reports its quota', async () => {
  const calls = [];
  const fetchImpl = async (url, { headers }) => {
    calls.push([new URL(url).host, headers.Authorization]);
    return {
      ok: true,
      json: async () => url.includes('/commits/') ? { sha: 'a'.repeat(40) } : { tree: [{ path: 'demo/SKILL.md', type: 'blob' }] },
      text: async () => '---\nname: demo\ndescription: Demo\n---\n'
    };
  };
  await loadPublicSkills(fetchImpl, ['demo'], {}, 'test-token');
  assert.deepEqual(calls, [
    ['api.github.com', 'Bearer test-token'],
    ['api.github.com', 'Bearer test-token'],
    ['raw.githubusercontent.com', undefined]
  ]);

  await assert.rejects(loadPublicSkills(async () => ({
    ok: false, status: 403, headers: new Headers({ 'x-ratelimit-remaining': '0' })
  }), ['demo']), /403, rate limit remaining: 0/);
});
