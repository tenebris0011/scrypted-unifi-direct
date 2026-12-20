import http from 'http';
import { timingSafeEqual } from 'crypto';
import type { UnifiCamera } from './camera';
import type { UnifiDirectProvider } from './provider';
import { WEB_UI_HTML } from './web-ui';
import type { SettingValue } from './types';

const MAX_BODY = 256 * 1024;

class HttpError extends Error {
    constructor(readonly status: number, message: string) { super(message); }
}

/** JSON-safe summary of a camera for the API and UI. */
export async function describeCamera(provider: UnifiDirectProvider, cam: UnifiCamera) {
    let streams: { id: string; name: string; url: string; width: number; height: number; audio?: string }[] = [];
    try {
        const opts = await cam.getVideoStreamOptions();
        streams = opts.map((o, i) => ({
            id: o.id,
            name: o.name,
            url: provider.rtspUrl(cam, i === 0 ? undefined : o.id),
            width: o.video.width,
            height: o.video.height,
            audio: o.audio?.codec,
        }));
    } catch { /* camera unreachable: no stream info */ }
    const id = provider.publicId(cam);
    return {
        id: cam.id,
        publicId: id,
        name: cam.name,
        host: cam.storage.getItem('host') || '',
        mac: cam.mac,
        online: cam.online,
        motion: cam.motionDetected,
        streams,
        snapshot: `/api/cameras/${encodeURIComponent(cam.id)}/snapshot.jpg`,
    };
}

/**
 * HTTP API and built-in web UI.
 *
 *   GET    /                                   web UI
 *   GET    /api/status                         service status
 *   GET    /api/cameras                        list cameras
 *   POST   /api/cameras                        add {host, username, password, name?}
 *   GET    /api/cameras/:id                    one camera
 *   DELETE /api/cameras/:id                    remove
 *   GET    /api/cameras/:id/settings           settings (Setting[])
 *   PUT    /api/cameras/:id/settings           apply {key: value, ...}
 *   GET    /api/cameras/:id/snapshot.jpg       JPEG (?width=&height=)
 *   GET    /api/events                         server-sent events
 *
 * Changing a camera's `host` must include its `password` in the same request.
 *
 * When a token is configured every request must carry it as
 * `Authorization: Bearer <token>`, HTTP basic auth (any user), or `?token=`.
 */
export class HttpApiServer {
    private server: http.Server | undefined;
    private sseClients = new Set<http.ServerResponse>();
    private keepAlive: ReturnType<typeof setInterval> | undefined;
    private readonly onCameraEvent = (cam: UnifiCamera, event: string, data: any) => {
        if (event === 'settings') return;   // high-volume internal refresh signal
        this.broadcast(event, { camera: cam.id, name: cam.name, data });
    };

    constructor(
        private provider: UnifiDirectProvider,
        private port: number,
        private bind?: string,
        private token?: string,
    ) { }

    get boundPort(): number | undefined {
        const a = this.server?.address();
        return typeof a === 'object' && a ? a.port : undefined;
    }

    start(): Promise<void> {
        this.provider.on('camera-event', this.onCameraEvent);
        this.keepAlive = setInterval(() => {
            for (const res of this.sseClients) res.write(': keep-alive\n\n');
        }, 25_000);
        return new Promise((resolve, reject) => {
            const server = http.createServer((req, res) => {
                this.handle(req, res).catch(e => this.sendError(res, e));
            });
            this.server = server;
            server.once('error', reject);
            server.listen(this.port, this.bind, () => {
                server.removeListener('error', reject);
                resolve();
            });
        });
    }

    async stop(): Promise<void> {
        this.provider.off('camera-event', this.onCameraEvent);
        clearInterval(this.keepAlive);
        for (const res of this.sseClients) res.end();
        this.sseClients.clear();
        const server = this.server;
        this.server = undefined;
        if (server) {
            server.closeAllConnections?.();
            await new Promise<void>(r => server.close(() => r()));
        }
    }

    private broadcast(event: string, payload: any) {
        const msg = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
        for (const res of this.sseClients) res.write(msg);
    }

    private authorized(req: http.IncomingMessage, url: URL): boolean {
        if (!this.token) return true;
        const auth = req.headers.authorization || '';
        let supplied: string | undefined;
        if (/^bearer /i.test(auth)) supplied = auth.slice(7).trim();
        else if (/^basic /i.test(auth)) {
            const decoded = Buffer.from(auth.slice(6).trim(), 'base64').toString('utf8');
            supplied = decoded.slice(decoded.indexOf(':') + 1);
        } else supplied = url.searchParams.get('token') ?? undefined;
        if (!supplied) return false;
        const a = Buffer.from(supplied);
        const b = Buffer.from(this.token);
        return a.length === b.length && timingSafeEqual(a, b);
    }

