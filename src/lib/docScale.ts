// Scale factor for the document column, written to --mdr-scale by the app.
// 1 while the pane is within 1.6x of the column width, up to 1.25 when the
// window is much wider; quantized to 0.025 so resizes don't relayout every px.
export function docScale(paneWidth: number, docWidthPx: number): number {
  if (
    !Number.isFinite(paneWidth) ||
    !Number.isFinite(docWidthPx) ||
    paneWidth <= 0 ||
    docWidthPx <= 0
  ) {
    return 1
  }
  const clamped = Math.min(1.25, Math.max(1, paneWidth / (docWidthPx * 1.6)))
  return Math.round(clamped / 0.025) * 0.025
}
