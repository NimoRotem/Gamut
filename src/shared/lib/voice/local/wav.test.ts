import { describe, it, expect } from 'vitest'
import { decodeWav } from './wav'

function wav({ format = 1, channels = 1, sampleRate = 16000, bits = 16, data }: { format?: number; channels?: number; sampleRate?: number; bits?: number; data: Buffer }): Buffer {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(format, 20)
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * channels * bits / 8, 28)
  header.writeUInt16LE(channels * bits / 8, 32)
  header.writeUInt16LE(bits, 34)
  header.write('data', 36)
  header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
}

describe('decodeWav', () => {
  it('reads 16-bit PCM as float samples at its own rate', () => {
    const data = Buffer.alloc(4)
    data.writeInt16LE(16384, 0)
    data.writeInt16LE(-32768, 2)
    expect(decodeWav(wav({ data, sampleRate: 24000 }))).toEqual({ samples: new Float32Array([0.5, -1]), sampleRate: 24000 })
  })

  it('mixes stereo down to mono', () => {
    const data = Buffer.alloc(4)
    data.writeInt16LE(16384, 0)
    data.writeInt16LE(0, 2)
    expect(decodeWav(wav({ data, channels: 2 }))?.samples).toEqual(new Float32Array([0.25]))
  })

  it('reads 32-bit float', () => {
    const data = Buffer.alloc(4)
    data.writeFloatLE(0.25, 0)
    expect(decodeWav(wav({ data, format: 3, bits: 32 }))?.samples).toEqual(new Float32Array([0.25]))
  })

  it('refuses what it cannot read: compressed audio, 24-bit, or not a WAV at all', () => {
    expect(decodeWav(Buffer.from('OggS not a wav'))).toBeNull()
    expect(decodeWav(wav({ data: Buffer.alloc(6), bits: 24 }))).toBeNull()
    expect(decodeWav(wav({ data: Buffer.alloc(4), format: 0x55 }))).toBeNull()
  })
})
