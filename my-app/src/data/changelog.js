export const RELEASES = [
  {
    version: 'v2.4.0',
    tag: 'Latest',
    date: 'Dec 1, 2026',
    title: 'Side-by-Side Version Comparison & Cloudflare Edge Proxy Hardening',
    summary:
      'Compare any two video cuts side-by-side or with an interactive wipe slider, backed by hardened Cloudflare Worker range caching and playback authorization.',
    whatsNew: [
      'Added Version Comparison Mode in review rooms with Side-by-Side and Split Wipe layouts.',
      'Added synchronized play/pause, timeline scrubbing, playback speed, and per-pane audio source switching across versions.',
      'Added per-version read-only frame annotations inside comparison panes.',
      'Added "What\'s New" release changelog tab in the Dashboard with an integrated "Report Something" submission flow.',
      'Added signed playback token & room-verified authorization in the Cloudflare video proxy Worker.',
    ],
    whatsFixed: [
      'Replaced header-only caching with 10 MiB aligned 200 OK block caching in Cloudflare Cache API (avoiding 206 cache.put rejections).',
      'Fixed HTTP Range parsing for open-ended, explicit, suffix, and oversized (>10 MiB) byte requests with proper 416 responses.',
      'Fixed silent forwarding of Google Drive HTTP 200 responses and HTML error/quota pages.',
      'Coalesced concurrent uncached chunk fetches into single origin requests to reduce Google Drive quota pressure.',
      'Removed redundant decorative icons across the interface for a cleaner, faster studio layout.',
    ],
  },
  {
    version: 'v2.3.0',
    tag: 'Release',
    date: 'Nov 2026',
    title: 'Studio Redesign, Pure-Black Review Canvas & Frame Annotations',
    summary:
      'Refined the review player canvas and comment sidebar for higher contrast and uninterrupted frame review.',
    whatsNew: [
      'Pure-black studio player layout flush with the left edge and resizable comment sidebar.',
      'Drawing annotation tools (freehand pen, arrow, rectangle, circle, line) with undo/redo history.',
      'Time-range comment spans with timeline marker previews and inline image attachments.',
    ],
    whatsFixed: [
      'Removed duplicate version switcher bars under the control bar.',
      'Improved fullscreen controls auto-hide behavior and mobile touch responsiveness.',
      'Fixed real-time Supabase comment deduplication on insert and delete events.',
    ],
  },
  {
    version: 'v2.2.0',
    tag: 'Release',
    date: 'Oct 2026',
    title: 'Multi-Version Video Management & Cloudflare Worker Proxy',
    summary:
      'Manage V1, V2, and subsequent edits inside a single room URL without resending new client links.',
    whatsNew: [
      'Multi-version video storage (V1, V2, V3...) inside a single review room.',
      'Cloudflare Worker Edge Proxy for Google Drive streaming with >100 MB virus-scan bypass.',
      'Profile Overview, Project Analytics, and Admin Console dashboards.',
    ],
    whatsFixed: [
      'Fixed playback failures on large (>100 MB) Google Drive video exports.',
      'Added automatic fallback stream recovery when Google Drive throttles a proxy route.',
      'Improved client guest room link sharing without requiring client sign-up.',
    ],
  },
];
