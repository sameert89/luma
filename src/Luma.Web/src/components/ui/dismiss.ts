/**
 * Swallows the click that follows the pointer gesture now in progress.
 *
 * Anything that closes or chooses on pointer down leaves the click to land on whatever ends up
 * under the finger once it has gone: dismissing a sheet presses the button behind it, and picking
 * a search suggestion presses whatever the list was covering. The click is caught once, in the
 * capture phase, so it never reaches the element underneath.
 *
 * Only for gestures — a keyboard choice is followed by no click, and swallowing one would eat the
 * person's next deliberate tap instead.
 */
export function swallowNextClick() {
  const swallow = (event: MouseEvent) => {
    event.stopPropagation()
    event.preventDefault()
    cancel()
  }
  // Removing the target can cancel the original click entirely. Never swallow a new gesture.
  function cancel() {
    window.clearTimeout(timer)
    window.removeEventListener('click', swallow, true)
    window.removeEventListener('pointerdown', cancel, true)
    window.removeEventListener('keydown', cancel, true)
  }
  const timer = window.setTimeout(cancel, 500)
  window.addEventListener('pointerdown', cancel, { capture: true, once: true })
  window.addEventListener('keydown', cancel, { capture: true, once: true })
  window.addEventListener('click', swallow, { capture: true, once: true })
}
