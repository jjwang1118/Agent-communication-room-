// The permission modes offered here, in the order Shift+Tab goes through them. Also used by the server.
export const MODES = [
  { value: 'default', name: '每次都問', description: '改檔案、執行指令前先問你' },
  { value: 'acceptEdits', name: '自動改檔案', description: '改檔案不問，其他指令還是會問' },
  { value: 'plan', name: '只規劃', description: '只看和提計畫，不動手改' },
  { value: 'auto', name: '自動判斷', description: '由 Claude Code 檢查後直接做，有風險的會擋下' },
]

export const isMode = value => MODES.some(m => m.value === value)

export const modeName = value => MODES.find(m => m.value === value)?.name ?? (value ? '其他' : '照你的設定')

// nothing chosen and a mode of your own settings both count as the first one, which asks the most
export function nextMode(value) {
  const at = Math.max(0, MODES.findIndex(m => m.value === value))
  return MODES[(at + 1) % MODES.length].value
}
