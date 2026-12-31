import { transcodeToLosslessWithFFmpeg } from './ffmpegDecoder';

// Universal browser audio fallback decoder:
// 1. Decodes RIFF/RF64 WAV variants (8/16/24/32-bit PCM, 32/64-bit IEEE Float,
//    A-law, mu-law, MS ADPCM, IMA ADPCM, WAVE_FORMAT_EXTENSIBLE) into lossless
//    16-bit or 24-bit PCM audio/wav Blobs that every desktop & mobile <audio> element plays.
// 2. Decodes AIFF / AIFC (big-endian PCM, sowt, float32/64, alaw, ulaw) to lossless PCM WAV.
// 3. Decodes ALAC-in-M4A natively in JS (preserving 16-bit and 24-bit depth).
// 4. Decodes ANY remaining format (APE, WavPack, DSD, TTA, TAK, Shorten, Musepack, WMA,
//    AC3, E-AC3, DTS, CAF, MKA, AMR, RealAudio, etc.) via FFmpeg.wasm to lossless FLAC.
// 5. Falls back to Web Audio API (AudioContext.decodeAudioData) or raw ADTS AAC.

const A_LAW_DECODE_TABLE = new Int16Array(256);
const MU_LAW_DECODE_TABLE = new Int16Array(256);

(() => {
  for (let i = 0; i < 256; i++) {
    // ITU-T G.711 A-law
    let val = i ^ 0x55;
    let t = (val & 0x0f) << 4;
    const seg = (val & 0x70) >> 4;
    if (seg === 0) t += 8;
    else if (seg === 1) t += 0x108;
    else t = (t + 0x108) << (seg - 1);
    A_LAW_DECODE_TABLE[i] = val & 0x80 ? t : -t;

    // ITU-T G.711 mu-law
    val = ~i & 0xff;
    const sign = val & 0x80;
    const exponent = (val >> 4) & 0x07;
    const mantissa = val & 0x0f;
    let sample = ((mantissa << 3) + 0x84) << exponent;
    sample -= 0x84;
    MU_LAW_DECODE_TABLE[i] = sign ? -sample : sample;
  }
})();

const IMA_INDEX_TABLE = [
  -1, -1, -1, -1, 2, 4, 6, 8,
  -1, -1, -1, -1, 2, 4, 6, 8,
];

const IMA_STEP_TABLE = [
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
  50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230,
  253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963,
  1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327,
  3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442,
  11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794,
  32767,
];

const MS_ADAPTATION_TABLE = [
  230, 230, 230, 230, 307, 409, 512, 614,
  768, 614, 512, 409, 307, 230, 230, 230,
];

function readFourCC(view: DataView, offset: number): string {
  return String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3),
  );
}

function clampInt16(value: number): number {
  if (value > 32767) return 32767;
  if (value < -32768) return -32768;
  return value | 0;
}

function clampInt24(value: number): number {
  if (value > 8388607) return 8388607;
  if (value < -8388608) return -8388608;
  return value | 0;
}

function writeInt24LE(out: Uint8Array, byteOffset: number, sample: number): void {
  const s = clampInt24(sample);
  out[byteOffset] = s & 0xff;
  out[byteOffset + 1] = (s >> 8) & 0xff;
  out[byteOffset + 2] = (s >> 16) & 0xff;
}

function encodePcm24WavBlob(
  pcm24Bytes: Uint8Array,
  channels: number,
  sampleRate: number,
): Blob {
  const dataLength = pcm24Bytes.byteLength;
  const buffer = new ArrayBuffer(44 + dataLength);
  const view = new DataView(buffer);

  view.setUint32(0, 0x52494646, false); // "RIFF"
  view.setUint32(4, 36 + dataLength, true);
  view.setUint32(8, 0x57415645, false); // "WAVE"

  view.setUint32(12, 0x666d7420, false); // "fmt "
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * 3, true); // byte rate
  view.setUint16(32, channels * 3, true); // block align
  view.setUint16(34, 24, true); // bits per sample

  view.setUint32(36, 0x64617461, false); // "data"
  view.setUint32(40, dataLength, true);

  new Uint8Array(buffer, 44).set(pcm24Bytes);
  return new Blob([buffer], { type: 'audio/wav' });
}

function encodePcm16WavBlob(
  pcmSamples: Int16Array,
  channels: number,
  sampleRate: number,
): Blob {
  const dataLength = pcmSamples.byteLength;
  const buffer = new ArrayBuffer(44 + dataLength);
  const view = new DataView(buffer);

  // RIFF header
  view.setUint32(0, 0x52494646, false); // "RIFF"
  view.setUint32(4, 36 + dataLength, true);
  view.setUint32(8, 0x57415645, false); // "WAVE"

  // fmt subchunk
  view.setUint32(12, 0x666d7420, false); // "fmt "
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // PCM format = 1
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * 2, true); // byte rate
  view.setUint16(32, channels * 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample

  // data subchunk
  view.setUint32(36, 0x64617461, false); // "data"
  view.setUint32(40, dataLength, true);

  new Uint8Array(buffer, 44).set(
    new Uint8Array(pcmSamples.buffer, pcmSamples.byteOffset, dataLength),
  );

  return new Blob([buffer], { type: 'audio/wav' });
}

