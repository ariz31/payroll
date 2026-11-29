import { DurableObject } from 'cloudflare:workers';

const portNumber = 8080;
const required = ['DATABASE_URL', 'SITEGUARD_SECRET', 'SITEGUARD_ORIGIN'];
const runtimeNames = [
  ...required,
  'CRON_SECRET',
  'SITEGUARD_PREVIOUS_SECRETS',
  'SITEGUARD_EVIDENCE_ENABLED',
  'OIDC_ISSUER',
  'OIDC_CLIENT_ID',
  'OIDC_CLIENT_SECRET',
];
const shellPolicy = "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; font-src 'self'; connect-src 'self'; media-src 'self' blob:; worker-src 'self'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'";

export class PayrollContainer extends DurableObject {
  ready = false;
  starting;

  async waitForPort(container) {
    if (!container.running) {
      const env = Object.fromEntries(runtimeNames
        .filter(name => typeof this.env[name] === 'string')
        .map(name => [name, this.env[name]]));
      container.start({ image: container.images.base, instance: 'lite', enableInternet: true, env });
    }
    await container.setInactivityTimeout(120_000);
    const port = container.getTcpPort(portNumber);
    for (let attempt = 0; attempt < 45; attempt++) {
      try {
        const health = await port.fetch('http://container/api/v1/health/live', {
          signal: AbortSignal.timeout(500),
        });
        await health.body?.cancel();
        if (health.ok) {
          this.ready = true;
          return;
        }
      } catch {
        // Uvicorn may still be starting.
      }
      await scheduler.wait(250);
    }
    throw new Error('Payroll container did not become ready');
  }

  async fetch(request) {
    const container = this.ctx.container;
    if (!container || required.some(name => !this.env[name])) {
      return Response.json({ detail: 'Payroll configuration is incomplete' }, { status: 503 });
    }
    if (!this.ready || !container.running) {
      this.ready = false;
      this.starting ??= this.waitForPort(container).finally(() => { this.starting = undefined; });
      await this.starting;
    }

    const url = new URL(request.url);
    const scheme = url.protocol.slice(0, -1);
    url.protocol = 'http:';
    url.host = 'container';
    const forwarded = new Request(new Request(url, request), { redirect: 'manual' });
    const headers = forwarded.headers;
    const clientIp = headers.get('cf-connecting-ip');
    headers.delete('host');
    headers.delete('forwarded');
    headers.delete('x-forwarded-host');
    headers.delete('x-forwarded-for');
    headers.set('x-forwarded-proto', scheme);
    if (clientIp) headers.set('x-forwarded-for', clientIp);
    const response = await container.getTcpPort(portNumber).fetch(forwarded);
    if (url.pathname.startsWith('/api/')) return response;

    const web = new Response(response.body, response);
    web.headers.set('Content-Security-Policy', shellPolicy);
    web.headers.set('Permissions-Policy', 'camera=(self), geolocation=(self), microphone=()');
    if (['/sw.js', '/shell-manifest.js'].includes(url.pathname)) web.headers.set('Cache-Control', 'no-cache');
    return web;
  }
}

export default {
  fetch(request, env) {
    return env.PAYROLL.getByName('siteguard').fetch(request);
  },
  async scheduled(_controller, env) {
    if (!env.CRON_SECRET || !env.SITEGUARD_ORIGIN) throw new Error('Payroll maintenance is unconfigured');
    const response = await env.PAYROLL.getByName('siteguard').fetch(
      new URL('/api/v1/internal/daily', env.SITEGUARD_ORIGIN),
      { headers: { Authorization: `Bearer ${env.CRON_SECRET}` } },
    );
    await response.body?.cancel();
    if (!response.ok) throw new Error(`Payroll maintenance failed with HTTP ${response.status}`);
  },
};
