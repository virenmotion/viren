/* 라우트별 정적 HTML 생성 (vite build 직후 실행)
   ─────────────────────────────────────────────────────────────
   왜 필요한가:
   이 사이트는 클라이언트 렌더링이라 모든 주소가 같은 index.html을 받는다. 그 안의
   title·description·canonical은 전부 홈(/) 값이고, useSeo가 JS 실행 후에 덮어쓴다.
   구글은 JS를 실행하므로 문제가 없지만, 네이버 Yeti는 원본 HTML만 읽는다.
   → Yeti에게는 /work·/contact·프로젝트 상세가 전부 'canonical=홈'인 중복 문서로 보이고,
     수집해도 홈 하나로 합쳐진다(실제로 네이버 수집 페이지가 2건에서 멈춰 있었다).

   그래서 빌드 때 라우트마다 head와 noscript만 바꾼 HTML을 dist에 구워 둔다.
   Vercel은 실제 파일이 있으면 그걸 먼저 내주고 없을 때만 vercel.json의 rewrite로
   SPA에 넘기므로, 사용자 동작은 그대로이고 크롤러가 받는 원본만 달라진다.

   ⚠️ noscript 내용은 화면에 실제로 보이는 정보만 담을 것(다르면 클로킹으로 간주됨).
   ⚠️ 문구 규칙은 src/lib/seoRoutes.js 한 곳에만 둔다. 여기에 따로 적지 말 것. */

import { readFile, writeFile, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { SITE, BRAND, SEO, H1, projectTitle, projectDescription, pickRelated } from '../src/lib/seoRoutes.js'
import { SEED_PROJECTS } from '../src/workProjects.js'

const DIST = path.resolve('dist')

/* Vercel은 환경변수를 process.env로 주지만, 로컬 빌드는 .env.local 파일에만 있다.
   (vite는 이 파일을 읽지만 그건 번들 안쪽 이야기라 이 스크립트에는 전달되지 않는다) */
for (const f of ['.env.local', '.env']) {
  try {
    for (const line of (await readFile(f, 'utf8')).split('\n')) {
      const m = line.match(/^\s*([\w.-]+)\s*=\s*(.*)\s*$/)
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '')
    }
  } catch { /* 파일이 없으면 무시 — Vercel에서는 정상 */ }
}

const SB_URL = process.env.VITE_SUPABASE_URL
const SB_KEY = process.env.VITE_SUPABASE_ANON_KEY

/* ---------- 데이터 ---------- */

/* PostgREST 직접 호출 — 빌드 스크립트라 supabase-js를 쓰지 않는다(브라우저 전제 모듈). */
async function sb(query) {
  if (!SB_URL || !SB_KEY) return null
  try {
    const res = await fetch(`${SB_URL}/rest/v1/${query}`, {
      headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}` },
    })
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`)
    return await res.json()
  } catch (e) {
    console.warn(`  ! Supabase 조회 실패 (${query}): ${e.message}`)
    return null
  }
}

