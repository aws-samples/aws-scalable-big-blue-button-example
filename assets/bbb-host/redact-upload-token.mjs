// Preloaded into bbb-export-annotations on a BigBlueButton slot host (NODE_OPTIONS=--import), written by this
// project (FIX9). The image's master.js logs each export job's JSON ("Received job"), the job's
// presentationUploadToken included, and its logger (lib/utils/logger.js) writes info whatever level
// config/settings.json names; it writes every line with console.log. This module replaces the token's value in each
// string console.log receives with [redacted]; the rest of the line stays as the image writes it.
const UPLOAD_TOKEN = /("presentationUploadToken"\s*:\s*")(?:[^"\\]|\\.)*"/g;
const log = console.log;
console.log = (...args) => log(...args.map((a) => (typeof a === 'string' ? a.replace(UPLOAD_TOKEN, '$1[redacted]"') : a)));