function decodeImaAdpcm(
  data: Uint8Array,
  channels: number,
  blockAlign: number,
): Int16Array {
  if (blockAlign <= 0 || channels <= 0) return new Int16Array(0);
  const blocks = Math.floor(data.length / blockAlign);
  const bytesPerChannelHeader = 4;
  const dataBytesPerBlock = blockAlign - channels * bytesPerChannelHeader;
  if (dataBytesPerBlock < 0) return new Int16Array(0);

  const samplesPerBlock = 1 + Math.floor((dataBytesPerBlock * 2) / channels);
  const out = new Int16Array(blocks * samplesPerBlock * channels);
  let outPos = 0;

  for (let b = 0; b < blocks; b++) {
    const blockStart = b * blockAlign;
    const predictors = new Int32Array(channels);
    const stepIndices = new Int32Array(channels);

    for (let ch = 0; ch < channels; ch++) {
      const h = blockStart + ch * 4;
      let pred = data[h] | (data[h + 1] << 8);
      if (pred & 0x8000) pred -= 0x10000;
      predictors[ch] = pred;
      stepIndices[ch] = Math.min(88, Math.max(0, data[h + 2]));
      out[outPos + ch] = clampInt16(pred);
    }
    outPos += channels;

    const payloadStart = blockStart + channels * 4;
    const payloadEnd = blockStart + blockAlign;
    let pos = payloadStart;

    // IMA ADPCM interleaves 4 bytes (8 nibbles) per channel
    while (pos < payloadEnd) {
      const chunkStart = pos;
      for (let ch = 0; ch < channels; ch++) {
        const chPos = chunkStart + ch * 4;
        for (let byteIdx = 0; byteIdx < 4 && chPos + byteIdx < payloadEnd; byteIdx++) {
          const byteVal = data[chPos + byteIdx];
          for (let n = 0; n < 2; n++) {
            const nibble = n === 0 ? byteVal & 0x0f : (byteVal >> 4) & 0x0f;
            const stepIdx = stepIndices[ch];
            const step = IMA_STEP_TABLE[stepIdx];
            let diff = step >> 3;
            if (nibble & 1) diff += step >> 2;
            if (nibble & 2) diff += step >> 1;
            if (nibble & 4) diff += step;
            if (nibble & 8) diff = -diff;
            const predictor = clampInt16(predictors[ch] + diff);
            predictors[ch] = predictor;
            stepIndices[ch] = Math.min(88, Math.max(0, stepIdx + IMA_INDEX_TABLE[nibble]));
            const sampleIndex = outPos + (byteIdx * 2 + n) * channels + ch;
            if (sampleIndex < out.length) out[sampleIndex] = predictor;
          }
        }
      }
      outPos += 8 * channels;
      pos += 4 * channels;
    }
  }
  return out.subarray(0, outPos);
}

function decodeMsAdpcm(
  view: DataView,
  dataOffset: number,
  dataLength: number,
  fmtOffset: number,
  fmtSize: number,
  channels: number,
  blockAlign: number,
): Int16Array {
  if (blockAlign <= 0 || channels <= 0 || fmtSize < 22) return new Int16Array(0);
  const numCoeff = Math.min(32, view.getUint16(fmtOffset + 18, true));
  const coeff1: number[] = [];
  const coeff2: number[] = [];
  for (let i = 0; i < numCoeff && fmtOffset + 20 + i * 4 + 4 <= fmtOffset + fmtSize; i++) {
    coeff1.push(view.getInt16(fmtOffset + 20 + i * 4, true));
    coeff2.push(view.getInt16(fmtOffset + 20 + i * 4 + 2, true));
  }
  if (coeff1.length === 0) return new Int16Array(0);

  const blocks = Math.floor(dataLength / blockAlign);
  const headerBytes = channels * 7;
  const maxSamplesPerBlock = 2 + Math.floor(((blockAlign - headerBytes) * 2) / channels);
  const out = new Int16Array(blocks * maxSamplesPerBlock * channels);
  let outPos = 0;

  for (let b = 0; b < blocks; b++) {
    const pos = dataOffset + b * blockAlign;
    const bPred = new Int32Array(channels);
    const idelta = new Int32Array(channels);
    const s1 = new Int32Array(channels);
    const s2 = new Int32Array(channels);

    let cursor = pos;
    for (let ch = 0; ch < channels; ch++) {
      bPred[ch] = Math.min(coeff1.length - 1, view.getUint8(cursor));
      cursor += 1;
    }
    for (let ch = 0; ch < channels; ch++) {
      idelta[ch] = view.getInt16(cursor, true);
      cursor += 2;
    }
    for (let ch = 0; ch < channels; ch++) {
      s1[ch] = view.getInt16(cursor, true);
      cursor += 2;
    }
    for (let ch = 0; ch < channels; ch++) {
      s2[ch] = view.getInt16(cursor, true);
      cursor += 2;
    }

    for (let ch = 0; ch < channels; ch++) out[outPos++] = clampInt16(s2[ch]);
    for (let ch = 0; ch < channels; ch++) out[outPos++] = clampInt16(s1[ch]);

    const blockEnd = pos + blockAlign;
    let ch = 0;
    while (cursor < blockEnd) {
      const byteVal = view.getUint8(cursor++);
      for (let n = 0; n < 2; n++) {
        const rawNibble = n === 0 ? (byteVal >> 4) & 0x0f : byteVal & 0x0f;
        const signedNibble = rawNibble >= 8 ? rawNibble - 16 : rawNibble;
        const p = bPred[ch];
        let predictor = Math.trunc((s1[ch] * coeff1[p] + s2[ch] * coeff2[p]) / 256);
        predictor += signedNibble * idelta[ch];
        predictor = clampInt16(predictor);
        s2[ch] = s1[ch];
        s1[ch] = predictor;
        idelta[ch] = Math.max(16, Math.trunc((MS_ADAPTATION_TABLE[rawNibble] * idelta[ch]) / 256));
        if (outPos < out.length) out[outPos++] = predictor;
        ch = (ch + 1) % channels;
      }
    }
  }

  return out.subarray(0, outPos);
}

