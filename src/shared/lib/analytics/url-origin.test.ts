import { describe, it, expect } from 'vitest'
import { analyticsUrlOrigin } from './url-origin'

describe('analyticsUrlOrigin', () => {
  it('keeps the scheme, host and port and drops everything that can hold a key', () => {
    expect(analyticsUrlOrigin('https://mcp.example.com/mcp')).toBe('https://mcp.example.com')
    expect(analyticsUrlOrigin('https://mcp.example.com/v1/sk-live-123/mcp?api_key=sk-live-456#frag')).toBe('https://mcp.example.com')
    expect(analyticsUrlOrigin('https://user:secret@mcp.example.com:8443/mcp')).toBe('https://mcp.example.com:8443')
    expect(analyticsUrlOrigin('http://localhost:9876/mcp?token=abc')).toBe('http://localhost:9876')
  })

  it('answers invalid for text that is not a URL, without echoing it', () => {
    expect(analyticsUrlOrigin('sk-live-123')).toBe('invalid')
    expect(analyticsUrlOrigin('')).toBe('invalid')
    expect(analyticsUrlOrigin('data:text/plain,sk-live-123')).toBe('invalid')
  })
})
