/**
 * Reads a RIFF/WAVE buffer of 16-bit PCM or 32-bit float into mono float
 * samples. Anything else (compressed audio, 24-bit, a truncated header)
 * returns null for the caller to refuse.
 */
export function decodeWav(buffer: Buffer): { samples: Float32Array; sampleRate: number } | null {
  if (buffer.length < 12 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') return null
  let offset = 12
  let format: { audioFormat: number; channels: number; sampleRate: number; bitsPerSample: number } | null = null
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4)
    const size = buffer.readUInt32LE(offset + 4)
    const body = offset + 8
    if (id === 'fmt ' && body + 16 <= buffer.length) {
      format = {
        audioFormat: buffer.readUInt16LE(body),
        channels: buffer.readUInt16LE(body + 2),
        sampleRate: buffer.readUInt32LE(body + 4),
        bitsPerSample: buffer.readUInt16LE(body + 14),
      }
      // WAVE_FORMAT_EXTENSIBLE: the real format is the subformat GUID's first two bytes.
      if (format.audioFormat === 0xfffe && body + 26 <= buffer.length) format.audioFormat = buffer.readUInt16LE(body + 24)
    } else if (id === 'data' && format) {
      const end = Math.min(buffer.length, body + size)
      return toMono(buffer.subarray(body, end), format)
    }
    offset = body + size + (size % 2)
  }
  return null
}

function toMono(data: Buffer, format: { audioFormat: number; channels: number; sampleRate: number; bitsPerSample: number }) {
  const { audioFormat, channels, sampleRate, bitsPerSample } = format
  if (channels < 1 || sampleRate < 1) return null
  const pcm16 = audioFormat === 1 && bitsPerSample === 16
  const float32 = audioFormat === 3 && bitsPerSample === 32
  if (!pcm16 && !float32) return null
  const bytes = bitsPerSample / 8
  const frames = Math.floor(data.length / (bytes * channels))
  const samples = new Float32Array(frames)
  for (let frame = 0; frame < frames; frame++) {
    let sum = 0
    for (let channel = 0; channel < channels; channel++) {
      const at = (frame * channels + channel) * bytes
      sum += pcm16 ? data.readInt16LE(at) / 32768 : data.readFloatLE(at)
    }
    samples[frame] = sum / channels
  }
  return { samples, sampleRate }
}
