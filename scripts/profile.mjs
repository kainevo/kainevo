// Rebuild the profile artwork. STATS_TOKENS (optional, separated by whitespace) adds private and organization repositories.
// Only language totals, a repository count and aggregate calendar counts go into the images, never repository names.
import { mkdir, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

const DAY = 86_400_000
const dateOf = ms => new Date(ms).toISOString().slice(0, 10)
const month = date => new Date(date).toLocaleString('en-GB', { month: 'short', timeZone: 'UTC' })
const short = date => Number(date.slice(8)) + ' ' + month(date)
const full = date => short(date) + ' ' + date.slice(0, 4)
const format = value => value.toLocaleString('en-US')
const daysLabel = n => n === 1 ? '1 day' : n + ' days'
const escape = s => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const repeat = (n, fn) => Array.from({ length: n }, (_, i) => fn(i)).join('')

async function github(query, variables, token = process.env.GITHUB_TOKEN) {
  const result = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'kainevo-profile'
    },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(30000)
  })
  if (!result.ok) throw new Error(`GitHub returned ${result.status}`)
  const { data, errors } = await result.json()
  if (errors?.length || !data?.user) throw new Error(errors?.[0]?.message || 'No GitHub user')
  return data.user
}

async function getData(login, now) {
  const start = dateOf(now - 364 * DAY)
  const end = dateOf(now)
  const { contributionsCollection } = await github(`query Calendar($login: String!, $from: DateTime!, $to: DateTime!) {
    user(login: $login) {
      contributionsCollection(from: $from, to: $to) {
        contributionCalendar { weeks { contributionDays { date contributionCount } } }
      }
    }
  }`, { login, from: start + 'T00:00:00Z', to: new Date(now).toISOString() })
  const weeks = contributionsCollection.contributionCalendar.weeks
  const days = weeks.flatMap(w => w.contributionDays).filter(d => d.date >= start && d.date <= end)
  const activity = summarize(days, start)
  const repos = new Map()
  // A fine-grained token covers one owner, so tokens can overlap on public repositories.
  const tokens = process.env.STATS_TOKENS?.split(/\s+/).filter(Boolean) ?? []
  for (const token of tokens.length ? tokens : [process.env.GITHUB_TOKEN]) {
    for (const source of ['repositories(ownerAffiliations: [OWNER]', 'repositoriesContributedTo(contributionTypes: [COMMIT]']) {
      let after = null
      do {
        const { page } = await github(`query Code($login: String!, $after: String) {
          user(login: $login) {
            page: ${source}, first: 50, after: $after) {
              pageInfo { endCursor hasNextPage }
              nodes {
                id isFork isInOrganization owner { login }
                languages(first: 12, orderBy: {field: SIZE, direction: DESC}) {
                  totalSize
                  edges { size node { name } }
                }
              }
            }
          }
        }`, { login, after }, token)
        for (const repo of page.nodes.filter(Boolean)) { // null: this token cannot see the repository
          const mine = repo.isInOrganization || repo.owner.login.toLowerCase() === login.toLowerCase()
          if (mine && !repo.isFork) repos.set(repo.id, repo)
        }
        after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null
      } while (after)
    }
  }
  return { ...activity, ...languageMix([...repos.values()]) }
}

function summarize(days, start) {
  // Partial weeks stay at the edges, just as on GitHub's Sunday-first calendar.
  if (days.length !== 365) throw new Error(`Expected 365 calendar days, got ${days.length}`)
  const weeks = []
  let total = 0, active = 0, streak = 0, best = 0, peak = 0
  for (const [i, { date, contributionCount: count }] of days.entries()) {
    if (date !== dateOf(Date.parse(start) + i * DAY) || !Number.isSafeInteger(count) || count < 0) {
      throw new Error(`Invalid calendar entry at day ${i}`)
    }
    if (!i || new Date(date).getUTCDay() === 0) weeks.push({ start: date, count: 0 })
    weeks.at(-1).end = date
    weeks.at(-1).count += count
    active += Number(count > 0)
    total += count
    peak = Math.max(peak, count)
    // An unfinished day without contributions does not break yesterday's streak.
    if (count > 0) streak++
    else if (i !== days.length - 1) streak = 0
    best = Math.max(best, streak)
  }
  return { total, active, streak, best, peak, weeks, start, end: days.at(-1).date }
}