function tryDecodeRiffWavToPcm16(buffer: ArrayBuffer): Blob | null {
  if (buffer.byteLength < 44) return null;
  const view = new DataView(buffer);
  const riff = readFourCC(view, 0);
  const wave = readFourCC(view, 8);
  if ((riff !== 'RIFF' && riff !== 'RF64') || wave !== 'WAVE') return null;

  let fmtOffset = -1;
  let fmtSize = 0;
  let dataOffset = -1;
  let dataSize = 0;
  let rf64DataSize = 0;

  let offset = 12;
  while (offset + 8 <= buffer.byteLength) {
    const chunkId = readFourCC(view, offset);
    const chunkSize = view.getUint32(offset + 4, true);
    const bodyOffset = offset + 8;

    if (chunkId === 'ds64' && chunkSize >= 16 && bodyOffset + 16 <= buffer.byteLength) {
      const low = view.getUint32(bodyOffset + 8, true);
      const high = view.getUint32(bodyOffset + 12, true);
      rf64DataSize = high * 0x100000000 + low;
    } else if (chunkId === 'fmt ') {
      fmtOffset = bodyOffset;
      fmtSize = chunkSize;
    } else if (chunkId === 'data') {
      dataOffset = bodyOffset;
      dataSize = chunkSize === 0xffffffff && rf64DataSize > 0 ? rf64DataSize : chunkSize;
      break;
    }

    const paddedSize = chunkSize + (chunkSize & 1);
    if (paddedSize <= 0 && chunkSize !== 0) break;
    offset = bodyOffset + paddedSize;
  }

  if (fmtOffset < 0 || dataOffset < 0 || fmtSize < 16) return null;

  let formatTag = view.getUint16(fmtOffset, true);
  const channels = view.getUint16(fmtOffset + 2, true);
  const sampleRate = view.getUint32(fmtOffset + 4, true);
  const blockAlign = view.getUint16(fmtOffset + 12, true);
  const bitsPerSample = view.getUint16(fmtOffset + 14, true);

  if (channels === 0 || sampleRate === 0) return null;

  if (formatTag === 0xfffe && fmtSize >= 40) {
    // WAVE_FORMAT_EXTENSIBLE: subformat GUID starts at fmtOffset + 24
    formatTag = view.getUint16(fmtOffset + 24, true);
  }

  const availableBytes = Math.min(dataSize, buffer.byteLength - dataOffset);
  if (availableBytes <= 0) return null;

  if (formatTag === 1) {
    // Uncompressed PCM (preserve 24-bit resolution for 24/32-bit sources)
    const bytesPerSample = Math.ceil(bitsPerSample / 8);
    if (bytesPerSample <= 0) return null;
    const totalSamples = Math.floor(availableBytes / bytesPerSample);

    if (bitsPerSample === 24) {
      const pcm24 = new Uint8Array(totalSamples * 3);
      pcm24.set(new Uint8Array(buffer, dataOffset, totalSamples * 3));
      return encodePcm24WavBlob(pcm24, channels, sampleRate);
    }
    if (bitsPerSample === 32) {
      const pcm24 = new Uint8Array(totalSamples * 3);
      for (let i = 0; i < totalSamples; i++) {
        writeInt24LE(pcm24, i * 3, view.getInt32(dataOffset + i * 4, true) >> 8);
      }
      return encodePcm24WavBlob(pcm24, channels, sampleRate);
    }

    const pcm = new Int16Array(totalSamples);
    if (bitsPerSample === 8) {
      for (let i = 0; i < totalSamples; i++) {
        pcm[i] = (view.getUint8(dataOffset + i) - 128) << 8;
      }
    } else if (bitsPerSample === 16) {
      for (let i = 0; i < totalSamples; i++) {
        pcm[i] = view.getInt16(dataOffset + i * 2, true);
      }
    } else {
      return null;
    }
    return encodePcm16WavBlob(pcm, channels, sampleRate);
  }

  if (formatTag === 3) {
    // IEEE Float (32-bit or 64-bit) -> preserve 24-bit dynamic range
    if (bitsPerSample === 32) {
      const totalSamples = Math.floor(availableBytes / 4);
      const pcm24 = new Uint8Array(totalSamples * 3);
      for (let i = 0; i < totalSamples; i++) {
        const f = Math.max(-1, Math.min(1, view.getFloat32(dataOffset + i * 4, true)));
        writeInt24LE(pcm24, i * 3, Math.round(f * 8388607));
      }
      return encodePcm24WavBlob(pcm24, channels, sampleRate);
    }
    if (bitsPerSample === 64) {
      const totalSamples = Math.floor(availableBytes / 8);
      const pcm24 = new Uint8Array(totalSamples * 3);
      for (let i = 0; i < totalSamples; i++) {
        const f = Math.max(-1, Math.min(1, view.getFloat64(dataOffset + i * 8, true)));
        writeInt24LE(pcm24, i * 3, Math.round(f * 8388607));
      }
      return encodePcm24WavBlob(pcm24, channels, sampleRate);
    }
    return null;
  }

  if (formatTag === 6) {
    // A-law
    const pcm = new Int16Array(availableBytes);
    for (let i = 0; i < availableBytes; i++) {
      pcm[i] = A_LAW_DECODE_TABLE[view.getUint8(dataOffset + i)];
    }
    return encodePcm16WavBlob(pcm, channels, sampleRate);
  }

  if (formatTag === 7) {
    // mu-law
    const pcm = new Int16Array(availableBytes);
    for (let i = 0; i < availableBytes; i++) {
      pcm[i] = MU_LAW_DECODE_TABLE[view.getUint8(dataOffset + i)];
    }
    return encodePcm16WavBlob(pcm, channels, sampleRate);
  }

  if (formatTag === 17) {
    // IMA / DVI ADPCM
    const pcm = decodeImaAdpcm(
      new Uint8Array(buffer, dataOffset, availableBytes),
      channels,
      blockAlign,
    );
    return pcm.length > 0 ? encodePcm16WavBlob(pcm, channels, sampleRate) : null;
  }

  if (formatTag === 2) {
    // Microsoft ADPCM
    const pcm = decodeMsAdpcm(
      view,
      dataOffset,
      availableBytes,
      fmtOffset,
      fmtSize,
      channels,
      blockAlign,
    );
    return pcm.length > 0 ? encodePcm16WavBlob(pcm, channels, sampleRate) : null;
  }

  return null;
}

function readIeee80BitFloat(view: DataView, offset: number): number {
  const expon = view.getUint16(offset, false);
  const hiMant = view.getUint32(offset + 2, false);
  const loMant = view.getUint32(offset + 6, false);
  if (expon === 0 && hiMant === 0 && loMant === 0) return 0;
  const sign = expon & 0x8000 ? -1 : 1;
  const e = (expon & 0x7fff) - 16383;
  const val = (hiMant * Math.pow(2, e - 31)) + (loMant * Math.pow(2, e - 63));
  return sign * val;
}

