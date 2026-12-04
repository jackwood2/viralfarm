// One error type for every way a render or a join fails, with a code a caller can act on:
//   bad-input         a parameter is wrong
//   page-not-ready    the film's page did not become ready within PAGE_READY_TIMEOUT (REQ-TECH-37)
//   page-error        the film's page threw or reported an error (REQ-TECH-37)
//   frame-timeout     a frame was not captured within FRAME_TIMEOUT (REQ-TECH-37)
//   outside-request   the page asked for something outside the job's folder and the engine (REQ-TECH-38)
//   renderer          the browser is not drawing with the renderer this mode needs (REQ-TECH-36)
//   time-dependence   a frame drawn by a fresh browser, or with another history, differs from the run (REQ-TECH-33)
//   draft-mismatch    a draft's frame is not the picture the film draws at full size (REQ-TECH-39)
//   encode            ffmpeg failed, or its output is not what was asked for
//   join-mismatch     segments from different renderers, images, browsers or encoder settings (REQ-TECH-36)
//   join-gap          segments that are not contiguous (REQ-TECH-34)
//   audio             the audio is missing, or longer than the picture (REQ-TECH-35)
//   length            the film's length is outside MIN_VIDEO_SECONDS..MAX_VIDEO_SECONDS (REQ-TECH-31)
//   sync              a beat's first frame is too far from its narration, or the picture does not match the
//                     film's shot list (REQ-TECH-40)
export class RenderError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'RenderError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}
