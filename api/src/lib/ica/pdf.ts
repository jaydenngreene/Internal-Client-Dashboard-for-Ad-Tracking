import PDFDocument from 'pdfkit'
import { lexer, Tokens, Token } from 'marked'

// Renders the finished ICA Markdown as the branded PDF (cover, contents,
// part divider pages, page numbers on every page). The standard PDF fonts
// only cover Latin-1, so emoji and box-drawing characters are swapped or
// dropped by `clean`.

const INK = '#111827'
const MUTED = '#6B7280'
const ACCENT = '#1D4ED8'
const RULE = '#E5E7EB'
const MARGIN = 54

const SWAPS: Record<string, string> = {
  '→': '->', '←': '<-', '↓': 'v', '↑': '^', '≤': '<=', '≥': '>=', '–': '-', '—': ' - ', '‘': "'", '’': "'",
  '“': '"', '”': '"', '…': '...', '•': '-', '□': '[ ]', '☐': '[ ]', '✓': 'v', '✔': 'v', '×': 'x', '≈': '~',
}

export function clean(s: string): string {
  let out = ''
  for (const ch of s) {
    if (SWAPS[ch] !== undefined) out += SWAPS[ch]
    else if (ch.codePointAt(0)! <= 0xff) out += ch
    // anything else (emoji, ━ ─ box lines) is dropped
  }
  return out.replace(/[ \t]{2,}/g, ' ')
}

