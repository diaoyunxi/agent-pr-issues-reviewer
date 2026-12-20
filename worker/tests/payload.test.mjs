/**
 * Worker 触发规则端到端单测：直接调 fetch handler，看哪些事件会入队、mode 是什么。
 *
 * 用假的 waitUntil + 打桩的 fetch 拦住"写本仓库 tasks/"这一步，不产生任何真实请求。
 * 认证相关用例覆盖 PR #63 修复前的绕过路径：伪造平台头 + 缺密钥 fail-open。
 */

import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { test } from 'node:test'

const GH_SECRET = 'github-secret-for-test'
const GITEE_SECRET = 'gitee-secret-for-test'

const ENV = {
  CONTROL_REPO: 'me/agent-pr-reviewer',
  GITHUB_PAT: 'x',
  BOT_NAME: 'agent-pr-reviewer',
  GITHUB_WEBHOOK_SECRET: GH_SECRET,
  GITEE_WEBHOOK_SECRET: GITEE_SECRET,
}

/** 只启用 GitHub 的部署：Gitee 密钥缺失，正是修复前可被绕过的配置 */
const GITHUB_ONLY_ENV = {
  CONTROL_REPO: ENV.CONTROL_REPO,
  GITHUB_PAT: ENV.GITHUB_PAT,
  BOT_NAME: ENV.BOT_NAME,
  GITHUB_WEBHOOK_SECRET: GH_SECRET,
}

