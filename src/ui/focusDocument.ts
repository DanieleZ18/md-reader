import { focusCaret, keyboardIsFree } from '../editor/keyboard'
import { ui } from '../state/ui'

// The one rule for the keyboard: a document gets it only if the user has done
// nothing else since choosing that document, or since leaving what lay above it.

let inputs = 0
for (const type of ['keydown', 'pointerdown'] as const) {
  window.addEventListener(
    type,
    (e) => {
      // a key that is still held down from the choice is no new input
      if (!(e instanceof KeyboardEvent && e.repeat)) inputs++
    },
    true,
  )
}

/** Take this when the user chooses a document, before waiting for anything. */
export const inputsSoFar = () => inputs

/**
 * Puts the keyboard back into the document on screen, for instance after an
 * overlay has closed, unless something else has it. A document that is still
 * loading cannot take the focus: wait for store.ready.
 */
export function focusShownDocument(): void {
  if (!keyboardIsFree()) return
  const doc = ui.get().store?.current()
  if (!doc) return
  if (doc.mode === 'source') {
    const areas = document.querySelectorAll<HTMLTextAreaElement>('textarea.mdr-source')
    areas[areas.length - 1]?.focus({ preventScroll: true })
    return
  }
  const view = ui.editor()?.view()
  if (view) focusCaret(view)
}

/**
 * For an overlay that has closed: back to the field that was being typed in
 * `before` it opened, otherwise to the document.
 */
export function focusBack(before: Element | null): void {
  if (
    keyboardIsFree() &&
    (before instanceof HTMLInputElement || before instanceof HTMLTextAreaElement)
  ) {
    before.focus({ preventScroll: true })
  }
  focusShownDocument()
}

/**
 * Puts the caret into a document the user has chosen, once it can be edited.
 * What has the keyboard when this is called gives it up, unless the user goes
 * on typing there; a field the user moves to later keeps it. `since` is for a
 * document that had to be read first, see inputsSoFar: whatever was typed
 * meanwhile was not meant for it.
 */
export async function focusOnceReady(id: string, since = inputs): Promise<void> {
  if (inputs !== since) return
  const held = document.activeElement
  const store = ui.get().store
  await store?.ready(id)
  if (store?.current()?.id !== id) return
  // a dialog lies outside the shell and keeps it
  if (
    inputs === since &&
    held instanceof HTMLElement &&
    held === document.activeElement &&
    held.closest('.mdr-shell')
  ) {
    held.blur()
  }
  focusShownDocument()
}