function languageMix(repos) {
  const sizes = new Map()
  let total = 0
  for (const { languages } of repos) {
    total += languages.totalSize
    for (const { node, size } of languages.edges) {
      sizes.set(node.name, size + (sizes.get(node.name) ?? 0))
    }
  }
  const languages = [...sizes].sort((a, b) => b[1] - a[1]).slice(0, 5)
  const other = total - languages.reduce((sum, [, size]) => sum + size, 0)
  if (other > 0) languages.push(['Other', other])
  const mix = total ? languages.map(([name, bytes]) => ({ name, share: bytes / total })) : []
  return { mix, repos: repos.length }
}

function svg(width, height, title, body) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img">
<title>${escape(title)}</title>
<style>text{font-family:'Helvetica Neue',Arial,sans-serif;font-variant-numeric:tabular-nums}</style>
${body}
</svg>\n`
}

function stats({ total, active, peak, weeks, streak, best, mix, repos }) {
  const count = weeks.filter(w => w.count).length
  const rows = [['Active days', active], ['Active weeks', count], ['Best day', peak]]
  const palette = ['#ffb478', '#7fe1cd', '#beabff', '#fc85a0', '#8cbeff', '#9895b2']
  const ratio = best ? streak / best : 0
  let offset = 0
  const bar = mix.map(({ share }, i) => {
    const x = offset
    offset += 334 * share
    return `<rect x="${x.toFixed(2)}" width="${(334 * share).toFixed(2)}" height="13" fill="${palette[i]}"/>`
  }).join('')
  const legend = mix.map(({ name, share }, i) => {
    const percent = share < 0.005 ? '&lt;1%' : Math.round(share * 100) + '%'
    const x = (i % 2) * 176
    const y = 140 + 33 * Math.floor(i / 2)
    return `<g transform="translate(${x} ${y})">
      <circle cx="6" cy="-6" r="5" fill="${palette[i]}"/>
      <text x="19" font-size="${name.length > 10 ? 13 : 16}">${escape(name.length > 13 ? name.slice(0, 12) + '…' : name)}</text>
      <text x="158" text-anchor="end" font-size="15" fill="#d0c9e6">${percent}</text>
    </g>`
  }).join('\n')
  const description = `${format(total)} contributions in 365 days, ${active} active days, ${count} active weeks. Current streak ${daysLabel(streak)}, longest ${daysLabel(best)}. Languages by bytes in ${repos} non-fork repositories.`
  return svg(900, 238, description, `<defs>
  <linearGradient id="night" x2="1" y2=".6"><stop stop-color="#111732"/><stop offset="1" stop-color="#292048"/></linearGradient>
  <linearGradient id="ring" x2=".8" y2="1"><stop stop-color="#ffe2a9"/><stop offset="1" stop-color="#ff8577"/></linearGradient>
  <clipPath id="bar"><rect width="334" height="13" rx="6.5"/></clipPath>
</defs>
<style>
@media (prefers-reduced-motion:no-preference) {
  .progress{animation:draw 1.15s ease-out both}
  @keyframes draw{from{stroke-dasharray:0 340}}
}
</style>
<rect width="900" height="238" fill="url(#night)" rx="18"/>
<path d="M266 27V211M499 27V211" stroke="#cbc9fe" stroke-opacity=".18"/>
<g fill="#fff7ec">
  <g transform="translate(30 0)">
    <text y="42" font-size="19" font-weight="600" fill="#ffca99">Last 365 days</text>
    <text y="89" font-size="40" font-weight="700" letter-spacing="-1">${format(total)}</text>
    <text y="112" font-size="17" fill="#cec9e4">Contributions</text>
    ${rows.map(([label, number], i) => `<g transform="translate(0 ${146 + 30 * i})" font-size="17">
      <text fill="#cec9e4">${label}</text><text x="205" font-weight="600" text-anchor="end">${format(number)}</text>
    </g>`).join('\n')}
  </g>
  <g transform="translate(382 0)" text-anchor="middle">
    <text y="42" font-size="19" font-weight="600" fill="#ffca99">Current streak</text>
    <circle cy="118" r="54" fill="none" stroke="#3b365b" stroke-width="9"/>
    ${ratio ? `<circle class="progress" cx="0" cy="118" r="54" fill="none" stroke="url(#ring)" stroke-width="9" stroke-linecap="round" stroke-dasharray="${(2 * Math.PI * 54 * ratio).toFixed(2)} 340" transform="rotate(-90 0 118)"/>` : ''}
    <text y="124" font-size="39" font-weight="700">${streak}</text>
    <text y="147" font-size="16" fill="#cec9e4">${streak === 1 ? 'day' : 'days'}</text>
    <text y="206" font-size="17" fill="#cec9e4">Longest <tspan fill="#fff7ec" font-weight="600">${daysLabel(best)}</tspan></text>
  </g>
  <g transform="translate(533 0)">
    <text y="42" fill="#ffca99" font-size="19" font-weight="600">Languages by code size</text>
    <text y="68" font-size="16" fill="#cec9e4">${repos} repositories, excluding forks</text>
    <g transform="translate(0 90)" clip-path="url(#bar)">${bar}</g>
    ${legend || '<text y="150" font-size="17">No language data available</text>'}
  </g>
