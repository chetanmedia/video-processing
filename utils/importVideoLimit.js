const MAX_IMPORT_VIDEO_DURATION_MS = 5 * 60 * 1000;

const IMPORT_VIDEO_TOO_LONG_MESSAGE =
  'This video is a bit long for FitSaver. FitSaver is designed for short workout clips — like TikToks and Reels up to 5 minutes.';

function isImportVideoTooLong(durationMs) {
  return typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > MAX_IMPORT_VIDEO_DURATION_MS;
}

function importVideoTooLongError() {
  const error = new Error(IMPORT_VIDEO_TOO_LONG_MESSAGE);
  error.nonRetryable = true;
  return error;
}

function assertImportVideoDurationMs(durationMs) {
  if (isImportVideoTooLong(durationMs)) {
    throw importVideoTooLongError();
  }
}

function assertImportVideoDurationSec(durationSec) {
  if (typeof durationSec !== 'number' || !Number.isFinite(durationSec) || durationSec <= 0) {
    return;
  }
  assertImportVideoDurationMs(durationSec * 1000);
}

module.exports = {
  MAX_IMPORT_VIDEO_DURATION_MS,
  IMPORT_VIDEO_TOO_LONG_MESSAGE,
  isImportVideoTooLong,
  importVideoTooLongError,
  assertImportVideoDurationMs,
  assertImportVideoDurationSec,
};
