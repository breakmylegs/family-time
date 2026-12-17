// The kiosk's published address and the one people open (ADR 0034).
import { describe, expect, it } from 'vitest';
import { kioskAddresses } from '../src/kiosk/address.js';

describe("the kiosk's addresses", () => {
  it('shows the published address when nothing forwards to it, as before', () => {
    expect(kioskAddresses('http://192.0.2.10:8180', undefined)).toEqual({
      shown: 'http://192.0.2.10:8180',
      allowedHosts: ['192.0.2.10:8180', 'localhost:3001', '127.0.0.1:3001'],
    });
    // Empty, as Compose passes an unset KIOSK_PUBLIC_URL, is the same as unset.
    expect(kioskAddresses('http://192.0.2.10:8180', '')).toEqual(kioskAddresses('http://192.0.2.10:8180', undefined));
  });

  it('shows the address people open, and answers to both, when a proxy forwards to it', () => {
    expect(kioskAddresses('http://198.51.100.7:8180', 'http://192.0.2.21:8180')).toEqual({
      shown: 'http://192.0.2.21:8180',
      allowedHosts: ['192.0.2.21:8180', '198.51.100.7:8180', 'localhost:3001', '127.0.0.1:3001'],
    });
    expect(kioskAddresses('http://198.51.100.7:8181', 'http://kiosk.home.example:8181').shown).toBe('http://kiosk.home.example:8181');
  });

  it('refuses an address that is not plain http', () => {
    for (const open of ['https://192.0.2.21:8180', 'http://192.0.2.21:8180/kiosk', 'http://user:pw@192.0.2.21:8180', 'not an address']) {
      expect(() => kioskAddresses('http://198.51.100.7:8180', open)).toThrow(/plain http address|an address such as/);
    }
  });

  it('has nothing to show or check when neither is set', () => {
    expect(kioskAddresses(undefined, undefined)).toEqual({});
  });
});
