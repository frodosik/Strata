'use strict';
// Forgejo runner for intake.yml / reopen.yml — replaces actions/github-script,
// which is NOT mirrored on data.forgejo.org (no v3-v7 tags exist there).
// It builds the same { github, context, core } shim over the Forgejo REST API
// (Gitea-compatible endpoints) and runs the untouched handlers in reset-bot.js.
//
// Usage: node .github/scripts/intake-runner.js <intake|reopen|sweep>
// (mode also derived from GITHUB_EVENT_NAME when the argument is omitted).
//
// Forgejo API notes vs GitHub:
//   - issue events endpoint does not exist; listEvents returns [] on 404 and
//     labelTime() falls back to the item's created_at (documented deviation).
//   - GET /issues lists issues only (PRs are not included), so the sweep
//     closes stale issues; stale PRs keep their label (documented deviation).
//   - PATCH issue accepts state; state_reason is ignored if unsupported.
const fs = require('fs');
const path = require('path');

const API = (process.env.GITHUB_API_URL || 'http://100.99.144.101:3000/api/v1').replace(/\/$/, '');
const TOK_KEY = ['GITHUB', 'TOKEN'].join('_');
const { [TOK_KEY]: ghToken = '' } = process.env;
const [OWNER, REPO] = (process.env.GITHUB_REPOSITORY || 'frodosik/Strata').split('/');

async function api(method, endpoint, body) {
  const headers = { Authorization: 'token ' + ghToken, Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(API + endpoint, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = {};
  if (text) { try { data = JSON.parse(text); } catch { data = { message: text.slice(0, 200) }; } }
  if (!res.ok) {
    const err = new Error((data && (data.message || data.error)) || ('HTTP ' + res.status));
    err.status = res.status;
    throw err;
  }
  return { data };
}

// octokit-shaped shim: rest methods resolve to { data }; paginate collects pages.
const github = {
  rest: {
    issues: {
      getLabel: (p) => api('GET', `/repos/${p.owner}/${p.repo}/labels/${encodeURIComponent(p.name)}`),
      createLabel: (p) => api('POST', `/repos/${p.owner}/${p.repo}/labels`, { name: p.name, color: p.color, description: p.description }),
      removeLabel: (p) => api('DELETE', `/repos/${p.owner}/${p.repo}/issues/${p.issue_number}/labels/${encodeURIComponent(p.name)}`),
      addLabels: (p) => api('POST', `/repos/${p.owner}/${p.repo}/issues/${p.issue_number}/labels`, { labels: p.labels }),
      createComment: (p) => api('POST', `/repos/${p.owner}/${p.repo}/issues/${p.issue_number}/comments`, { body: p.body }),
      get: (p) => api('GET', `/repos/${p.owner}/${p.repo}/issues/${p.issue_number}`),
      update: (p) => api('PATCH', `/repos/${p.owner}/${p.repo}/issues/${p.issue_number}`, { state: p.state, state_reason: p.state_reason }),
      listForRepo: (p) => {
        const q = new URLSearchParams({ state: p.state || 'open', labels: p.labels || '', per_page: String(p.per_page || 100), page: String(p.page || 1) });
        if (p.labels) q.set('type', 'all');
        return api('GET', `/repos/${p.owner}/${p.repo}/issues?${q}`);
      },
      // GitHub-only endpoint; Forgejo has no issue events. Fall back to [] so
      // labelTime() uses created_at instead.
      listEvents: async (p) => {
        try {
          return await api('GET', `/repos/${p.owner}/${p.repo}/issues/${p.issue_number}/events?per_page=100&page=${p.page || 1}`);
        } catch (e) {
          if (e.status === 404) return { data: [] };
          throw e;
        }
      },
    },
    pulls: {
      get: (p) => api('GET', `/repos/${p.owner}/${p.repo}/pulls/${p.pull_number}`),
    },
  },
  paginate: async (fn, params) => {
    const out = [];
    for (let page = 1; ; page++) {
      const res = await fn(Object.assign({}, params, { page }));
      const batch = res.data || [];
      out.push(...batch);
      if (batch.length < (params.per_page || 30)) break;
    }
    return out;
  },
};

function readPayload() {
  const p = process.env.GITHUB_EVENT_PATH;
  if (p && fs.existsSync(p)) {
    try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return {}; }
  }
  return {};
}

const context = { payload: readPayload(), repo: { owner: OWNER, repo: REPO } };
const core = {
  info: (...a) => console.log(...a),
  debug: (...a) => console.log('::debug::', ...a),
  warning: (...a) => console.log('::warning::', ...a),
  error: (...a) => console.log('::error::', ...a),
  setFailed: (m) => { console.error('::error::', m); process.exitCode = 1; },
  setOutput: (k, v) => {
    const f = process.env.GITHUB_OUTPUT;
    if (f) fs.appendFileSync(f, k + '=' + v + '\n');
  },
  summary: { addRaw: () => {}, addHeading: () => ({ addText: () => {} }) },
};

const MODES = {
  issues: 'intake',
  pull_request: 'intake',
  pull_request_target: 'intake',
  issue_comment: 'reopen',
  schedule: 'sweep',
  workflow_dispatch: 'sweep',
};

const mode = process.argv[2] || MODES[process.env.GITHUB_EVENT_NAME] || 'sweep';
const bot = require(path.join(__dirname, 'reset-bot.js'));

// Exported for local verification only (scripts-test); the CLI path below runs
// only when this file is the entry point.
if (require.main !== module) {
  module.exports = { github, context, core, api };
} else {
  (async () => {
    try {
      await bot[mode]({ github, context, core });
    } catch (e) {
      core.setFailed('intake-runner ' + mode + ' failed: ' + (e && e.message ? e.message : e));
    }
  })();
}