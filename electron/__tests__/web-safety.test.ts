import { describe, it, expect } from 'vitest'
import { classifyIp, isHostAllowlisted, normalizeHostRule, validateHttpUrl } from '../services/web-safety'

describe('classifyIp', () => {
  it('blocks loopback, private, link-local and metadata IPv4 ranges', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1']) {
      expect(classifyIp(ip)).toBe('private')
    }
  })

  it('accepts public IPv4 literals', () => {
    for (const ip of ['8.8.8.8', '1.1.1.1', '93.184.216.34']) {
      expect(classifyIp(ip)).toBe('public')
    }
  })

  it('blocks private and special IPv6 forms', () => {
    for (const ip of [
      '::1',
      '::',
      'fe80::1',
      'fc00::1',
      'fd12:3456::1',
      'ff02::1',
      '2001:db8::1',
      '::ffff:192.168.1.1',
      '64:ff9b::10.0.0.1',
      '2002:0a00:0001::',
    ]) {
      expect(classifyIp(ip)).toBe('private')
    }
  })

  it('accepts public IPv6 literals, including mapped public IPv4', () => {
    for (const ip of ['2606:4700:4700::1111', '2001:4860:4860::8888', '::ffff:8.8.8.8']) {
      expect(classifyIp(ip)).toBe('public')
    }
  })

  it('treats hostnames and garbage as invalid', () => {
    expect(classifyIp('example.com')).toBe('invalid')
    expect(classifyIp('')).toBe('invalid')
  })
})

describe('validateHttpUrl', () => {
  it('rejects non-http schemes and embedded credentials', () => {
    expect(() => validateHttpUrl('file:///etc/passwd')).toThrow('仅支持')
    expect(() => validateHttpUrl('ftp://example.com/file')).toThrow('仅支持')
    expect(() => validateHttpUrl('https://user:pass@example.com/')).toThrow('用户名或密码')
    expect(() => validateHttpUrl('not a url')).toThrow('无效')
  })

  it('blocks local names and private literals by default', () => {
    for (const url of [
      'http://localhost/',
      'http://app.localhost/',
      'http://printer.local/',
      'http://127.0.0.1:8080/',
      'http://[::1]/',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.5/',
    ]) {
      expect(() => validateHttpUrl(url)).toThrow('已阻止')
    }
  })

  it('allows public URLs and the explicit private escape hatch', () => {
    expect(validateHttpUrl('https://example.com/docs').hostname).toBe('example.com')
    expect(validateHttpUrl('http://127.0.0.1:8080', { allowPrivate: true }).port).toBe('8080')
  })
})

describe('interception switch', () => {
  it('blockPrivate: false disables address checks but keeps scheme/credential rules', () => {
    expect(validateHttpUrl('http://127.0.0.1:8080/', { blockPrivate: false }).port).toBe('8080')
    expect(validateHttpUrl('http://10.66.1.72:3001/v1', { blockPrivate: false }).hostname).toBe('10.66.1.72')
    expect(() => validateHttpUrl('file:///etc/passwd', { blockPrivate: false })).toThrow('仅支持')
    expect(() => validateHttpUrl('http://user:pass@10.0.0.5/', { blockPrivate: false })).toThrow('用户名或密码')
  })
})

describe('host allowlist', () => {
  it('normalizes pasted URLs, ports, comments and trailing dots', () => {
    expect(normalizeHostRule('https://Admin.Corp:8443/docs')).toBe('admin.corp')
    expect(normalizeHostRule('198.18.0.0/15')).toBe('198.18.0.0/15')
    expect(normalizeHostRule('intranet.local.')).toBe('intranet.local')
    expect(normalizeHostRule('# 注释')).toBe('')
    expect(normalizeHostRule('  ')).toBe('')
    expect(normalizeHostRule('*.example.com')).toBe('*.example.com')
    expect(normalizeHostRule('.corp')).toBe('.corp')
  })

  it('matches exact hosts, subdomain wildcards, suffixes, IPs and CIDR ranges', () => {
    expect(validateHttpUrl('http://localhost:3000/', { allowedHosts: ['localhost'] }).port).toBe('3000')
    expect(validateHttpUrl('http://a.internal/', { allowedHosts: ['*.internal'] }).hostname).toBe('a.internal')
    expect(validateHttpUrl('http://internal/', { allowedHosts: ['*.internal'] }).hostname).toBe('internal')
    expect(validateHttpUrl('http://a.corp/', { allowedHosts: ['.corp'] }).hostname).toBe('a.corp')
    expect(validateHttpUrl('http://10.0.0.5/', { allowedHosts: ['10.0.0.5'] }).hostname).toBe('10.0.0.5')
    expect(validateHttpUrl('http://10.9.8.7/', { allowedHosts: ['10.0.0.0/8'] }).hostname).toBe('10.9.8.7')
    // Clash/Mihomo TUN fake-IP range: everything resolves here, so this is the
    // entry that unblocks tailwindcss.com and friends behind a proxy.
    expect(validateHttpUrl('http://198.18.2.27/', { allowedHosts: ['198.18.0.0/15'] }).hostname).toBe('198.18.2.27')
    expect(validateHttpUrl('http://[::1]/', { allowedHosts: ['::1'] }).hostname).toBe('[::1]')
    expect(validateHttpUrl('http://[fd12::1]/', { allowedHosts: ['fd00::/8'] }).hostname).toBe('[fd12::1]')
  })

  it('does not match look-alike hosts or the bare parent of a suffix rule', () => {
    expect(isHostAllowlisted('evil-example.com', ['example.com'])).toBe(false)
    expect(isHostAllowlisted('example.com.evil.io', ['example.com'])).toBe(false)
    expect(isHostAllowlisted('corp', ['.corp'])).toBe(false)
    expect(isHostAllowlisted('notcorp', ['.corp'])).toBe(false)
    // 198.18.0.0/15 spans 198.18.* and 198.19.*; 198.20.0.1 is outside it.
    expect(isHostAllowlisted('198.19.9.9', ['198.18.0.0/15'])).toBe(true)
    expect(isHostAllowlisted('198.20.0.1', ['198.18.0.0/15'])).toBe(false)
    expect(() => validateHttpUrl('http://localhost/', { allowedHosts: ['example.com'] })).toThrow('已阻止')
    expect(() => validateHttpUrl('http://10.1.2.3/', { allowedHosts: ['10.0.0.5'] })).toThrow('已阻止')
  })
})