function tryDecodeAiffToPcm16(buffer: ArrayBuffer): Blob | null {
  if (buffer.byteLength < 36) return null;
  const view = new DataView(buffer);
  const form = readFourCC(view, 0);
  const type = readFourCC(view, 8);
  if (form !== 'FORM' || (type !== 'AIFF' && type !== 'AIFC')) return null;

  let channels = 0;
  let sampleSize = 0;
  let sampleRate = 0;
  let compression = 'NONE';
  let ssndOffset = -1;
  let ssndSize = 0;

  let offset = 12;
  while (offset + 8 <= buffer.byteLength) {
    const chunkId = readFourCC(view, offset);
    const chunkSize = view.getUint32(offset + 4, false);
    const bodyOffset = offset + 8;

    if (chunkId === 'COMM' && chunkSize >= 18 && bodyOffset + 18 <= buffer.byteLength) {
      channels = view.getInt16(bodyOffset, false);
      sampleSize = view.getInt16(bodyOffset + 6, false);
      sampleRate = Math.round(readIeee80BitFloat(view, bodyOffset + 8));
      if (type === 'AIFC' && chunkSize >= 22) {
        compression = readFourCC(view, bodyOffset + 18);
      }
    } else if (chunkId === 'SSND' && chunkSize >= 8 && bodyOffset + 8 <= buffer.byteLength) {
      const soundDataOffset = view.getUint32(bodyOffset, false);
      ssndOffset = bodyOffset + 8 + soundDataOffset;
      ssndSize = chunkSize - 8 - soundDataOffset;
      break;
    }

    const paddedSize = chunkSize + (chunkSize & 1);
    if (paddedSize <= 0 && chunkSize !== 0) break;
    offset = bodyOffset + paddedSize;
  }

  if (channels <= 0 || sampleRate <= 0 || ssndOffset < 0) return null;
  const availableBytes = Math.min(ssndSize, buffer.byteLength - ssndOffset);
  if (availableBytes <= 0) return null;

  const littleEndian = compression === 'sowt';
  if (compression === 'NONE' || compression === 'sowt') {
    const bytesPerSample = Math.ceil(sampleSize / 8);
    if (bytesPerSample <= 0) return null;
    const totalSamples = Math.floor(availableBytes / bytesPerSample);
    if (sampleSize === 24) {
      const pcm24 = new Uint8Array(totalSamples * 3);
      for (let i = 0; i < totalSamples; i++) {
        const pos = ssndOffset + i * 3;
        if (littleEndian) {
          pcm24[i * 3] = view.getUint8(pos);
          pcm24[i * 3 + 1] = view.getUint8(pos + 1);
          pcm24[i * 3 + 2] = view.getUint8(pos + 2);
        } else {
          // Big-endian AIFF 24-bit -> little-endian WAV 24-bit
          pcm24[i * 3] = view.getUint8(pos + 2);
          pcm24[i * 3 + 1] = view.getUint8(pos + 1);
          pcm24[i * 3 + 2] = view.getUint8(pos);
        }
      }
      return encodePcm24WavBlob(pcm24, channels, sampleRate);
    }
    if (sampleSize === 32) {
      const pcm24 = new Uint8Array(totalSamples * 3);
      for (let i = 0; i < totalSamples; i++) {
        writeInt24LE(pcm24, i * 3, view.getInt32(ssndOffset + i * 4, littleEndian) >> 8);
      }
      return encodePcm24WavBlob(pcm24, channels, sampleRate);
    }

    const pcm = new Int16Array(totalSamples);
    if (sampleSize === 8) {
      for (let i = 0; i < totalSamples; i++) {
        pcm[i] = view.getInt8(ssndOffset + i) << 8;
      }
    } else if (sampleSize === 16) {
      for (let i = 0; i < totalSamples; i++) {
        pcm[i] = view.getInt16(ssndOffset + i * 2, littleEndian);
      }
    } else {
      return null;
    }
    return encodePcm16WavBlob(pcm, channels, sampleRate);
  }

  if ((compression === 'fl32' || compression === 'FL32') && sampleSize === 32) {
    const totalSamples = Math.floor(availableBytes / 4);
    const pcm24 = new Uint8Array(totalSamples * 3);
    for (let i = 0; i < totalSamples; i++) {
      const f = Math.max(-1, Math.min(1, view.getFloat32(ssndOffset + i * 4, false)));
      writeInt24LE(pcm24, i * 3, Math.round(f * 8388607));
    }
    return encodePcm24WavBlob(pcm24, channels, sampleRate);
  }

  if ((compression === 'ulaw' || compression === 'ULAW') && sampleSize === 8) {
    const pcm = new Int16Array(availableBytes);
    for (let i = 0; i < availableBytes; i++) {
      pcm[i] = MU_LAW_DECODE_TABLE[view.getUint8(ssndOffset + i)];
    }
    return encodePcm16WavBlob(pcm, channels, sampleRate);
  }

  if ((compression === 'alaw' || compression === 'ALAW') && sampleSize === 8) {
    const pcm = new Int16Array(availableBytes);
    for (let i = 0; i < availableBytes; i++) {
      pcm[i] = A_LAW_DECODE_TABLE[view.getUint8(ssndOffset + i)];
    }
    return encodePcm16WavBlob(pcm, channels, sampleRate);
  }

  return null;
}

function audioBufferToPcm16WavBlob(audioBuffer: AudioBuffer): Blob {
  const channels = audioBuffer.numberOfChannels;
  const length = audioBuffer.length;
  const pcm = new Int16Array(length * channels);
  const channelData = Array.from({ length: channels }, (_, ch) =>
    audioBuffer.getChannelData(ch),
  );

  let idx = 0;
  for (let i = 0; i < length; i++) {
    for (let ch = 0; ch < channels; ch++) {
      const s = Math.max(-1, Math.min(1, channelData[ch][i]));
      pcm[idx++] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
    }
  }
  return encodePcm16WavBlob(pcm, channels, audioBuffer.sampleRate);
}

// ── MP4/M4A Apple Lossless (ALAC) decoder ────────────────────────────────────

interface AlacConfig {
  frameLength: number;
  bitDepth: number;
  pb: number;
  mb: number;
  kb: number;
  numChannels: number;
  sampleRate: number;
}

interface Mp4Box {
  type: string;
  start: number;
  end: number;
  bodyStart: number;
}

