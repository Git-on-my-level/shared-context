import type { LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { isIP } from 'node:net';
import { blockedWebhookIp, webhookUrl, type Deliver } from '../src/webhooks.ts';

type Resolve = (host: string) => Promise<LookupAddress[]>;

// Check every result and hand HTTPS a pinned address while preserving the URL's Host and TLS identity.
export function nodeWebhookDeliver(resolve: Resolve = (host) => lookup(host, { all: true })): Deliver {
  return async (input, init) => {
    const url = new URL(webhookUrl(input));
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const signal = init.signal ?? undefined;
    signal?.throwIfAborted();
    const family = isIP(host);
    const addresses = family ? [{ address: host, family }] : await resolve(host);
    signal?.throwIfAborted();
    if (!addresses.length || addresses.some(({ address, family }) => !isIP(address) ||
      isIP(address) !== family || blockedWebhookIp(address))) {
      throw new Error('Webhook DNS must resolve only to public IP addresses');
    }
    const { address, family: pinnedFamily } = addresses[0];
    return new Promise<Response>((resolve, reject) => {
      const req = request(url, {
        method: init.method,
        headers: Object.fromEntries(new Headers(init.headers)),
        signal,
        agent: false,
        family: pinnedFamily,
        lookup: (_host, _options, callback) => callback(null, address, pinnedFamily),
      }, (res) => {
        // Delivery only needs the status. Close the response without buffering an arbitrary body.
        const status = res.statusCode ?? 502;
        res.destroy();
        resolve(new Response(null, { status }));
      });
      req.on('error', reject);
      req.end(String(init.body ?? ''));
    });
  };
}
