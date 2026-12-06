'use strict';

const http = require('node:http');
const crypto = require('node:crypto');

const DEFAULT_ORIGINS = [
  'https://pjxc-yang9264.github.io',
  'http://localhost:8123',
  'http://127.0.0.1:8123'
];
const MAX_JSON_BYTES = 64 * 1024;
const MAX_ASSET_JSON_BYTES = 15 * 1024 * 1024;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_ATTACHMENTS = 6;
const ALLOWED_TYPES = new Set(['问题', '建议']);
const ALLOWED_FILE_TYPES = new Set([
  'image/jpeg', 'image/png', 'image/gif', 'image/webp',
  'application/pdf', 'text/plain', 'application/zip'
]);
const buckets = new Map();
const TIMELINE_QUERY = `
  query Timeline($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) {
      issue(number: $number) {
        timelineItems(first: 100, itemTypes: [
          CLOSED_EVENT, REOPENED_EVENT, LABELED_EVENT, UNLABELED_EVENT,
          RENAMED_TITLE_EVENT, MARKED_AS_DUPLICATE_EVENT, UNMARKED_AS_DUPLICATE_EVENT
        ]) {
          nodes {
            __typename
            ... on ClosedEvent { createdAt stateReason actor { login } }
            ... on ReopenedEvent { createdAt actor { login } }
            ... on LabeledEvent { createdAt actor { login } label { name } }
            ... on UnlabeledEvent { createdAt actor { login } label { name } }
            ... on RenamedTitleEvent { createdAt actor { login } previousTitle currentTitle }
            ... on MarkedAsDuplicateEvent { createdAt actor { login } }
            ... on UnmarkedAsDuplicateEvent { createdAt actor { login } }
          }
        }
      }
    }
  }
`;

function text(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function envOrigins(env) {
  return text(env.ALLOWED_ORIGINS, 4096)
    ? env.ALLOWED_ORIGINS.split(',').map(v => v.trim()).filter(Boolean)
    : DEFAULT_ORIGINS;
}

function corsHeaders(req, env) {
  const origin = req.headers.origin;
  const allowed = envOrigins(env);
  const headers = {
    'Access-Control-Allow-Methods': 'GET,POST,PATCH,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,X-Maintainer-Key',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };
  if (origin && allowed.includes(origin)) headers['Access-Control-Allow-Origin'] = origin;
  return headers;
}

function send(res, status, data, headers = {}) {
  const body = data === null ? '' : JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers
  });
  res.end(body);
}

function fail(res, status, message, headers) {
  send(res, status, { message }, headers);
}

async function readJson(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      const err = new Error('请求内容过大');
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch (_) {
    const err = new Error('请求 JSON 格式错误');
    err.status = 400;
    throw err;
  }
}

function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown')
    .split(',')[0].trim();
}

function rateLimit(req, kind) {
  const write = kind === 'write';
  const windowMs = write ? 10 * 60 * 1000 : 60 * 1000;
  const max = write ? 20 : 120;
  const key = `${kind}:${clientIp(req)}`;
  const now = Date.now();
  let bucket = buckets.get(key);
  if (!bucket || now - bucket.start >= windowMs) bucket = { start: now, count: 0 };
  bucket.count += 1;
  buckets.set(key, bucket);
  if (buckets.size > 5000) {
    for (const [k, v] of buckets) if (now - v.start >= windowMs) buckets.delete(k);
  }
  return bucket.count <= max;
}

async function gh(env, method, path, body) {
  if (!env.GITHUB_TOKEN) {
    const err = new Error('服务端尚未配置 GitHub Token');
    err.status = 503;
    throw err;
  }
  const owner = env.GITHUB_OWNER || 'pjxc-yang9264';
  const repo = env.GITHUB_REPO || 'pjxc';
  const response = await fetch(`https://api.github.com/repos/${owner}/${repo}${path}`, {
    method,
    headers: {
      'Accept': 'application/vnd.github+json',
      'Authorization': `Bearer ${env.GITHUB_TOKEN}`,
      'User-Agent': 'pjxc-feedback-proxy',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30000)
  });
  let data = null;
  if (response.status !== 204) {
    try { data = await response.json(); } catch (_) {}
  }
  if (!response.ok) {
    const err = new Error((data && data.message) || `GitHub API HTTP ${response.status}`);
    err.status = response.status >= 400 && response.status < 500 ? response.status : 502;
    throw err;
  }
  return data;
}