async function loadProjects() {
  const COLS = 'slug,cat,client,year,title_en,title_ko,location,deliverables,description,blocks'
  /* ⚠️ **hidden 없이 다시 묻지 않는다.** 예전에는 실패하면 hidden 빼고 한 번 더
     물었는데, 일시 오류 한 번이면 `hidden`이 전부 undefined가 되어 **숨긴 프로젝트가
     사이트맵과 크롤러 HTML에 그대로 실린다.** 공개 전 프로젝트가 검색에 노출되는
     사고다(2026-10-08에 같은 구조의 버그를 앱 쪽에서 발견해 함께 고쳤다).
     대신 같은 질의를 한 번 더 시도하고, 그래도 안 되면 아래 시드 폴백으로 간다 —
     시드에는 숨김 프로젝트가 없으므로 노출 사고가 나지 않는다. */
  const q = `projects?select=${COLS},hidden&order=sort.asc`
  let rows = await sb(q)
  if (!rows) rows = await sb(q)
  if (!rows) {
    /* DB에 못 닿으면 앱과 같은 시드로 폴백한다. 시드는 DB보다 오래된 목록일 수 있으므로
       빌드 로그에 반드시 남긴다 — 프로젝트 페이지가 조용히 누락되는 사고를 막기 위함. */
    console.warn('  ! DB 미연결 → 시드 프로젝트로 폴백 (최신 목록이 아닐 수 있음)')
    /* ⚠️ 반환 모양을 { shown, hidden } 으로 맞춘다. 배열만 돌려주면 호출부의
       구조분해가 undefined 가 되어 빌드가 통째로 깨진다(2026-10-12에 실제로 겪음).
       시드에는 숨김 프로젝트가 없으므로 hidden 은 항상 빈 배열이다. */
    return { shown: SEED_PROJECTS, hidden: [] }
  }
  const all = rows.map((r) => ({
    slug: r.slug, cat: r.cat, client: r.client, year: r.year,
    titleEn: r.title_en, titleKo: r.title_ko,
    location: r.location, deliverables: r.deliverables,
    desc: r.description, blocks: Array.isArray(r.blocks) ? r.blocks : [],
    hidden: !!r.hidden,
  }))
  /* 숨김 프로젝트는 목록·사이트맵에 넣지 않는다. 화면(Work.jsx)에서도 빠지므로 클로킹이 아니다.
     다만 주소로 직접 열면 보이므로, **그 페이지도 noindex를 박아서 구워 둔다**(아래 참고).
     그래서 여기서는 버리지 않고 따로 돌려준다. */
  const shown = all.filter((p) => !p.hidden)
  const hiddenOnes = all.filter((p) => p.hidden)
  if (hiddenOnes.length) console.log(`  · 숨김 프로젝트 ${hiddenOnes.length}건 — 목록·사이트맵 제외, noindex로 굽기`)
  return { shown, hidden: hiddenOnes }
}

async function loadCatLabel() {
  const rows = await sb('site_settings?select=value&key=eq.work_categories')
  const list = Array.isArray(rows?.[0]?.value) ? rows[0].value : []
  /* 화면(ProjectsContext)과 동일한 규칙 — 못 찾으면 slug를 그대로 쓴다 */
  return (slug) => list.find((c) => c.slug === slug)?.label || slug
}

async function loadJobs() {
  const rows = await sb('jobs?select=title_en,title_ko,type,description&order=sort.asc')
  return rows || []
}

/* 홈의 '제작 분야' — 화면(WhatWeDo)과 같은 출처를 써야 내용이 어긋나지 않는다 */
async function loadWhatWeDo() {
  const rows = await sb('site_settings?select=value&key=eq.what_we_do')
  const list = Array.isArray(rows?.[0]?.value) ? rows[0].value : []
  return list.filter((x) => !x.hidden)
}

/* ---------- HTML 조립 ---------- */

const esc = (s) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/* 여러 줄 텍스트 → <p> 묶음. 관리자 입력의 | 와 / 구분자는 화면과 같게 줄로 편다. */
function paras(text) {
  return String(text || '')
    .split(/[\n|]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => `<p>${esc(s)}</p>`)
    .join('')
}

