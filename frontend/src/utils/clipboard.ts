export interface ClipboardDependencies {
  writeText?: (text: string) => Promise<void>;
  legacyCopy?: (text: string) => boolean;
}

function legacyCopyText(text: string): boolean {
  if (typeof document === "undefined") return false;
  const active = document.activeElement as HTMLElement | null;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.top = "-9999px";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  let copied = false;
  try {
    copied = document.execCommand("copy");
  } catch {
    copied = false;
  }
  textarea.remove();
  active?.focus?.({ preventScroll: true });
  return copied;
}

export async function copyText(text: string, deps: ClipboardDependencies = {}): Promise<boolean> {
  const writeText =
    deps.writeText ??
    (typeof navigator !== "undefined"
      ? navigator.clipboard?.writeText.bind(navigator.clipboard)
      : undefined);
  if (writeText) {
    try {
      await writeText(text);
      return true;
    } catch {
      /* Permission denied or insecure context: try the legacy selection fallback. */
    }
  }
  try {
    return (deps.legacyCopy ?? legacyCopyText)(text);
  } catch {
    return false;
  }
}