function iterateMp4Boxes(view: DataView, start: number, end: number): Mp4Box[] {
  const boxes: Mp4Box[] = [];
  let offset = start;
  while (offset + 8 <= end) {
    const size32 = view.getUint32(offset, false);
    const type = readFourCC(view, offset + 4);
    let boxEnd: number;
    let bodyStart = offset + 8;

    if (size32 === 1) {
      if (offset + 16 > end) break;
      const hi = view.getUint32(offset + 8, false);
      const lo = view.getUint32(offset + 12, false);
      const size64 = hi * 0x100000000 + lo;
      if (size64 < 16) break;
      boxEnd = Math.min(end, offset + size64);
      bodyStart = offset + 16;
    } else if (size32 === 0) {
      boxEnd = end;
    } else {
      if (size32 < 8) break;
      boxEnd = Math.min(end, offset + size32);
    }

    boxes.push({ type, start: offset, end: boxEnd, bodyStart });
    if (boxEnd <= offset) break;
    offset = boxEnd;
  }
  return boxes;
}

function findBox(view: DataView, start: number, end: number, target: string): Mp4Box | null {
  for (const box of iterateMp4Boxes(view, start, end)) {
    if (box.type === target) return box;
  }
  return null;
}

function parseAlacSpecificConfig(view: DataView, offset: number): AlacConfig | null {
  if (offset + 24 > view.byteLength) return null;
  const frameLength = view.getUint32(offset, false);
  const bitDepth = view.getUint8(offset + 5);
  const pb = view.getUint8(offset + 6);
  const mb = view.getUint8(offset + 7);
  const kb = view.getUint8(offset + 8);
  const numChannels = view.getUint8(offset + 9);
  const sampleRate = view.getUint32(offset + 20, false);
  if (!frameLength || !bitDepth || !numChannels || !sampleRate) return null;
  return { frameLength, bitDepth, pb, mb, kb, numChannels, sampleRate };
}

function parseMp4AlacTrack(
  view: DataView,
): { config: AlacConfig; samples: Array<{ offset: number; size: number }> } | null {
  if (view.byteLength < 16) return null;
  const topType = readFourCC(view, 4);
  if (topType !== 'ftyp' && topType !== 'moov' && topType !== 'mdat') return null;

  const moov = findBox(view, 0, view.byteLength, 'moov');
  if (!moov) return null;

  for (const trak of iterateMp4Boxes(view, moov.bodyStart, moov.end)) {
    if (trak.type !== 'trak') continue;
    const mdia = findBox(view, trak.bodyStart, trak.end, 'mdia');
    if (!mdia) continue;
    const minf = findBox(view, mdia.bodyStart, mdia.end, 'minf');
    if (!minf) continue;
    const stbl = findBox(view, minf.bodyStart, minf.end, 'stbl');
    if (!stbl) continue;
    const stsd = findBox(view, stbl.bodyStart, stbl.end, 'stsd');
    if (!stsd || stsd.bodyStart + 8 > stsd.end) continue;

    const entryCount = view.getUint32(stsd.bodyStart + 4, false);
    let entryOffset = stsd.bodyStart + 8;
    let config: AlacConfig | null = null;

    for (let i = 0; i < entryCount && entryOffset + 8 <= stsd.end; i++) {
      const entrySize = view.getUint32(entryOffset, false);
      const entryType = readFourCC(view, entryOffset + 4);
      const entryEnd = Math.min(stsd.end, entryOffset + entrySize);
      if (entryType === 'alac' && entryOffset + 36 <= entryEnd) {
        // AudioSampleEntry header is 28 bytes after 8-byte box header (= 36 total)
        const child = findBox(view, entryOffset + 36, entryEnd, 'alac');
        if (child) {
          const bodyLen = child.end - child.bodyStart;
          if (bodyLen >= 28) {
            config = parseAlacSpecificConfig(view, child.bodyStart + 4);
          } else if (bodyLen >= 24) {
            config = parseAlacSpecificConfig(view, child.bodyStart);
          }
        }
        if (config) break;
      }
      if (entrySize < 8) break;
      entryOffset = entryEnd;
    }

    if (!config) continue;

    const stsz = findBox(view, stbl.bodyStart, stbl.end, 'stsz');
    const stsc = findBox(view, stbl.bodyStart, stbl.end, 'stsc');
    const stco = findBox(view, stbl.bodyStart, stbl.end, 'stco');
    const co64 = findBox(view, stbl.bodyStart, stbl.end, 'co64');
    if (!stsz || !stsc || (!stco && !co64)) continue;

    const uniformSampleSize = view.getUint32(stsz.bodyStart + 4, false);
    const sampleCount = view.getUint32(stsz.bodyStart + 8, false);
    const sampleSizes = new Uint32Array(sampleCount);
    if (uniformSampleSize > 0) {
      sampleSizes.fill(uniformSampleSize);
    } else {
      for (let i = 0; i < sampleCount && stsz.bodyStart + 12 + i * 4 + 4 <= stsz.end; i++) {
        sampleSizes[i] = view.getUint32(stsz.bodyStart + 12 + i * 4, false);
      }
    }

    const chunkOffsets: number[] = [];
    if (stco) {
      const count = view.getUint32(stco.bodyStart + 4, false);
      for (let i = 0; i < count && stco.bodyStart + 8 + i * 4 + 4 <= stco.end; i++) {
        chunkOffsets.push(view.getUint32(stco.bodyStart + 8 + i * 4, false));
      }
    } else if (co64) {
      const count = view.getUint32(co64.bodyStart + 4, false);
      for (let i = 0; i < count && co64.bodyStart + 8 + i * 8 + 8 <= co64.end; i++) {
        const hi = view.getUint32(co64.bodyStart + 8 + i * 8, false);
        const lo = view.getUint32(co64.bodyStart + 12 + i * 8, false);
        chunkOffsets.push(hi * 0x100000000 + lo);
      }
    }

    const scCount = view.getUint32(stsc.bodyStart + 4, false);
    const stscEntries: Array<{ firstChunk: number; samplesPerChunk: number }> = [];
    for (let i = 0; i < scCount && stsc.bodyStart + 8 + i * 12 + 12 <= stsc.end; i++) {
      const off = stsc.bodyStart + 8 + i * 12;
      stscEntries.push({
        firstChunk: view.getUint32(off, false),
        samplesPerChunk: view.getUint32(off + 4, false),
      });
    }

    const samples: Array<{ offset: number; size: number }> = [];
    let sampleIdx = 0;
    let scIdx = 0;
    for (let chunkIdx = 0; chunkIdx < chunkOffsets.length && sampleIdx < sampleCount; chunkIdx++) {
      const chunkNum = chunkIdx + 1;
      while (scIdx + 1 < stscEntries.length && stscEntries[scIdx + 1].firstChunk <= chunkNum) {
        scIdx++;
      }
      const perChunk = stscEntries[scIdx]?.samplesPerChunk ?? 0;
      let cursor = chunkOffsets[chunkIdx];
      for (let s = 0; s < perChunk && sampleIdx < sampleCount; s++) {
        const size = sampleSizes[sampleIdx++];
        if (cursor + size <= view.byteLength) {
          samples.push({ offset: cursor, size });
        }
        cursor += size;
      }
    }

    if (samples.length > 0) return { config, samples };
  }

  return null;
}

