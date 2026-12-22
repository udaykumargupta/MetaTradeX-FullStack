// Icons of the Pro chart page (pro.html). Drawn for this extension: simple line glyphs on a
// 28×28 grid (drawing toolbar) or an 18×18 grid (top toolbar), stroked with currentColor so CSS sets
// their colour. Each value is SVG markup for an inline <svg>.

const svg = (size, body, extra = '') =>
  `<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" fill="none" stroke="currentColor" ` +
  `stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"${extra}>${body}</svg>`;

const dot = (x, y, r = 2) => `<circle cx="${x}" cy="${y}" r="${r}"/>`;

// ── Drawing toolbar (28 px) ──
export const SIDE = {
  cursor: svg(28, '<path d="M14 5v7M14 16v7M5 14h7M16 14h7"/>'),
  segment: svg(28, `<path d="M8.5 19.5l11-11"/>${dot(7, 21)}${dot(21, 7)}`),
  rayLine: svg(28, `<path d="M8.5 19.5L24 4"/>${dot(7, 21)}${dot(15, 13)}`),
  straightLine: svg(28, `<path d="M4 24L24 4"/>${dot(10, 18)}${dot(18, 10)}`),
  horizontalStraightLine: svg(28, `<path d="M3 14h9M16 14h9"/>${dot(14, 14)}`),
  horizontalRayLine: svg(28, `<path d="M9 14h16"/>${dot(7, 14)}`),
  horizontalSegment: svg(28, `<path d="M8 14h12"/>${dot(6, 14)}${dot(22, 14)}`),
  verticalStraightLine: svg(28, `<path d="M14 3v9M14 16v9"/>${dot(14, 14)}`),
  priceLine: svg(28, `<path d="M9 17h7"/>${dot(7, 17)}<path d="M16.5 13.5h7.5v7h-7.5l-2-3.5z"/>`),
  parallelStraightLine: svg(28, `<path d="M4 17L17 4M11 24L24 11"/>${dot(9, 12)}${dot(16, 19)}`),
  priceChannelLine: svg(28, `<path d="M4 21L21 4M7 24L24 7"/><path d="M4 14l7-7" stroke-dasharray="2 2.5"/>`),
  fibonacciLine: svg(28, '<path d="M4 6h20M4 11h20M4 16h20M4 21h20"/><path d="M6 21L22 6" stroke-dasharray="2 2.5"/>'),
  brush: svg(28, '<path d="M5 22c3 0 4-2 5-4s3-3 5-1"/><path d="M13 15l9-9 2 2-9 9z"/>'),
  simpleAnnotation: svg(28, '<path d="M6 7h16v11h-7l-4 4v-4H6z"/><path d="M10 11h8M10 14h5"/>'),
  simpleTag: svg(28, '<path d="M5 9h13l5 5-5 5H5z"/>' + dot(9, 14, 1.3)),
  magnet: svg(28, '<path d="M8 6v8a6 6 0 0012 0V6"/><path d="M8 6h3.5v8a2.5 2.5 0 005 0V6H20"/><path d="M8 10h3.5M16.5 10H20"/>'),
  magnetStrong: svg(28, '<path d="M8 6v8a6 6 0 0012 0V6"/><path d="M8 6h3.5v8a2.5 2.5 0 005 0V6H20"/><path d="M8 10h3.5M16.5 10H20"/><path d="M5 3l2 2M23 3l-2 2"/>'),
  lock: svg(28, '<rect x="7.5" y="12.5" width="13" height="10" rx="1.5"/><path d="M10 12.5V9.5a4 4 0 018 0v3"/><path d="M14 16.5v2"/>'),
  unlock: svg(28, '<rect x="7.5" y="12.5" width="13" height="10" rx="1.5"/><path d="M10 12.5V9.5a4 4 0 017.6-1.7"/><path d="M14 16.5v2"/>'),
  eye: svg(28, '<path d="M3.5 14S7.5 7.5 14 7.5 24.5 14 24.5 14 20.5 20.5 14 20.5 3.5 14 3.5 14z"/>' + dot(14, 14, 3)),
  eyeOff: svg(28, '<path d="M3.5 14S7.5 7.5 14 7.5 24.5 14 24.5 14 20.5 20.5 14 20.5 3.5 14 3.5 14z"/>' + dot(14, 14, 3) + '<path d="M5 23L23 5"/>'),
  trash: svg(28, '<path d="M6 8.5h16M11.5 8.5V6h5v2.5M8.5 8.5l1 14h9l1-14M12.5 12v7M15.5 12v7"/>'),
  chevron: svg(8, '<path d="M2.5 1.5L5.5 4 2.5 6.5"/>'),
};