async function gql(env, query, variables) {
  if (!env.GITHUB_TOKEN) {
    const err = new Error('服务端尚未配置 GitHub Token');
    err.status = 503;
    throw err;
  }
  const response = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: {
      'Accept': 'application/json',
      'Authorization': `Bearer ${env.GITHUB_TOKEN}`,
      'Content-Type': 'application/json',
      'User-Agent': 'pjxc-feedback-proxy'
    },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(30000)
  });
  let data = null;
  try { data = await response.json(); } catch (_) {}
  if (!response.ok || (data && Array.isArray(data.errors) && data.errors.length)) {
    const message = data && data.errors && data.errors[0] && data.errors[0].message;
    const err = new Error(message || `GitHub GraphQL HTTP ${response.status}`);
    err.status = response.status === 401 ? 401 : 502;
    throw err;
  }
  return (data && data.data) || {};
}

async function feedbackIssue(env, id) {
  if (!Number.isInteger(id) || id < 1) {
    const err = new Error('反馈编号无效');
    err.status = 400;
    throw err;
  }
  const issue = await gh(env, 'GET', `/issues/${id}`);
  if (issue.pull_request || !(issue.labels || []).some(l => l.name === 'feedback')) {
    const err = new Error('反馈不存在');
    err.status = 404;
    throw err;
  }
  return issue;
}

function hasMaintainerKey(req, env) {
  const expected = text(env.MAINTAINER_KEY, 256);
  if (!expected) return false;
  const actual = Buffer.from(String(req.headers['x-maintainer-key'] || ''));
  const target = Buffer.from(expected);
  return actual.length === target.length && crypto.timingSafeEqual(actual, target);
}

function requireMaintainer(req, env) {
  if (!env.MAINTAINER_KEY) {
    const err = new Error('服务端尚未配置维护者密钥');
    err.status = 503;
    throw err;
  }
  if (!hasMaintainerKey(req, env)) {
    const err = new Error('维护者密钥无效');
    err.status = 401;
    throw err;
  }
}

function cleanCommentBody(value) {
  return text(value, 8000)
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!--|-->/g, '')
    .trim().slice(0, 4000);
}

function buildCommentBody(body, author, role) {
  const metadata = JSON.stringify({ author, role }).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
  return `${body}\n\n<!--feedback-comment:${metadata}-->`;
}

async function postNotification(url, body, headers = {}) {
  const target = new URL(url);
  if (!['https:', 'http:'].includes(target.protocol)) throw new Error('通知地址协议无效');
  const response = await fetch(target, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'pjxc-feedback-proxy', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) throw new Error(`通知服务 HTTP ${response.status}`);
}

async function deliverNotifications(env, event) {
  const deliveries = [];
  const webhookUrl = text(env.NOTIFY_WEBHOOK_URL, 2048);
  if (webhookUrl) deliveries.push(postNotification(webhookUrl, event));

  const resendKey = text(env.RESEND_API_KEY, 256);
  const to = text(env.NOTIFY_EMAIL, 320);
  const from = text(env.NOTIFY_FROM_EMAIL, 320);
  if (resendKey && to && from) {
    const names = {
      'feedback.created': '新反馈',
      'comment.created': '新评论',
      'status.changed': '状态更新'
    };
    const subject = `[破界新程反馈] ${names[event.event] || '反馈通知'} #${event.feedback.id} ${event.feedback.title}`;
    const lines = [subject, `链接：${event.feedback.url}`];
    if (event.actor) lines.push(`操作者：${event.actor}`);
    if (event.status) lines.push(`状态：${event.status}`);
    if (event.content) lines.push(`内容：\n${event.content}`);
    deliveries.push(postNotification('https://api.resend.com/emails', {
      from, to: [to], subject, text: lines.join('\n')
    }, { Authorization: `Bearer ${resendKey}` }));
  }
  await Promise.all(deliveries);
}

