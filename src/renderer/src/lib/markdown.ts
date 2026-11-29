import DOMPurify from 'dompurify'
import { marked } from 'marked'
import TurndownService from 'turndown'

marked.setOptions({ gfm: true, breaks: true })

/** Reverse converter for the WYSIWYG editor: HTML in the contenteditable → Markdown source. */
const turndown = new TurndownService({
  headingStyle: 'atx',
  bulletListMarker: '-',
  codeBlockStyle: 'fenced',
  emDelimiter: '*',
  strongDelimiter: '**',
  br: '\n'
})

// Memos/marked keeps <u> as inline HTML; turndown has no default rule, so preserve it.
turndown.addRule('underline', {
  filter: ['u', 'ins'],
  replacement: (content) => `<u>${content}</u>`
})

// Turndown core has no strikethrough rule either, so `<s>x</s>` used to collapse to plain `x`
// and the note lost its strike the moment it was read back from the editor.
turndown.addRule('strikethrough', {
  filter: ['s', 'del'],
  replacement: (content) => `~~${content}~~`
})

// marked renders a single newline as <br> (breaks:true); keep the round trip stable.
turndown.addRule('lineBreak', {
  filter: 'br',
  replacement: () => '\n'
})

// 任务清单：turndown 默认会把 <li> 里的复选框丢掉，编辑一条待办再保存就变成普通列表项。
// 这里把勾选状态写回 `- [ ]` / `- [x]`，缩进沿用 turndown 自带的四空格规则。
turndown.addRule('taskListItem', {
  filter: (node) => node.nodeName === 'LI' && node.querySelector('input[type="checkbox"]') !== null,
  replacement: (content, node) => {
    const box = node.querySelector('input[type="checkbox"]') as HTMLInputElement | null
    const checked = box && (box.checked || box.hasAttribute('checked')) ? 'x' : ' '
    // 复选框后面那格空白属于渲染产物，写回去时要丢掉，否则每保存一次就多一个空格。
    const body = content
      .replace(/^\n+/, '')
      .replace(/^[ \t]+/, '')
      .replace(/\n+$/, '')
      .replace(/\n(?!\n)/g, '\n    ')
    const parent = node.parentNode
    const ordered = parent?.nodeName === 'OL'
    const index = ordered && parent ? Array.prototype.indexOf.call(parent.children, node) + 1 : 0
    const prefix = ordered ? `${index}. [${checked}] ` : `- [${checked}] `
    return prefix + body + (node.nextSibling ? '\n' : '')
  }
})

export function htmlToMarkdown(html: string): string {
  // The private attachment scheme is only for rendering; store the original /file/ path.
  return turndown.turndown(html).replace(/\]\(memotrail:\/\/local\/file\//g, '](/file/')
}

/**
 * Memos stores Markdown; render it, then strip anything dangerous before it reaches the DOM.
 * Server-relative attachment URLs (`/file/...`) are rewritten onto the private `memotrail://`
 * scheme so images load with the Bearer token attached by the main process.
 */
const TAG_PATTERN = /#([\p{L}\p{N}_\-/]+)/gu

/** Wraps `#tag` occurrences in body text so tags read inline instead of in a separate chip row. */
function wrapInlineTags(root: HTMLElement, tagColors?: Record<string, string>): void {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const targets: Text[] = []
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node as Text
    const parent = text.parentElement
    if (!parent || parent.closest('code, pre, a')) continue
    TAG_PATTERN.lastIndex = 0
    if (TAG_PATTERN.test(text.data)) targets.push(text)
  }
  for (const text of targets) {
    const fragment = document.createDocumentFragment()
    let cursor = 0
    for (const match of text.data.matchAll(TAG_PATTERN)) {
      const index = match.index ?? 0
      if (index > cursor) fragment.append(text.data.slice(cursor, index))
      const span = document.createElement('span')
      span.className = 'md-tag'
      span.dataset['tag'] = match[1]
      span.textContent = match[0]
      // A tag keeps the colour the user assigned in the sidebar; otherwise the theme default wins.
      const custom = tagColors?.[match[1]]
      if (custom) span.style.color = custom
      fragment.append(span)
      cursor = index + match[0].length
    }
    if (cursor < text.data.length) fragment.append(text.data.slice(cursor))
    text.replaceWith(fragment)
  }
}

/**
 * Attachments live behind the private scheme so the main process can attach the Bearer token.
 * Memos writes `/file/attachments/...`, but a hand-written memo may leave a bare `attachments/...`
 * which would otherwise resolve against the renderer's own directory and fail to load.
 */
