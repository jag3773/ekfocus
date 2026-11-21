#!/usr/bin/env node
/**
 * Publish notes from the Obsidian vault into content/.
 *
 * Selects every vault note with `publish: true` in its frontmatter, applies
 * the path rewrites from publish.config.json, copies referenced image
 * attachments, and injects legacy URL aliases. content/ is fully regenerated
 * on each run (deleted notes disappear).
 *
 * Usage:
 *   node publish.mjs            sync content/
 *   node publish.mjs --dry-run  report what would change without writing
 *
 * All path mappings and the home-note selection live in publish.config.json —
 * edit that file (not this script) to change where things publish to.
 */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const CONTENT = path.join(ROOT, "content")
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, "publish.config.json"), "utf8"))
const DRY = process.argv.includes("--dry-run")

const expandHome = (p) =>
  p === "~" ? process.env.HOME || p : p.startsWith("~/") ? path.join(process.env.HOME || "", p.slice(2)) : p

function resolveVaultPath() {
  if (process.env.VAULT_PATH) return expandHome(process.env.VAULT_PATH)
  const candidates = [cfg.vaultPath, ...(cfg.vaultPathFallbacks || [])].filter(Boolean).map(expandHome)
  for (const p of candidates) {
    if (fs.existsSync(p)) return p
  }
  throw new Error(`Vault not found. Tried: ${candidates.join(", ")}`)
}

const VAULT = resolveVaultPath()

// longest prefix wins, independent of JSON key order
const rewrites = Object.entries(cfg.pathRewrites).sort((a, b) => b[0].length - a[0].length)
const rewritePath = (rel) => {
  for (const [from, to] of rewrites) {
    if (rel === from || rel.startsWith(from + "/")) return to + rel.slice(from.length)
  }
  return rel
}

const SKIP_DIRS = new Set(["node_modules", ".trash"])
function* walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith(".") || SKIP_DIRS.has(e.name)) continue
    const full = path.join(dir, e.name)
    if (e.isDirectory()) yield* walk(full)
    else yield full
  }
}

// --- pass 1: collect published notes and attachment index ---------------
const notes = [] // { rel, text }
const attachmentIndex = new Map() // basename -> absolute path (first hit wins)
const zoteroByName = new Map() // citekey basename -> { rel, file }
const FRONTMATTER = /^---\n([\s\S]*?)\n---/

for (const file of walk(VAULT)) {
  const rel = path.relative(VAULT, file)
  if (file.endsWith(".md")) {
    if (rel.startsWith("resources/zotero/")) {
      zoteroByName.set(path.basename(rel, ".md"), { rel, file })
      continue // references publish only when linked (pass 1.5), never via publish: true
    }
    const text = fs.readFileSync(file, "utf8")
    const fm = text.match(FRONTMATTER)
    if (fm && /^publish: true\s*$/m.test(fm[1]))
      notes.push({ rel, text, mtime: fs.statSync(file).mtime })
  } else if (!attachmentIndex.has(path.basename(file))) {
    attachmentIndex.set(path.basename(file), file)
  }
}

// --- pass 1.5: auto-publish zotero references linked from published notes
// A link publishes the reference, never the work. Keep Bibliography, Citekey,
// Abstract, and Metadata. Drop clipped articles, scraped pages, highlights,
// and annotation dumps. One level deep: links inside a reference don't pull
// further references.
const ANNOTATIONS_HEADING = /^## (?:Extracted )?Annotations\b.*$/m
const KEEP_SECTION = /^## (Bibliography|Citekey|Abstract|Metadata)\b/
const DEAD_LINE =
  /^>?\s*[-*]\s*(Attachments::|PDF Attachments\s*$)/ 

function unquoteYaml(s) {
  const t = s.trim()
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")))
    return t.slice(1, -1)
  return t
}

function fmValue(fm, key) {
  const m = fm.match(new RegExp("^" + key + ":[ \t]*([^\n]*)$", "m"))
  if (!m) return ""
  const v = m[1].trim()
  if (!v || v === "|" || v === ">" || v === "|-" || v === ">-") return ""
  return unquoteYaml(v)
}