</g>`)
}

function skyline({ start, end, total, weeks }) {
  // Seed the scene so the windows stay in place between refreshes.
  let seed = 719
  const rand = n => Math.floor(((seed = seed * 16807 % 2147483647) / 2147483647) * n)
  const max = Math.max(...weeks.map(w => w.count))
  const peak = weeks.find(w => w.count === max)
  const pitch = 848 / weeks.length
  const dayX = d => 26 + ((Date.parse(d) - Date.parse(start)) / DAY + new Date(start).getUTCDay()) * pitch / 7
  const stars = repeat(70, () => `<circle cx="${rand(900)}" cy="${rand(160)}" r="${[.5,.9,1.3][rand(3)]}"/>`)
  const buildings = weeks.map(({ start: from, end: to, count }, i) => {
    const x = (26 + i * pitch).toFixed(1)
    const power = max ? Math.sqrt(count / max) : 0
    const h = 17 + Math.round(120 * power)
    const top = 225 - h
    const roof = ['h14v4H0Z', 'l7 -6 7 6Z', 'h3v-3h2v-3h4v3h2v3h3Z'][rand(3)]
    const wall = ['#181632','#242047','#20183e','#30224b'][rand(4)]
    const bright = count === max && count > 0
    const panes = ['', '', '']
    for (let y = 5; y < h - 4; y += 6) {
      for (const col of [2,6,10]) {
        const lit = count > 0 && (y === 5 || rand(100) < 30 + 54 * power)
        panes[lit ? (rand(4) === 0 ? 2 : 1) : 0] += `M${col} ${y}h2v3h-2Z`
      }
    }
    const colors = ['#403458', bright ? '#ffe4a3' : '#ffb37c', '#f28279']
    return `<g transform="translate(${x} ${top})">
  <title>${short(from)} – ${short(to)} · ${count}</title>
  <path fill="${wall}" d="M0 0h14v${h}H0ZM0 0${roof}"/>
  <path d="M0 0h14" stroke="${bright ? '#fff1c1' : '#a66b83'}"/>
  ${bright ? '<path stroke="#ffe8aa" d="M7 0V-12"/><circle class="beacon" cx="7" cy="-13" r="2.8" fill="#ffdd97"/>' : ''}
  ${panes.map((d,k) => d ? `<path fill="${colors[k]}" d="${d}"/>` : '').join('')}
</g>`
  }).join('\n')
  const labels = []
  for (let t = Date.parse(start); t <= Date.parse(end); t += DAY) {
    const date = dateOf(t)
    if (!date.endsWith('-01')) continue
    const x = dayX(date)
    if (x < 32 || x > 868) continue
    labels.push(`<text x="${x.toFixed(1)}" y="286">${month(date)}</text>`)
  }
  const peakRange = peak.start === peak.end ? short(peak.start) : `${short(peak.start)} – ${short(peak.end)}`
  const peakLabel = max ? `Busiest week · ${peakRange} · ${format(max)} ${max === 1 ? 'contribution' : 'contributions'}` : 'No visible contributions this year'
  const description = `${format(total)} contributions from ${full(start)} to ${full(end)}. Each building is a calendar week. ${peakLabel}.`
  return svg(900, 305, description, `<defs>
  <linearGradient id="sky" x2="0" y2="1"><stop stop-color="#10142f"/><stop offset=".46" stop-color="#433576"/><stop offset=".78" stop-color="#b35c86"/><stop offset="1" stop-color="#ffab80"/></linearGradient>
  <linearGradient id="water" x2="0" y2="1"><stop stop-color="#68426c"/><stop offset=".15" stop-color="#2c234d"/><stop offset=".6" stop-color="#141731"/></linearGradient>
  <radialGradient id="glow"><stop stop-color="#ffca98" stop-opacity=".38"/><stop offset="1" stop-color="#ffaa80" stop-opacity="0"/></radialGradient>
  <clipPath id="frame"><rect width="900" height="305" rx="18"/></clipPath>
  <clipPath id="canal"><rect y="227" width="900" height="32"/></clipPath>