function prepareImages(root: HTMLElement): void {
  for (const img of Array.from(root.querySelectorAll('img'))) {
    const src = img.getAttribute('src') ?? ''
    if (src.startsWith('/file/')) img.setAttribute('src', `memotrail://local${src}`)
    else if (src.startsWith('attachments/')) img.setAttribute('src', `memotrail://local/file/${src}`)
  }

  // Paragraphs holding nothing but images become one row of square thumbnails. The text check
  // matters: `:has(> img:only-child)` also matches "text + image" paragraphs (text nodes are not
  // counted as children), which used to collapse the text line onto the image.
  for (const paragraph of Array.from(root.querySelectorAll('p'))) {
    if (!paragraph.querySelector('img')) continue
    if (paragraph.textContent?.trim()) continue
    paragraph.classList.add('md-img-row')
  }
}

export function renderMarkdown(
  content: string,
  tagColors?: Record<string, string>,
  options?: { interactiveTasks?: boolean }
): string {
  const html = marked.parse(content, { async: false }) as string
  const clean = DOMPurify.sanitize(html, { USE_PROFILES: { html: true } })
  const doc = new DOMParser().parseFromString(clean, 'text/html')
  wrapInlineTags(doc.body, tagColors)
  prepareImages(doc.body)
  prepareTasks(doc.body, Boolean(options?.interactiveTasks))
  return doc.body.innerHTML
}

/**
 * Task list items come out of marked as `<li><input disabled>`: a bullet plus a dead checkbox.
 * Tag the item so CSS can drop the bullet, and let the note card re-enable the box for clicking.
 * `data-task-index` is the position among all boxes in the body — the same order the `[ ]` markers
 * appear in the source, which is what `toggleTaskInMarkdown` walks.
 */
function prepareTasks(root: HTMLElement, interactive: boolean): void {
  let index = 0
  for (const box of Array.from(root.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'))) {
    const item = box.closest('li')
    if (!item) continue
    item.classList.add('md-task')
    if (box.hasAttribute('checked')) item.classList.add('md-task-done')
    box.dataset['taskIndex'] = String(index)
    index += 1
    if (interactive) box.removeAttribute('disabled')
  }
}

/** `- [ ]` / `1. [x]`，允许缩进与任意列表符号。 */
const TASK_LINE = /^(\s*(?:[-*+]|\d+[.)])\s+)\[([ xX])\](\s?)(.*)$/

/**
 * 翻转第 `index` 个待办项，返回新的 Markdown；找不到时返回 null。
 * 代码块里的 `- [ ]` 只是文本，不参与计数 —— 否则列表里第一个勾选框会改到错的行走。
 */
export function toggleTaskInMarkdown(content: string, index: number): string | null {
  const lines = content.split('\n')
  let inFence = false
  let seen = -1
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const match = line.match(TASK_LINE)
    if (!match) continue
    seen += 1
    if (seen !== index) continue
    const next = match[2] === ' ' ? 'x' : ' '
    lines[i] = `${match[1]}[${next}]${match[3]}${match[4]}`
    return lines.join('\n')
  }
  return null
}

/**
 * Same rewrite as `renderMarkdown`, for callers that build their own `<img>` (the composer's
 * attachment strip). Server-relative attachments need the private scheme to carry the token.
 */
export function attachmentUrl(url: string): string {
  if (url.startsWith('/file/')) return `memotrail://local${url}`
  if (url.startsWith('attachments/')) return `memotrail://local/file/${url}`
  return url
}

/** "刚刚 / 5 分钟前 / 昨天 14:20 / 3 月 2 日" — compact, good enough for a timeline. */
export function relativeTime(iso?: string): string {
  if (!iso) return ''
  const date = new Date(iso)
  const diff = Date.now() - date.getTime()
  const minute = 60_000
  if (diff < minute) return '刚刚'
  if (diff < 60 * minute) return `${Math.floor(diff / minute)} 分钟前`
  if (diff < 24 * 60 * minute) return `${Math.floor(diff / (60 * minute))} 小时前`
  if (diff < 48 * 60 * minute) return `昨天 ${date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`
  const sameYear = date.getFullYear() === new Date().getFullYear()
  return date.toLocaleDateString('zh-CN', sameYear ? { month: 'long', day: 'numeric' } : { year: 'numeric', month: 'long', day: 'numeric' })
}
