// Which terminal comes to the front when the one in front is gone: the one after it, else the one before it.
export function neighbour(before, left, gone) {
  const at = before.findIndex(t => t.id === gone), stays = t => left.some(n => n.id === t.id)
  return (before.slice(at + 1).find(stays) ?? before.slice(0, Math.max(0, at)).findLast(stays))?.id
}
