// Values the pages and the server share. None is a product decision: each is the preliminary app's own choice,
// stated in docs/handover/web-app.md.

/** How long a link to a video or a reference works when MEDIA_LINK_SECONDS is not set. */
export const DEFAULT_MEDIA_LINK_SECONDS = 300;
/** How often an open project page asks for the project's state (REQ-PROD-74: updated without a reload). */
export const PROJECT_POLL_MS = 3000;
/** How often every page asks for the balance (REQ-PROD-76: the new balance appears without a reload). */
export const BALANCE_POLL_MS = 5000;
/** The most bytes of one reference picture the app accepts in an upload (REQ-PROD-69 reduces it on arrival). */
export const UPLOAD_MAX_BYTES = 10_000_000;
/** The most characters of one message a creator sends. */
export const MESSAGE_MAX_CHARS = 8000;
/** What a stopped turn shows the creator (tools/worker/run-worker.ts writes it; views.ts recognises it). */
export const STOPPED_MESSAGE = 'You stopped the work. What was made so far is saved. Send a message to carry on, or ask for something else.';
/** The pg_notify channel a stop request travels on (web -> worker). */
export const STOP_CHANNEL = 'viralfarm_stop';