    private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
        const url = new URL(req.url || '/', 'http://localhost');
        const method = req.method || 'GET';
        const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);

        if (method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
            // The UI itself holds no data; it asks for the token if the API needs one.
            res.writeHead(200, {
                'Content-Type': 'text/html; charset=utf-8',
                'Cache-Control': 'no-cache',
                'X-Content-Type-Options': 'nosniff',
                'Content-Security-Policy': "default-src 'self'; img-src 'self' blob: data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
            });
            res.end(WEB_UI_HTML);
            return;
        }
        if (method === 'GET' && url.pathname === '/healthz') {
            this.sendJson(res, 200, { ok: true });
            return;
        }
        if (parts[0] !== 'api') throw new HttpError(404, 'not found');
        if (!this.authorized(req, url)) {
            res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="unifi-direct"', 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'unauthorized' }));
            return;
        }

        if (parts[1] === 'status' && parts.length === 2 && method === 'GET')
            return this.sendJson(res, 200, this.provider.status());

        if (parts[1] === 'events' && parts.length === 2 && method === 'GET') {
            res.writeHead(200, {
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache',
                Connection: 'keep-alive',
            });
            res.write(': connected\n\n');
            this.sseClients.add(res);
            req.on('close', () => this.sseClients.delete(res));
            return;
        }

        if (parts[1] !== 'cameras') throw new HttpError(404, 'not found');

        if (parts.length === 2) {
            if (method === 'GET') {
                const cams = await Promise.all(this.provider.listCameras().map(c => describeCamera(this.provider, c)));
                return this.sendJson(res, 200, cams);
            }
            if (method === 'POST') {
                const body = await readJson(req);
                const cam = await this.provider.createDevice(body).catch(e => {
                    throw new HttpError(400, (e as Error)?.message || String(e));
                });
                return this.sendJson(res, 201, await describeCamera(this.provider, cam));
            }
            throw new HttpError(405, 'method not allowed');
        }

        const cam = this.provider.findCamera(parts[2]);
        if (!cam) throw new HttpError(404, `no camera ${parts[2]}`);

        if (parts.length === 3) {
            if (method === 'GET') return this.sendJson(res, 200, await describeCamera(this.provider, cam));
            if (method === 'DELETE') {
                await this.provider.removeCamera(cam.id);
                res.writeHead(204).end();
                return;
            }
            throw new HttpError(405, 'method not allowed');
        }

        switch (parts[3]) {
            case 'settings': {
                if (parts.length !== 4) break;
                if (method === 'GET') return this.sendJson(res, 200, await cam.getSettings());
                if (method === 'PUT' || method === 'PATCH' || method === 'POST') {
                    const body = await readJson(req);
                    // The service logs in to whatever host is configured, so
                    // never carry the stored password over to a new one.
                    if ('host' in body && String(body.host) !== cam.storage.getItem('host')
                        && !(typeof body.password === 'string' && body.password))
                        return this.sendJson(res, 400, {
                            errors: { host: 'changing the host also requires the camera password' },
                        });
                    const errors: Record<string, string> = {};
                    // Apply the host last: the new password must already be
                    // stored before anything can connect to the new address.
                    const entries = Object.entries(body)
                        .sort(([a], [b]) => Number(a === 'host') - Number(b === 'host'));
                    for (const [key, value] of entries) {
                        try { await cam.putSetting(key, value as SettingValue); }
                        catch (e) { errors[key] = (e as Error)?.message || String(e); }
                    }
                    if (Object.keys(errors).length) return this.sendJson(res, 400, { errors });
                    return this.sendJson(res, 200, await cam.getSettings());
                }
                throw new HttpError(405, 'method not allowed');
            }
            case 'snapshot':
            case 'snapshot.jpg': {
                if (method !== 'GET' || parts.length !== 4) break;
                const width = positiveInt(url.searchParams.get('width'));
                const height = positiveInt(url.searchParams.get('height'));
                const jpeg = await cam.takePicture({
                    reason: 'user',
                    picture: width || height ? { width, height } : undefined,
                }).catch(e => { throw new HttpError(503, (e as Error)?.message || String(e)); });
                res.writeHead(200, {
                    'Content-Type': 'image/jpeg',
                    'Content-Length': jpeg.length,
                    'Cache-Control': 'no-store',
                });
                res.end(jpeg);
                return;
            }
            case 'streams': {
                if (method !== 'GET' || parts.length !== 4) break;
                const desc = await describeCamera(this.provider, cam);
                return this.sendJson(res, 200, desc.streams);
            }
        }
        throw new HttpError(404, 'not found');
    }

    private sendJson(res: http.ServerResponse, status: number, body: any) {
        const text = JSON.stringify(body, null, 2);
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(text);
    }

    private sendError(res: http.ServerResponse, e: unknown) {
        if (res.headersSent) { res.destroy(); return; }
        const status = e instanceof HttpError ? e.status : 500;
        this.sendJson(res, status, { error: (e as Error)?.message || String(e) });
    }
}

function positiveInt(v: string | null): number | undefined {
    if (!v) return undefined;
    const n = Number(v);
    if (!Number.isInteger(n) || n <= 0 || n > 8192) throw new HttpError(400, 'width/height must be integers 1..8192');
    return n;
}

function readJson(req: http.IncomingMessage): Promise<Record<string, any>> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        req.on('data', (c: Buffer) => {
            size += c.length;
            if (size > MAX_BODY) { reject(new HttpError(413, 'request body too large')); req.destroy(); return; }
            chunks.push(c);
        });
        req.on('end', () => {
            if (!size) return resolve({});
            try {
                const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
                    return reject(new HttpError(400, 'body must be a JSON object'));
                resolve(parsed);
            } catch { reject(new HttpError(400, 'invalid JSON body')); }
        });
        req.on('error', reject);
    });
}

