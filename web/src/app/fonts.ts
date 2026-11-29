/**
 * The display face of the interface is Libertinus Serif, the face Typst
 * sets documents in by default. The server already holds it for the
 * typesetter, so the page reads the font catalogue and takes the file from
 * there; no second copy ships. Until it arrives, and if it never does, the
 * headings use a serif of the system.
 */
import type { FontCatalogueEntry } from "./api.gen"

interface Info {
  family?: string
  variant?: { style?: string; weight?: number }
}

export function loadDisplayFont(): void {
  if (typeof FontFace === "undefined") return
  void (async () => {
    try {
      const catalogue = (await (await fetch("/fonts/fonts.json")).json()) as FontCatalogueEntry[]
      const face = catalogue.find((entry) => {
        const info = entry.info as Info
        return info.family === "Libertinus Serif" && info.variant?.style === "normal" && info.variant.weight === 600
      })
      if (!face) return
      const font = new FontFace("Nisaba Display", `url(/fonts/${face.file})`, { weight: "600", display: "swap" })
      document.fonts.add(await font.load())
    } catch {
      // The system serif stays.
    }
  })()
}
