import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isWebviewToHost } from '../packages/core/protocol';
import { createSilenceGate, encodeWav, looksLikeWav, MAX_VOICE_AUDIO_BYTES, toBase64 } from '../packages/core/voice/wav';
import { permissionAllowed } from '../packages/desktop/src/safety';

/**
 * Voice on desktop: the window records itself, so the localhost server is not needed in endpoint
 * mode. What can go wrong is quiet — a malformed WAV an endpoint rejects with a vague 400, a
 * recording cut off mid-sentence, or a window that can listen when nobody asked it to.
 */
describe('encodeWav', () => {
  const wav = encodeWav([new Float32Array(48_000).fill(0.5)], 48_000);
  const view = new DataView(wav.buffer);
  const text = (at: number) => String.fromCharCode(...wav.subarray(at, at + 4));

  it('writes a 16 kHz mono 16-bit PCM header', () => {
    expect(text(0)).toBe('RIFF');
    expect(text(8)).toBe('WAVE');
    expect(view.getUint16(20, true)).toBe(1); // PCM
    expect(view.getUint16(22, true)).toBe(1); // mono
    expect(view.getUint32(24, true)).toBe(16_000);
    expect(view.getUint16(34, true)).toBe(16);
  });

  it('resamples: one second at 48 kHz becomes one second at 16 kHz', () => {
    expect(view.getUint32(40, true)).toBe(16_000 * 2);
    expect(wav.length).toBe(44 + 16_000 * 2);
    expect(view.getUint32(4, true)).toBe(wav.length - 8);
  });

  it('keeps the signal, and clips rather than wrapping a sample past full scale', () => {
    expect(view.getInt16(44, true)).toBe(Math.floor(0.5 * 0x7fff));
    const loud = new DataView(encodeWav([new Float32Array(3).fill(4)], 16_000).buffer);
    expect(loud.getInt16(44, true)).toBe(0x7fff);
    const quiet = new DataView(encodeWav([new Float32Array(3).fill(-4)], 16_000).buffer);
    expect(quiet.getInt16(44, true)).toBe(-0x8000);
  });

  it('joins blocks in order', () => {
    const joined = new DataView(encodeWav([new Float32Array([0.25]), new Float32Array([-0.25])], 16_000).buffer);
    expect(joined.getInt16(44, true)).toBeGreaterThan(0);
    expect(joined.getInt16(46, true)).toBeLessThan(0);
  });

  it('is recognised as a WAV, and other bytes are not', () => {
    expect(looksLikeWav(wav)).toBe(true);
    expect(looksLikeWav(new TextEncoder().encode('RIFF....AVI LIST'.padEnd(60)))).toBe(false);
  });

  it('base64-encodes exactly as Node does, across the chunk boundary', () => {
    const big = new Uint8Array(70_000).map((_, i) => i % 251);
    expect(toBase64(big)).toBe(Buffer.from(big).toString('base64'));
  });
});

describe('the silence gate', () => {
  it('never stops before anyone has spoken, so a slow start is not cut off', () => {
    const gate = createSilenceGate(2200);
    expect(gate.feed(0, 0)).toBe(false);
    expect(gate.feed(0, 10_000)).toBe(false);
    expect(gate.spoke).toBe(false);
  });

  it('stops after a pause that follows speech, and not during a short one', () => {
    const gate = createSilenceGate(2200);
    gate.feed(0.1, 1000);
    expect(gate.feed(0, 2000)).toBe(false);
    expect(gate.feed(0.1, 3000)).toBe(false); // spoke again: the pause starts over
    expect(gate.feed(0, 5100)).toBe(false);
    expect(gate.feed(0, 5300)).toBe(true);
  });
});

describe('the voiceAudio message', () => {
  const wav = toBase64(encodeWav([new Float32Array(160)], 16_000));

  it('accepts a WAV recording', () => {
    expect(isWebviewToHost({ type: 'voiceAudio', data: wav })).toBe(true);
  });

  it('rejects anything that is not a WAV, since it is sent on with the user\u2019s key', () => {
    expect(isWebviewToHost({ type: 'voiceAudio', data: Buffer.from('not audio at all').toString('base64') })).toBe(false);
    expect(isWebviewToHost({ type: 'voiceAudio', data: 'UklGR!!!' })).toBe(false);
    expect(isWebviewToHost({ type: 'voiceAudio' })).toBe(false);
  });

  it('rejects a recording over the size limit', () => {
    const tooBig = 'UklGR' + 'A'.repeat(Math.ceil((MAX_VOICE_AUDIO_BYTES * 4) / 3) + 100);
    expect(isWebviewToHost({ type: 'voiceAudio', data: tooBig.slice(0, tooBig.length - (tooBig.length % 4)) })).toBe(false);
  });
});

describe('browser permissions in the desktop window', () => {
  it('grants nothing but the microphone', () => {
    for (const permission of ['geolocation', 'notifications', 'clipboard-read', 'midi', 'fullscreen', 'openExternal']) {
      expect(permissionAllowed(permission, undefined, true)).toBe(false);
    }
  });

  it('grants the microphone only while the host has a recording in progress', () => {
    expect(permissionAllowed('media', ['audio'], true)).toBe(true);
    expect(permissionAllowed('media', ['audio'], false)).toBe(false);
  });

  it('never grants the camera, alone or with the microphone', () => {
    expect(permissionAllowed('media', ['video'], true)).toBe(false);
    expect(permissionAllowed('media', ['audio', 'video'], true)).toBe(false);
    expect(permissionAllowed('media', [], true)).toBe(false);
  });

  const DESKTOP = join(__dirname, '..', 'packages', 'desktop', 'src');
  const main = readFileSync(join(DESKTOP, 'main.ts'), 'utf8');
  const agent = readFileSync(join(DESKTOP, 'agent.ts'), 'utf8');

  it('installs both handlers, since Chromium asks by request and by check', () => {
    expect(main).toContain('setPermissionRequestHandler');
    expect(main).toContain('setPermissionCheckHandler');
  });

  it('transcribes audio only when a recording was asked for', () => {
    // Otherwise a renderer could make the host send audio to an endpoint with the user's key.
    const body = agent.slice(agent.indexOf('private async onVoiceAudio('));
    expect(body.indexOf('if (this.recording === undefined) return;')).toBeGreaterThan(-1);
    expect(body.indexOf('if (this.recording === undefined) return;')).toBeLessThan(body.indexOf('transcribe('));
  });

  it('gives the microphone back on every way a dictation ends', () => {
    const cancel = agent.slice(agent.indexOf('private cancelVoice('));
    expect(cancel.slice(0, cancel.indexOf('\n  }\n'))).toContain('this.deps.allowMic(false)');
    expect(agent.slice(agent.indexOf('private async onVoiceAudio('))).toMatch(/clearTimeout\(this\.recording\);[\s\S]{0,80}this\.deps\.allowMic\(false\)/);
    expect(main).toMatch(/'closed'[\s\S]*micAllowed\.delete\(webContentsId\)/);
  });
});
