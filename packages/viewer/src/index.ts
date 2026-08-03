import "./styles.css";
import { Flipbook, type FlipbookOptions } from "./viewer.js";

export { Flipbook, type FlipbookOptions };
export { Book, type BookOptions } from "./book.js";

/**
 * Mount a flipbook into an element.
 *
 *   Flipbook.mount(document.getElementById("book"), {
 *     manifestUrl: "/assets/books/abc123/manifest.json",
 *   });
 */
export async function mount(
  target: HTMLElement | string,
  options: FlipbookOptions,
): Promise<Flipbook> {
  const element =
    typeof target === "string"
      ? document.querySelector<HTMLElement>(target)
      : target;
  if (!element) throw new Error(`Flipbook target not found: ${String(target)}`);

  const book = new Flipbook(element);
  await book.load(options);
  return book;
}

/**
 * Auto-mount for the embed page and for anyone dropping the script tag onto a
 * static site — no build step required on their end.
 *
 *   <div data-flipbook="/path/to/manifest.json"></div>
 */
function autoMount(): void {
  for (const node of document.querySelectorAll<HTMLElement>("[data-flipbook]")) {
    const manifestUrl = node.dataset.flipbook;
    if (!manifestUrl || node.dataset.flipbookMounted) continue;
    node.dataset.flipbookMounted = "true";
    const chrome = node.dataset.flipbookChrome === "minimal" ? "minimal" : "full";
    void mount(node, { manifestUrl, chrome }).catch((error) => {
      node.textContent = error instanceof Error ? error.message : String(error);
    });
  }
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", autoMount);
  } else {
    autoMount();
  }
}