class AlacBitReader {
  private readonly bytes: Uint8Array;
  private bitPos = 0;
  private readonly totalBits: number;

  constructor(bytes: Uint8Array, offset: number, length: number) {
    this.bytes = bytes.subarray(offset, offset + length);
    this.totalBits = length * 8;
  }

  bitsRemaining(): number {
    return this.totalBits - this.bitPos;
  }

  readBits(n: number): number {
    let val = 0;
    for (let i = 0; i < n; i++) {
      if (this.bitPos >= this.totalBits) return val << (n - i);
      const byteIdx = this.bitPos >> 3;
      const bitIdx = 7 - (this.bitPos & 7);
      val = (val << 1) | ((this.bytes[byteIdx] >> bitIdx) & 1);
      this.bitPos++;
    }
    return val >>> 0;
  }

  peekBits(n: number): number {
    const saved = this.bitPos;
    const val = this.readBits(n);
    this.bitPos = saved;
    return val;
  }

  advanceBits(n: number): void {
    this.bitPos = Math.min(this.totalBits, this.bitPos + n);
  }

  readSigned16(): number {
    const u = this.readBits(16);
    return u >= 0x8000 ? u - 0x10000 : u;
  }

  readSignedBits(n: number): number {
    const u = this.readBits(n);
    const signBit = 1 << (n - 1);
    return u & signBit ? u - (signBit << 1) : u;
  }

  alignToByte(): void {
    const rem = this.bitPos & 7;
    if (rem) this.bitPos += 8 - rem;
  }
}

function signExtend32(val: number, bits: number): number {
  if (bits >= 32) return val | 0;
  const shift = 32 - bits;
  return (val << shift) >> shift;
}

function leadZeros(val: number): number {
  return Math.clz32(val >>> 0);
}

function alacDynGet16(reader: AlacBitReader, m: number, k: number): number {
  let z = 0;
  while (z < 9 && reader.bitsRemaining() > 0 && reader.readBits(1) === 1) {
    z++;
  }
  if (z >= 9) {
    return reader.readBits(16);
  }
  if (k === 1) {
    return z;
  }
  const peek = reader.peekBits(k);
  if (peek < 2) {
    reader.advanceBits(k - 1);
    return z * m;
  }
  reader.advanceBits(k);
  return z * m + (peek - 1);
}

function alacDynGet32(reader: AlacBitReader, m: number, k: number, maxBits: number): number {
  let z = 0;
  while (z < 9 && reader.bitsRemaining() > 0 && reader.readBits(1) === 1) {
    z++;
  }
  if (z >= 9) {
    return reader.readBits(maxBits);
  }
  if (k === 1) {
    return z;
  }
  const peek = reader.peekBits(k);
  if (peek < 2) {
    reader.advanceBits(k - 1);
    return z * m;
  }
  reader.advanceBits(k);
  return z * m + (peek - 1);
}

function decodeAlacResiduals(
  reader: AlacBitReader,
  numSamples: number,
  chanBits: number,
  pb: number,
  mb: number,
  kb: number,
): Int32Array {
  const out = new Int32Array(numSamples);
  let history = mb;
  let signModifier = 0;
  const wb = (1 << kb) - 1;

  for (let i = 0; i < numSamples && reader.bitsRemaining() > 0; i++) {
    const m = history >> 9;
    const k = Math.min(kb, 31 - leadZeros(m + 3));
    const riceM = Math.min((1 << k) - 1, wb);
    let val =
      chanBits <= 16
        ? alacDynGet16(reader, riceM, k)
        : alacDynGet32(reader, riceM, k, chanBits);
    val += signModifier;
    signModifier = 0;

    out[i] = ((val + 1) >> 1) * (val & 1 ? -1 : 1);

    if (val > 0xffff) {
      history = 0xffff;
    } else {
      history += val * pb - ((history * pb) >> 9);
    }

    if (history < 128 && i + 1 < numSamples) {
      signModifier = 1;
      const runK = Math.min(kb, leadZeros(history) - 24 + ((history + 16) >> 6));
      const runM = (1 << Math.max(0, runK)) - 1;
      const runVal =
        runK > 0 ? alacDynGet16(reader, Math.min(runM, wb), runK) : 0;
      if (runVal > 0) {
        const zeros = Math.min(runVal, numSamples - 1 - i);
        i += zeros;
        if (runVal > 0xffff) {
          signModifier = 0;
        }
      }
      history = 0;
    }
  }
  return out;
}