/* 콘텐츠 블록에서 크롤러에게 보여줄 텍스트만 추출 (이미지·영상은 캡션만) */
function blockText(b) {
  switch (b?.type) {
    /* ⚠️ text는 화면에 heading·body만 렌더된다(bodyEn은 무시됨).
       여기서 bodyEn을 넣으면 크롤러만 보는 텍스트가 생겨 클로킹이 된다. */
    case 'text':
      return (b.heading ? `<h3>${esc(b.heading)}</h3>` : '') + paras(b.body)
    case 'center':
      return (b.heading ? `<h3>${esc(b.heading)}</h3>` : '') + paras(b.body) + paras(b.bodyEn)
    case 'label':
      return b.text ? `<h3>${esc(b.text)}</h3>` : ''
    case 'features':
    case 'specs':
      return paras(String(b.body || '').replace(/\//g, '\n'))
    case 'image':
    case 'video':
    case 'duo':
      return b.caption ? `<p>${esc(b.caption)}</p>` : ''
    default:
      return ''
  }
}

const CONTACT_BLOCK = `<h2>문의</h2>
      <address>
        서울특별시 마포구 양화로8길 32-17, 3층 04044<br />
        T. 02-3144-1222<br />
        <a href="mailto:viren@viren.kr">viren@viren.kr</a>
      </address>`

const NAV = '<p><a href="/">HOME</a> · <a href="/work">WORK</a> · <a href="/career">CAREER</a> · <a href="/contact">CONTACT</a></p>'

/* index.html의 기존 태그를 '덮어쓴다'. 새로 추가하면 head에 title·canonical이 둘씩 생기고
   크롤러는 보통 앞의 것(=홈 값)을 채택해 수정이 무의미해진다. */
function buildPage(tpl, { title, description, url, noscript, noindex }) {
  const sub = (re, replacement, label) => {
    if (!re.test(tpl)) throw new Error(`템플릿에서 ${label}를 찾지 못했습니다 — index.html 구조가 바뀌었는지 확인하세요.`)
    tpl = tpl.replace(re, replacement)
  }
  sub(/<title>[\s\S]*?<\/title>/, `<title>${esc(title)}</title>`, '<title>')
  sub(/(<meta name="description" content=")[^"]*(")/, `$1${esc(description)}$2`, 'description')
  sub(/(<meta property="og:title" content=")[^"]*(")/, `$1${esc(title)}$2`, 'og:title')
  sub(/(<meta property="og:description" content=")[^"]*(")/, `$1${esc(description)}$2`, 'og:description')
  sub(/(<link rel="canonical" href=")[^"]*(")/, `$1${esc(url)}$2`, 'canonical')
  sub(/(<meta property="og:url" content=")[^"]*(")/, `$1${esc(url)}$2`, 'og:url')
  sub(/<noscript>[\s\S]*?<\/noscript>/, `<noscript>\n${noscript}\n    </noscript>`, '<noscript>')
  /* 숨김 프로젝트만 해당. 화면에서도 WorkDetail이 같은 noindex를 붙이므로 어긋나지 않는다. */
  if (noindex) sub(/(<meta name="robots" content=")[^"]*(")/, '$1noindex, nofollow$2', 'robots')
  return tpl
}

/* ---------- 실행 ---------- */

const tpl = await readFile(path.join(DIST, 'index.html'), 'utf8')
const [{ shown: projects, hidden: hiddenProjects }, catLabel, jobs, whatWeDo] = await Promise.all([
  loadProjects(), loadCatLabel(), loadJobs(), loadWhatWeDo(),
])

const pages = []

const workLinks = projects
  .map((p) => `<li><a href="/work/${esc(p.slug)}">${esc(p.titleKo || p.titleEn)}</a></li>`)
  .join('\n        ')

/* 홈 — dist/index.html을 덮어쓴다. 목록을 손으로 적어두면 프로젝트를 추가할 때마다
   어긋나므로(실제로 index.html에는 8개만 적혀 있었다) DB에서 만든다. */
pages.push({
  ...SEO.home,
  noscript: `      <h1>${esc(H1.home)}</h1>
      <p>${esc(SEO.home.description)}</p>
      ${whatWeDo.length ? `<h2>제작 분야</h2>\n      <ul>\n        ${whatWeDo
        .map((w) => `<li>${esc(w.label)}${w.desc ? ` — ${esc(w.desc)}` : ''}</li>`)
        .join('\n        ')}\n      </ul>` : ''}
      <h2>주요 프로젝트</h2>
      <ul>
        ${workLinks}
      </ul>
      ${CONTACT_BLOCK}
      ${NAV}`,
})

pages.push({
  ...SEO.work,
  noscript: `      <h1>${esc(H1.work)}</h1>
      <p>${esc(SEO.work.description)}</p>
      <h2>프로젝트</h2>
      <ul>
        ${workLinks}
      </ul>
      ${NAV}`,
})

pages.push({
  ...SEO.career,
  noscript: `      <h1>${esc(H1.career)}</h1>
      <p>${esc(SEO.career.description)}</p>
      ${jobs.length ? `<h2>채용 공고</h2>\n      <ul>\n        ${jobs
        .map((j) => `<li>${esc(j.title_ko || j.title_en)}${j.type ? ` — ${esc(j.type)}` : ''}</li>`)
        .join('\n        ')}\n      </ul>` : ''}
      ${CONTACT_BLOCK}
      ${NAV}`,
})

pages.push({
  ...SEO.contact,
  noscript: `      <h1>${esc(H1.contact)}</h1>
      <p>${esc(SEO.contact.description)}</p>
      ${CONTACT_BLOCK}
      ${NAV}`,
})

/* 화면(WorkDetail)의 '다른 프로젝트'와 **같은 목록**을 크롤러에도 준다.
   상세끼리 링크가 이어져야 검색엔진이 각 페이지를 따라올 수 있다.
   목록이 다르면 클로킹이므로 pickRelated를 공유한다. */
const relatedLinks = (p) => {
  const rel = pickRelated(projects, p)
  if (!rel.length) return ''
  const items = rel
    .map((r) => `<li><a href="/work/${esc(r.slug)}">${esc(r.titleKo || r.titleEn)}</a></li>`)
    .join('\n        ')
  return `<h2>다른 프로젝트</h2>\n      <ul>\n        ${items}\n      </ul>`
}

const detailPage = (p, noindex = false) => {
  const meta = [
    p.client && `발주처 ${p.client}`,
    p.year && `${p.year}`,
    p.location,
    p.deliverables && `산출물 ${p.deliverables}`,
  ].filter(Boolean)
  const page = {
    title: projectTitle(p),
    description: projectDescription(p, catLabel),
    path: `/work/${p.slug}`,
    noscript: `      <h1>${esc(p.titleKo || p.titleEn)}</h1>
      ${p.titleKo && p.titleEn ? `<p>${esc(p.titleEn)}</p>` : ''}
      <p>${esc(catLabel(p.cat))}${meta.length ? ` · ${esc(meta.join(' · '))}` : ''}</p>
      ${p.desc ? `<p>${esc(p.desc)}</p>` : ''}
      ${(p.blocks || []).map(blockText).filter(Boolean).join('\n      ')}
      <p>제작 — 바이렌(VIREN) 콘텐츠 프로덕션 스튜디오</p>
      ${relatedLinks(p)}
      ${NAV}`,
  }
  return { ...page, noindex }
}

for (const p of projects) pages.push(detailPage(p))

/* 숨김 프로젝트 — **noindex를 박아서** 굽는다.
   왜 굽나: 프리렌더에 없으면 SPA 기본 index.html이 그대로 응답되는데, 거기엔
   `robots: index, follow`가 들어 있다. noindex는 React가 화면을 그린 뒤에야 붙으므로,
   구글이 JS 실행 전에 수집하면 공개 전 프로젝트가 색인될 수 있다.
   내용은 어차피 주소로 열면 보이므로 노출 범위는 그대로고, **색인만 확실히 막힌다.**
   목록·사이트맵에는 넣지 않으므로 크롤러가 스스로 이 주소를 찾을 일은 없다.
   ⚠️ 공개로 바꾸면 이 페이지는 자동으로 noindex가 빠지고 사이트맵에 들어간다. */
for (const p of hiddenProjects) pages.push(detailPage(p, true))

/* 관리자 로그인 화면 — noindex 로 굽는다. 없는 주소에 진짜 404 를 주려고 vercel.json 의
   catch-all rewrite 를 걷었기 때문에, /admin 도 자기 파일이 있어야 200 으로 열린다.
   내용은 로그인 틀(껍데기)뿐이고 데이터는 로그인 뒤에야 불러온다. */
pages.push({
  title: `관리자 | ${BRAND}`,
  description: '바이렌(VIREN) 홈페이지 관리자 화면입니다.',
  path: '/admin',
  noindex: true,
  noscript: `      <h1>관리자</h1>
      <p>이 화면은 자바스크립트가 필요합니다.</p>
      ${NAV}`,
})

for (const page of pages) {
  const html = buildPage(tpl, {
    title: page.title,
    description: page.description,
    url: SITE + page.path,
    noscript: page.noscript,
    noindex: page.noindex,
  })
  const dir = path.join(DIST, page.path)
  await mkdir(dir, { recursive: true })
  await writeFile(path.join(dir, 'index.html'), html)
}

/* SPA 폴백 전용 404 껍데기 — `dist/404.html`.

   [2026-12-01 변경] vercel.json 의 catch-all rewrite 를 걷었다. 이제 없는 주소는 Vercel 이
   이 파일을 **404 상태코드**로 응답한다(정적 배포의 기본 동작). 아래는 rewrite 시절 설명이다.

   왜 필요한가: vercel.json 의 catch-all rewrite 가 **없는 주소**를 전부 이 파일로 보낸다.
   예전에는 `/index.html`(=홈)로 보냈는데, 홈은 당연히 `index, follow` 라서
   `/work/오타` 같은 소프트 404 가 "색인해도 되는 페이지"로 응답됐다.
   React 가 화면을 그린 뒤에야 noindex 를 붙이므로, 구글이 JS 실행 전에 수집하면
   엉뚱한 주소가 색인된다(2026-09-01에 실제로 2페이지가 잡혔다).
   이제 없는 주소는 처음부터 noindex 로 응답한다. SPA 는 그대로 떠서 라우터가
   알맞은 화면(없는 페이지 / `/admin`)을 그린다.
   ⚠️ 진짜 페이지 14쪽은 각자 폴더에 구워져 있어 **파일시스템이 먼저 응답**하므로
   이 파일로 오지 않는다(Vercel 순서: redirects → filesystem → rewrites). */
await writeFile(
  path.join(DIST, '404.html'),
  buildPage(tpl, {
    title: `페이지를 찾을 수 없습니다 | ${BRAND}`,
    description: '요청하신 주소를 찾을 수 없습니다. 바이렌(VIREN) 홈페이지에서 다른 페이지를 둘러보세요.',
    url: SITE + '/404',
    noindex: true,
    noscript: `      <h1>페이지를 찾을 수 없습니다</h1>
      <p>요청하신 주소가 없거나 옮겨졌습니다.</p>
      ${NAV}`,
  }),
)

/* 사이트맵도 여기서 만든다. 손으로 관리하면 프로젝트를 추가/삭제할 때마다 어긋난다. */
const urls = pages.filter((p) => !p.noindex).map((p) => {
  const priority = p.path === '/' ? '1.0' : p.path === '/work' ? '0.9' : p.path.startsWith('/work/') ? '0.8' : '0.7'
  return `  <url>\n    <loc>${SITE}${p.path}</loc>\n    <changefreq>weekly</changefreq>\n    <priority>${priority}</priority>\n  </url>`
})
await writeFile(
  path.join(DIST, 'sitemap.xml'),
  `<?xml version="1.0" encoding="UTF-8"?>\n<!-- 빌드 시 자동 생성 (scripts/prerender.mjs) — 직접 수정하지 말 것 -->\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`,
)

console.log(`  ✓ 프리렌더 ${pages.length}쪽(숨김 ${hiddenProjects.length}쪽 noindex 포함) + 사이트맵 ${urls.length}건 (공개 프로젝트 ${projects.length})`)
