// Files you restored that Claude has not heard about, per session, kept with the window like a draft.
import { reveal } from './card-checks.js'

// a file name is only ever a name: line breaks and what cannot be seen are written out
export const plain = value => reveal(value).text.replace(/[\n\t]/g, found => found === '\n' ? '⟨U+000A⟩' : '⟨U+0009⟩')
let changed = () => {}
const lists = new Map() // session -> the files the server says Claude has not heard about
// what is on its way in a message, kept with the window like a draft
const read = id => { try { return JSON.parse(sessionStorage.getItem(`told:${id}`)) ?? [] } catch { return [] } }
function change(id, work) {
  const next = work(read(id))
  try { sessionStorage.setItem(`told:${id}`, JSON.stringify(next)) } catch {}
  changed()
}
const WORDS = /^（我在操作台復原了這些檔案：.*。請以檔案現在的內容為準。）\n\n/
const same = (a, b) => a.file === b.file && a.at === b.at

export const told = {
  onChange: listener => { changed = listener },
  // the list of one session as the server has it: the record of what has been heard is there
  listed(id, rows) {
    lists.set(id, rows.filter(r => r.tell).map(r => ({ file: r.id, at: r.tell, name: plain(r.path.split('/').pop()), path: plain(r.rel) })))
    changed()
  },
  waiting: id => (lists.get(id) ?? []).filter(f => !read(id).some(e => e.sent && same(e, f))),
  send: (session, files) => fetch('/api/files/told', { method: 'POST', body: JSON.stringify({ session, files }) }).catch(() => {}),
  skip(id) {
    const files = told.waiting(id)
    if (!files.length) return
    change(id, all => [...all.filter(e => !files.some(f => same(e, f))), ...files.map(f => ({ file: f.file, at: f.at, sent: 'skipped' }))])
    told.send(id, files.map(f => ({ id: f.file, at: f.at })))
  },
  // the words that go in front of the next message
  attach(id, text, uuid) {
    const files = told.waiting(id)
    if (!files.length) return text
    change(id, all => [...all.filter(e => !files.some(f => same(e, f))), ...files.map(f => ({ file: f.file, at: f.at, sent: uuid }))])
    return `（我在操作台復原了這些檔案：${files.map(f => f.path).join('、')}。請以檔案現在的內容為準。）\n\n${text}`
  },
  // The message did not get there. Tried again, it gets the words that are right by then, not the old ones.
  back(id, uuid) {
    if (read(id).some(e => e.sent === uuid)) change(id, all => all.filter(e => e.sent !== uuid))
  },
  bare: text => text.replace(WORDS, ''),
  // Claude has read the message
  settle(id, outbox) {
    const got = new Set(outbox.filter(o => o.state === 'read' || o.state === 'done').map(o => o.uuid))
    const heard = read(id).filter(e => got.has(e.sent))
    if (!heard.length) return
    change(id, all => all.map(e => got.has(e.sent) ? { ...e, sent: 'read' } : e))
    told.send(id, heard.map(e => ({ id: e.file, at: e.at })))
  },
}