function notify(env, kind, issue, details = {}) {
  const owner = env.GITHUB_OWNER || 'pjxc-yang9264';
  const repo = env.GITHUB_REPO || 'pjxc';
  const event = {
    event: kind,
    feedback: {
      id: issue.number,
      title: issue.title,
      url: issue.html_url || `https://github.com/${owner}/${repo}/issues/${issue.number}`
    },
    ...details
  };
  deliverNotifications(env, event).catch(err => {
    console.error('Notification failed:', err.message);
  });
}

function buildBody(type, data) {
  let md = '';
  if (data.project) md += `**使用项目：** ${data.project}\n\n`;
  md += `**提交者：** ${data.author || '匿名用户'}\n\n`;
  if (type === '问题') {
    if (data.steps) md += `**复现步骤**\n${data.steps}\n\n`;
    if (data.expected) md += `**期望结果**\n${data.expected}\n\n`;
    if (data.actual) md += `**实际结果**\n${data.actual}\n\n`;
    if (data.frequency) md += `**出现频率：** ${data.frequency}\n\n`;
    if (data.env) md += `**运行环境：** ${data.env}\n\n`;
  } else {
    if (data.suggestion) md += `**期望的内容**\n${data.suggestion}\n\n`;
    if (data.reason) md += `**缘由**\n${data.reason}\n\n`;
  }
  if (data.attachments.length) {
    md += '**附件**\n';
    for (const f of data.attachments) {
      if (f.type.startsWith('image/')) md += `![ ${f.name}](${f.url})\n`;
      else md += `- [${f.name}](${f.url})\n`;
    }
    md += '\n';
  }
  return `${md}<!--feedback-data:${JSON.stringify(data)}-->`;
}

function cleanFeedbackInput(input, env) {
  const title = text(input.title, 120);
  const type = text(input.type, 8);
  if (!title) {
    const err = new Error('标题不能为空');
    err.status = 400;
    throw err;
  }
  if (!ALLOWED_TYPES.has(type)) {
    const err = new Error('反馈类型无效');
    err.status = 400;
    throw err;
  }
  const raw = input.data && typeof input.data === 'object' ? input.data : {};
  const attachments = Array.isArray(raw.attachments) ? raw.attachments.slice(0, MAX_ATTACHMENTS) : [];
  const cleanAttachments = attachments.map(f => {
    const name = text(f.name, 120);
    const type = text(f.type, 80);
    const url = text(f.url, 1000);
    const prefix = `https://raw.githubusercontent.com/${env.GITHUB_OWNER || 'pjxc-yang9264'}/${env.GITHUB_REPO || 'pjxc'}/`;
    if (!name || !ALLOWED_FILE_TYPES.has(type) || !url.startsWith(prefix)) {
      const err = new Error('附件信息无效');
      err.status = 400;
      throw err;
    }
    return { name, type, url };
  });
  const data = {
    author: text(raw.author, 40) || '匿名用户',
    project: text(raw.project, 80),
    attachments: cleanAttachments
  };
  if (type === '问题') {
    data.steps = text(raw.steps, 5000);
    data.expected = text(raw.expected, 5000);
    data.actual = text(raw.actual, 5000);
    data.frequency = text(raw.frequency, 20) || '每次';
    data.env = text(raw.env, 200);
  } else {
    data.suggestion = text(raw.suggestion, 8000);
    data.reason = text(raw.reason, 5000);
  }
  return { title, type, data };
}