</defs>
<style>
@media (prefers-reduced-motion:no-preference) {
  .stars,.beacon{animation:pulse 3s ease-in-out infinite alternate}
  .beacon{animation-duration:1.6s}
  .reflection{animation:drift 4s ease-in-out infinite alternate}
  @keyframes pulse{to{opacity:.42}}
  @keyframes drift{to{transform:translateX(5px);opacity:.48}}
}
</style>
<g clip-path="url(#frame)">
  <rect width="900" height="227" fill="url(#sky)"/>
  <circle cx="805" cy="93" r="144" fill="url(#glow)"/>
  <g class="stars" fill="#ffeddd" opacity=".8">${stars}</g>
  <path d="M844 21a20 20 0 1 0 16 28 22 22 0 0 1-16-28" fill="#ffe5ae"/>
  <text x="27" y="34" fill="#fff4e8" font-size="21" font-weight="700">${full(start)} – ${full(end)}</text>
  <text x="27" y="59" fill="#ffcca0" font-size="17">${peakLabel}</text>
  ${buildings}
  <path d="M0 225H900V305H0Z" fill="url(#water)"/>
  <path d="M0 225H900" stroke="#f59b83" stroke-opacity=".5" stroke-width="2"/>
  <g class="reflection" clip-path="url(#canal)" stroke-linecap="round">
    ${weeks.map((w, i) => `<path d="${repeat(w.count ? 6 : 2, () => `M${Math.round(26 + pitch * i) + rand(7)} ${229 + rand(21)}h${rand(8)+2}`)}" stroke="${w.count ? '#ffae80' : '#9583be'}" opacity="${w.count ? '.63' : '.22'}" stroke-width="1.5"/>`).join('\n')}
  </g>
  <g font-size="16" fill="#e1dcf0" text-anchor="middle">${labels.join('')}</g>
</g>`)
}

function projectIcons() {
  const tile = (title, art) => svg(96, 96, title, `<defs>
  <linearGradient id="evening" x2=".35" y2="1"><stop stop-color="#161735"/><stop offset="1" stop-color="#503562"/></linearGradient>
  <linearGradient id="sunset" x2="0" y2="1"><stop stop-color="#ffdb9c"/><stop offset="1" stop-color="#ff8d78"/></linearGradient>
</defs>
<rect x="1" y="1" width="94" height="94" rx="20" fill="url(#evening)"/>
<path d="M20 14l1.5 5.5L27 21l-5.5 1.5L20 28l-1.5-5.5L13 21l5.5-1.5zM77 68l1 4 4 1-4 1-1 4-1-4-4-1 4-1z" fill="#fff5c3"/>
${art}`)
  return {
    'clearetf.svg': tile('ClearETF', `<path d="M20 74V59h10v15zm16 0V46h10v28zm16 0V52h10v22zm16-10V37h10v27z" fill="url(#sunset)"/>
<path d="M18 48l22-17 16 7 20-19m-14 1 14-1-1 14" stroke="#88e3d1" stroke-width="5" stroke-linecap="round" stroke-linejoin="round" fill="none"/>`),
    'emotion.svg': tile('Emotion Classification from Video', `<path fill="url(#sunset)" d="M31 25h34q14 0 14 14v15q0 12-14 12H46L28 79V66q-11-2-11-12V39q0-14 14-14Z"/>
<path d="M29 43v6m9-14v21m10-15v10m10-18v25m9-17v10" stroke="#3b2856" stroke-width="5" stroke-linecap="round"/>`),
    'opv.svg': tile('OPV Screening', `<circle cx="66" cy="29" r="15" fill="url(#sunset)"/>
<path d="M19 43l18-11 18 11v21L37 74 19 64zM37 32V18m18 25 11-7m-11 28 11 6" fill="none" stroke="#ffe0a6" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>
<g fill="#7fe1cd">${[[19,43],[37,32],[55,43],[55,64],[37,74],[19,64]].map(([x,y])=>`<circle cx="${x}" cy="${y}" r="6"/>`).join('')}</g>`)
  }
}

async function build() {
  const login = process.env.GITHUB_REPOSITORY_OWNER || 'kainevo'
  if (!process.env.GITHUB_TOKEN) throw new Error('Missing GitHub token')
  const data = await getData(login, Date.now())
  const files = { 'stats.svg': stats(data), 'skyline.svg': skyline(data), ...projectIcons() }
  await mkdir('assets/generated', { recursive: true })
  for (const [name, content] of Object.entries(files)) {
    await writeFile(`assets/generated/${name}`, content)
  }
  console.log(`Generated ${data.weeks.length} weeks from ${data.start} through ${data.end}`)
}

export { getData, summarize, languageMix, stats, skyline, projectIcons }
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await build()
