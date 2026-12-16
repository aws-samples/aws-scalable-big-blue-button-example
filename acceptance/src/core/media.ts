// Fake capture sources for Chromium's --use-file-for-fake-audio-capture and --use-file-for-fake-video-capture.
// Both are generated here at run time (never committed): a WAV tone and a Y4M test picture with a moving bar.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** 16-bit mono PCM WAV with a continuous sine tone. Chromium loops the file. */
export function wavTone(seconds = 4, freq = 440, sampleRate = 48000, amplitude = 0.3): Buffer {
  const samples = Math.round(seconds * sampleRate);
  const buf = Buffer.alloc(44 + samples * 2);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + samples * 2, 4);
  buf.write('WAVEfmt ', 8, 'ascii');
  buf.writeUInt32LE(16, 16); // fmt chunk size
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) {
    buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / sampleRate) * amplitude * 32767), 44 + i * 2);
  }
  return buf;
}

/** YUV4MPEG2 (4:2:0) test picture: grey ramp with a white bar that moves one step per frame. */
export function y4mPicture(width = 320, height = 240, fps = 15, seconds = 2): Buffer {
  const frames = fps * seconds;
  const header = Buffer.from(`YUV4MPEG2 W${width} H${height} F${fps}:1 Ip A1:1 C420jpeg\n`, 'ascii');
  const ySize = width * height;
  const cSize = (width / 2) * (height / 2);
  const frameHeader = Buffer.from('FRAME\n', 'ascii');
  const out = Buffer.alloc(header.length + frames * (frameHeader.length + ySize + 2 * cSize));
  let o = header.copy(out, 0);
  const bar = Math.max(4, Math.floor(width / 16));
  for (let f = 0; f < frames; f++) {
    o += frameHeader.copy(out, o);
    const x0 = Math.floor((f * (width - bar)) / Math.max(1, frames - 1));
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) out[o++] = x >= x0 && x < x0 + bar ? 235 : 16 + Math.floor((y * 200) / height);
    }
    out.fill(128, o, o + 2 * cSize); // neutral chroma
    o += 2 * cSize;
  }
  return out;
}

/** Writes both files into dir and returns their paths. */
export function writeFakeMedia(dir: string): { audio: string; video: string } {
  const audio = join(dir, 'tone.wav');
  const video = join(dir, 'picture.y4m');
  writeFileSync(audio, wavTone());
  writeFileSync(video, y4mPicture());
  return { audio, video };
}

/** Both files in a new temp folder that is removed when the process ends: normally, by process.exit, or by SIGINT or
 * SIGTERM (the signal is raised again after the removal, so the process still ends as it would without this). */
export function tempFakeMedia(prefix = 'acceptance-'): { dir: string; audio: string; video: string } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const remove = () => rmSync(dir, { recursive: true, force: true });
  process.once('exit', remove);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      remove();
      process.kill(process.pid, signal);
    });
  }
  return { dir, ...writeFakeMedia(dir) };
}