function fmList(fm, key) {
  const out = []
  let on = false
  for (const line of fm.split("\n")) {
    if (new RegExp(`^${key}:`).test(line)) {
      const rest = line.replace(new RegExp("^" + key + ":[ \t]*"), "")
      if (rest && !["|", ">", "|-", ">-"].includes(rest)) out.push(unquoteYaml(rest))
      on = true
      continue
    }
    if (!on) continue
    const item = line.match(/^\s+-\s+(.*)$/)
    if (item) out.push(unquoteYaml(item[1]))
    else if (/^\S/.test(line)) on = false
  }
  return out.filter(Boolean)
}

function citationCard(fm) {
  const authors = fmList(fm, "authors")
  const one = fmValue(fm, "author")
  if (!authors.length && one) authors.push(one)
  const year = fmValue(fm, "year") || (fmValue(fm, "published").match(/\d{4}/) || [""])[0]
  const outlet = fmValue(fm, "publisher") || fmValue(fm, "journal")
  const who = authors.join(", ")
  const tail = [outlet, year].filter(Boolean).join(", ")
  let line = who && tail ? `${who}. ${tail}` : who || tail
  if (line && !/[.!?]$/.test(line)) line += "."
  const bits = []
  if (line) bits.push(line)
  const desc = fmValue(fm, "description")
  if (desc && desc.length <= 500 && !/^Read \d+ reviews\b/.test(desc)) bits.push(desc)
  const url = fmValue(fm, "url") || fmValue(fm, "source")
  if (/^https?:\/\//.test(url)) bits.push(`[Source](${url})`)
  return bits.join("\n\n")
}

function zoteroReference(raw, name) {
  let text = raw
  if (!FRONTMATTER.test(text)) text = `---\ntitle: ${JSON.stringify(name)}\n---\n\n` + text
  const fm = text.match(FRONTMATTER)[1]
  let body = text.slice(text.match(FRONTMATTER)[0].length)
  const ann = body.match(ANNOTATIONS_HEADING)
  if (ann) body = body.slice(0, ann.index)

  const kept = []
  let keeping = false
  for (const line of body.split("\n")) {
    if (/^## /.test(line)) {
      keeping = KEEP_SECTION.test(line)
      if (keeping) kept.push(line)
      continue
    }
    if (/^# /.test(line)) {
      keeping = false
      continue
    }
    if (keeping) kept.push(line)
  }

  let ref = kept
    .join("\n")
    .split("\n")
    .filter((l) => !DEAD_LINE.test(l) && !l.includes("](zotero://") && !l.includes("](obsidian://"))
    .join("\n")
    .replace(/^%% Import Date:.*%%\s*$/m, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
  if (!ref) ref = citationCard(fm)

  let fmOut = fm
  const title = fmValue(fm, "title")
  if (title && /(?:\u2026|\.\.\.)$/.test(title)) {
    const stem = title.replace(/(?:\u2026|\.\.\.)$/, "").trim()
    const heads = [...raw.matchAll(/^#{1,3} (?!!\[)(.+?)\s*$/gm)].map((m) => m[1])
    const better = heads.find((h) => h.length > title.length && h.startsWith(stem.slice(0, 24)))
    if (better) fmOut = fm.replace(/^title:.*$/m, "title: " + JSON.stringify(better))
  }

  let extra = "publish: true" // required by the explicit-publish filter
  if (!/^title:/m.test(fm)) {
    const h1 = body.match(/^# (.+?)\s*$/m)
    extra = `title: ${JSON.stringify(h1 ? h1[1] : name)}\n${extra}`
  }
  return { text: `---\n${fmOut}\n${extra}\n---\n\n${ref}\n` }
}

const linkedRefs = new Set()
for (const { text } of notes) {
  for (const m of text.matchAll(/\[\[([^\]|#]+)(?:[#|][^\]]*)?\]\]/g)) {
    const name = path.basename(m[1].trim())
    if (zoteroByName.has(name)) linkedRefs.add(name)
  }
}
for (const name of linkedRefs) {
  const { rel, file } = zoteroByName.get(name)
  const { text } = zoteroReference(fs.readFileSync(file, "utf8"), name)
  notes.push({ rel, text, mtime: fs.statSync(file).mtime })
}

// --- bible chapter ordering (for prev/next pager + index grouping) -------
// mirrors Quartz v5 slugification so injected URLs match emitted pages
const quartzSlugPath = (p) =>
  p
    .split("/")
    .map((seg) =>
      seg
        .replace(/\s/g, "-")
        .replace(/&/g, "-and-")
        .replace(/%/g, "-percent")
        .replace(/\?/g, "")
        .replace(/#/g, "")
        .toLowerCase(),
    )
    .join("/")

const noteRelByName = new Map(notes.map((n) => [path.basename(n.rel, ".md"), n.rel]))
const slugForNote = (name) => {
  const rel = noteRelByName.get(name)
  if (!rel) return null
  return "/" + quartzSlugPath(rewritePath(rel.replace(/\.md$/, "")))
}

const pagerByChapter = new Map() // "Psalm 23" -> {prev, next, book}
{
  const idx = notes.find((n) => n.rel === cfg.bibleIndexNote)
  if (idx) {
    const chapters = [...idx.text.matchAll(/^##\s+\[\[(.+?)\]\]\s*$/gm)].map((m) => m[1])
    chapters.forEach((name, i) => {
      const bm = name.match(/^(.+?)\s+\d+$/)
      pagerByChapter.set(name, {
        prev: chapters[i - 1] ?? null,
        next: chapters[i + 1] ?? null,
        book: bm ? bm[1] : name,
      })
    })
  }
}

// --- pass 2: transform + write notes, collect referenced attachments ----
// matches ![[Some file.png]] / ![[img.png|300]] and ![alt](local-file.png)
const EMBED_RE = /!\[\[([^\]#|]+)(?:\|[^\]]*)?\]\]|!\[[^\]]*\]\(([^)]+)\)/g
const wanted = new Set()
const written = new Set()
let aliasCount = 0

function injectFrontmatter(text, extra) {
  // extra: array of yaml lines appended just before the closing --- of the block
  return text.replace(FRONTMATTER, (m, body) => `---\n${body}\n${extra.join("\n")}\n---`)
}

if (!DRY) fs.rmSync(CONTENT, { recursive: true, force: true })

for (const { rel, text, mtime } of notes) {
  const relNoExt = rel.replace(/\.md$/, "")
  const isHome = rel === cfg.homeNote
  let out = text

  const extras = []

  // carry the vault file's real modification time so "recently updated"
  // ordering survives the full content/ regeneration on every publish
  if (!/^(modified|lastmod|updated):/m.test(out.match(FRONTMATTER)[1])) {
    extras.push(`modified: ${mtime.toISOString()}`)
  }

  // prev/next chapter pager for Bible notes (rendered by plugins/ek-pager)
  const pager = pagerByChapter.get(path.basename(rel, ".md"))
  if (pager) {
    if (pager.prev && slugForNote(pager.prev))
      extras.push(`pagerPrevTitle: "${pager.prev}"`, `pagerPrevUrl: "${slugForNote(pager.prev)}"`)
    if (pager.next && slugForNote(pager.next))
      extras.push(`pagerNextTitle: "${pager.next}"`, `pagerNextUrl: "${slugForNote(pager.next)}"`)
    extras.push(
      `pagerUpTitle: "${pager.book}"`,
      `pagerUpUrl: "/bible#${pager.book.toLowerCase().replace(/\s+/g, "-")}"`,
    )
  }

  // verse links: display "[[Leviticus 11#11:44]]" as "Leviticus 11:44"
  // (only when the anchor starts with the chapter number and no alias is set)
  out = out.replace(
    /(?<!!)\[\[([^\]|#]+?)\s+(\d+)#(\d+:[\d\-–,:]+)\]\]/g,
    (m, book, ch, anchor) => (anchor.startsWith(`${ch}:`) ? `[[${book} ${ch}#${anchor}|${book} ${anchor}]]` : m),
  )

  // legacy digital-garden image routes in raw HTML: /img/user/<vault path>
  // becomes /attachments/<basename> (the file is copied below)
  out = out.replace(/src="\/img\/user\/([^"]+)"/g, (m, p) => `src="/attachments/${path.basename(decodeURIComponent(p))}"`)

  // links into the old 11ty repo's tree (raw.github main/src/site/attachments)
  // are served from this site instead — the old tree no longer exists on main
  out = out.replace(
    /https:\/\/github\.com\/jag3773\/ekfocus\/raw\/main\/src\/site\/attachments\/([^)\s"'<]+)/g,
    (m, f) => {
      wanted.add(decodeURIComponent(f))
      return `/attachments/${f}`
    },
  )

  // legacy URL aliases (old digital-garden slugs) -> alias-redirects plugin
  const alias = cfg.legacyAliases[relNoExt]
  if (alias) {
    if (/^aliases:/m.test(out.match(FRONTMATTER)[1])) {
      console.warn(`WARN ${rel}: has its own aliases; legacy alias ${alias} NOT injected`)
    } else {
      extras.push(`aliases:`, `  - "${alias}"`)
      aliasCount++
    }
  }
  if (extras.length) out = injectFrontmatter(out, extras)

  // home note becomes the site root; give it a real title if it lacks one
  if (isHome) out = out.replace(/^title:\s*$/m, `title: ${cfg.siteTitle}`)

  // Bible index: regroup the flat "## [[Genesis 1]]" chapter list into one
  // section per book with compact numbered chapter pills (styled in custom.scss)
  if (rel === cfg.bibleIndexNote) {
    const books = new Map()
    for (const m of out.matchAll(/^##\s+\[\[(.+?)\]\]\s*$/gm)) {
      const cm = m[1].match(/^(.+?)\s+(\d+)$/)
      const [book, num] = cm ? [cm[1], cm[2]] : [m[1], null]
      if (!books.has(book)) books.set(book, [])
      books.get(book).push(num ? `[[${m[1]}|${num}]]` : `[[${m[1]}]]`)
    }
    const fmEnd = out.indexOf("\n---", 4) + 4
    const sections = [...books.entries()]
      .map(([book, chapters]) => `## ${book}\n\n${chapters.join(" ")}`)
      .join("\n\n")
    out = out.slice(0, fmEnd) + `\n\n# Berean Standard Bible\n\n${sections}\n`
  }

  for (const m of out.matchAll(EMBED_RE)) {
    const target = (m[1] ?? m[2]).trim()
    if (/^[a-z]+:\/\//.test(target)) continue // external URL
    if (!/\.[a-z0-9]+$/i.test(target) || target.endsWith(".md")) continue // note transclusion
    wanted.add(decodeURIComponent(path.basename(target)))
  }

  // raw HTML images too (e.g. <img src="/attachments/foo.png">)
  for (const m of out.matchAll(/<img[^>]+src="([^"]+)"/g)) {
    const target = m[1].trim()
    if (/^[a-z]+:\/\//.test(target) || target.startsWith("data:")) continue
    wanted.add(decodeURIComponent(path.basename(target)))
  }

  const dest = isHome ? "index.md" : rewritePath(relNoExt) + ".md"
  if (written.has(dest.toLowerCase())) {
    console.warn(`WARN duplicate destination ${dest} from ${rel} — skipped`)
    continue
  }
  written.add(dest.toLowerCase())
  if (!DRY) {
    const abs = path.join(CONTENT, dest)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, out)
  }
}

// --- site pages: repo-owned pages (not vault notes), e.g. recently-updated
const sitePagesDir = path.join(ROOT, cfg.sitePagesDir ?? "sitePages")
let sitePages = 0
if (fs.existsSync(sitePagesDir)) {
  for (const f of fs.readdirSync(sitePagesDir)) {
    if (!f.endsWith(".md")) continue
    if (!DRY) fs.copyFileSync(path.join(sitePagesDir, f), path.join(CONTENT, f))
    sitePages++
  }
}

// --- pass 3: copy referenced attachments --------------------------------
// old-garden references may use hyphenated filenames for files whose real
// names contain spaces — index those too
const hyphenIndex = new Map()
for (const [name, p] of attachmentIndex) hyphenIndex.set(name.replace(/\s+/g, "-"), p)

let copied = 0
const missing = []
for (const name of wanted) {
  const src = attachmentIndex.get(name) ?? hyphenIndex.get(name)
  if (!src) {
    missing.push(name)
    continue
  }
  if (!DRY) {
    const dest = path.join(CONTENT, "attachments", name)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.copyFileSync(src, dest)
  }
  copied++
}

console.log(
  `${DRY ? "[dry-run] " : ""}published ${written.size} notes (${linkedRefs.size} linked references), ` +
    `${sitePages} site pages, ${copied} attachments, ${aliasCount} legacy aliases`,
)
if (missing.length) console.warn(`missing attachments: ${missing.join(", ")}`)
if (!notes.some((n) => n.rel === cfg.homeNote))
  console.warn(`WARN home note ${cfg.homeNote} not found among published notes`)