/** Inline Markdown -> runs of { text, bold, italic }. Links keep their text. */
function runs(text: string): { text: string; bold: boolean; italic: boolean }[] {
  const plain = clean(text).replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, '$1 ($2)').replace(/`([^`]+)`/g, '$1')
  const out: { text: string; bold: boolean; italic: boolean }[] = []
  const re = /(\*\*[^*]+\*\*|__[^_]+__|\*[^*\s][^*]*\*)/g
  let last = 0
  for (const m of plain.matchAll(re)) {
    if (m.index! > last) out.push({ text: plain.slice(last, m.index), bold: false, italic: false })
    const t = m[0]
    if (t.startsWith('**') || t.startsWith('__')) out.push({ text: t.slice(2, -2), bold: true, italic: false })
    else out.push({ text: t.slice(1, -1), bold: false, italic: true })
    last = m.index! + t.length
  }
  if (last < plain.length) out.push({ text: plain.slice(last), bold: false, italic: false })
  return out.filter((r) => r.text.length > 0)
}

function font(bold: boolean, italic: boolean) {
  return bold && italic ? 'Helvetica-BoldOblique' : bold ? 'Helvetica-Bold' : italic ? 'Helvetica-Oblique' : 'Helvetica'
}

type Doc = PDFKit.PDFDocument

function rich(doc: Doc, text: string, opts: { size?: number; x?: number; width?: number; color?: string; indent?: number } = {}) {
  const parts = runs(text)
  const x = opts.x ?? MARGIN
  const width = opts.width ?? doc.page.width - x - MARGIN
  doc.fontSize(opts.size ?? 10).fillColor(opts.color ?? INK)
  if (!parts.length) return
  parts.forEach((r, i) => {
    doc.font(font(r.bold, r.italic))
    const first = i === 0
    const last = i === parts.length - 1
    if (first) doc.text(r.text, x, doc.y, { width, continued: !last, lineGap: 2 })
    else doc.text(r.text, { continued: !last, lineGap: 2 })
  })
}

function ensureSpace(doc: Doc, h: number) {
  if (doc.y + h > doc.page.height - MARGIN) doc.addPage()
}

function table(doc: Doc, t: Tokens.Table) {
  const cols = t.header.length
  const width = doc.page.width - MARGIN * 2
  const colW = width / cols
  const pad = 4
  const size = cols > 5 ? 7.5 : 8.5
  const rowHeight = (cells: string[], bold: boolean) => {
    doc.fontSize(size).font(bold ? 'Helvetica-Bold' : 'Helvetica')
    return Math.max(...cells.map((c) => doc.heightOfString(clean(c).replace(/\*\*/g, ''), { width: colW - pad * 2 }))) + pad * 2
  }
  const drawRow = (cells: string[], bold: boolean, fill?: string) => {
    const h = rowHeight(cells, bold)
    ensureSpace(doc, h)
    const y = doc.y
    if (fill) doc.rect(MARGIN, y, width, h).fill(fill)
    cells.forEach((c, i) => {
      doc.fillColor(bold ? '#FFFFFF' : INK).fontSize(size).font(bold ? 'Helvetica-Bold' : 'Helvetica')
      doc.text(clean(c).replace(/\*\*/g, ''), MARGIN + i * colW + pad, y + pad, { width: colW - pad * 2 })
    })
    doc.strokeColor(RULE).lineWidth(0.5).rect(MARGIN, y, width, h).stroke()
    doc.y = y + h
  }
  drawRow(t.header.map((h) => h.text), true, ACCENT)
  t.rows.forEach((r, n) => drawRow(r.map((c) => c.text), false, n % 2 ? '#F9FAFB' : undefined))
  doc.x = MARGIN
  doc.moveDown(0.6)
}

function list(doc: Doc, l: Tokens.List, depth: number) {
  l.items.forEach((item, n) => {
    const bullet = l.ordered ? `${(Number(l.start) || 1) + n}.` : item.task ? (item.checked ? '[x]' : '[ ]') : '-'
    const x = MARGIN + depth * 14
    ensureSpace(doc, 14)
    const y = doc.y
    doc.font('Helvetica').fontSize(10).fillColor(MUTED).text(bullet, x, y, { width: 18 })
    doc.y = y
    const text = item.tokens.filter((t) => t.type === 'text' || t.type === 'paragraph').map((t) => (t as Tokens.Text).text).join(' ')
    rich(doc, text, { x: x + 18 })
    for (const sub of item.tokens) if (sub.type === 'list') list(doc, sub as Tokens.List, depth + 1)
  })
  doc.x = MARGIN
  if (depth === 0) doc.moveDown(0.4)
}

function divider(doc: Doc, title: string) {
  doc.addPage()
  doc.rect(0, 0, doc.page.width, doc.page.height).fill(ACCENT)
  doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(30).text(clean(title).replace(/^#+\s*/, ''), MARGIN, doc.page.height / 2 - 40, {
    width: doc.page.width - MARGIN * 2,
    align: 'center',
  })
  doc.addPage()
}

function render(doc: Doc, tokens: Token[]) {
  for (const t of tokens) {
    switch (t.type) {
      case 'heading': {
        const h = t as Tokens.Heading
        if (h.depth === 1 && /^part\s+\d/i.test(clean(h.text).trim())) divider(doc, h.text)
        const size = [0, 20, 15, 12.5, 11, 10.5, 10][h.depth] ?? 10
        ensureSpace(doc, size * 3)
        doc.moveDown(h.depth <= 2 ? 0.6 : 0.3)
        rich(doc, h.text.replace(/\*\*/g, ''), { size, color: h.depth <= 2 ? ACCENT : INK })
        doc.font('Helvetica')
        if (h.depth <= 2) {
          doc.moveTo(MARGIN, doc.y + 2).lineTo(doc.page.width - MARGIN, doc.y + 2).strokeColor(RULE).lineWidth(1).stroke()
          doc.moveDown(0.4)
        } else doc.moveDown(0.15)
        break
      }
      case 'paragraph':
        ensureSpace(doc, 24)
        rich(doc, (t as Tokens.Paragraph).text)
        doc.moveDown(0.5)
        break
      case 'list':
        list(doc, t as Tokens.List, 0)
        break
      case 'table':
        table(doc, t as Tokens.Table)
        break
      case 'blockquote':
        rich(doc, (t as Tokens.Blockquote).text, { x: MARGIN + 12, color: MUTED })
        doc.moveDown(0.5)
        break
      case 'code':
        ensureSpace(doc, 30)
        doc.font('Courier').fontSize(8.5).fillColor(INK).text(clean((t as Tokens.Code).text), MARGIN + 8, doc.y, { width: doc.page.width - MARGIN * 2 - 16 })
        doc.moveDown(0.5)
        break
      case 'hr':
        doc.moveDown(0.3)
        doc.moveTo(MARGIN, doc.y).lineTo(doc.page.width - MARGIN, doc.y).strokeColor(RULE).lineWidth(0.5).stroke()
        doc.moveDown(0.5)
        break
      case 'space':
        break
      default:
        if ('text' in t && typeof t.text === 'string' && t.text.trim()) {
          rich(doc, t.text)
          doc.moveDown(0.4)
        }
    }
    doc.x = MARGIN
  }
}

export interface IcaPdfInput {
  clientName: string
  generatedOn: string // already formatted, ET
  executiveSummary: string // markdown
  parts: { title: string; markdown: string }[]
}

export function renderIcaPdf(input: IcaPdfInput): Promise<Buffer> {
  const doc = new PDFDocument({ size: 'LETTER', margin: MARGIN, bufferPages: true, info: { Title: `${input.clientName} ICA` } })
  const chunks: Buffer[] = []
  doc.on('data', (c: Buffer) => chunks.push(c))
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)))
    doc.on('error', reject)
  })

  // Cover
  doc.rect(0, 0, doc.page.width, 8).fill(ACCENT)
  doc.fillColor(INK).font('Helvetica-Bold').fontSize(34).text(`${clean(input.clientName)} ICA`, MARGIN, 220, { width: doc.page.width - MARGIN * 2 })
  doc.moveDown(0.8).font('Helvetica').fontSize(12).fillColor(MUTED)
  doc.text(`Generated: ${input.generatedOn}`)
  doc.text('Prepared by: Greene Consulting Group')
  doc.moveDown(2).fillColor(INK).font('Helvetica-Bold').text('Confidential: Internal Use Only')
  doc.font('Helvetica').fillColor(MUTED).text('Powered by the ICA Intelligence System')

  // Contents
  doc.addPage()
  doc.font('Helvetica-Bold').fontSize(20).fillColor(ACCENT).text('Table of Contents', MARGIN, MARGIN)
  doc.moveDown(1).font('Helvetica').fontSize(12).fillColor(INK)
  doc.text('Executive Summary')
  for (const p of input.parts) doc.moveDown(0.4).text(clean(p.title))

  // Executive summary
  doc.addPage()
  render(doc, lexer(input.executiveSummary))

  for (const p of input.parts) render(doc, lexer(p.markdown))

  // Page numbers (skip the cover)
  const range = doc.bufferedPageRange()
  for (let i = range.start + 1; i < range.start + range.count; i++) {
    doc.switchToPage(i)
    const bottom = doc.page.margins.bottom
    doc.page.margins.bottom = 0
    doc.font('Helvetica').fontSize(8).fillColor(MUTED)
      .text(`${clean(input.clientName)} ICA  |  Page ${i + 1} of ${range.count}`, MARGIN, doc.page.height - 32, { width: doc.page.width - MARGIN * 2, align: 'center' })
    doc.page.margins.bottom = bottom
  }
  doc.end()
  return done
}