// ── Top toolbar (18 px) ──
export const BAR = {
  caret: svg(10, '<path d="M2 3.5h6L5 7z" fill="currentColor" stroke="none"/>'),
  indicators: svg(18, '<path d="M2 15.5h14"/><path d="M2.5 12.5l3.5-4 3 2.5 5-6"/><path d="M12 4.5h2.5V7"/>'),
  chartType: svg(18, '<path d="M5.5 2.5v13M12.5 2.5v13"/><rect x="3.5" y="5.5" width="4" height="6" rx=".5"/><rect x="10.5" y="7.5" width="4" height="5" rx=".5"/>'),
  // Display settings: lines with an eye; Settings: the hexagon nut.
  display: svg(18, '<path d="M2 4h14M2 8h7M2 12h5"/><path d="M8.5 13.2s1.9-3.2 4.5-3.2 4.5 3.2 4.5 3.2-1.9 3.2-4.5 3.2-4.5-3.2-4.5-3.2z"/>' + dot(13, 13.2, 1.2)),
  settings: svg(18, '<path d="M9 1.8l6.2 3.6v7.2L9 16.2l-6.2-3.6V5.4z"/>' + dot(9, 9, 2.4)),
  templates: svg(18, '<path d="M3.5 2.5h11v13l-5.5-3.5-5.5 3.5z"/><path d="M6.5 6h5M6.5 8.8h3.5"/>'),
  formula: svg(18, '<rect x="2" y="2" width="14" height="14" rx="2"/><path d="M10.5 5h-1A1.5 1.5 0 008 6.5V13M6 8.5h4.5M10.5 9.5l3 3.5M13.5 9.5l-3 3.5"/>'),
  replay: svg(18, '<path d="M3.2 9a5.8 5.8 0 101.7-4.1"/><path d="M4.9 2.2v2.7h2.7"/><path d="M7.6 6.6v4.8l3.8-2.4z" fill="currentColor"/>'),
  play: svg(16, '<path d="M4.5 3v10l8.5-5z" fill="currentColor"/>'),
  pause: svg(16, '<path d="M4.5 3h2.4v10H4.5zM9.1 3h2.4v10H9.1z" fill="currentColor" stroke="none"/>'),
  stepForward: svg(16, '<path d="M3.5 3.5v9l6.5-4.5z" fill="currentColor"/><path d="M12 3.5v9"/>'),
  toLive: svg(16, '<path d="M2.5 3.5v9l5-4.5zM8 3.5v9l5-4.5z" fill="currentColor"/><path d="M14 3.5v9"/>'),
  // Go to: a calendar with an arrow (the bottom bar).
  goTo: svg(20, '<rect x="2.5" y="4" width="15" height="13" rx="1.5"/><path d="M2.5 8h15M6.5 2.5v3M13.5 2.5v3M8 12.5h5M11 10.5l2 2-2 2"/>'),
  edit: svg(14, '<path d="M2.5 11.5l.6-2.6 6.6-6.6 2 2-6.6 6.6z"/><path d="M8.5 3.5l2 2"/>'),
  trash: svg(14, '<path d="M2.5 4h9M5.5 4V2.5h3V4M3.8 4l.6 8h5.2l.6-8"/>'),
  screenshot: svg(18, '<path d="M2.5 6h3l1.5-2h4l1.5 2h3v8.5h-13z"/>' + dot(9, 10, 2.6)),
  fullscreen: svg(18, '<path d="M2.5 6.5v-4h4M11.5 2.5h4v4M15.5 11.5v4h-4M6.5 15.5h-4v-4"/>'),
  exitFullscreen: svg(18, '<path d="M6.5 2.5v4h-4M15.5 6.5h-4v-4M11.5 15.5v-4h4M2.5 11.5h4v4"/>'),
  check: svg(14, '<path d="M3 7.5l2.5 2.5L11 4.5"/>'),
  close: svg(10, '<path d="M2.5 2.5l5 5M7.5 2.5l-5 5"/>'),
  collapse: svg(12, '<path d="M3 7.5L6 4.5l3 3"/>'),
  expand: svg(12, '<path d="M3 4.5L6 7.5l3-3"/>'),
  // Legend row buttons (14 px): show / hide, settings, more.
  eye: svg(14, '<path d="M1.5 7S3.8 3.2 7 3.2 12.5 7 12.5 7 10.2 10.8 7 10.8 1.5 7 1.5 7z"/>' + dot(7, 7, 1.6)),
  eyeOff: svg(14, '<path d="M1.5 7S3.8 3.2 7 3.2 12.5 7 12.5 7 10.2 10.8 7 10.8 1.5 7 1.5 7z"/>' + dot(7, 7, 1.6) + '<path d="M2.5 11.5l9-9"/>'),
  gear: svg(14, '<path d="M7 1.4l4.8 2.8v5.6L7 12.6 2.2 9.8V4.2z"/>' + dot(7, 7, 1.8)),
  dots: svg(14, '<circle cx="3" cy="7" r=".9" fill="currentColor"/><circle cx="7" cy="7" r=".9" fill="currentColor"/><circle cx="11" cy="7" r=".9" fill="currentColor"/>'),
  search: svg(16, '<circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5l3.5 3.5"/>'),
};

