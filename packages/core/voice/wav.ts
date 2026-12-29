// Recorded audio as a WAV file, for a transcription endpoint.
//
// Pure: no DOM, no Node. The desktop window records with `getUserMedia` and encodes here; the
// localhost voice page in `voicePage.ts` carries its own copy of the same function, because it is
// served as a standalone script with no bundler. Both produce 16 kHz mono 16-bit PCM, which every
// Whisper-compatible endpoint accepts and which keeps a two-minute recording under 4 MB.

/** Largest recording accepted: about 8 minutes of 16 kHz mono 16-bit audio. Same as the voice server's. */
export const MAX_VOICE_AUDIO_BYTES = 16_000_000;

/** The rate transcription models are trained at; anything higher is bytes for nothing. */
export const WAV_RATE = 16_000;

/** RMS above which a block counts as speech, and how long a quiet stretch after it ends the recording. */
export const SPEECH_RMS = 0.02;
export const SILENCE_MS = 2200;

/** Loudness of one block of samples, for the level meter and the silence check. */
export function rms(samples: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return samples.length ? Math.sqrt(sum / samples.length) : 0;
}

/**
 * Joins recorded blocks, resamples them to `toRate` and writes a WAV file.
 *
 * Resampling averages the source samples that fall in each output sample, which also acts as a
 * crude low-pass filter — enough for speech, and far cheaper than a proper one.
 */
export function encodeWav(chunks: Float32Array[], fromRate: number, toRate = WAV_RATE): Uint8Array {
  let length = 0;
  for (const chunk of chunks) length += chunk.length;
  const merged = new Float32Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }

  const ratio = fromRate / toRate;
  const outLength = Math.floor(merged.length / ratio);
  const buffer = new ArrayBuffer(44 + outLength * 2);
  const view = new DataView(buffer);
  const str = (at: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(at + i, s.charCodeAt(i));
  };

  str(0, 'RIFF');
  view.setUint32(4, 36 + outLength * 2, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  view.setUint32(16, 16, true); // fmt chunk size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, toRate, true);
  view.setUint32(28, toRate * 2, true); // bytes per second
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  str(36, 'data');
  view.setUint32(40, outLength * 2, true);

  for (let i = 0; i < outLength; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(merged.length, Math.floor((i + 1) * ratio)) || start + 1;
    let acc = 0;
    for (let j = start; j < end; j++) acc += merged[j];
    const s = Math.max(-1, Math.min(1, acc / Math.max(1, end - start)));
    view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Uint8Array(buffer);
}

/** Base64 without Node's Buffer, for the renderer. Chunked so a long recording does not overflow the call stack. */
export function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** Whether bytes start the way a WAV file must. The host checks before sending anything on. */
export function looksLikeWav(bytes: Uint8Array): boolean {
  const tag = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  return bytes.length >= 44 && tag(0) === 'RIFF' && tag(8) === 'WAVE';
}

/**
 * Decides when a recording is over: after a pause that follows speech. Silence *before* anyone
 * speaks never ends it, so a slow start is not cut off; the overall time limit covers a recording
 * where nobody speaks at all.
 */
export function createSilenceGate(silenceMs = SILENCE_MS, threshold = SPEECH_RMS) {
  let spoke = false;
  let quietSince = 0;
  return {
    /** Feed one block's loudness. True means "stop now". */
    feed(level: number, now: number): boolean {
      if (level > threshold) {
        spoke = true;
        quietSince = now;
        return false;
      }
      return spoke && now - quietSince > silenceMs;
    },
    /** Whether anything louder than the threshold was heard. A recording without speech is not sent. */
    get spoke() {
      return spoke;
    },
  };
}
