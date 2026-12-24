/** F6 walks through the parts of the window that are there. */
const regions = [
  { root: "#files-pane", target: "[role=treeitem][tabindex='0']" },
  { root: "#source-pane", target: ".cm-content" },
  { root: "[data-desk]", target: "" },
  { root: "#notes, #notes-list", target: "[data-note-id][tabindex='0']", empty: "#notes-heading" },
  { root: "#agent-panel", target: "#agent-text", empty: "#agent-heading" },
  { root: "#status", target: "" },
] as const
const visible = (e: Element | null | undefined): e is HTMLElement => !!e?.getClientRects().length

export function focusRegion(by: 1 | -1) {
  const found = regions.flatMap(({ root, target, ...region }) => {
    const node = [...document.querySelectorAll(root)].find(visible)
    const inner = target ? node?.querySelector(target) : node
    if (!node) return []
    if (visible(inner)) return [{ node, inner }]
    // The heading stands in the toolbar, so the region with no notes is the heading itself.
    const heading = "empty" in region ? document.querySelector(region.empty) : null
    return visible(heading) ? [{ node: heading, inner: heading }] : []
  })
  // Notes stand inside the desk, so the last match is the closest one.
  const at = found.map((r) => r.node.contains(document.activeElement)).lastIndexOf(true)
  const next = at < 0 ? (by > 0 ? 0 : found.length - 1) : (at + by + found.length) % found.length
  found[next]?.inner.focus()
}