// Chart-type icons for the chart-type menu (18 px).
export const TYPES = {
  ohlc: svg(18, '<path d="M6 3v12M6 6H3.5M6 12h2.5M12 4v11M12 7H9.5M12 13h2.5"/>'),
  candle_solid: svg(18, '<path d="M5.5 2.5v13M12.5 2.5v13"/><rect x="3.5" y="5.5" width="4" height="6" rx=".5" fill="currentColor"/><rect x="10.5" y="7.5" width="4" height="5" rx=".5" fill="currentColor"/>'),
  candle_up_stroke: svg(18, '<path d="M5.5 2.5v13M12.5 2.5v13"/><rect x="3.5" y="5.5" width="4" height="6" rx=".5"/><rect x="10.5" y="7.5" width="4" height="5" rx=".5" fill="currentColor"/>'),
  heikin_ashi: svg(18, '<path d="M5.5 2.5v13M12.5 4.5v9"/><rect x="3.5" y="4.5" width="4" height="8" rx="1"/><rect x="10.5" y="6.5" width="4" height="5" rx="1" fill="currentColor"/>'),
  line: svg(18, '<path d="M2 13l4-5 3.5 3L16 4"/>'),
  area: svg(18, '<path d="M2 13l4-5 3.5 3L16 4"/><path d="M2 13l4-5 3.5 3L16 4v11.5H2z" fill="currentColor" fill-opacity=".25" stroke="none"/>'),
  // Baseline: a line crossing a dashed base level, filled above and below it.
  baseline: svg(18, '<path d="M1.5 9h15" stroke-dasharray="1.6 1.6"/><path d="M2 12l3.5-5 3 3.5L12 5l4 6"/>' +
    '<path d="M3.4 9L5.5 7l1.6 2zM10.6 9L12 5l2.7 4z" fill="currentColor" fill-opacity=".3" stroke="none"/>' +
    '<path d="M2 12l1.4-3h3.7l1.4 1.5.9-1.5zM14.7 9H16v2z" fill="currentColor" fill-opacity=".15" stroke="none"/>'),
};

