// What a permission card has to point out. Pure functions, also run by the tests.

// zero-width and control characters and direction marks, blanks that are not spaces: nothing you would see, or an order you would not expect
const UNSEEN = /[^\P{Cc}\n\t]|\p{Cf}|[\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180F\u2028\u2029\u2800\u3164\uFFA0\u{E0100}-\u{E01EF}]|(?<!\p{Extended_Pictographic})[\uFE00-\uFE0F]/gu

// each one written out as ⟨U+202E⟩; `hidden` says there was at least one
export function reveal(value) {
  let hidden = false
  const text = String(value ?? '').replace(UNSEEN, found => {
    hidden = true
    return `⟨U+${found.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}⟩`
  })
  return { text, hidden }
}

const word = names => new RegExp(`(?<![\\w.-])(?:${names})(?:\\.exe|\\.cmd)?(?![\\w-])`, 'i')
const DELETE = word('rm|rmdir|del|erase|rd|ri|remove-item|clear-content|unlink|shred|rimraf|rmtree|diskpart|format-volume|clear-disk|mkfs(?:\\.\\w+)?')
const DELETE_MORE = /::delete\(|\.delete\(|\bfind\b[^\n]*\s-delete\b|\b(?:rmtree|os\.remove|os\.unlink|unlinkSync|rmSync)\b|\brobocopy\b[^\n]*\/(?:mir|purge|move?)\b|(?<![\w.-])format(?:\.com)?\s+[a-z]:|(?<![\w.-])dd\s[^\n]*\bof=/i
const DOWNLOAD = word('curl|wget|invoke-webrequest|iwr|invoke-restmethod|irm|start-bitstransfer|bitsadmin|npx')
const DOWNLOAD_MORE = /\.download(string|file|data)\w*\(|\bcertutil\b[^\n]*urlcache|(?<![\w.-])(?:npm|pnpm|yarn)(?:\.cmd)?\s+(?:i|install|ci|add)\b|(?<![\w.-])(?:pip3?|winget|choco|scoop|uv\s+pip)(?:\.exe)?\s+install\b/i
const RUNS = /\|\s*(?:(?:sudo|env)\s+)*(?:[^\s|]*[\\/])?(?:ba|z|da|k)?sh(?:\.exe)?(?![\w-])|(?<![\w.-])(?:iex|invoke-expression)(?![\w-])|\|\s*(?:pwsh|powershell|python3?|node)(?![\w-])|(?<![\w.-])(?:ba|z)?sh\s+(?:-c\s+)?["']?[<$]\(/i
const SENDS = word('scp|sftp|rsync|rclone|azcopy|ftp|ssh')
const CURL = word('curl'), PSWEB = word('invoke-webrequest|iwr|invoke-restmethod|irm'), GH = word('gh')
const CURL_SENDS = /\s(?:-[a-zA-Z]*[dFT]|--(?:data|form|json|upload-file)[\w-]*|(?:-X|--request)[\s=]*["']?(?:post|put|patch|delete)\b)/
const PS_SENDS = /\s-(?:body|infile|form|method\s+["']?(?:post|put|patch|delete))\b/i
// the subcommand and what follows it, past options such as -C folder
const GIT = /(?<![\w.-])git(?:\.exe)?(?:\s+(?:-[cC]\s+\S+|--?[\w-]+(?:=\S+)?))*\s+([a-z][\w-]*)([^\n]*)/i
const SEARCH = /^\s*(?:grep|egrep|rg|findstr|select-string)(?![\w-])/i

// gold reminders for a command. Words inside quotes count too: better one too many. None does not mean safe.
export function commandWarnings(command) {
  const all = String(command ?? '').replace(UNSEEN, '')
  // looking for a word is not running it, unless something else runs inside
  const parts = all.split(/[;&|\n\r]+/).filter(p => !SEARCH.test(p) || /`|\$\(/.test(p))
  const any = test => parts.some(test)
  const git = test => any(p => { const m = GIT.exec(p); return !!m && test(m[1].toLowerCase(), m[2]) })
  const out = []
  if (any(p => DELETE.test(p) || DELETE_MORE.test(p))
    || git((sub, rest) => sub === 'clean' || sub === 'restore' || (sub === 'reset' && /--hard/.test(rest)) || (sub === 'stash' && /^\s+(drop|clear)\b/.test(rest))
      || (sub === 'checkout' && /\s--(\s|$)|\s\.(\s|$)|\s-f\b|--force/.test(rest)) || (sub === 'branch' && /\s-D\b/.test(rest)))) {
    out.push('可能會刪除檔案或還沒存的修改')
  }
  if (any(p => DOWNLOAD.test(p) || DOWNLOAD_MORE.test(p)) || git(sub => ['clone', 'pull', 'fetch', 'submodule'].includes(sub))) {
    out.push(RUNS.test(all) ? '會從網路下載東西並直接執行' : '會從網路下載東西')
  }
  if (git(sub => sub === 'push') || any(p => SENDS.test(p) || (CURL.test(p) && (CURL_SENDS.test(p) || /\s-X\s*["']?(?:post|put|patch|delete)\b/i.test(p))) || (PSWEB.test(p) && PS_SENDS.test(p))
    || /\.upload(string|file|data|values)\w*\(/i.test(p) || /\baws\b[^\n]*\bs3\s+(cp|sync|mv)\b|\bgsutil\b|\bgcloud\s+storage\b/i.test(p)
    || /(?<![\w.-])(npm|pnpm|yarn)(\.cmd)?\s[^\n]*\bpublish\b|\bdocker\s+push\b/i.test(p)
    || (GH.test(p) && /\b(pr|issue|release|repo|gist)\s+(create|merge|comment|close|edit|upload|delete|review|reopen|ready)\b|\bapi\b.*\s(-X|--method|-f|-F|--field|--input)\b/.test(p)))) {
    out.push('會把內容送到網路上')
  }
  return out
}
