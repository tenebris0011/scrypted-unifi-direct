import net from 'net';
import { dbg } from './debug';
import type { RtspServeHandle } from './rtsp-session';

/** Default stable RTSP port (the same port UniFi Protect uses for RTSP). */
export const RTSP_GATEWAY_PORT = 7447;

/** Bound on the first request we buffer before routing (OPTIONS/DESCRIBE). */
const MAX_FIRST_REQUEST = 16 * 1024;
/** A client that never finishes its first request is dropped. */
const FIRST_REQUEST_TIMEOUT_MS = 10_000;

export interface GatewayRoute {
    /** Live serve of the requested camera channel (stream started on demand). */
    handle: RtspServeHandle;
    /** Public URL advertised as Content-Base, so SETUP URLs stay on this port. */
    baseUrl: string;
}

/**
 * Stable public RTSP endpoint for every camera:
 *
 *   rtsp://<host>:7447/<camera>            primary channel
 *   rtsp://<host>:7447/<camera>/<channel>  high | medium | low | main | sub
 *
 * The per-stream native RTSP servers are ephemeral by design (random loopback
 * port + path, replaced on every rebuild). This gateway owns one long-lived
 * listener: it reads a client's first request just far enough to learn the
 * path, resolves (and if necessary starts) the camera stream, pushes the bytes
 * back onto the socket and hands the socket to the live serve, which runs the
 * normal RTSP session (GOP replay, interleaved TCP RTP). When a stream is
 * rebuilt its sessions close and clients reconnect through the same URL.
 *
 * Only RTP-over-TCP (interleaved) transport is supported — use
 * `-rtsp_transport tcp` in ffmpeg-based consumers (Frigate's `preset-rtsp-*`
 * input presets and go2rtc already do).
 */
export class RtspGateway {
    private server: net.Server | undefined;
    private pending = new Set<net.Socket>();

    constructor(
        private port: number,
        private resolve: (camera: string, channel: string | undefined, host: string) => Promise<GatewayRoute | undefined>,
        private bind = '0.0.0.0',
    ) { }

    get boundPort(): number | undefined {
        const a = this.server?.address();
        return typeof a === 'object' && a ? a.port : undefined;
    }

    start(): Promise<void> {
        if (this.server) return Promise.resolve();
        return new Promise((resolve, reject) => {
            const server = net.createServer(sock => this.onConnection(sock));
            this.server = server;
            server.once('error', e => {
                if (this.server === server) this.server = undefined;
                reject(e);
            });
            server.listen(this.port, this.bind, () => {
                server.removeAllListeners('error');
                server.on('error', e => dbg('rtsp gateway error', (e as Error)?.message));
                dbg('rtsp gateway listening on', this.port);
                resolve();
            });
        });
    }

    async stop(): Promise<void> {
        for (const s of this.pending) s.destroy();
        this.pending.clear();
        const server = this.server;
        this.server = undefined;
        if (server) await new Promise<void>(r => server.close(() => r()));
    }

    private onConnection(sock: net.Socket) {
        this.pending.add(sock);
        let buf: Buffer = Buffer.alloc(0);
        let routed = false;
        const timer = setTimeout(() => fail(), FIRST_REQUEST_TIMEOUT_MS);
        const cleanup = () => {
            clearTimeout(timer);
            this.pending.delete(sock);
            sock.removeListener('data', onData);
        };
        const fail = (status?: string, cseq?: string) => {
            cleanup();
            if (status && !sock.destroyed)
                sock.end(`RTSP/1.0 ${status}\r\nCSeq: ${cseq ?? '0'}\r\n\r\n`);
            else sock.destroy();
        };
        const onData = (chunk: Buffer) => {
            if (routed) return;
            buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
            const end = buf.indexOf('\r\n\r\n');
            if (end < 0) {
                if (buf.length > MAX_FIRST_REQUEST) fail();
                return;
            }
            routed = true;
            // Stop reading until the session takes over; nothing is lost because
            // the buffered bytes are unshifted back onto the socket.
            sock.pause();
            sock.removeListener('data', onData);
            const head = buf.subarray(0, end).toString('utf8');
            const cseq = head.match(/^cseq\s*:\s*(\S+)/im)?.[1];
            const target = head.split('\r\n')[0].split(' ')[1] || '';
            let parsed: ReturnType<typeof parseTarget>;
            // Malformed percent-encoding throws. This runs in a socket event
            // handler, so an escaping error would take the whole service down.
            try { parsed = parseTarget(target, sock.localAddress); }
            catch { return fail('400 Bad Request', cseq); }
            const { camera, channel, host } = parsed;
            if (!camera) return fail('404 Not Found', cseq);
            this.resolve(camera, channel, host).then(route => {
                if (sock.destroyed) return;
                if (!route?.handle.attach) return fail('404 Not Found', cseq);
                cleanup();
                sock.unshift(buf);
                route.handle.attach(sock, route.baseUrl);
                sock.resume();
            }, e => {
                dbg('rtsp gateway resolve failed', target, (e as Error)?.message);
                fail('503 Service Unavailable', cseq);
            });
        };
        sock.on('data', onData);
        sock.on('error', () => { cleanup(); sock.destroy(); });
        sock.on('close', cleanup);
    }
}

/** Split `rtsp://host:port/<camera>/<channel>[/trackID=N]` into its parts.
 * Throws URIError when the path has malformed percent-encoding. */
export function parseTarget(target: string, localAddress?: string): { camera?: string; channel?: string; host: string } {
    let pathname = target;
    let host = localAddress?.replace(/^::ffff:/, '') || '127.0.0.1';
    try {
        const u = new URL(target);
        pathname = u.pathname;
        if (u.host) host = u.host;
    } catch { /* bare path */ }
    const segments = pathname.split('/').filter(Boolean).map(s => decodeURIComponent(s));
    // A trackID segment belongs to SETUP; it never names a camera/channel.
    const parts = segments.filter(s => !/^trackID=\d+$/i.test(s));
    return { camera: parts[0], channel: parts[1], host };
}
