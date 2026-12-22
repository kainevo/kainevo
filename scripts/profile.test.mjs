// Run with: node --test scripts/
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getData } from './profile.mjs'

const DAY = 86_400_000
const now = Date.parse('2026-06-30T12:00:00Z')
const repo = (id, login, isInOrganization, isFork = false) => ({
  id, isFork, isInOrganization, owner: { login },
  languages: { totalSize: 10, edges: [{ size: 10, node: { name: 'Java' } }] }
})

test('merges tokens without double counting, forks or strangers’ repositories', async t => {
  process.env.GITHUB_TOKEN = 'actions'
  process.env.STATS_TOKENS = 'personal org'
  const used = new Set()
  t.mock.method(globalThis, 'fetch', async (_, { headers, body }) => {
    const token = headers.Authorization.slice(7)
    const { query, variables } = JSON.parse(body)
    used.add(token)
    let user
    if (query.includes('Calendar')) {
      const contributionDays = Array.from({ length: 365 }, (_, i) => ({
        date: new Date(now - (364 - i) * DAY).toISOString().slice(0, 10), contributionCount: 1
      }))
      user = { contributionsCollection: { contributionCalendar: { weeks: [{ contributionDays }] } } }
    } else if (query.includes('repositoriesContributedTo')) {
      const nodes = [null, repo('stranger', 'someone', false), repo('org-public', 'acme', true)]
      if (token === 'org') nodes.push(repo('org-private', 'acme', true))
      user = { page: { nodes, pageInfo: { hasNextPage: false } } }
    } else {
      const nodes = variables.after ? [repo('second-page', 'kainevo', false)] : [repo('own', 'Kainevo', false), repo('fork', 'kainevo', false, true)]
      user = { page: { nodes, pageInfo: { hasNextPage: !variables.after, endCursor: 'next' } } }
    }
    return Response.json({ data: { user } })
  })
  const data = await getData('kainevo', now)
  assert.equal(data.repos, 4) // own, second-page, org-public, org-private
  assert.deepEqual([...used], ['actions', 'personal', 'org'])
  assert.equal(data.total, 365)

  used.clear()
  process.env.STATS_TOKENS = ' '
  await getData('kainevo', now)
  assert.deepEqual([...used], ['actions'])
})
