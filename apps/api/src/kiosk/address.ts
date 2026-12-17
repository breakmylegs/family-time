// The kiosk's two addresses (ADR 0034). The one it is published on (LAN_IP and its port), and the one
// people open, which differs when something forwards to it: a reverse proxy on the home network in
// front of a server reached over a VPN, for example. The app shows the second; the kiosk answers to
// either, so a proxy may pass on the Host it was asked for or the published one.

export interface KioskAddresses {
  /** What Settings shows beside a pairing code. */
  shown?: string;
  /** The Host headers the kiosk answers to: both addresses, and the container's own for its checks. */
  allowedHosts?: string[];
}

const hostOf = (url: string | undefined, name: string): string | undefined => {
  if (!url) return undefined;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`${name} must be an address such as http://192.0.2.10:8180, not "${url}".`);
  }
  if (u.protocol !== 'http:' || u.pathname !== '/' || u.search || u.hash || u.username || u.password) {
    throw new Error(`${name} must be a plain http address such as http://192.0.2.10:8180, not "${url}".`);
  }
  return u.host;
};

/** From the published address and, if set, the one people open. Throws on a malformed one. */
export function kioskAddresses(published: string | undefined, open: string | undefined, containerPort = 3001): KioskAddresses {
  const publishedHost = hostOf(published, 'The kiosk address');
  const openHost = hostOf(open || undefined, 'The kiosk address people open');
  const shown = open ? `http://${openHost}` : published ? `http://${publishedHost}` : undefined;
  const hosts = [...new Set([openHost, publishedHost].filter((h): h is string => Boolean(h)))];
  return {
    ...(shown ? { shown } : {}),
    ...(hosts.length ? { allowedHosts: [...hosts, `localhost:${containerPort}`, `127.0.0.1:${containerPort}`] } : {}),
  };
}