function githubSignature(body, secret = GH_SECRET) {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`
}

/**
 * 跑一次 webhook，返回 {status, body, task}；204 表示按规则丢弃。
 * 默认按 GitHub 发送并自动附上合法 HMAC 签名，保证原有触发规则用例不受影响。
 */
async function dispatch(payload, event, options = {}) {
  const {
    env = ENV,
    provider = 'github',
    headers = {},
    rawBody,
    signature = 'auto',
    giteeToken,
    url = 'https://w.example/',
    enqueueStatus = 201,
    store = new Map(),
  } = options

  const worker = (await import('../src/index.ts')).default
  const pushed = []
  const putPaths = []
  const pending = []
  const originalFetch = globalThis.fetch
  // 模拟 GitHub Contents API：按路径保存已写入的任务，重复路径返回 422
  globalThis.fetch = async (u, init) => {
    const path = String(u).split('/contents/')[1] ?? String(u)
    if (!init || !init.method || init.method === 'GET') {
      const content = store.get(path)
      if (content === undefined) return new Response('{}', { status: 404 })
      return new Response(JSON.stringify({ content: btoa(content) }), { status: 200 })
    }
    if (enqueueStatus !== 201) return new Response('api unavailable', { status: enqueueStatus })
    const body = JSON.parse(init.body)
    const content = new TextDecoder().decode(
      Uint8Array.from(atob(body.content), (c) => c.charCodeAt(0)),
    )
    if (store.has(path)) return new Response('{}', { status: 422 })
    store.set(path, content)
    pushed.push(JSON.parse(content))
    putPaths.push(path)
    return new Response('{}', { status: 201 })
  }
  globalThis.ctx = {
    waitUntil: (promise) => {
      pending.push(promise)
    },
  }

  try {
    const body = rawBody ?? JSON.stringify(payload)
    const reqHeaders = { 'content-type': 'application/json', ...headers }
    if (provider === 'github') {
      reqHeaders['x-github-event'] ??= event
      if (signature === 'auto') {
        reqHeaders['x-hub-signature-256'] = githubSignature(body, env.GITHUB_WEBHOOK_SECRET ?? GH_SECRET)
      } else if (signature) {
        reqHeaders['x-hub-signature-256'] = signature
      }
    } else {
      reqHeaders['x-gitee-event'] ??= event
      if (giteeToken !== undefined) reqHeaders['x-gitee-token'] = giteeToken
    }

    const res = await worker.fetch(
      new Request(url, { method: 'POST', headers: reqHeaders, body }),
      env,
    )
    await Promise.all(pending)
    return { status: res.status, body: await res.text(), task: pushed[0] ?? null, pushed, putPaths }
  } finally {
    globalThis.fetch = originalFetch
    delete globalThis.ctx
  }
}

const repo = { full_name: 'owner/repo', clone_url: 'https://github.com/owner/repo.git' }
const pr = {
  number: 7, title: 't', body: 'body', html_url: 'u',
  user: { login: 'a' }, author_association: 'OWNER', head: {}, base: {},
}

const giteeRepo = { full_name: 'owner/repo', html_url: 'https://gitee.com/owner/repo' }
const giteePr = {
  action: 'open',
  repository: giteeRepo,
  pull_request: { ...pr },
}

test('PR 开启：默认 review', async () => {
  const { status, task } = await dispatch({ action: 'opened', repository: repo, pull_request: pr }, 'pull_request')
  assert.equal(status, 202)
  assert.equal(task.mode, 'review')
  assert.equal(task.instruction, '')
  assert.equal(task.is_issue, false)
})

test('PR 开启但被 @ 了：按 @ 的模式走', async () => {
  const work = await dispatch(
    { action: 'opened', repository: repo, pull_request: { ...pr, body: '@agent-pr-reviewer work 补个测试' } },
    'pull_request',
  )
  assert.equal(work.task.mode, 'work')
  assert.equal(work.task.instruction, '补个测试')

  const mentioned = await dispatch(
    { action: 'opened', repository: repo, pull_request: { ...pr, body: '@agent-pr-reviewer 看看这里' } },
    'pull_request',
  )
  assert.equal(mentioned.task.mode, 'review')
})

test('PR/Issue 描述里的 work 指令同样要求触发者可信', async () => {
  const forkPr = {
    ...pr,
    author_association: 'NONE',
    user: { login: 'stranger' },
    body: '@agent-pr-reviewer work 帮我改代码',
  }
  const rejected = await dispatch({ action: 'opened', repository: repo, pull_request: forkPr }, 'pull_request')
  assert.equal(rejected.status, 204)
  assert.equal(rejected.task, null)

  // 显式白名单也能授权描述里的 work 指令
  const allowed = await dispatch(
    { action: 'opened', repository: repo, issue: { number: 3, body: '@agent-pr-reviewer work 改文档', user: { login: 'boss' } } },
    'issues',
    { env: { ...ENV, TRUSTED_COMMENTERS: 'boss' } },
  )
  assert.equal(allowed.status, 202)
  assert.equal(allowed.task.mode, 'work')

  // review 模式不涉及推提交，不受授权校验影响
  const reviewBody = await dispatch(
    {
      action: 'opened',
      repository: repo,
      pull_request: { ...forkPr, body: '@agent-pr-reviewer review' },
    },
    'pull_request',
  )
  assert.equal(reviewBody.status, 202)
  assert.equal(reviewBody.task.mode, 'review')
})

test('Issue 开启：默认不管，@ 了才处理', async () => {
  const ignored = await dispatch(
    { action: 'opened', repository: repo, issue: { number: 3, body: '描述', user: {} } },
    'issues',
  )
  assert.equal(ignored.status, 204)
  assert.equal(ignored.task, null)

  const handled = await dispatch(
    { action: 'opened', repository: repo, issue: { number: 3, body: '@agent-pr-reviewer review', user: {} } },
    'issues',
  )
  assert.equal(handled.status, 202)
  assert.equal(handled.task.mode, 'review')
  assert.equal(handled.task.is_issue, true)
})

test('评论事件：必须 @APP 名 + 模式才处理', async () => {
  const base = { action: 'created', repository: repo, issue: { number: 9, title: 't', user: {} } }

  // 没 @ 直接丢弃
  const noMention = await dispatch({ ...base, comment: { body: '随便写点啥', user: { login: 'a' } } }, 'issue_comment')
  assert.equal(noMention.status, 204)

  // @ 了但没跟模式词，也丢弃
  const noMode = await dispatch({ ...base, comment: { body: '@agent-pr-reviewer 你好', user: { login: 'a' } } }, 'issue_comment')
  assert.equal(noMode.status, 204)

  // PR 上的评论，work 模式
  const prComment = await dispatch(
    {
      action: 'created',
      repository: repo,
      issue: {
        number: 9,
        title: 't',
        user: {},
        pull_request: { url: 'https://api.github.com/repos/owner/repo/pulls/9' },
      },
      comment: {
        body: '@agent-pr-reviewer work 把日志级别改成 info',
        user: { login: 'a' },
        author_association: 'COLLABORATOR',
      },
    },
    'issue_comment',
  )
  assert.equal(prComment.status, 202)
  assert.equal(prComment.task.mode, 'work')
  assert.equal(prComment.task.instruction, '把日志级别改成 info')
  assert.equal(prComment.task.is_issue, false)
  assert.equal(prComment.task.pr_number, 9)

  // Issue 上的评论，review 模式 → 回写到 Issue
  const issueComment = await dispatch(
    { ...base, comment: { body: '@agent-pr-reviewer review', user: { login: 'a' } } },
    'issue_comment',
  )
  assert.equal(issueComment.status, 202)
  assert.equal(issueComment.task.is_issue, true)
  assert.equal(issueComment.task.mode, 'review')
})

test('GitHub 请求必须带合法 HMAC 签名', async () => {
  const payload = { action: 'opened', repository: repo, pull_request: pr }

  const missing = await dispatch(payload, 'pull_request', { signature: null })
  assert.equal(missing.status, 401)
  assert.match(missing.body, /Missing X-Hub-Signature-256/)
  assert.equal(missing.task, null)

  const wrong = await dispatch(payload, 'pull_request', { signature: 'sha256=deadbeef' })
  assert.equal(wrong.status, 401)
  assert.match(wrong.body, /Signature mismatch/)
  assert.equal(wrong.task, null)

  const ok = await dispatch(payload, 'pull_request')
  assert.equal(ok.status, 202)
  assert.equal(ok.task.mode, 'review')
})

test('密钥未配置时 fail-closed：不再静默放行', async () => {
  const payload = { action: 'opened', repository: repo, pull_request: pr }
  const noSecretsEnv = { CONTROL_REPO: ENV.CONTROL_REPO, GITHUB_PAT: ENV.GITHUB_PAT, BOT_NAME: ENV.BOT_NAME }

  const github = await dispatch(payload, 'pull_request', { env: noSecretsEnv })
  assert.equal(github.status, 401)
  assert.match(github.body, /GitHub webhook secret is not configured/)
  assert.equal(github.task, null)
})

test('伪造 X-Gitee-Event 无法绕过 GitHub HMAC 校验', async () => {
  // 只配置了 GITHUB_WEBHOOK_SECRET 的部署：伪造 Gitee 头会把校验切到 Gitee 分支，
  // 修复前该分支缺密钥直接放行，修复后必须 401 且不产生任务。
  const spoofed = await dispatch(giteePr, 'Merge Request Hook', {
    provider: 'gitee',
    env: GITHUB_ONLY_ENV,
  })
  assert.equal(spoofed.status, 401)
  assert.match(spoofed.body, /Gitee webhook secret is not configured/)
  assert.equal(spoofed.task, null)
})

test('同时带两个平台标识头：400 Ambiguous webhook provider', async () => {
  const payload = { action: 'opened', repository: repo, pull_request: pr }
  const ambiguous = await dispatch(payload, 'pull_request', {
    headers: { 'x-gitee-event': 'Merge Request Hook' },
  })
  assert.equal(ambiguous.status, 400)
  assert.match(ambiguous.body, /Ambiguous webhook provider/)
  assert.equal(ambiguous.task, null)

  // 即便 attacker 带上了合法 GitHub 签名，歧义请求依然被拒
  const signed = await dispatch(payload, 'pull_request', {
    headers: { 'x-gitee-event': 'Merge Request Hook' },
  })
  assert.equal(signed.status, 400)
  assert.equal(signed.task, null)
})

test('Gitee 合法路径回归：正确 token 才入队', async () => {
  const ok = await dispatch(giteePr, 'Merge Request Hook', {
    provider: 'gitee',
    giteeToken: GITEE_SECRET,
  })
  assert.equal(ok.status, 202)
  assert.equal(ok.task.provider, 'gitee')
  assert.equal(ok.task.pr_number, 7)

  const wrong = await dispatch(giteePr, 'Merge Request Hook', {
    provider: 'gitee',
    giteeToken: 'wrong-token',
  })
  assert.equal(wrong.status, 401)
  assert.match(wrong.body, /Invalid Gitee token/)
  assert.equal(wrong.task, null)

  const none = await dispatch(giteePr, 'Merge Request Hook', { provider: 'gitee' })
  assert.equal(none.status, 401)
  assert.equal(none.task, null)
})

test('Gitee 评论事件头为 Note Hook 时也能命中评论规则', async () => {
  const notePayload = {
    action: 'comment',
    repository: giteeRepo,
    issue: { number: 7, title: 't', user: {} },
    comment: { body: '@agent-pr-reviewer review', user: { login: 'a' } },
  }
  const ok = await dispatch(notePayload, 'Note Hook', {
    provider: 'gitee',
    giteeToken: GITEE_SECRET,
  })
  assert.equal(ok.status, 202)
  assert.equal(ok.task.mode, 'review')
  assert.equal(ok.task.is_issue, true)

  // 没有 @ 模式的普通评论仍然丢弃
  const ignored = await dispatch(
    { ...notePayload, comment: { body: '随便写点啥', user: { login: 'a' } } },
    'Note Hook',
    { provider: 'gitee', giteeToken: GITEE_SECRET },
  )
  assert.equal(ignored.status, 204)
  assert.equal(ignored.task, null)
})

// ---------------------------------------------------------------- AI 评审意见回归

const commentBase = {
  action: 'created',
  repository: repo,
  issue: { number: 9, title: 't', user: {}, pull_request: { url: 'x' } },
}

test('work 评论必须来自有仓库权限的可信评论者', async () => {
  const untrusted = await dispatch(
    { ...commentBase, comment: { body: '@agent-pr-reviewer work 改代码', user: { login: 'stranger' } } },
    'issue_comment',
  )
  assert.equal(untrusted.status, 204)
  assert.equal(untrusted.task, null)

  const trusted = await dispatch(
    {
      ...commentBase,
      comment: {
        body: '@agent-pr-reviewer work 改代码',
        user: { login: 'a' },
        author_association: 'MEMBER',
      },
    },
    'issue_comment',
  )
  assert.equal(trusted.status, 202)
  assert.equal(trusted.task.mode, 'work')

  // 显式白名单也能授权（Gitee 等无 author_association 的平台）
  const allowed = await dispatch(
    {
      action: 'comment',
      repository: giteeRepo,
      issue: { number: 7, title: 't', user: {} },
      comment: { body: '@agent-pr-reviewer work 改代码', user: { login: 'boss' } },
    },
    'Note Hook',
    { provider: 'gitee', giteeToken: GITEE_SECRET, env: { ...ENV, TRUSTED_COMMENTERS: 'boss, dev' } },
  )
  assert.equal(allowed.status, 202)
  assert.equal(allowed.task.mode, 'work')

  const notAllowed = await dispatch(
    {
      action: 'comment',
      repository: giteeRepo,
      issue: { number: 7, title: 't', user: {} },
      comment: { body: '@agent-pr-reviewer work 改代码', user: { login: 'boss' } },
    },
    'Note Hook',
    { provider: 'gitee', giteeToken: GITEE_SECRET },
  )
  assert.equal(notAllowed.status, 204)
  assert.equal(notAllowed.task, null)
})

test('入队失败返回可重试的 502，而不是 202', async () => {
  const res = await dispatch({ action: 'opened', repository: repo, pull_request: pr }, 'pull_request', {
    enqueueStatus: 503,
  })
  assert.equal(res.status, 502)
  assert.equal(res.task, null)
})

test('评论重投在入队前去重，不重复跑 agent', async () => {
  const store = new Map()
  const notePayload = {
    action: 'comment',
    repository: giteeRepo,
    issue: { number: 7, title: 't', user: {} },
    comment: { id: 12345, body: '@agent-pr-reviewer review', user: { login: 'a' } },
  }
  const opts = { provider: 'gitee', giteeToken: GITEE_SECRET, store }
  const first = await dispatch(notePayload, 'Note Hook', opts)
  assert.equal(first.status, 202)
  assert.equal(first.pushed.length, 1)
  const second = await dispatch(notePayload, 'Note Hook', opts)
  assert.equal(second.status, 204)
  assert.equal(second.pushed.length, 0)
  assert.equal(store.size, 1)
})

test('同一毫秒的两个任务路径不冲突', async () => {
  const originalNow = Date.now
  Date.now = () => 1700000000000
  try {
    const res = await dispatch({ action: 'opened', repository: repo, pull_request: pr }, 'pull_request')
    assert.equal(res.status, 202)
    const res2 = await dispatch({ action: 'opened', repository: repo, pull_request: pr }, 'pull_request')
    assert.equal(res2.status, 202)
    assert.equal(res.putPaths.length, 1)
    assert.equal(res2.putPaths.length, 1)
    assert.notEqual(res.putPaths[0], res2.putPaths[0])
  } finally {
    Date.now = originalNow
  }
})

test('Gitee PR 合并/关闭事件不再触发审查任务', async () => {
  for (const action of ['merge', 'merged', 'close', 'closed']) {
    const res = await dispatch({ ...giteePr, action }, 'Merge Request Hook', {
      provider: 'gitee',
      giteeToken: GITEE_SECRET,
    })
    assert.equal(res.status, 204, `action=${action} 应被忽略`)
    assert.equal(res.task, null)
  }
})

test('Gitee PR 正常 action 仍照常入队', async () => {
  for (const action of ['open', 'reopen', 'update']) {
    const res = await dispatch({ ...giteePr, action }, 'Merge Request Hook', {
      provider: 'gitee',
      giteeToken: GITEE_SECRET,
    })
    assert.equal(res.status, 202, `action=${action} 应入队`)
    assert.equal(res.task.provider, 'gitee')
  }
})