async function route(req, res, env) {
  const headers = corsHeaders(req, env);
  if (req.method === 'OPTIONS') return send(res, 204, null, headers);
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/healthz' && req.method === 'GET') {
    return send(res, 200, { ok: true }, headers);
  }
  if (!url.pathname.startsWith('/api/')) return fail(res, 404, '接口不存在', headers);

  if (!rateLimit(req, req.method === 'GET' ? 'read' : 'write')) {
    return fail(res, 429, '请求过于频繁，请稍后再试', headers);
  }

  if (url.pathname === '/api/feedback' && req.method === 'GET') {
    const issues = await gh(env, 'GET', '/issues?labels=feedback&state=all&per_page=100&sort=created&direction=desc');
    return send(res, 200, issues.filter(i => !i.pull_request), headers);
  }

  if (url.pathname === '/api/feedback' && req.method === 'POST') {
    const input = cleanFeedbackInput(await readJson(req, MAX_JSON_BYTES), env);
    const issue = await gh(env, 'POST', '/issues', {
      title: input.title,
      body: buildBody(input.type, input.data),
      labels: ['feedback', input.type]
    });
    notify(env, 'feedback.created', issue, {
      actor: input.data.author,
      content: input.type === '问题' ? input.data.actual : input.data.suggestion
    });
    return send(res, 201, issue, headers);
  }

  if (url.pathname === '/api/assets' && req.method === 'POST') {
    const input = await readJson(req, MAX_ASSET_JSON_BYTES);
    const name = text(input.name, 120);
    const type = text(input.type, 80);
    const dataUrl = typeof input.dataUrl === 'string' ? input.dataUrl : '';
    const match = /^data:([^;]+);base64,([A-Za-z0-9+/=\r\n]+)$/.exec(dataUrl);
    if (!name || !ALLOWED_FILE_TYPES.has(type) || !match || match[1] !== type) {
      return fail(res, 400, '附件格式不受支持', headers);
    }
    const buffer = Buffer.from(match[2], 'base64');
    if (!buffer.length || buffer.length > MAX_FILE_BYTES) {
      return fail(res, 413, '附件为空或超过 10MB', headers);
    }
    const safeName = name.replace(/[^\w.\-]+/g, '_').slice(0, 60) || 'file';
    const path = `feedback-assets/${Date.now()}_${crypto.randomBytes(3).toString('hex')}_${safeName}`;
    const result = await gh(env, 'PUT', `/contents/${encodeURIComponent(path)}`, {
      message: `反馈附件：${name}`,
      content: buffer.toString('base64')
    });
    return send(res, 201, { name, type, url: result.content.download_url }, headers);
  }

  if (url.pathname === '/api/maintainer' && req.method === 'GET') {
    requireMaintainer(req, env);
    return send(res, 200, { ok: true }, headers);
  }

  let match = /^\/api\/feedback\/(\d+)\/timeline$/.exec(url.pathname);
  if (match && req.method === 'GET') {
    const id = Number(match[1]);
    await feedbackIssue(env, id);
    const data = await gql(env, TIMELINE_QUERY, {
      owner: env.GITHUB_OWNER || 'pjxc-yang9264',
      repo: env.GITHUB_REPO || 'pjxc',
      number: id
    });
    const issue = data && data.repository && data.repository.issue;
    const nodes = (issue && issue.timelineItems && issue.timelineItems.nodes) || [];
    const events = [];
    for (const node of nodes) {
      const event = {
        type: '',
        actor: (node.actor && node.actor.login) || '',
        createdAt: node.createdAt || ''
      };
      switch (node.__typename) {
        case 'ClosedEvent':
          event.type = 'closed';
          if (node.stateReason) event.stateReason = String(node.stateReason).toLowerCase();
          break;
        case 'ReopenedEvent':
          event.type = 'reopened';
          break;
        case 'LabeledEvent':
          event.type = 'labeled';
          break;
        case 'UnlabeledEvent':
          event.type = 'unlabeled';
          break;
        case 'RenamedTitleEvent':
          event.type = 'renamed';
          break;
        case 'MarkedAsDuplicateEvent':
          event.type = 'duplicate';
          break;
        case 'UnmarkedAsDuplicateEvent':
          event.type = 'unduplicate';
          break;
        default:
          continue;
      }
      if (node.label && node.label.name) event.label = node.label.name;
      if (node.previousTitle !== undefined) event.from = node.previousTitle;
      if (node.currentTitle !== undefined) event.to = node.currentTitle;
      events.push(event);
    }
    events.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
    return send(res, 200, events, headers);
  }

  match = /^\/api\/feedback\/(\d+)\/comments$/.exec(url.pathname);
  if (match && req.method === 'GET') {
    const id = Number(match[1]);
    await feedbackIssue(env, id);
    const comments = await gh(env, 'GET', `/issues/${id}/comments?per_page=100`);
    return send(res, 200, comments, headers);
  }

  if (match && req.method === 'POST') {
    const id = Number(match[1]);
    const maintainer = req.headers['x-maintainer-key'] !== undefined;
    if (maintainer) requireMaintainer(req, env);
    const issue = await feedbackIssue(env, id);
    const input = await readJson(req, MAX_JSON_BYTES);
    const body = cleanCommentBody(input.body);
    if (!body) return fail(res, 400, '评论内容不能为空', headers);
    const role = maintainer ? 'maintainer' : 'visitor';
    const author = maintainer ? '维护者' : (text(input.author, 40) || '匿名用户');
    const comment = await gh(env, 'POST', `/issues/${id}/comments`, {
      body: buildCommentBody(body, author, role)
    });
    notify(env, 'comment.created', issue, { actor: author, content: body });
    return send(res, 201, comment, headers);
  }

  match = /^\/api\/feedback\/(\d+)\/status$/.exec(url.pathname);
  if (match && req.method === 'PATCH') {
    requireMaintainer(req, env);
    const id = Number(match[1]);
    const issue = await feedbackIssue(env, id);
    const input = await readJson(req, 1024);
    if (!['open', 'processing', 'completed', 'not_planned'].includes(input.status)) {
      return fail(res, 400, '反馈状态无效', headers);
    }
    const labels = (issue.labels || []).map(l => typeof l === 'string' ? l : l.name)
      .filter(name => name && name !== '处理中');
    if (input.status === 'processing') labels.push('处理中');
    const update = { labels };
    if (input.status === 'open' || input.status === 'processing') update.state = 'open';
    else {
      update.state = 'closed';
      update.state_reason = input.status;
    }
    const updated = await gh(env, 'PATCH', `/issues/${id}`, update);
    notify(env, 'status.changed', updated, { actor: '维护者', status: input.status });
    return send(res, 200, updated, headers);
  }

  match = /^\/api\/feedback\/(\d+)\/mark$/.exec(url.pathname);
  if (match && req.method === 'POST') {
    requireMaintainer(req, env);
    const id = Number(match[1]);
    const issue = await feedbackIssue(env, id);
    const input = await readJson(req, 1024);
    const hasPinned = typeof input.pinned === 'boolean';
    const hasFeatured = typeof input.featured === 'boolean';
    if (!hasPinned && !hasFeatured) return fail(res, 400, '缺少置顶或精选参数', headers);
    const current = (issue.labels || [])
      .map(l => typeof l === 'string' ? l : l.name)
      .filter(Boolean);
    const labels = current.filter(name => name !== '置顶' && name !== '精选');
    const pinned = hasPinned ? input.pinned === true : current.includes('置顶');
    const featured = hasFeatured ? input.featured === true : current.includes('精选');
    if (pinned) labels.push('置顶');
    if (featured) labels.push('精选');
    const updated = await gh(env, 'PATCH', `/issues/${id}`, { labels });
    return send(res, 200, updated, headers);
  }

  match = /^\/api\/feedback\/(\d+)\/reactions$/.exec(url.pathname);
  if (match && req.method === 'POST') {
    const id = Number(match[1]);
    await feedbackIssue(env, id);
    const input = await readJson(req, 1024);
    if (input.content !== '+1') return fail(res, 400, '仅支持 +1 点赞', headers);
    const reaction = await gh(env, 'POST', `/issues/${id}/reactions`, { content: '+1' });
    return send(res, 201, reaction, headers);
  }

  return fail(res, 404, '接口不存在', headers);
}

function createApp(env = process.env) {
  return async (req, res) => {
    try {
      await route(req, res, env);
    } catch (err) {
      const headers = corsHeaders(req, env);
      const status = Number.isInteger(err.status) ? err.status : 500;
      if (status >= 500) console.error('Request failed:', err.message);
      fail(res, status, status >= 500 ? '服务暂时不可用，请稍后重试' : err.message, headers);
    }
  };
}

function createServer(env = process.env) {
  return http.createServer(createApp(env));
}

if (require.main === module) {
  const port = Number(process.env.PORT || 8000);
  createServer().listen(port, '0.0.0.0', () => {
    console.log(`Feedback proxy listening on 0.0.0.0:${port}`);
  });
}

module.exports = { createApp, createServer, buildBody };
