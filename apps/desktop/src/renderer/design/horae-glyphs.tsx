/**
 * Horae actions drawn on the same 24-unit grid as the desktop set.
 * The resting frame is complete. Parts move independently of their hit targets.
 */
export const horaeGlyphs = {
  memory: (
    <>
      <path d="M6.5 21v-3.9A8 8 0 1 1 19 10.5l2 3.2c.5.8.1 1.5-.8 1.5h-2v2.2c0 1.2-.7 1.9-1.9 1.9H13V21" />
      <path
        data-part="spark"
        stroke="none"
        fill="currentColor"
        d="M11 5.6c.7 3.1 1.4 3.8 4.5 4.5-3.1.7-3.8 1.4-4.5 4.5-.7-3.1-1.4-3.8-4.5-4.5C9.6 9.4 10.3 8.7 11 5.6Z"
      />
    </>
  ),
  'small-model': (
    <>
      <path d="m8 8 6.5-3.6L21 8v8l-6.5 3.6L8 16zm0 0 6.5 3.8L21 8m-6.5 3.8v7.8" />
      <path data-part="trails" d="M2 10h3M3.5 14H5" />
    </>
  ),
  'semantic-search': (
    <>
      <path d="m5.5 8 5-2.7m-5 5 3.4 3.1m5-7 2.6 2.2" />
      <g stroke="none" fill="currentColor">
        <circle cx="4" cy="9" r="2.3" />
        <circle cx="12" cy="5" r="2.3" />
        <circle cx="9" cy="14" r="1.9" />
      </g>
      <g data-part="lens">
        <circle cx="16" cy="14.8" r="4.4" />
        <path d="m19 18 3 3" />
      </g>
    </>
  ),
  'monitor-run': (
    <>
      <rect x="2.5" y="4" width="19" height="13.8" rx="2.4" />
      <path d="M9 21h6m-3-3v3M6.6 8.4l2.7 2.7-2.7 2.6" />
      <path data-part="cursor" d="M12.4 13.7h4" />
    </>
  ),
  library: (
    <>
      <path d="M3.5 4v16M8 4v16M8 8h3.3M8 4h3.5v16H8" />
      <path data-part="book" d="m14.4 5.1 3.3-.9 3.7 14.7-3.4.9z" />
    </>
  ),
  schedule: (
    <>
      <path d="M20.5 10.2V7.5a3 3 0 0 0-3-3h-11a3 3 0 0 0-3 3v10a3 3 0 0 0 3 3H10M8 2.7v4M16 2.7v4M3.5 9.2h17" />
      <circle cx="16.5" cy="16.8" r="5" />
      <path data-part="hands" d="M16.5 14.5v2.4l1.6 1" />
    </>
  ),
  instructions: (
    <>
      <path d="M20 11V6a3 3 0 0 0-3-3H7a3 3 0 0 0-3 3v12a3 3 0 0 0 3 3h3M8 8h8M8 12h4" />
      <path data-part="nib" d="m13 21 .7-3.1 5.8-5.8a1.65 1.65 0 0 1 2.4 2.3l-5.8 5.9z" />
    </>
  ),
  storage: (
    <>
      <path d="M3 14.4 5.7 6a2.3 2.3 0 0 1 2.2-1.6h8.2a2.3 2.3 0 0 1 2.2 1.6l2.7 8.4" />
      <rect x="3" y="12.5" width="18" height="7" rx="2.3" />
      <path data-part="led" d="M15 16h.01m2.6 0h.01" strokeWidth="2.2" />
    </>
  ),
  database: (
    <>
      <ellipse cx="12" cy="6.25" rx="7.8" ry="3.25" />
      <path d="M4.2 6.2v11.5c0 4.4 15.6 4.4 15.6 0V6.2M4.2 12c0 4.3 15.6 4.3 15.6 0" />
    </>
  ),
  keyboard: (
    <>
      <rect x="2" y="5" width="20" height="14" rx="3" />
      <path
        strokeWidth="2.05"
        d="M6.1 9h.01m3.9 0h.01m3.9 0h.01m3.9 0h.01M6.1 12.2h.01m3.9 0h.01m3.9 0h.01m3.9 0h.01"
      />
      <path data-part="space" d="M8.5 15.6h7" />
    </>
  ),
  import: (
    <>
      <path d="M4 10.5v7.2a2.6 2.6 0 0 0 2.6 2.6h10.8a2.6 2.6 0 0 0 2.6-2.6v-7.2" />
      <path data-part="incoming" d="M12 3v11.5m-4-4 4 4 4-4" />
    </>
  ),
  appearance: (
    <>
      <path d="M12 3a9 9 0 1 0 0 18c4 0 .7-4 3-5 1.9-.9 6 .6 6-4a9 9 0 0 0-9-9Z" />
      <path data-part="paints" strokeWidth="2.7" d="M7 13h.01m.99-4h.01M12 7h.01M16 9h.01" />
    </>
  ),
  usage: (
    <>
      <path d="M3.5 4v14a2 2 0 0 0 2 2H21" />
      <g data-part="bars" strokeWidth="2.3">
        <path d="M8.2 15.5v-4" />
        <path d="M13.5 15.5V5" />
        <path d="M18.7 15.5v-7" />
      </g>
    </>
  ),
  browser: (
    <>
      <rect x="2.5" y="4.2" width="19" height="15.6" rx="3" />
      <path d="M3 9.6h18M6 7h.01m2.8 0h.01" />
      <path data-part="tab" d="M6.5 13.8h7" />
    </>
  ),
  roles: (
    <>
      <path d="M3 20v-1.2c0-4.9 12-4.9 12 0V20M16.5 14c2.6.2 4.5 1.6 4.5 4v1" />
      <circle cx="9" cy="8" r="3.6" />
      <path data-part="peer" d="M15.2 5a3.1 3.1 0 0 1 0 6" />
    </>
  ),
  model: (
    <>
      <path d="m12 2.8 8.3 4.6v9.2L12 21.2l-8.3-4.6V7.4Z" />
      <path data-part="facets" d="m4 7.6 8 4.5 8-4.5M12 12v9" />
    </>
  ),
  reasoning: (
    <>
      <path d="M9.1 2.9C5.6 3.9 3 7.3 3 11s2 5.4 5.6 6.8M14.9 2.9C18.4 3.9 21 7.3 21 11s-2 5.4-5.6 6.8" />
      <path data-part="focus" d="m12 5.4 3.9 5L12 15.5l-3.9-5.1Z" />
      <path d="M9.8 21h4.4" />
    </>
  ),
  evidence: (
    <>
      <path d="M8 5H6.8a2.3 2.3 0 0 0-2.3 2.3v11a2.3 2.3 0 0 0 2.3 2.3h10.4a2.3 2.3 0 0 0 2.3-2.3v-11A2.3 2.3 0 0 0 17.2 5H16" />
      <rect x="8" y="2.8" width="8" height="4.5" rx="1.6" />
      <path data-part="proof" pathLength="1" d="m8.5 13.5 2.5 2.4 4.8-5" />
    </>
  ),
  overview: (
    <>
      <circle cx="5.5" cy="7.5" r="2.2" />
      <circle cx="5.5" cy="16.5" r="2.2" />
      <path data-part="row" d="M12 7.5h9M12 16.5h6" />
    </>
  ),
  history: (
    <>
      <path d="M3.5 5v5h5M4 9a8.8 8.8 0 1 1 .35 7" />
      <path data-part="hands" d="M12.4 7.4v5l3.1 2" />
    </>
  ),
  notebook: (
    <>
      <rect x="5" y="3.4" width="15" height="17.2" rx="2.5" />
      <path d="M3 8h4m-4 4h4m-4 4h4" />
      <path data-part="bookmark" d="M12 3.5v8l2.3-1.7 2.2 1.7v-8" />
    </>
  ),
  context: (
    <>
      <path data-part="page" d="m12 3 9.5 5L12 13 2.5 8Z" />
      <path data-part="layer" d="m3 12.5 9 4.7 9-4.7" />
      <path d="m3 16.5 9 4.7 9-4.7" />
    </>
  ),
  'side-chat': (
    <>
      <path d="M3 8a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4v6a4 4 0 0 1-4 4H9l-5 3v-4.3a4 4 0 0 1-1-2.7Z" />
      <g strokeWidth="2.2">
        <path data-part="dot" d="M8.1 11h.01" />
        <path data-part="dot" d="M12 11h.01" />
        <path data-part="dot" d="M15.9 11h.01" />
      </g>
    </>
  ),
  'panel-left': (
    <>
      <rect x="2.8" y="4.3" width="18.4" height="15.4" rx="3" />
      <path data-part="divider" d="M9.1 4.4v15.2" />
    </>
  ),
  'panel-right': (
    <>
      <rect x="2.8" y="4.3" width="18.4" height="15.4" rx="3" />
      <path data-part="divider" d="M14.9 4.4v15.2" />
    </>
  ),
  writing: (
    <>
      <path data-part="line" d="M3 19.5h10" stroke="var(--accent-strong,currentColor)" />
      <path data-part="pen" d="m8 16 1-4L18 3a2 2 0 0 1 3 3l-9 9Zm8-11 3 3" />
    </>
  ),
  hourglass: (
    <>
      <path d="M5.5 3h13M5.5 21h13M6.5 3v3c0 2 2.1 4 4.1 6-2 2-4.1 4-4.1 6v3M17.5 3v3c0 2-2.1 4-4.1 6 2 2 4.1 4 4.1 6v3" />
      <g fill="var(--accent-strong,currentColor)" stroke="none">
        <path data-part="sand" d="M8.6 6h6.8L12 10Z" />
        <path data-part="pile" d="M8.6 19h6.8L12 16Z" />
        <circle data-part="grain" cx="12" cy="13.5" r="1" />
      </g>
    </>
  ),
  work: (
    <>
      <path d="M3 12a9 9 0 0 1 14.6-7L20 7m0-4v4h-4M21 12a9 9 0 0 1-14.6 7L4 17m0 4v-4h4" />
      <circle cx="12" cy="12" r="2.2" fill="var(--accent-strong,currentColor)" stroke="none" />
    </>
  ),
  'web-search': (
    <>
      <path d="M10.9 20a8.5 8.5 0 1 1 8.9-12.6M2.7 10.8H10m1-7.6c-4.5 3-5 12.6 0 16.8M11 3a8 8 0 0 1 2.8 5" />
      <g data-part="lens">
        <circle cx="16" cy="15" r="4.1" />
        <path d="m19 18 3 3" />
      </g>
    </>
  ),
};