function unpredictAlacChannel(
  residuals: Int32Array,
  numSamples: number,
  chanBits: number,
  numCoefs: number,
  quantShift: number,
  coefs: Int16Array,
): Int32Array {
  const out = new Int32Array(numSamples);
  if (numSamples === 0) return out;
  out[0] = signExtend32(residuals[0], chanBits);
  if (numCoefs === 0) {
    for (let i = 1; i < numSamples; i++) {
      out[i] = signExtend32(residuals[i], chanBits);
    }
    return out;
  }
  if (numCoefs === 31) {
    let prev = out[0];
    for (let i = 1; i < numSamples; i++) {
      prev = signExtend32(prev + residuals[i], chanBits);
      out[i] = prev;
    }
    return out;
  }

  for (let i = 1; i <= numCoefs && i < numSamples; i++) {
    out[i] = signExtend32(out[i - 1] + residuals[i], chanBits);
  }

  const activeCoefs = new Int16Array(coefs);
  const bias = quantShift > 0 ? 1 << (quantShift - 1) : 0;

  for (let i = numCoefs + 1; i < numSamples; i++) {
    const base = out[i - numCoefs - 1];
    let sum = bias;
    for (let j = 0; j < numCoefs; j++) {
      sum += activeCoefs[j] * (out[i - 1 - j] - base);
    }
    let err = residuals[i];
    const predicted = (sum >> quantShift) + base + err;
    out[i] = signExtend32(predicted, chanBits);

    if (err > 0) {
      for (let j = numCoefs - 1; j >= 0 && err > 0; j--) {
        const diff = out[i - 1 - j] - base;
        if (diff > 0) {
          activeCoefs[j] += 1;
          err -= (diff >> quantShift) + (numCoefs - j);
        } else if (diff < 0) {
          activeCoefs[j] -= 1;
          err -= ((-diff) >> quantShift) + (numCoefs - j);
        }
      }
    } else if (err < 0) {
      for (let j = numCoefs - 1; j >= 0 && err < 0; j--) {
        const diff = out[i - 1 - j] - base;
        if (diff > 0) {
          activeCoefs[j] -= 1;
          err += (diff >> quantShift) + (numCoefs - j);
        } else if (diff < 0) {
          activeCoefs[j] += 1;
          err += ((-diff) >> quantShift) + (numCoefs - j);
        }
      }
    }
  }
  return out;
}

function decodeAlacSample(
  bytes: Uint8Array,
  sampleOffset: number,
  sampleSize: number,
  config: AlacConfig,
): { channels: Int32Array[]; numSamples: number } | null {
  const reader = new AlacBitReader(bytes, sampleOffset, sampleSize);
  const decodedChannels: Int32Array[] = [];
  let frameSamples = config.frameLength;

  while (reader.bitsRemaining() >= 3) {
    const tag = reader.readBits(3);
    if (tag === 7) {
      reader.alignToByte();
      break;
    }
    if (tag === 3 || tag === 4) {
      if (tag === 4) {
        reader.readBits(4); // tag
        const alignFlag = reader.readBits(1);
        let count = reader.readBits(8);
        if (count === 255) count += reader.readBits(8);
        if (alignFlag) reader.alignToByte();
        reader.advanceBits(count * 8);
      } else {
        let count = reader.readBits(4);
        if (count === 15) count += reader.readBits(8) - 1;
        reader.advanceBits(count * 8);
      }
      continue;
    }
    if (tag !== 0 && tag !== 1) {
      break;
    }

    const chCount = tag === 1 ? 2 : 1;
    reader.readBits(4); // elementInstanceTag
    reader.readBits(12); // unused
    const hasSize = reader.readBits(1);
    const bytesShifted = reader.readBits(2);
    const isUncompressed = reader.readBits(1);
    const numSamples = hasSize ? reader.readBits(32) : config.frameLength;
    frameSamples = numSamples;

    if (isUncompressed) {
      const chOut = Array.from({ length: chCount }, () => new Int32Array(numSamples));
      for (let i = 0; i < numSamples; i++) {
        for (let c = 0; c < chCount; c++) {
          chOut[c][i] = reader.readSignedBits(config.bitDepth);
        }
      }
      decodedChannels.push(...chOut);
      continue;
    }

    let mixBits = 0;
    let mixRes = 0;
    if (chCount === 2) {
      mixBits = reader.readBits(8);
      const rawMixRes = reader.readBits(8);
      mixRes = rawMixRes >= 128 ? rawMixRes - 256 : rawMixRes;
    }

    const quantShifts: number[] = [];
    const pbFactors: number[] = [];
    const numCoefsList: number[] = [];
    const coefTables: Int16Array[] = [];

    for (let c = 0; c < chCount; c++) {
      reader.readBits(4); // predType
      quantShifts.push(reader.readBits(4));
      pbFactors.push(reader.readBits(3));
      const numCoefs = reader.readBits(5);
      numCoefsList.push(numCoefs);
      const coefs = new Int16Array(numCoefs);
      for (let j = 0; j < numCoefs; j++) {
        coefs[j] = reader.readSigned16();
      }
      coefTables.push(coefs);
    }

    const shiftedOut =
      bytesShifted > 0
        ? Array.from({ length: chCount }, () => new Int32Array(numSamples))
        : null;
    if (shiftedOut) {
      const shiftBits = bytesShifted * 8;
      for (let i = 0; i < numSamples; i++) {
        for (let c = 0; c < chCount; c++) {
          shiftedOut[c][i] = reader.readBits(shiftBits);
        }
      }
    }

    const chanBits = Math.min(
      32,
      config.bitDepth - bytesShifted * 8 + (chCount === 2 ? 1 : 0),
    );
    const predChannels: Int32Array[] = [];
    for (let c = 0; c < chCount; c++) {
      const pbLocal = (pbFactors[c] * config.pb) >> 2;
      const residuals = decodeAlacResiduals(
        reader,
        numSamples,
        chanBits,
        pbLocal,
        config.mb,
        config.kb,
      );
      const predicted = unpredictAlacChannel(
        residuals,
        numSamples,
        chanBits,
        numCoefsList[c],
        quantShifts[c],
        coefTables[c],
      );
      predChannels.push(predicted);
    }

    if (chCount === 2) {
      const left = new Int32Array(numSamples);
      const right = new Int32Array(numSamples);
      for (let i = 0; i < numSamples; i++) {
        const ch0 = predChannels[0][i];
        const ch1 = predChannels[1][i];
        if (mixRes === 0) {
          left[i] = ch0;
          right[i] = ch1;
        } else {
          const r = ch0 - ((ch1 * mixRes) >> mixBits);
          const l = r + ch1;
          left[i] = l;
          right[i] = r;
        }
        if (shiftedOut) {
          const shift = bytesShifted * 8;
          left[i] = (left[i] << shift) | shiftedOut[0][i];
          right[i] = (right[i] << shift) | shiftedOut[1][i];
        }
      }
      decodedChannels.push(left, right);
    } else {
      if (shiftedOut) {
        const shift = bytesShifted * 8;
        for (let i = 0; i < numSamples; i++) {
          predChannels[0][i] = (predChannels[0][i] << shift) | shiftedOut[0][i];
        }
      }
      decodedChannels.push(predChannels[0]);
    }
  }

  return decodedChannels.length > 0 ? { channels: decodedChannels, numSamples: frameSamples } : null;
}