// ── Drawing tools (28 px), one per tool of src/draw-tools.js and the cursor modes ──
const d = (x, y, r = 1.8) => `<circle cx="${x}" cy="${y}" r="${r}"/>`;
const P = (path) => `<path d="${path}"/>`;
const F = (path, o = '.25') => `<path d="${path}" fill="currentColor" fill-opacity="${o}" stroke="none"/>`;
export const TOOL_ICONS = {
  // cursors
  cross: SIDE.cursor,
  dot: svg(28, `<circle cx="14" cy="14" r="2.6" fill="currentColor" stroke="none"/>`),
  arrow: svg(28, P('M9 6l11 9.5-5.3.6 3.1 6.4-2.3 1.1-3.1-6.4L9 20.9z')),
  eraser: svg(28, P('M6 19l9.5-9.5 6 6L16 21H9z') + P('M11 14l6 6M6 23h16')),
  // lines
  segment: SIDE.segment,
  rayLine: SIDE.rayLine,
  tlInfoLine: svg(28, P('M6 20L20 8') + d(6, 20) + d(20, 8) + P('M15 19h8M15 22.5h5')),
  straightLine: SIDE.straightLine,
  tlTrendAngle: svg(28, P('M6 21L21 8M6 21h15') + d(6, 21) + d(21, 8) + P('M13 21a7 7 0 00-1.8-4.6')),
  horizontalStraightLine: SIDE.horizontalStraightLine,
  horizontalRayLine: SIDE.horizontalRayLine,
  verticalStraightLine: SIDE.verticalStraightLine,
  tlCrossLine: svg(28, P('M3 14h9M16 14h9M14 3v9M14 16v9') + d(14, 14)),
  // channels
  tlParallelChannel: svg(28, P('M4 15L17 6M11 23l13-9') + F('M4 15L17 6l7 8-13 9z', '.18') + d(4, 15) + d(17, 6) + d(24, 14)),
  tlRegression: svg(28, P('M4 19L24 9') + P('M4 14L24 4M4 24l20-10') + F('M4 14L24 4v10L4 24z', '.15')),
  tlFlatTopBottom: svg(28, P('M4 22L24 10M4 7h20') + F('M4 7h20v3L4 22z', '.15') + d(4, 22) + d(24, 10)),
  tlDisjointChannel: svg(28, P('M4 20L24 12M4 8l20 6') + F('M4 8l20 6v-2L4 20z', '.15')),
  tlPitchfork: svg(28, P('M5 14L23 14M10 7l13 0M10 21l13 0M10 7v14') + d(5, 14) + d(10, 7) + d(10, 21)),
  // fib & gann
  tlFibRetracement: SIDE.fibonacciLine,
  tlFibExtension: svg(28, P('M4 22l6-12 5 7') + P('M15 6h10M15 11h10M15 16h10M15 21h10') + d(4, 22) + d(10, 10) + d(15, 17)),
  tlFibChannel: svg(28, P('M3 12L17 4M5 18l14-8M7 24l14-8') + d(3, 12) + d(17, 4)),
  tlFibTimeZone: svg(28, P('M5 4v20M8 4v20M11 4v20M15 4v20M21 4v20')),
  tlFibSpeedFan: svg(28, P('M5 23L24 5M5 23l19-7M5 23l19-12M5 23l7-19M5 23l12-19') + d(5, 23)),
  tlFibCircles: svg(28, `<circle cx="14" cy="14" r="4"/><circle cx="14" cy="14" r="7.5"/><circle cx="14" cy="14" r="11"/>`),
  tlGannBox: svg(28, `<rect x="5" y="5" width="18" height="18"/>` + P('M5 5l18 18M23 5L5 23M14 5v18M5 14h18')),
  tlGannFan: svg(28, P('M5 23L24 4M5 23l19-9M5 23l19-14M5 23l9-19M5 23l14-19') + d(5, 23)),
  // patterns
  tlXABCD: svg(28, P('M3 20l5-13 5 9 5-11 6 16') + F('M3 20l5-13 5 9z', '.2') + F('M13 16l5-11 6 16z', '.2')),
  tlABCD: svg(28, P('M4 20l6-12 6 7 8-10') + d(4, 20) + d(10, 8) + d(16, 15) + d(24, 5)),
  tlTrianglePattern: svg(28, P('M3 6l7 16 6-12 8 8') + F('M3 6l7 16 6-12z', '.2')),
  tlHeadShoulders: svg(28, P('M2 20l4-8 3 5 5-12 5 12 3-5 4 8') + P('M9 17h10')),
  tlThreeDrives: svg(28, P('M3 22l4-6 3 3 5-9 3 4 6-10')),
  tlElliottImpulse: svg(28, P('M3 22l5-9 3 4 6-11 3 4 5-6') + `<text x="20" y="27" font-size="7" fill="currentColor" stroke="none">5</text>`),
  tlElliottCorrection: svg(28, P('M4 6l7 13 5-6 8 10') + `<text x="21" y="12" font-size="7" fill="currentColor" stroke="none">C</text>`),
  tlCyclicLines: svg(28, P('M5 4v20M11 4v20M17 4v20M23 4v20') + d(5, 14) + d(11, 14)),
  tlTimeCycles: svg(28, P('M3 20a5 5 0 0110 0a5 5 0 0110 0') + P('M3 20h22')),
  // forecasting & measure
  tlLongPosition: svg(28, F('M5 6h18v8H5z', '.3') + `<rect x="5" y="6" width="18" height="16"/>` + P('M5 14h18')),
  tlShortPosition: svg(28, F('M5 14h18v8H5z', '.3') + `<rect x="5" y="6" width="18" height="16"/>` + P('M5 14h18')),
  tlDateRange: svg(28, P('M5 5v18M23 5v18M8 14h12M17 11l3 3-3 3')),
  tlPriceRange: svg(28, P('M5 5h18M5 23h18M14 8v12M11 17l3 3 3-3')),
  tlDatePriceRange: svg(28, `<rect x="5" y="5" width="18" height="18"/>` + P('M14 8v12M8 14h12')),
  // shapes
  brush: SIDE.brush,
  tlHighlighter: svg(28, P('M5 22c4-3 7-2 10-5') + P('M13 15l7-9 3 3-8 8z') + F('M4 24h12v2H4z', '.6')),
  tlRectangle: svg(28, `<rect x="5" y="8" width="18" height="12" rx="1"/>` + d(5, 8) + d(23, 20)),
  tlRotatedRectangle: svg(28, P('M4 16l8-11 12 8-8 11z') + d(4, 16) + d(12, 5)),
  tlCircle: svg(28, `<circle cx="14" cy="14" r="9"/>` + d(14, 14, 1.5)),
  tlEllipse: svg(28, `<ellipse cx="14" cy="14" rx="10" ry="6.5"/>`),
  tlTriangle: svg(28, P('M4 22L14 5l10 17z') + d(4, 22) + d(14, 5) + d(24, 22)),
  tlPath: svg(28, P('M4 21l6-8 6 4 6-10') + P('M18 7l4 0 0 4')),
  tlPolyline: svg(28, P('M4 21l6-11 6 6 8-11') + d(4, 21) + d(10, 10) + d(16, 16) + d(24, 5)),
  tlArc: svg(28, P('M4 21a11 11 0 0120 0') + d(4, 21) + d(24, 21)),
  tlCurve: svg(28, P('M4 21C8 5 20 5 24 21') + d(4, 21) + d(24, 21)),
  tlArrow: svg(28, P('M5 23L22 6M14 6h8v8')),
  tlArrowMarker: svg(28, P('M4 18l11-6v-4l9 7-9 7v-4l-11 5z')),
  tlArrowUp: svg(28, P('M14 5l7 8h-4v9h-6v-9H7z')),
  tlArrowDown: svg(28, P('M14 23l7-8h-4V6h-6v9H7z')),
  // annotation
  tlText: svg(28, P('M7 7h14M14 7v15M11 22h6')),
  tlAnchoredText: svg(28, P('M8 8h12M14 8v12') + `<rect x="3.5" y="3.5" width="21" height="21" rx="2" stroke-dasharray="2 2.5"/>`),
  tlNote: svg(28, P('M7 5h14v14l-4 4H7z') + P('M17 23v-4h4M10 10h8M10 14h6')),
  tlPriceNote: svg(28, d(6, 21) + P('M6 21l7-8') + `<rect x="13" y="7" width="11" height="7" rx="1"/>`),
  tlCallout: svg(28, P('M5 5h18v11h-9l-6 6v-6H5z')),
  tlComment: svg(28, P('M5 6h18v12H11l-5 4v-4H5z') + P('M9 11h10')),
  tlPriceLabel: svg(28, P('M4 14l6-6h14v12H10z') + d(8, 14, 1.3)),
  tlSignpost: svg(28, P('M14 25V11') + P('M7 4h14l3 3.5-3 3.5H7z')),
  tlFlagMark: svg(28, P('M8 25V4') + P('M8 5h12l-3 4.5 3 4.5H8')),
  // emoji (the toolbar button shows the last emoji itself; this one is for the favourites bar)
  tlEmoji: svg(28, `<circle cx="14" cy="14" r="9.5"/>` + d(10.8, 11.5, 1.1) + d(17.2, 11.5, 1.1) + P('M9.8 16.2a4.6 4.6 0 008.4 0')),
  // extras
  measure: svg(28, P('M4 19L19 4l5 5L9 24z') + P('M8 15l2 2M11 12l2 2M14 9l2 2M17 6l2 2')),
  zoom: svg(28, `<circle cx="12" cy="12" r="7"/>` + P('M17 17l7 7M9 12h6M12 9v6')),
  stay: svg(28, P('M6 22L18 10') + d(6, 22) + d(18, 10) + P('M17 22h7M20.5 18.5v7')),
  star: svg(16, P('M8 2.2l1.7 3.6 3.9.5-2.9 2.7.8 3.9L8 11l-3.5 1.9.8-3.9-2.9-2.7 3.9-.5z')),
  starOn: svg(16, '<path d="M8 2.2l1.7 3.6 3.9.5-2.9 2.7.8 3.9L8 11l-3.5 1.9.8-3.9-2.9-2.7 3.9-.5z" fill="currentColor"/>'),
  grip: svg(10, d(3, 2.5, 0.8) + d(7, 2.5, 0.8) + d(3, 5.5, 0.8) + d(7, 5.5, 0.8) + d(3, 8.5, 0.8) + d(7, 8.5, 0.8)),
  clone: svg(16, '<rect x="5.5" y="5.5" width="8" height="8" rx="1"/><path d="M10.5 5.5v-3h-8v8h3"/>'),
  more: svg(16, d(3.5, 8, 1) + d(8, 8, 1) + d(12.5, 8, 1)),
  gear: svg(16, '<path d="M8 1.6l5.5 3.2v6.4L8 14.4l-5.5-3.2V4.8z"/><circle cx="8" cy="8" r="2"/>'),
  textA: svg(16, '<path d="M3.5 13L8 3l4.5 10M5.2 9.5h5.6"/>'),
  fillBucket: svg(16, '<path d="M3 8l5-5 5 5-5 5z"/><path d="M13 10.5c0 1-.6 1.8-1.3 1.8s-1.2-.8-1.2-1.8.6-1.8 1.3-2.8c.6 1 1.2 1.8 1.2 2.8z" fill="currentColor"/>'),
  width: svg(16, '<path d="M2.5 4h11" stroke-width="1"/><path d="M2.5 8h11" stroke-width="2"/><path d="M2.5 12.5h11" stroke-width="3"/>'),
  dash: svg(16, '<path d="M2.5 8h2.5M7 8h2.5M11.5 8H14"/>'),
};
