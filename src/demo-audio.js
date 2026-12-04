/**
 * Offline demo audio generator.
 * Synthesizes lightweight 16-bit PCM WAV practice clips with distinct spoken-cadence
 * rhythmic markers (every 5 seconds a warm chime shifts pitch) so users can test
 * 5-second rewind, A-B repeat, speed change, and track switching immediately even
 * before importing files from Google Drive / OneDrive / pCloud.
 */

function writeAscii(view, offset, str) {
  for (let i = 0; i < str.length; i += 1) {
    view.setUint8(offset + i, str.charCodeAt(i));
  }
}

function encodeMonoWav(samples, sampleRate) {
  const dataSize = samples.length * 2;
  const buf = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buf);

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataSize, true);

  let pos = 44;
  for (let i = 0; i < samples.length; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(pos, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    pos += 2;
  }

  return new Blob([buf], { type: 'audio/wav' });
}

function synthesizePracticeClip(durationSec, baseScaleHz, seedOffset = 0) {
  const sampleRate = 22050;
  const totalSamples = Math.floor(sampleRate * durationSec);
  const samples = new Float32Array(totalSamples);

  // Produce distinct 5-second "phrases" so 5-second skip and A-B repeat are clearly audible
  for (let i = 0; i < totalSamples; i += 1) {
    const t = i / sampleRate;
    const phraseIndex = Math.floor(t / 5);
    const localT = t % 5;

    // Select a pleasant pentatonic note per 5-second phrase
    const noteHz = baseScaleHz[(phraseIndex + seedOffset) % baseScaleHz.length];
    const subBeat = Math.floor(localT / 0.625); // 8 beats per 5s
    const beatT = localT % 0.625;

    // Gentle acoustic marimba/chime envelope
    const attack = Math.min(1, beatT / 0.015);
    const decay = Math.exp(-beatT * (subBeat === 0 ? 3.2 : 6.5));
    const amp = subBeat === 0 ? 0.36 : subBeat % 2 === 0 ? 0.2 : 0.12;
    const harmonic = subBeat === 0 ? 1.5 : 1.0;

    // Small pause at end of each 5s phrase (like a sentence pause)
    const phraseGate = localT > 4.4 ? Math.max(0, 1 - (localT - 4.4) / 0.25) : 1;

    const fundamental = Math.sin(2 * Math.PI * noteHz * t);
    const overtone = 0.28 * Math.sin(2 * Math.PI * noteHz * harmonic * 2 * t);
    samples[i] = (fundamental + overtone) * attack * decay * amp * phraseGate;
  }

  return encodeMonoWav(samples, sampleRate);
}

/**
 * Create 3 lightweight demo tracks ready to save into IndexedDB.
 */
export function buildDemoTracks() {
  const warmScale = [261.63, 293.66, 329.63, 392.0, 440.0, 523.25];
  const clips = [
    {
      title: '01 Daily Shadowing Warm-up (20s)',
      fileName: '01_Daily_Shadowing_Warmup.wav',
      duration: 20,
      seed: 0,
    },
    {
      title: '02 Listening Rhythm Drill (25s)',
      fileName: '02_Listening_Rhythm_Drill.wav',
      duration: 25,
      seed: 2,
    },
    {
      title: '03 Phrase Repeat Practice (20s)',
      fileName: '03_Phrase_Repeat_Practice.wav',
      duration: 20,
      seed: 4,
    },
  ];

  return clips.map((clip, idx) => ({
    title: clip.title,
    fileName: clip.fileName,
    mimeType: 'audio/wav',
    duration: clip.duration,
    order: idx,
    blob: synthesizePracticeClip(clip.duration, warmScale, clip.seed),
  }));
}