export function tryDecodeMp4AlacToPcm16(buffer: ArrayBuffer): Blob | null {
  const view = new DataView(buffer);
  const parsed = parseMp4AlacTrack(view);
  if (!parsed) return null;

  const { config, samples } = parsed;
  const bytes = new Uint8Array(buffer);
  const channelCount = Math.min(2, Math.max(1, config.numChannels));

  if (config.bitDepth > 16) {
    // Preserve full 24-bit lossless ALAC resolution
    const bitShiftDown = Math.max(0, config.bitDepth - 24);
    const decodedChunks: Uint8Array[] = [];
    let totalBytes = 0;

    for (const sample of samples) {
      const frame = decodeAlacSample(bytes, sample.offset, sample.size, config);
      if (!frame || frame.channels.length === 0) continue;
      const n = frame.numSamples;
      const pcm24 = new Uint8Array(n * channelCount * 3);
      for (let i = 0; i < n; i++) {
        for (let c = 0; c < channelCount; c++) {
          const chSamples = frame.channels[Math.min(c, frame.channels.length - 1)];
          const rawVal = chSamples[i] >> bitShiftDown;
          writeInt24LE(pcm24, (i * channelCount + c) * 3, rawVal);
        }
      }
      decodedChunks.push(pcm24);
      totalBytes += pcm24.byteLength;
    }

    if (totalBytes === 0) return null;
    const combined = new Uint8Array(totalBytes);
    let cursor = 0;
    for (const chunk of decodedChunks) {
      combined.set(chunk, cursor);
      cursor += chunk.byteLength;
    }
    return encodePcm24WavBlob(combined, channelCount, config.sampleRate);
  }

  const decodedChunks: Int16Array[] = [];
  let totalInterleaved = 0;

  for (const sample of samples) {
    const frame = decodeAlacSample(bytes, sample.offset, sample.size, config);
    if (!frame || frame.channels.length === 0) continue;
    const n = frame.numSamples;
    const pcm = new Int16Array(n * channelCount);
    for (let i = 0; i < n; i++) {
      for (let c = 0; c < channelCount; c++) {
        const chSamples = frame.channels[Math.min(c, frame.channels.length - 1)];
        pcm[i * channelCount + c] = clampInt16(chSamples[i]);
      }
    }
    decodedChunks.push(pcm);
    totalInterleaved += pcm.length;
  }

  if (totalInterleaved === 0) return null;
  const combined = new Int16Array(totalInterleaved);
  let cursor = 0;
  for (const chunk of decodedChunks) {
    combined.set(chunk, cursor);
    cursor += chunk.length;
  }
  return encodePcm16WavBlob(combined, channelCount, config.sampleRate);
}

/** Checks if a buffer starts with a raw ADTS AAC stream (e.g. an AAC file saved with `.m4a` extension). */
export function isRawAdtsAacBuffer(buffer: ArrayBuffer): boolean {
  if (buffer.byteLength < 8) return false;
  const bytes = new Uint8Array(buffer, 0, Math.min(4096, buffer.byteLength));
  let offset = 0;
  // Skip optional ID3v2 header
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33 && bytes.length >= 10) {
    const id3Size =
      ((bytes[6] & 0x7f) << 21) |
      ((bytes[7] & 0x7f) << 14) |
      ((bytes[8] & 0x7f) << 7) |
      (bytes[9] & 0x7f);
    offset = Math.min(bytes.length - 2, 10 + id3Size);
  }
  return (
    offset + 1 < bytes.length &&
    bytes[offset] === 0xff &&
    (bytes[offset + 1] & 0xf6) === 0xf0
  );
}

export interface AudioFallbackOptions {
  fileName?: string;
  cacheKey?: string;
  onStatus?: (message: string) => void;
}

/**
 * Converts a non-standard WAV, AIFF/AIFC, ALAC-in-M4A, or any other audio format
 * (APE, WavPack, DSD, TTA, TAK, Shorten, Musepack, WMA, AC3, DTS, CAF, etc.)
 * into a lossless playable Blob (`audio/wav` 16/24-bit or `audio/flac`, or `audio/aac`
 * for raw ADTS) so HTML5 `<audio>` can play and seek it across all browsers.
 */
export async function convertAudioBufferToPlayableWav(
  buffer: ArrayBuffer,
  options?: AudioFallbackOptions,
): Promise<Blob | null> {
  const wavDecoded = tryDecodeRiffWavToPcm16(buffer);
  if (wavDecoded) return wavDecoded;

  const aiffDecoded = tryDecodeAiffToPcm16(buffer);
  if (aiffDecoded) return aiffDecoded;

  if (isRawAdtsAacBuffer(buffer)) {
    return new Blob([buffer], { type: 'audio/aac' });
  }

  // Use FFmpeg.wasm first for all remaining formats (including ALAC/M4A, APE, WavPack,
  // DSD, TTA, TAK, Shorten, Musepack, WMA, AC3, DTS, etc.) to decode cleanly to lossless FLAC.
  if (options?.fileName) {
    const ffmpegResult = await transcodeToLosslessWithFFmpeg(
      buffer,
      options.fileName,
      options.cacheKey,
      options.onStatus,
    );
    if (ffmpegResult?.blob) return ffmpegResult.blob;
  }

  const AudioCtx =
    window.AudioContext ||
    (window as Window & { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext;
  if (!AudioCtx) return null;

  const ctx = new AudioCtx();
  try {
    const decoded = await ctx.decodeAudioData(buffer.slice(0));
    return audioBufferToPcm16WavBlob(decoded);
  } catch {
    // Final attempt with FFmpeg.wasm if no fileName was provided earlier
    if (!options?.fileName) {
      const ffmpegResult = await transcodeToLosslessWithFFmpeg(
        buffer,
        'audio.bin',
        options?.cacheKey,
        options?.onStatus,
      );
      if (ffmpegResult?.blob) return ffmpegResult.blob;
    }
    return null;
  } finally {
    await ctx.close().catch(() => {});
  }
}
